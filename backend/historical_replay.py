from __future__ import annotations

"""
近 2.5~3 年（500~750 交易日）无前视偏差跨周期滚动回放引擎 (backend/historical_replay.py)

核心设计原则：
1. 严格无前视偏差 (Zero Look-Ahead Bias)：
   - 任何交易日 t 的信号特征（均线粘合、试盘涨停、缩量比、相对上证 5 日 RS、60 日回撤、K 线风控与历史动态市值）
     严格只读取 <= t 的历史前复权数据；
   - 动态历史市值还原：优先采用历史当日 amount / turnover，缺失时按前复权收盘价比例缩放，杜绝静态市值未来函数；
   - 连板打板回溯同步纳入「盘中触及涨停但收盘炸板」的失败对照样本，杜绝只看封死涨停的幸存者偏差。
2. 全量接入 contract_matcher.py + market_breadth.py + shadow_portfolio.py：
   - 每一条历史信号均按真实买卖点契约（买区、分批止盈 tp1/tp2、硬止损、时间止损、单边 0.12% 滑点 + 0.102% 税费）闭环结算；
   - 同步保留大盘红灯/退潮日产生的信号（标记 gateBlocked=True），用于精确计量风控闸门在普跌期的真实减亏 R。
3. 持久化落盘 data/historical_replay_ledger.json，供 /api/stock/strategy_perf 毫秒级聚合双轨驾驶舱。
"""

import asyncio
from collections import defaultdict
import datetime as _dt
import json
from pathlib import Path
import time
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

import httpx

from .contract_matcher import DEFAULT_ROUND_TRIP_FEE, evaluate_signal_contract
from .contract_versioning import RULE_ALIGNMENT, stamp, short_zone, evaluate_ignition_rotation_gate
from .replay_experiments import experiments
from .strategy_validation import validate
from .data_contract import build_data_provenance
from .market_breadth import (
    BENCHMARK_INDICES,
    backfill_cached_turnover_metadata,
    build_breadth_series_from_bars,
    build_stratified_sample_universe,
    fetch_or_cache_symbol_bars,
    load_cached_symbol_bars,
    load_saved_market_breadth,
    _load_close_snapshots_breadth,
    _breadth_ledger_path,
)
from .patterns import is_one_word_limit_bar, limit_pct_for_stock
from .shadow_portfolio import (
    CORE_POSITIVE_STRATEGIES,
    STRATEGY_KEYS,
    _agg_contract_metrics,
    build_five_state_breakdown,
    build_regime_transition_matrix,
    compress_equity_curve,
    simulate_shadow_portfolio,
)
from .storage import atomic_write_json, get_async_file_lock, resolve_data_dir
from .trade_calendar import cn_now_str, next_trade_day

REPLAY_SLIPPAGE_SIDE = 0.0012  # 跨周期历史回溯默认采用更严苛的单边 0.12% 滑点（双边滑点+税费 ≈ 0.342%）
STEADY_MIN_PIT_MV_YI = 200.0   # 稳健底仓无前视动态流通市值底线（Fail-Closed：无换手率或低于200亿均不放行）
STEADY_MIN_AVG_AMT20_YI = 1.5  # 稳健底仓近20日日均成交额底线（亿）


def _replay_ledger_path(data_dir: Optional[str] = None) -> Path:
    return Path(resolve_data_dir(data_dir)) / "historical_replay_ledger.json"


def _estimate_pit_mv_yi(bar: dict, latest_close: float = 0.0, static_mv_yi: float = 0.0) -> Optional[float]:
    """严格无前视偏差历史市值估算：仅当历史当日包含真实成交额与换手率时计算；严禁使用未来终价反推。"""
    turnover = bar.get("turnover")
    amount = float(bar.get("amount") or 0.0)
    if turnover is not None and float(turnover) > 0.05 and amount > 0.0:
        return amount / (float(turnover) / 100.0) / 1e8
    return None


def _estimate_pit_mv_yi_window(bars: Sequence[dict], idx: int, window: int = 20) -> Optional[float]:
    """严格因果 (<= idx) 的滚动窗口动态流通市值还原：仅引用截至当日的最近有效换手率并按收盘价比例缩放，完全缺失时 Fail-Closed 返回 None。"""
    if idx < 0 or idx >= len(bars):
        return None
    cur_c = float(bars[idx].get("close") or 0.0)
    if cur_c <= 0.0:
        return None
    lo_idx = max(0, idx - max(1, int(window)) + 1)
    for k in range(idx, lo_idx - 1, -1):
        mv_k = _estimate_pit_mv_yi(bars[k])
        ck = float(bars[k].get("close") or 0.0)
        if mv_k is not None and ck > 0.0:
            return mv_k * (cur_c / ck)
    return None


def _has_bearish_kline_pit(bars: Sequence[dict], idx: int, lim_pct: float, code: str, name: str) -> bool:
    """因果 O(1) 检查截至 idx 当日是否出现高位天量避雷针、高位放量阴包阳或向下跳空破位孤岛。"""
    if idx < 12:
        return False
    cur = bars[idx]
    prev = bars[idx - 1]
    pc = prev["close"]
    if pc <= 0 or is_one_word_limit_bar(cur, pc, code, name):
        return False

    w60 = bars[max(0, idx - 59) : idx + 1]
    hi60 = max(b["high"] for b in w60)
    lo60 = min(b["low"] for b in w60)
    pct60 = ((max(cur["high"], prev["high"]) - lo60) / (hi60 - lo60) * 100.0) if hi60 > lo60 else 50.0
    vol5 = sum(b["vol"] for b in bars[idx - 5 : idx]) / 5.0

    # 1. 高位天量避雷针
    rng = cur["high"] - cur["low"]
    body = abs(cur["close"] - cur["open"])
    upper = cur["high"] - max(cur["open"], cur["close"])
    if (
        pct60 >= 70.0
        and rng > 0
        and upper >= 2.0 * max(body, pc * 0.005)
        and (upper / rng) >= 0.5
        and (upper / pc) * 100.0 >= 2.5
        and vol5 > 0
        and (cur["vol"] / vol5) >= 1.6
    ):
        return True

    # 2. 高位放量阴包阳
    body_drop_pct = ((cur["open"] - cur["close"]) / pc) * 100.0
    if (
        pct60 >= 65.0
        and prev["close"] > prev["open"]
        and cur["close"] < cur["open"]
        and cur["open"] >= prev["close"] * 0.998
        and cur["close"] <= prev["open"] * 1.002
        and body_drop_pct >= 2.0
        and ((prev["vol"] > 0 and cur["vol"] >= prev["vol"] * 1.3) or (vol5 > 0 and cur["vol"] >= vol5 * 1.4))
    ):
        return True

    # 3. 高位放量向下跳空未补缺口（孤岛/断头阴代理）
    if pct60 >= 62.0 and cur["high"] < prev["low"] * 0.993 and vol5 > 0 and cur["vol"] >= vol5 * 1.25:
        return True

    return False


def compute_pit_top_sectors(
    universe_meta: Sequence[Dict[str, Any]],
    bars_by_tcode: Dict[str, List[dict]],
    *,
    top_quantile: float = 0.25,
    min_momentum_score: float = 0.30,
) -> Dict[str, Set[str]]:
    """
    无前视偏差计算每一交易日申万二级行业截面动量前 25% 的热点真主线集合：
    仅使用当日及此前 5 日已收盘价格计算行业平均 (r5d + 0.6 * r1d)，且要求行业综合动量 > +0.30%。
    """
    sec_5d: Dict[str, Dict[str, List[float]]] = defaultdict(lambda: defaultdict(list))
    sec_1d: Dict[str, Dict[str, List[float]]] = defaultdict(lambda: defaultdict(list))

    for meta in universe_meta:
        tc = meta["tcode"]
        hy = str(meta.get("hybk") or "综合").strip() or "综合"
        bars = bars_by_tcode.get(tc) or []
        for i in range(5, len(bars)):
            c = bars[i]["close"]
            c1 = bars[i - 1]["close"]
            c5 = bars[i - 5]["close"]
            if c1 <= 0 or c5 <= 0:
                continue
            ds = bars[i]["date"]
            sec_5d[ds][hy].append(((c - c5) / c5) * 100.0)
            sec_1d[ds][hy].append(((c - c1) / c1) * 100.0)

    top_by_date: Dict[str, Set[str]] = {}
    for ds, smap in sec_5d.items():
        scored: List[Tuple[float, str]] = []
        for hy, vals5 in smap.items():
            vals1 = sec_1d[ds][hy]
            m5 = sum(vals5) / len(vals5)
            m1 = sum(vals1) / len(vals1) if vals1 else 0.0
            scored.append((m5 + 0.6 * m1, hy))
        scored.sort(reverse=True)
        k_top = max(4, int(len(scored) * top_quantile))
        top_by_date[ds] = {hy for mom, hy in scored[:k_top] if mom > min_momentum_score}
    return top_by_date


def scan_historical_signals_pit(
    universe_meta: Sequence[Dict[str, Any]],
    bars_by_tcode: Dict[str, List[dict]],
    breadth_ledger: Dict[str, Any],
    *,
    eval_days: int = 650,
    strict_rotation: bool = True,
) -> List[Dict[str, Any]]:
    """
    在跨年度日K矩阵上无前视偏差滚动扫描六大策略历史信号，并完成契约闭环撮合。
    """
    days_info = breadth_ledger.get("days") or []
    breadth_by_date = breadth_ledger.get("byDate") or {d["date"]: d for d in days_info if d.get("date")}
    if len(days_info) < 25:
        return []

    target_dates = [d["date"] for d in days_info[-max(30, int(eval_days)) :]]
    target_date_set = set(target_dates)
    bars_by_tcode = {tc: [b for b in seq if b["date"] <= target_dates[-1]]
                     for tc, seq in bars_by_tcode.items()}

    # Preserve the original week/month-end schedule without treating a truncated window as week end.
    weekly_anchor_dates = set()
    for ds in target_dates:
        cur = _dt.date.fromisoformat(ds)
        nxt = _dt.date.fromisoformat(next_trade_day(ds))
        if cur.month != nxt.month or cur.isocalendar()[:2] != nxt.isocalendar()[:2]:
            weekly_anchor_dates.add(ds)

    # 上证 5 日涨跌幅查表用于计算个股无前视偏差 rs5d
    sh_5d_map: Dict[str, float] = {}
    for i, d_obj in enumerate(days_info):
        if i >= 5 and days_info[i - 5]["shClose"] > 0:
            sh_5d_map[d_obj["date"]] = ((d_obj["shClose"] - days_info[i - 5]["shClose"]) / days_info[i - 5]["shClose"]) * 100.0
        else:
            sh_5d_map[d_obj["date"]] = 0.0

    top_sectors_by_date = compute_pit_top_sectors(universe_meta, bars_by_tcode) if strict_rotation else {}

    # 按日期暂存每日候选以便做单日 Top-N 截断（贴合实盘引擎每天仅推送前排高分标的，防止普涨日无限刷单）
    daily_buckets: Dict[Tuple[str, str], List[Tuple[float, Dict[str, Any], List[dict]]]] = {}
    short_extra_meta: Dict[Tuple[str, str], Dict[str, Any]] = {}

    for meta in universe_meta:
        tc = meta["tcode"]
        code6 = meta["code"]
        name = meta["name"]
        hybk = meta.get("hybk") or "综合"
        bars = bars_by_tcode.get(tc) or []
        n = len(bars)
        if n < 65:
            continue

        lim_pct = limit_pct_for_stock(code6, name)
        is_main_board = code6.startswith(("00", "60"))

        # 预计算因果前缀和加速均线与涨停标记 (严格只依赖 <= i)
        closes = [b["close"] for b in bars]
        vols = [b["vol"] for b in bars]
        c_prefix = [0.0] * (n + 1)
        v_prefix = [0.0] * (n + 1)
        zt_flags = [False] * n
        for i in range(n):
            c_prefix[i + 1] = c_prefix[i] + closes[i]
            v_prefix[i + 1] = v_prefix[i] + vols[i]
            if i >= 1 and closes[i - 1] > 0:
                chg_i = ((closes[i] - closes[i - 1]) / closes[i - 1]) * 100.0
                if chg_i >= (lim_pct - 0.45) and bars[i]["close"] >= bars[i]["high"] * 0.992:
                    zt_flags[i] = True

        def _ma(idx: int, w: int) -> float:
            s = max(0, idx - w + 1)
            return (c_prefix[idx + 1] - c_prefix[s]) / max(1, idx + 1 - s)

        def _vma_prev(idx: int, w: int = 5) -> float:
            s = max(0, idx - w)
            return (v_prefix[idx] - v_prefix[s]) / max(1, idx - s)

        last_sig_idx: Dict[str, int] = {
            "ignition": -99,
            "bottom": -99,
            "short": -99,
            "tail": -99,
            "board": -99,
            "steady": -99,
        }

        # T+1 remains pending at the cutoff.
        for i in range(60, n):
            b = bars[i]
            ds = b["date"]
            if ds not in target_date_set:
                continue

            pc = closes[i - 1]
            if pc <= 0:
                continue
            chg1d = ((b["close"] - pc) / pc) * 100.0
            chg5d = ((b["close"] - closes[i - 5]) / closes[i - 5]) * 100.0 if closes[i - 5] > 0 else 0.0
            rs5d = round(chg5d - sh_5d_map.get(ds, 0.0), 2)

            ma5 = _ma(i, 5)
            ma10 = _ma(i, 10)
            ma20 = _ma(i, 20)
            ma60 = _ma(i, 60)
            vol5 = _vma_prev(i, 5)
            vol_ratio = (b["vol"] / vol5) if vol5 > 0 else 1.0
            pit_mv = _estimate_pit_mv_yi(b)

            d_reg = breadth_by_date.get(ds) or {}
            env_level = str(d_reg.get("envLevel") or "OK")
            reg_mode = str(d_reg.get("regimeMode") or "BULL_NORMAL")
            mkt_state = str(d_reg.get("marketState") or "STRUCTURAL_ROTATION")
            gate_blocked = d_reg.get("riskValve") == "RED"
            bearish_veto = _has_bearish_kline_pit(bars, i, lim_pct, code6, name)
            right_confirm = bool(b["close"] >= b["open"] and b["close"] >= ma5 * 0.998 and chg1d >= 0.6)
            is_resilient = bool(b["close"] >= ma20 * 0.995 and rs5d >= 1.2)
            # 申万二级行业截面真主线（前25%且正动量）+ 强势领涨双重确认
            rs_surge_theme = bool(rs5d >= 3.2 and b["close"] >= ma20 and vol_ratio >= 1.15)
            in_sector_main = hybk in top_sectors_by_date.get(ds, set()) if strict_rotation else False
            is_main_theme = bool(in_sector_main or (rs_surge_theme and rs5d >= 3.0)) if strict_rotation else rs_surge_theme

            # 1) 横盘试盘起爆 (ignition)：近 2~18 日内有过试盘涨停 + 前置箱体收敛 + 涨停后缩量洗盘不破支撑 + 均线粘合
            if not bearish_veto and (i - last_sig_idx["ignition"] >= 5):
                zt_idx = -1
                for k in range(i - 2, max(20, i - 19), -1):
                    if zt_flags[k]:
                        zt_idx = k
                        break
                if zt_idx >= 20:
                    pre_box = bars[zt_idx - 20 : zt_idx]
                    pre_hi = max(x["high"] for x in pre_box)
                    pre_lo = min(x["low"] for x in pre_box)
                    box_amp = ((pre_hi - pre_lo) / max(1e-6, pre_lo)) * 100.0
                    post_bars = bars[zt_idx + 1 : i + 1]
                    zt_bar = bars[zt_idx]
                    hist_post = post_bars[:-1] if len(post_bars) >= 2 else post_bars
                    avg_post_vol = sum(x["vol"] for x in hist_post[-3:]) / max(1, len(hist_post[-3:]))
                    shrink_ratio = avg_post_vol / max(1.0, zt_bar["vol"])
                    ma_spread = ((max(ma5, ma10, ma20) - min(ma5, ma10, ma20)) / b["close"]) * 100.0
                    support_floor = min(zt_bar["open"], ma20) * 0.975

                    if (
                        box_amp <= 30.0
                        and shrink_ratio <= 0.82
                        and b["close"] >= support_floor
                        and ma_spread <= 5.2
                        and -3.5 <= chg1d <= 6.2
                    ):
                        is_igniting = bool(right_confirm and vol_ratio >= 1.05 and chg1d >= 1.0)
                        stage = "SHAKEOUT_READY" if is_igniting else "CONVERGED_WAIT"
                        ig_score = round(
                            72.0
                            + max(0.0, (0.85 - shrink_ratio) * 25.0)
                            + max(0.0, (5.2 - ma_spread) * 2.2)
                            + (5.0 if is_igniting else 0.0)
                            + min(6.0, max(0.0, rs5d)),
                            1,
                        )
                        stars = 4.5 if (ig_score >= 83.0 and is_igniting) else (4.0 if ig_score >= 79.0 else 3.5)
                        stop_px = round(max(b["close"] * 0.94, min(b["close"] * 0.965, support_floor)), 2)
                        rec = {
                            "id": f"hist:ignition:{ds}:{code6}",
                            "track": "historical",
                            "strategy": "ignition",
                            "subType": stage,
                            "signalDate": ds,
                            "code": code6,
                            "tcode": tc,
                            "name": name,
                            "hybk": hybk,
                            "score": ig_score,
                            "dragonStars": stars,
                            "isSectorMainTheme": in_sector_main,
                            "isMainTheme": is_main_theme,
                            "rs5d": rs5d,
                            "isResilient": is_resilient,
                            "rightSideConfirm": right_confirm,
                            "regimeMode": reg_mode,
                            "marketState": mkt_state,
                            "env": env_level,
                            "gateBlocked": gate_blocked,
                            "verdict": "震仓点火" if is_igniting else "粘合潜伏",
                            "refPrice": round(b["close"], 2),
                            "buy": round(b["close"], 2),
                            "stop": stop_px,
                            "sell1": round(b["close"] * 1.05, 2),
                            "sell2": round(b["close"] * 1.10, 2),
                        }
                        daily_buckets.setdefault((ds, "ignition"), []).append((ig_score, rec, bars))
                        last_sig_idx["ignition"] = i

            # 2) 深跌抗跌抄底 (bottom)：60日峰值回撤 >= 32% + 近5日逆势抗跌 rs5d >= 2.2% + 缩量企稳站上 MA5 收阳
            if is_main_board and not bearish_veto and (i - last_sig_idx["bottom"] >= 8):
                hi60 = max(x["high"] for x in bars[i - 59 : i + 1])
                dd60 = ((hi60 - b["close"]) / hi60) * 100.0 if hi60 > 0 else 0.0
                if (
                    dd60 >= 32.0
                    and rs5d >= 2.2
                    and right_confirm
                    and b["close"] >= ma10 * 0.99
                    and 0.55 <= vol_ratio <= 1.85
                    and chg1d <= 5.5
                ):
                    dip_score = round(68.0 + min(15.0, (dd60 - 30.0) * 0.5) + min(10.0, rs5d * 1.5), 1)
                    rec = {
                        "id": f"hist:bottom:{ds}:{code6}",
                        "track": "historical",
                        "strategy": "bottom",
                        "subType": "ANTI_DROP_BOTTOM", "volumeRatio5": vol_ratio,
                        "signalDate": ds,
                        "code": code6,
                        "tcode": tc,
                        "name": name,
                        "hybk": hybk,
                        "score": dip_score,
                        "stockDrawdownPct": round(dd60, 1),
                        "isMainTheme": False,
                        "rs5d": rs5d,
                        "isResilient": True,
                        "rightSideConfirm": True,
                        "regimeMode": reg_mode,
                        "marketState": mkt_state,
                        "env": env_level,
                        "gateBlocked": bool(gate_blocked and mkt_state != "WASHOUT_BOUNCE"),
                        "verdict": "深跌抗跌企稳",
                        "refPrice": round(b["close"], 2),
                        "buy": round(b["close"], 2),
                        "stop": round(min(b["low"] * 0.985, b["close"] * 0.945), 2),
                        "sell1": round(b["close"] * 1.055, 2),
                        "sell2": round(b["close"] * 1.11, 2),
                    }
                    daily_buckets.setdefault((ds, "bottom"), []).append((dip_score, rec, bars))
                    last_sig_idx["bottom"] = i

            # 3) 六步法短线做T (short)：主板 30~240亿动态市值 + 涨幅 2.8%~5.2% + 放量 + 30日内涨停基因 + 收于日内强势区
            if is_main_board and not bearish_veto and (i - last_sig_idx["short"] >= 4):
                zt_k = -1
                for k in range(i - 1, max(0, i - 31), -1):
                    if zt_flags[k]:
                        zt_k = k
                        break
                has_lu30 = zt_k >= 1
                rng = b["high"] - b["low"]
                close_pos = ((b["close"] - b["low"]) / rng) if rng > 0 else 0.5
                if (
                    2.8 <= chg1d <= 5.2
                    and (pit_mv is None or 25.0 <= pit_mv <= 250.0)
                    and vol_ratio >= 1.05
                    and has_lu30
                    and close_pos >= 0.62
                    and b["close"] >= ma20 * 0.99
                ):
                    zt_lo = bars[zt_k]["low"]
                    min_after_zt = min(x["low"] for x in bars[zt_k + 1 : i + 1])
                    broke_zt_low = min_after_zt < zt_lo * 0.995
                    bull_ma = bool(ma5 > ma10 and ma10 > ma20 and b["close"] > ma5)
                    amp_pct = (rng / pc) * 100.0
                    short_extra_meta[(ds, code6)] = {
                        "brokeZtLow": broke_zt_low,
                        "bull": bull_ma,
                        "amp": round(amp_pct, 2),
                    }

                    sh_score = round(70.0 + close_pos * 12.0 + min(10.0, (vol_ratio - 1.0) * 6.0) + max(0.0, min(6.0, rs5d)), 1)
                    if strict_rotation:
                        buy_lo, buy_px = short_zone(b["close"])
                        buy_hi = buy_px
                        stop_px = round(buy_px * 0.975, 2)
                        tp1_px = round(buy_px * 1.022, 2)
                        tp2_px = round(buy_px * 1.045, 2)
                    else:
                        buy_px = round(b["close"] * 0.996, 2)
                        buy_lo = round(buy_px * 0.988, 2)
                        buy_hi = round(b["close"] * 1.003, 2)
                        stop_px = round(buy_px * 0.978, 2)
                        tp1_px = round(buy_px * 1.022, 2)
                        tp2_px = round(buy_px * 1.042, 2)

                    rec = {
                        "id": f"hist:short:{ds}:{code6}",
                        "track": "historical",
                        "strategy": "short",
                        "subType": "六步法回踩" if strict_rotation else "六步法短线",
                        "signalDate": ds,
                        "code": code6,
                        "tcode": tc,
                        "name": name,
                        "hybk": hybk,
                        "score": sh_score,
                        "amp": round(amp_pct, 2),
                        "isSectorMainTheme": in_sector_main,
                        "isMainTheme": is_main_theme,
                        "rs5d": rs5d,
                        "isResilient": is_resilient,
                        "rightSideConfirm": right_confirm,
                        "regimeMode": reg_mode,
                        "marketState": mkt_state,
                        "env": env_level,
                        "gateBlocked": gate_blocked,
                        "verdict": "可做",
                        "refPrice": round(b["close"], 2),
                        "buy": buy_px,
                        "buyLo": buy_lo,
                        "buyHi": buy_hi,
                        "stop": stop_px,
                        "sell1": tp1_px,
                        "sell2": tp2_px,
                    }
                    daily_buckets.setdefault((ds, "short"), []).append((sh_score, rec, bars))
                    last_sig_idx["short"] = i

            # 4) 尾盘黑马隔夜代理 (tail)：主板 30~300亿 + 涨幅 3.2%~6.8% + 收盘贴近全天最高 (>=96.8%) + 量比 >=1.25
            if is_main_board and not bearish_veto and (i - last_sig_idx["tail"] >= 3):
                close_strength = (b["close"] / b["high"]) * 100.0 if b["high"] > 0 else 0.0
                if (
                    3.2 <= chg1d <= 6.8
                    and close_strength >= 96.8
                    and 1.25 <= vol_ratio <= 3.2
                    and (pit_mv is None or 28.0 <= pit_mv <= 300.0)
                    and b["close"] >= ma20
                    and b["close"] > b["open"]
                ):
                    tl_score = round(72.0 + (close_strength - 96.0) * 4.5 + min(8.0, (vol_ratio - 1.2) * 4.0) + max(0.0, min(5.0, rs5d)), 1)
                    px = round(b["close"], 2)
                    rec = {
                        "id": f"hist:tail:{ds}:{code6}",
                        "track": "historical",
                        "strategy": "tail",
                        "subType": "尾盘黑马(日K代理)",
                        "fidelityNote": "日线收盘强度代理",
                        "isDailyProxy": True,
                        "signalDate": ds,
                        "code": code6,
                        "tcode": tc,
                        "name": name,
                        "hybk": hybk,
                        "score": tl_score,
                        "isMainTheme": is_main_theme,
                        "rs5d": rs5d,
                        "isResilient": is_resilient,
                        "rightSideConfirm": True,
                        "regimeMode": reg_mode,
                        "marketState": mkt_state,
                        "env": env_level,
                        "gateBlocked": gate_blocked,
                        "verdict": "隔夜快刀",
                        "refPrice": px,
                        "buy": px,
                        "stop": round(px * 0.982, 2),
                        "sell1": round(px * 1.025, 2),
                        "sell2": round(px * 1.045, 2),
                    }
                    daily_buckets.setdefault((ds, "tail"), []).append((tl_score, rec, bars))
                    last_sig_idx["tail"] = i

            # 5) 连板打板 (board)：同时纳入可买换手封板与盘中触板炸板失败样本（消除打板回溯幸存者偏差）
            if is_main_board and (i - last_sig_idx["board"] >= 2):
                zt_px = round(pc * (1.0 + lim_pct / 100.0), 2)
                one_word = is_one_word_limit_bar(b, pc, code6, name)
                touched_zt = b["high"] >= zt_px * 0.997 and b["open"] < zt_px * 0.995
                if touched_zt and not one_word and (pit_mv is None or 25.0 <= pit_mv <= 380.0) and 1.1 <= vol_ratio <= 4.2:
                    sealed_zt = zt_flags[i]
                    lbc = 1
                    if zt_flags[i - 1]:
                        lbc = 3 if zt_flags[i - 2] else 2
                    bd_score = round(70.0 + lbc * 5.0 + (6.0 if is_main_theme else 0.0) - (8.0 if not sealed_zt else 0.0), 1)
                    rec = {
                        "id": f"hist:board:{ds}:{code6}",
                        "track": "historical",
                        "strategy": "board",
                        "subType": "RESEAL_OR_RUSH" if sealed_zt else "BROKEN_BOARD",
                        "isBrokenBoard": not sealed_zt, "dayVolLots": b["vol"],
                        "isDailyProxy": True,
                        "lbc": lbc,
                        "signalDate": ds,
                        "code": code6,
                        "tcode": tc,
                        "name": name,
                        "hybk": hybk,
                        "score": bd_score,
                        "isMainTheme": is_main_theme or lbc >= 2,
                        "rs5d": rs5d,
                        "isResilient": True,
                        "rightSideConfirm": True,
                        "regimeMode": reg_mode,
                        "marketState": mkt_state,
                        "env": "RED" if gate_blocked else ("YELLOW" if env_level == "WARN" else "GREEN"),
                        "gateBlocked": gate_blocked,
                        "verdict": f"{lbc}板换手封板" if sealed_zt else "盘中打板炸板",
                        "refPrice": zt_px,
                        "buy": zt_px,
                        "stop": round(zt_px * 0.955, 2),
                        "sell1": round(zt_px * 1.038, 2),
                        "sell2": round(zt_px * 1.085, 2),
                    }
                    daily_buckets.setdefault((ds, "board"), []).append((bd_score, rec, bars))
                    last_sig_idx["board"] = i

            # 6) 稳健底仓 (steady)：严格 Point-in-Time 每周收官动态筛选（严禁依赖后期静态 steady-pool 赢家名单）
            #    仅读取 <= i 的历史 K 线：主板 00/60 + 动态流通市值 >=200亿 (Fail-Closed) + MA60 非下行 + 多头排列
            #    + 20日低波稳健振幅 (1.2%~3.8%) + 60日未暴涨/未深跌 ([-4%, +26%], 60日最大回撤<=16%) + 20日均额>=1.5亿
            if is_main_board and not bearish_veto and ds in weekly_anchor_dates and (i - last_sig_idx["steady"] >= 10):
                steady_pit_mv = _estimate_pit_mv_yi_window(bars, i, 20)
                w20 = bars[i - 19 : i + 1]
                amp20 = sum(((x["high"] - x["low"]) / max(1e-6, x["open"])) * 100.0 for x in w20) / 20.0
                ma60_prev20 = _ma(max(0, i - 20), 60)
                hi60_st = max(x["high"] for x in bars[i - 59 : i + 1])
                dd60_st = ((hi60_st - b["close"]) / hi60_st) * 100.0 if hi60_st > 0 else 0.0
                c60 = closes[i - 60] if i >= 60 and closes[i - 60] > 0 else closes[0]
                ret60_st = ((b["close"] - c60) / c60) * 100.0 if c60 > 0 else 0.0
                avg_amt20_yi = (
                    sum(
                        (float(x.get("amount") or 0.0) if float(x.get("amount") or 0.0) > 0.0 else x["close"] * x["vol"] * 100.0)
                        for x in w20
                    )
                    / 20.0
                    / 1e8
                )
                if (
                    steady_pit_mv is not None
                    and steady_pit_mv >= STEADY_MIN_PIT_MV_YI
                    and b["close"] >= ma60 * 0.99
                    and ma20 >= ma60
                    and ma60 >= ma60_prev20 * 0.998
                    and 1.2 <= amp20 <= 3.8
                    and dd60_st <= 16.0
                    and -4.0 <= ret60_st <= 26.0
                    and avg_amt20_yi >= STEADY_MIN_AVG_AMT20_YI
                ):
                    st_score = round(
                        75.0
                        + max(0.0, 6.0 - abs(amp20 - 2.2) * 2.5)
                        + (4.0 if b["close"] >= ma20 else 0.0)
                        + max(0.0, (12.0 - dd60_st) * 0.35),
                        1,
                    )
                    px = round(b["close"], 2)
                    rec = {
                        "id": f"hist:steady:{ds}:{code6}",
                        "track": "historical",
                        "strategy": "steady",
                        "subType": "稳健底仓(PIT大盘周选)",
                        "signalDate": ds,
                        "code": code6,
                        "tcode": tc,
                        "name": name,
                        "hybk": hybk,
                        "score": st_score,
                        "pitMvYi": round(steady_pit_mv, 1),
                        "amp20": round(amp20, 2),
                        "atrPct": round(amp20, 2),
                        "isMainTheme": False,
                        "rs5d": rs5d,
                        "isResilient": b["close"] >= ma20,
                        "rightSideConfirm": b["close"] >= ma20,
                        "regimeMode": reg_mode,
                        "marketState": mkt_state,
                        "env": "OK",
                        "gateBlocked": False,
                        "verdict": "稳健底仓",
                        "refPrice": px,
                        "buy": px,
                        "stop": round(px * 0.93, 2),
                        "sell1": round(px * 1.048, 2),
                        "sell2": round(px * 1.150, 2),
                    }
                    daily_buckets.setdefault((ds, "steady"), []).append((st_score, rec, bars))
                    last_sig_idx["steady"] = i

    # 单日各赛道按评分取前排 Top-K（与实盘每日精选数量级对齐）
    DAILY_CAP = {
        "ignition": 3,
        "short": 3,
        "tail": 2,
        "bottom": 2,
        "board": 2,
        "steady": 3,
    }

    # No intraday breadth archive for daily proxies. Use the last known close for market risk.
    previous = {b["date"]: a for a, b in zip(days_info, days_info[1:])}
    evaluated_out: List[Dict[str, Any]] = []
    for (ds, strat), items in sorted(daily_buckets.items()):
        items.sort(key=lambda tup: tup[0], reverse=True)
        d_info = breadth_by_date.get(ds) or {}
        st_day = str(d_info.get("marketState") or "UNKNOWN")
        for rank, (_, sig, stock_bars) in enumerate(items[: DAILY_CAP.get(strat, 2)], 1):
            if strat in ("tail", "board"):
                prior = previous.get(ds, {})
                st_day = prior.get("marketState", "UNKNOWN")
                sig.update(marketState=st_day, decisionState=st_day, decisionSource="prior_close_proxy",
                           env=prior.get("envLevel", "UNKNOWN"), regimeMode=prior.get("regimeMode"),
                           gateBlocked=prior.get("riskValve", "RED") == "RED")
            ce = evaluate_signal_contract(
                sig,
                stock_bars,
                breadth_by_date=breadth_by_date,
                fee_rate=DEFAULT_ROUND_TRIP_FEE,
                slippage_side=REPLAY_SLIPPAGE_SIDE,
            )
            if strict_rotation:
                # 严格因果：T+1 入场仅允许依据 T0 信号日收盘已知的 d_info 阻断，严禁窥视 T+1 当日收盘宽度
                if strat in ("ignition", "short", "steady") and d_info.get("riskValve") == "RED":
                    ce["gateBlocked"] = True
                    ce["filterReason"] = "T0_SIGNAL_RED_VALVE"
                    sig["gateBlocked"] = True

                in_main_sec = bool(sig.get("isSectorMainTheme"))
                rs_val = float(sig.get("rs5d") or 0.0)
                sc_val = float(sig.get("score") or 0.0)

                if strat == "ignition" and not ce.get("gateBlocked"):
                    is_shk = sig.get("subType") == "SHAKEOUT_READY"
                    passed, reason = evaluate_ignition_rotation_gate(
                        st_day, sc_val, in_main_sec, rs_val, is_shk, d_info.get("regimeMode"))
                    sig.update(rotationGateTag=reason, rotationGateReason=reason)
                    if not passed:
                        ce.update(gateBlocked=True, filterReason=reason)
                        sig["gateBlocked"] = True

                elif strat == "short" and not ce.get("gateBlocked"):
                    ex_m = short_extra_meta.get((ds, sig["code"])) or {}
                    base_plan_ok = (not ex_m.get("brokeZtLow", True)) and bool(ex_m.get("bull")) and float(ex_m.get("amp") or 0.0) >= 3.8
                    if not base_plan_ok:
                        ce["gateBlocked"] = True
                        ce["filterReason"] = "SHORT_BROKEN_TREND_OR_LOW_AMP"
                        sig["gateBlocked"] = True
                    elif st_day == "STRUCTURAL_ROTATION":
                        ok_s_rot = (
                            (in_main_sec or rs_val >= 2.0)
                            and sc_val >= 81.0
                            and float(d_info.get("upRatioPct") or 0.0) >= 48.0
                            and str(d_info.get("ddRisk") or "NORMAL") == "NORMAL"
                        )
                        if not ok_s_rot:
                            ce["gateBlocked"] = True
                            ce["filterReason"] = "ROTATION_SHORT_STRICT_FILTER"
                            sig["gateBlocked"] = True
                    elif st_day in ("CLIMAX_TRANSITION", "WASHOUT_BOUNCE", "BROAD_SELLOFF"):
                        ce["gateBlocked"] = True
                        ce["filterReason"] = "NON_RALLY_SHORT_PAUSE"
                        sig["gateBlocked"] = True

                elif strat == "steady" and not ce.get("gateBlocked"):
                    # 稳健底仓严选：拒绝已破 MA20 走弱或近 5 日跑输大盘的滞涨跟跌票（严防 Top-K 替补引入次优杂毛）
                    if not bool(sig.get("rightSideConfirm")) or rs_val < 0.0:
                        ce["gateBlocked"] = True
                        ce["filterReason"] = "STEADY_WEAK_TREND_OR_LAGGING"
                        sig["gateBlocked"] = True

            sig["decisionState"] = st_day
            sig["eligibilityReasons"] = [ce.get("filterReason") or "MARKET_GATE"] if ce["gateBlocked"] else []
            if strat == "short":
                sig.update(rotationStrictPass=not ce["gateBlocked"], executablePlan=not ce["gateBlocked"])
            elif strat == "ignition":
                sig["rotationStrictQualified"] = not ce["gateBlocked"]
            elif strat == "steady":
                sig["passedHardGate"] = True
            sig = stamp(sig, rank, research=True)
            sig_out = {
                **sig,
                "status": "active"
                if ce["fillStatus"] == "FILLED"
                else (
                    "missed"
                    if ce["fillStatus"] in ("MISSED", "SKIPPED_GAP", "SKIPPED_GAP_DOWN", "SKIPPED_WEAK_AUCTION", "BLOCKED_LIMIT_UP", "UNFILLED_POST_AUCTION")
                    else "pending"
                ),
                "entryDate": ce["entryDate"],
                "entryPrice": ce["entryPrice"],
                "latestPrice": ce["exitPrice"] or sig["refPrice"],
                "latestDate": ce.get("markDate") or ce["exitDate"] or ds,
                "holdDays": ce["heldDays"],
                "retLatest": ce["netReturnPct"],
                "tAlphaPct": ce.get("tAlphaPct", 0.0),
                "totalReturnWithT": ce["netReturnPct"] if strat == "steady" else None,
                "maxGainPct": ce["mfePct"],
                "maxDrawdownPct": ce["maePct"],
                "contractEval": ce,
            }
            evaluated_out.append(sig_out)

    evaluated_out.sort(key=lambda r: (r["signalDate"], float(r.get("score") or 0.0)), reverse=True)
    return evaluated_out


def summarize_contract_strategies(records: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """按契约闭环口径汇总六大策略的核心绩效卡片指标。"""
    out: Dict[str, Any] = {}
    for sk in STRATEGY_KEYS:
        all_sk = [r for r in records if r.get("strategy") == sk]
        ce_filled = [
            r["contractEval"]
            for r in all_sk
            if isinstance(r.get("contractEval"), dict)
            and r["contractEval"].get("fillStatus") == "FILLED"
            and r["contractEval"].get("closed")
        ]
        exec_closed = [c for c in ce_filled if not c.get("gateBlocked")]
        blocked_closed = [c for c in ce_filled if c.get("gateBlocked")]
        missed_cnt = sum(
            1
            for r in all_sk
            if isinstance(r.get("contractEval"), dict)
            and not r["contractEval"].get("gateBlocked")
            and r["contractEval"].get("fillStatus")
            in ("MISSED", "SKIPPED_GAP", "SKIPPED_GAP_DOWN", "SKIPPED_WEAK_AUCTION", "BLOCKED_LIMIT_UP", "UNFILLED_POST_AUCTION")
        )

        exit_reasons: Dict[str, int] = {}
        for c in exec_closed:
            er = str(c.get("exitReason") or "OTHER")
            exit_reasons[er] = exit_reasons.get(er, 0) + 1

        stats = _agg_contract_metrics(exec_closed)
        blk_stats = _agg_contract_metrics(blocked_closed)
        denom = len(exec_closed) + missed_cnt
        out[sk] = {
            "strategy": sk,
            "totalSignals": len(all_sk),
            "executedClosedCount": len(exec_closed),
            "gateBlockedCount": len(blocked_closed),
            "missedOrSkippedCount": missed_cnt,
            "fillRatePct": round((len(exec_closed) / denom) * 100.0, 1) if denom > 0 else None,
            "contractStats": stats,
            "gateBlockedStats": blk_stats,
            "gateSavedR": round(-float(blk_stats.get("totalR") or 0.0), 2) if blocked_closed else 0.0,
            "exitReasons": exit_reasons,
        }
    return out


def _build_optimization_comparison(
    tight_recs: Sequence[Dict[str, Any]],
    base_recs: Sequence[Dict[str, Any]],
    sp_opt_full: Dict[str, Any],
    sp_l0_only_full: Dict[str, Any],
    sp_raw_base_full: Dict[str, Any],
    sp_core2_full: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """提取优化前后单策略（全周期 & 结构分化期）与多种影子账户组合（含隔离负期望 Core-2 对照）的摘要，并将曲线按日期对齐挂载。"""
    raw_norm_by_date = {p["date"]: p["equityNorm"] for p in (sp_raw_base_full.get("curve") or [])}
    l0_norm_by_date = {p["date"]: p["equityNorm"] for p in (sp_l0_only_full.get("curve") or [])}
    core2_norm_by_date = {p["date"]: p["equityNorm"] for p in ((sp_core2_full or {}).get("curve") or [])}

    for pt in sp_opt_full.get("curve") or []:
        ds = pt["date"]
        pt["rawBaselineNorm"] = raw_norm_by_date.get(ds, 1.0)
        pt["l0OnlyNorm"] = l0_norm_by_date.get(ds, 1.0)
        if core2_norm_by_date:
            pt["core2Norm"] = core2_norm_by_date.get(ds, 1.0)

    def _strip_sp(sp: Dict[str, Any]) -> Dict[str, Any]:
        keys = (
            "openPositionsCount", "openPositions", "warmupMode", "realLots",
            "finalEquity",
            "totalReturnPct",
            "cagrPct",
            "maxDrawdownPct",
            "maxUnderwaterDays",
            "sharpeRatio",
            "calmarRatio",
            "totalTrades",
            "winRate",
            "profitFactor",
            "avgAccountR",
            "totalAccountR",
            "gateSavedR",
            "l0Mode",
            "l0RollingWindow",
            "l3ThrottledCount",
            "l0FrozenCount",
            "l0RollingFrozenCount",
            "l0FrozenSavedR",
            "frozenL0Strategies",
            "l0FrozenBreakdown",
        )
        return {k: sp.get(k) for k in keys}

    strat_cmp: Dict[str, Any] = {}
    for sk in ("ignition", "short"):
        b_exec = [
            r["contractEval"]
            for r in base_recs
            if r.get("strategy") == sk
            and r["contractEval"].get("fillStatus") == "FILLED"
            and r["contractEval"].get("closed")
            and not r["contractEval"].get("gateBlocked")
        ]
        a_exec = [
            r["contractEval"]
            for r in tight_recs
            if r.get("strategy") == sk
            and r["contractEval"].get("fillStatus") == "FILLED"
            and r["contractEval"].get("closed")
            and not r["contractEval"].get("gateBlocked")
        ]
        b_rot = [c for c in b_exec if c.get("decisionState") == "STRUCTURAL_ROTATION"]
        a_rot = [c for c in a_exec if c.get("decisionState") == "STRUCTURAL_ROTATION"]
        strat_cmp[sk] = {
            "allBefore": _agg_contract_metrics(b_exec),
            "allAfter": _agg_contract_metrics(a_exec),
            "rotationBefore": _agg_contract_metrics(b_rot),
            "rotationAfter": _agg_contract_metrics(a_rot),
        }

    out_cmp: Dict[str, Any] = {
        "optimizedShadow": _strip_sp(sp_opt_full),
        "l0FrozenOnlyShadow": _strip_sp(sp_l0_only_full),
        "rawBaselineShadow": _strip_sp(sp_raw_base_full),
        "strategyBeforeAfter": strat_cmp,
    }
    if sp_core2_full:
        out_cmp["core2Shadow"] = {
            **_strip_sp(sp_core2_full),
            "strategies": list(CORE_POSITIVE_STRATEGIES),
        }
    return out_cmp


def build_slippage_stress_test(
    records: Sequence[Dict[str, Any]],
    bars_by_code6: Dict[str, List[dict]],
    breadth_ledger: Dict[str, Any],
    *,
    initial_capital: float = 100000.0,
    risk_per_trade_pct: float = 1.5,
    slippage_tiers: Sequence[Tuple[str, str, float]] = (
        ("baseline_012", "理想基线 (单边 0.12%)", REPLAY_SLIPPAGE_SIDE),
        ("realistic_025", "实盘手工底线 (单边 0.25%)", 0.0025),
        ("harsh_035", "严苛冲击压测 (单边 0.35%)", 0.0035),
    ),
    shadow_kwargs: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    """对同一批历史信号按三档真实单边滑点重新精确撮合契约并运行影子账户，检验策略对实盘执行摩擦的抗压韧性。"""
    breadth_by_date = breadth_ledger.get("byDate") or {
        d["date"]: d for d in (breadth_ledger.get("days") or []) if d.get("date")
    }
    extra_kw = dict(shadow_kwargs or {})
    inc_strats = extra_kw.get("include_strategies")
    inc_set = set(inc_strats) if inc_strats else None
    scoped_records = [r for r in records if r.get("strategy") in inc_set] if inc_set else list(records)
    tiers_out: List[Dict[str, Any]] = []

    for key, label, slip_side in slippage_tiers:
        if abs(slip_side - REPLAY_SLIPPAGE_SIDE) < 1e-9:
            eval_recs = scoped_records
        else:
            eval_recs = []
            for rec in scoped_records:
                code6 = str(rec.get("code") or "").zfill(6)
                sb = bars_by_code6.get(code6)
                if not sb:
                    continue
                old_ce = rec.get("contractEval") or {}
                ce_new = evaluate_signal_contract(
                    rec,
                    sb,
                    breadth_by_date=breadth_by_date,
                    fee_rate=DEFAULT_ROUND_TRIP_FEE,
                    slippage_side=slip_side,
                )
                # 严格保留原始 strict_rotation / 因果闸门标记，避免改变筛选集合
                if old_ce.get("gateBlocked"):
                    ce_new["gateBlocked"] = True
                    if old_ce.get("filterReason"):
                        ce_new["filterReason"] = old_ce["filterReason"]
                eval_recs.append({**rec, "contractEval": ce_new})

        sp_t = simulate_shadow_portfolio(
            eval_recs,
            breadth_ledger,
            bars_by_code=bars_by_code6,
            initial_capital=initial_capital,
            risk_per_trade_pct=risk_per_trade_pct,
            freeze_l0_daily_proxy=True,
            **extra_kw,
        )
        round_trip_cost_pct = round((slip_side * 2.0 + DEFAULT_ROUND_TRIP_FEE) * 100.0, 3)
        tiers_out.append({
            "key": key,
            "label": label,
            "slippageSidePct": round(slip_side * 100.0, 3),
            "roundTripCostPct": round_trip_cost_pct,
            "finalEquity": sp_t.get("finalEquity"),
            "totalReturnPct": sp_t.get("totalReturnPct"),
            "cagrPct": sp_t.get("cagrPct"),
            "maxDrawdownPct": sp_t.get("maxDrawdownPct"),
            "maxUnderwaterDays": sp_t.get("maxUnderwaterDays"),
            "sharpeRatio": sp_t.get("sharpeRatio"),
            "calmarRatio": sp_t.get("calmarRatio"),
            "totalTrades": sp_t.get("totalTrades"),
            "openPositionsCount": sp_t.get("openPositionsCount"),
            "winRate": sp_t.get("winRate"),
            "profitFactor": sp_t.get("profitFactor"),
            "passLiveFloor": bool(
                (sp_t.get("totalReturnPct") or 0.0) > 0.0
                and (sp_t.get("sharpeRatio") or 0.0) >= 0.50
                and (sp_t.get("profitFactor") or 0.0) >= 1.15
            ),
        })
    return tiers_out


_REPLAY_DISK_CACHE: Dict[str, Tuple[int, int, Dict[str, Any]]] = {}


def load_saved_historical_replay(data_dir: Optional[str] = None) -> Optional[Dict[str, Any]]:
    fp = _replay_ledger_path(data_dir)
    if not fp.exists():
        return None
    fp_key = str(fp)
    try:
        st = fp.stat()
        cached = _REPLAY_DISK_CACHE.get(fp_key)
        if cached and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
            return cached[2]
        jd = json.loads(fp.read_text(encoding="utf-8"))
        if isinstance(jd, dict) and jd.get("ok"):
            _REPLAY_DISK_CACHE[fp_key] = (st.st_mtime_ns, st.st_size, jd)
            return jd
    except Exception:
        pass
    return None


async def run_historical_replay(
    http_client: Optional[httpx.AsyncClient] = None,
    *,
    days: int = 680,
    universe_size: int = 180,
    initial_capital: float = 100000.0,
    risk_per_trade_pct: float = 1.5,
    force_refresh_klines: bool = False,
    backfill_turnover: bool = True,
    data_dir: Optional[str] = None,
    persist: bool = True,
    cache_only: bool = False,
    legacy_baseline: Optional[dict] = None,
) -> Dict[str, Any]:
    """
    一键拉取/更新近 2.5~3 年历史前复权日K，完成五态市场宽度构建、无前视偏差策略滚动回放与优化前后双曲线影子账户仿真，
    并将结果原子持久化至 data/historical_replay_ledger.json 与 data/market_breadth_ledger.json。
    """
    t0 = time.monotonic()
    target_fp = _replay_ledger_path(data_dir)
    lock = get_async_file_lock(target_fp)

    async with lock:
        if cache_only:
            breadth_ledger = await asyncio.to_thread(load_saved_market_breadth, data_dir)
            if not breadth_ledger or len(breadth_ledger["days"]) != days:
                raise ValueError("cache-only requires an exact breadth window")
            sample_uni = await asyncio.to_thread(build_stratified_sample_universe, universe_size)
            bars_by_tcode = await asyncio.to_thread(lambda: {
                u["tcode"]: load_cached_symbol_bars(u["tcode"], data_dir) for u in sample_uni})
            if len(sample_uni) != universe_size or not all(bars_by_tcode.values()):
                raise ValueError("incomplete cached universe")
            turnover_backfill_report = None
        else:
            sample_uni, bars_by_tcode, breadth_ledger, turnover_backfill_report = await _fetch_inputs(
                http_client, days, universe_size, force_refresh_klines, backfill_turnover, data_dir, persist)
        if not breadth_ledger.get("days"):
            raise ValueError("missing trading calendar for replay")
        cutoff = breadth_ledger["days"][-1]["date"]
        bars_by_tcode = {tc: [b for b in seq if b["date"] <= cutoff] for tc, seq in bars_by_tcode.items()}
        bars_by_code6 = {tc[2:]: seq for tc, seq in bars_by_tcode.items()}

        evaluated_hist = await asyncio.to_thread(
            scan_historical_signals_pit,
            sample_uni,
            bars_by_tcode,
            breadth_ledger,
            eval_days=days,
            strict_rotation=True,
        )
        baseline_hist = await asyncio.to_thread(
            scan_historical_signals_pit,
            sample_uni,
            bars_by_tcode,
            breadth_ledger,
            eval_days=days,
            strict_rotation=False,
        )

        contract_summaries = await asyncio.to_thread(summarize_contract_strategies, evaluated_hist)
        regime_breakdown = await asyncio.to_thread(build_five_state_breakdown, evaluated_hist, breadth_ledger)
        transition_matrix = await asyncio.to_thread(build_regime_transition_matrix, evaluated_hist)

        sp_opt_full = await asyncio.to_thread(
            simulate_shadow_portfolio,
            evaluated_hist,
            breadth_ledger,
            bars_by_code=bars_by_code6,
            initial_capital=initial_capital,
            risk_per_trade_pct=risk_per_trade_pct,
            freeze_l0_daily_proxy=True,
            return_full_curve=True,
        )
        sp_l0_only_full = await asyncio.to_thread(
            simulate_shadow_portfolio,
            baseline_hist,
            breadth_ledger,
            bars_by_code=bars_by_code6,
            initial_capital=initial_capital,
            risk_per_trade_pct=risk_per_trade_pct,
            freeze_l0_daily_proxy=True,
            return_full_curve=True,
        )
        sp_raw_base_full = await asyncio.to_thread(
            simulate_shadow_portfolio,
            baseline_hist,
            breadth_ledger,
            bars_by_code=bars_by_code6,
            initial_capital=initial_capital,
            risk_per_trade_pct=risk_per_trade_pct,
            freeze_l0_daily_proxy=False,
            return_full_curve=True,
        )

        sp_core2_full = await asyncio.to_thread(
            simulate_shadow_portfolio,
            evaluated_hist,
            breadth_ledger,
            bars_by_code=bars_by_code6,
            initial_capital=initial_capital,
            risk_per_trade_pct=risk_per_trade_pct,
            include_strategies=CORE_POSITIVE_STRATEGIES,
            freeze_l0_daily_proxy=True,
            return_full_curve=True,
        )

        opt_comparison = _build_optimization_comparison(
            evaluated_hist,
            baseline_hist,
            sp_opt_full,
            sp_l0_only_full,
            sp_raw_base_full,
            sp_core2_full=sp_core2_full,
        )
        slippage_stress = await asyncio.to_thread(
            build_slippage_stress_test,
            evaluated_hist,
            bars_by_code6,
            breadth_ledger,
            initial_capital=initial_capital,
            risk_per_trade_pct=risk_per_trade_pct,
        )
        core2_slippage_stress = await asyncio.to_thread(
            build_slippage_stress_test,
            evaluated_hist,
            bars_by_code6,
            breadth_ledger,
            initial_capital=initial_capital,
            risk_per_trade_pct=risk_per_trade_pct,
            shadow_kwargs={"include_strategies": CORE_POSITIVE_STRATEGIES},
        )

        sp_opt_full["curve"] = compress_equity_curve(sp_opt_full.get("curve") or [], max_points=260)

        total_uni_bars = sum(len(bl) for bl in bars_by_tcode.values())
        covered_to_bars = sum(
            1
            for bl in bars_by_tcode.values()
            for b in bl
            if b.get("turnover") is not None and float(b.get("amount") or 0.0) > 0.0
        )
        turnover_cov_pct = round((covered_to_bars / total_uni_bars) * 100.0, 2) if total_uni_bars > 0 else 0.0

        extra = await asyncio.to_thread(experiments, evaluated_hist, bars_by_code6, breadth_ledger,
                                        initial_capital, risk_per_trade_pct, core2_slippage_stress, legacy_baseline)
        extra["week3Validation"] = await asyncio.to_thread(validate, evaluated_hist, bars_by_code6, breadth_ledger)
        elapsed_sec = round(time.monotonic() - t0, 2)
        payload = {
            "ok": True,
            **extra,
            "researchProxy": True, "ruleAlignment": RULE_ALIGNMENT,
            "universeWarning": "Research proxy: current surviving mainboard sample, not survivor-free all-A.",
            "generatedAt": cn_now_str(),
            "elapsedSec": elapsed_sec,
            "fidelity": "DAILY_CONSERVATIVE",
            "strictRotationEnabled": True,
            "universeMode": "STRATIFIED_UNIVERSE_ONLY",
            "steadySelectionMode": "PIT_DYNAMIC_LARGE_CAP_MAINBOARD",
            "steadyMinPitMvYi": STEADY_MIN_PIT_MV_YI,
            "steadyTSimulated": False,
            "turnoverCoveragePct": turnover_cov_pct,
            "turnoverBackfill": turnover_backfill_report,
            "slippageSidePct": round(REPLAY_SLIPPAGE_SIDE * 100.0, 3),
            "feeRatePct": round(DEFAULT_ROUND_TRIP_FEE * 100.0, 3),
            "dataProvenance": build_data_provenance(
                provider="eastmoney_tencent_sohu_hist_cache",
                endpoint="historical_replay_pit",
                as_of=str(breadth_ledger.get("endDate") or ""),
                adjusted=True,
                point_in_time=True,
                survivorship_bias_free=False,
                degraded=False,
                notes=(
                    "样本池按申万二级行业从当前存续主板名录分层抽样（不含历史退市股）；"
                    f"信号与steady动态流通市值(≥{STEADY_MIN_PIT_MV_YI:.0f}亿 Fail-Closed，换手率覆盖率 {turnover_cov_pct:.1f}%)严格采用<=t时点数据。"
                ),
            ),
            "requestedDays": int(days),
            "actualTradingDays": breadth_ledger.get("totalDays", 0),
            "startDate": breadth_ledger.get("startDate", ""),
            "endDate": breadth_ledger.get("endDate", ""),
            "universeRequested": len(sample_uni),
            "universeLoaded": len(bars_by_tcode),
            "totalSignals": len(evaluated_hist),
            "contractSummaries": contract_summaries,
            "regimeBreakdown": regime_breakdown,
            "transitionMatrix": transition_matrix,
            "shadowPortfolio": sp_opt_full,
            "optimizationComparison": opt_comparison,
            "slippageStressTest": slippage_stress,
            "core2SlippageStressTest": core2_slippage_stress,
            # 保留全周期闭环明细供 compute_strategy_trust_gates 全样本评级与前端按赛道/五态下钻筛选
            "records": evaluated_hist,
        }
        if persist:
            existing_rep = await asyncio.to_thread(load_saved_historical_replay, data_dir)
            ex_days = int((existing_rep or {}).get("actualTradingDays") or 0)
            ex_uni = int((existing_rep or {}).get("universeLoaded") or 0)
            # 防截断保护：禁止小窗口/小样本试算覆写已存在的全周期 680 日长账本
            is_downgrading_global = (
                ex_days >= 500
                and ex_uni >= 120
                and (int(days) < 500 or int(universe_size) < 120)
            )
            if not is_downgrading_global:
                await asyncio.to_thread(
                    atomic_write_json,
                    target_fp,
                    payload,
                    indent=None,
                    separators=(",", ":"),
                )
                _REPLAY_DISK_CACHE.pop(str(target_fp), None)
        return payload


async def _fetch_inputs(http_client, days, universe_size, force_refresh_klines, backfill_turnover, data_dir, persist):
    need_bars = max(int(days) + 85, 760)
    close_client = http_client is None
    client = http_client or httpx.AsyncClient(
        timeout=httpx.Timeout(15.0),
        trust_env=False,
        headers={"User-Agent": "Mozilla/5.0"},
    )
    try:
        sem = asyncio.Semaphore(16)
        idx_tasks = [
            fetch_or_cache_symbol_bars(
                client,
                tc,
                min_bars=need_bars,
                secid_override=secid,
                sem=sem,
                force_refresh=force_refresh_klines,
                data_dir=data_dir,
            )
            for tc, secid, _ in BENCHMARK_INDICES
        ]
        idx_results = await asyncio.gather(*idx_tasks, return_exceptions=True)
        index_bars_map: Dict[str, List[dict]] = {
            tc: (res if isinstance(res, list) else [])
            for (tc, _, _), res in zip(BENCHMARK_INDICES, idx_results)
        }
        latest_idx_date = (
            index_bars_map.get("sh000001", [])[-1]["date"]
            if index_bars_map.get("sh000001")
            else None
        )

        sample_uni = await asyncio.to_thread(build_stratified_sample_universe, universe_size)
        s_tasks = [
            fetch_or_cache_symbol_bars(
                client,
                item["tcode"],
                min_bars=need_bars,
                sem=sem,
                force_refresh=force_refresh_klines,
                latest_expected_date=latest_idx_date,
                data_dir=data_dir,
            )
            for item in sample_uni
        ]
        s_results = await asyncio.gather(*s_tasks, return_exceptions=True)
        bars_by_tcode: Dict[str, List[dict]] = {}
        for item, res in zip(sample_uni, s_results):
            if isinstance(res, list) and len(res) >= 65:
                bars_by_tcode[item["tcode"]] = res

        turnover_backfill_report: Optional[Dict[str, Any]] = None
        if backfill_turnover and bars_by_tcode:
            need_to_tcodes = [
                tc
                for tc, bl in bars_by_tcode.items()
                if bl
                and (
                    sum(1 for b in bl if b.get("turnover") is None or float(b.get("amount") or 0.0) <= 0.0)
                    / len(bl)
                )
                >= 0.05
            ]
            if need_to_tcodes:
                turnover_backfill_report = await backfill_cached_turnover_metadata(
                    need_to_tcodes,
                    http_client=client,
                    concurrency=4,
                    data_dir=data_dir,
                )
                for tc in need_to_tcodes:
                    reloaded = await asyncio.to_thread(load_cached_symbol_bars, tc, data_dir)
                    if len(reloaded) >= 65:
                        bars_by_tcode[tc] = reloaded
    finally:
        if close_client:
            await client.aclose()

    close_snaps = await asyncio.to_thread(_load_close_snapshots_breadth)
    breadth_ledger = await asyncio.to_thread(
        build_breadth_series_from_bars,
        index_bars_map,
        bars_by_tcode,
        close_snaps,
        max_days=days,
    )
    if persist and breadth_ledger.get("ok"):
        b_fp = _breadth_ledger_path(data_dir)
        async with get_async_file_lock(b_fp):
            existing_b = await asyncio.to_thread(load_saved_market_breadth, data_dir)
            existing_days = int((existing_b or {}).get("totalDays") or 0)
            if existing_days == 0 or int(breadth_ledger.get("totalDays") or 0) >= existing_days or days >= 500:
                b_save = {k: v for k, v in breadth_ledger.items() if k != "byDate"}
                await asyncio.to_thread(atomic_write_json, b_fp, b_save, indent=2)

    return sample_uni, bars_by_tcode, breadth_ledger, turnover_backfill_report
