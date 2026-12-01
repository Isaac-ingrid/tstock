"""backend/market_regime.py

O'Neil 双指标市场状态机（参考 tradermonty/claude-trading-skills 的
ibd-distribution-day-monitor 与 ftd-detector 契约）：
1. 25 日滚动放量下跌「派发日」监控（防守端·顶部提前预警）
   - 判定：当日收盘较前收下跌 >= 0.2% 且成交量严格高于前日
   - 失效：超过 25 个交易日自然过期，或后续任意收盘价较该派发日收盘上涨 >= 5% 自动失效
2. 熊市/回调后「放量跟进日 FTD」状态机（进攻端·右侧底部确认）
   - Day 1：阶段回撤 >= 5% 后首个收阳或收盘位于日内上半区（>= (H+L)/2）的反弹尝试日，冻结 rallyLow
   - Day 4~10：收盘涨 >= 1.5% 且成交量严格高于前日 -> FTD_CONFIRMED，冻结 ftdLow
   - 严格分离事件与健康度：收盘跌破 ftdLow 为 WARNING，盘中最低价严格跌破 rallyLow 立即 FAILED
3. 严守 No Silent Substitution 铁律：缺失或非法 low/high/close/vol 绝不用 close 替代，明确返回 UNAVAILABLE。
"""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Sequence


def _finite_pos(val: Any) -> Optional[float]:
    try:
        x = float(val)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(x) or x <= 0.0:
        return None
    return x


def _finite_nonneg(val: Any) -> Optional[float]:
    try:
        x = float(val)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(x) or x < 0.0:
        return None
    return x


def _normalize_bars(bars: Sequence[dict]) -> tuple[Optional[List[dict]], Optional[str]]:
    """严格清洗 OHLCV：禁止静默替换缺失的 low/high/close/vol。"""
    if not isinstance(bars, (list, tuple)) or len(bars) < 2:
        return None, "insufficient_bars"
    cleaned: List[dict] = []
    for raw in bars:
        if not isinstance(raw, dict):
            return None, "missing_ohlcv_field"
        c = _finite_pos(raw.get("close"))
        h = _finite_pos(raw.get("high"))
        lo = _finite_pos(raw.get("low"))
        v_raw = raw.get("vol") if raw.get("vol") is not None else raw.get("volume")
        v = _finite_nonneg(v_raw)
        if c is None or h is None or lo is None or v is None or v <= 0.0 or lo > h:
            return None, "missing_ohlcv_field"
        cleaned.append({
            "date": str(raw.get("date") or ""),
            "open": _finite_pos(raw.get("open")) or c,
            "close": c,
            "high": h,
            "low": lo,
            "vol": v,
        })
    return cleaned, None


def analyze_distribution_days(
    bars: Sequence[dict],
    symbol: str = "sh000001",
    name: str = "上证指数",
    *,
    window: int = 25,
    drop_threshold: float = 0.002,
    invalidation_rally: float = 0.05,
) -> Dict[str, Any]:
    """统计最近 25 个交易日有效派发日数量与簇集风险等级。"""
    cleaned, err = _normalize_bars(bars)
    if err or not cleaned or len(cleaned) < 6:
        return {
            "available": False,
            "symbol": symbol,
            "name": name,
            "riskLevel": "UNAVAILABLE",
            "riskLabel": "⚪ 派发日数据不足",
            "activeCount": None,
            "d5Count": None,
            "d15Count": None,
            "d25Count": None,
            "recentDays": [],
            "unavailableReason": err or "insufficient_bars",
            "note": "技术启发式监测信号，非校准胜率概率",
        }

    n = len(cleaned)
    start_idx = max(1, n - window)
    active_days: List[Dict[str, Any]] = []

    for i in range(start_idx, n):
        prev = cleaned[i - 1]
        cur = cleaned[i]
        chg_ratio = (cur["close"] - prev["close"]) / prev["close"]
        # 派发日：收盘较前日下跌 >= 0.2% 且成交量严格高于前日
        if chg_ratio <= -drop_threshold and cur["vol"] > prev["vol"]:
            # 检查 5% 反弹失效规则：之后任意收盘 >= 当日收盘 * 1.05 即失效
            invalidated = any(
                cleaned[j]["close"] >= cur["close"] * (1.0 + invalidation_rally)
                for j in range(i + 1, n)
            )
            if not invalidated:
                age = (n - 1) - i  # 0 = 最新一日
                vol_ratio = round(cur["vol"] / prev["vol"], 2) if prev["vol"] > 0 else 1.0
                active_days.append({
                    "date": cur["date"],
                    "chgPct": round(chg_ratio * 100.0, 2),
                    "volRatio": vol_ratio,
                    "ageSessions": age,
                    "close": round(cur["close"], 2),
                })

    d25 = len(active_days)
    d15 = sum(1 for d in active_days if d["ageSessions"] < 15)
    d5 = sum(1 for d in active_days if d["ageSessions"] < 5)

    if d25 >= 6 or (d25 >= 5 and d5 >= 3):
        risk_level, risk_label = "SEVERE", f"🔴 密集派发 ({d25}日/近5日{d5}次)"
    elif d25 == 5 or (d25 == 4 and d5 >= 2):
        risk_level, risk_label = "HIGH", f"🟠 派发偏高 ({d25}日)"
    elif d25 >= 3:
        risk_level, risk_label = "CAUTION", f"🟡 派发警戒 ({d25}日)"
    else:
        risk_level, risk_label = "NORMAL", f"🟢 派发正常 ({d25}日)"

    return {
        "available": True,
        "symbol": symbol,
        "name": name,
        "asOf": cleaned[-1]["date"],
        "riskLevel": risk_level,
        "riskLabel": risk_label,
        "activeCount": d25,
        "d5Count": d5,
        "d15Count": d15,
        "d25Count": d25,
        "recentDays": active_days[-6:],
        "note": "技术启发式监测信号，非校准胜率概率",
    }


def analyze_ftd_state(
    bars: Sequence[dict],
    symbol: str = "sh000001",
    name: str = "上证指数",
    *,
    correction_threshold: float = 0.05,
    ftd_min_day: int = 4,
    ftd_max_day: int = 10,
    ftd_gain_pct: float = 1.5,
) -> Dict[str, Any]:
    """
    O'Neil 放量跟进日 (FTD) 状态机：
    - 严守事件与健康度分离：收盘低于 ftdLow 为 WARNING，盘中最低价严格低于 rallyLow 为 FAILED。
    """
    cleaned, err = _normalize_bars(bars)
    if err or not cleaned or len(cleaned) < 22:
        return {
            "available": False,
            "symbol": symbol,
            "name": name,
            "state": "UNAVAILABLE",
            "stateLabel": "⚪ FTD数据不足",
            "health": "UNAVAILABLE",
            "rallyDay": 0,
            "rallyLow": None,
            "ftdDate": None,
            "ftdLow": None,
            "ftdGainPct": None,
            "unavailableReason": err or "insufficient_bars",
            "note": "技术启发式状态机，非校准胜率概率",
        }

    # 从近 60 个交易日重放状态机，确保回撤与反弹轨迹完整
    window_bars = cleaned[-65:] if len(cleaned) > 65 else cleaned
    n = len(window_bars)

    state = "UPTREND_INTACT"
    health = "HEALTHY"
    rally_day = 0
    rally_start_date: Optional[str] = None
    rally_low: Optional[float] = None
    ftd_date: Optional[str] = None
    ftd_low: Optional[float] = None
    ftd_gain: Optional[float] = None
    peak_high = window_bars[0]["high"]
    post_ftd_warning = False

    for i in range(1, n):
        cur = window_bars[i]
        prev = window_bars[i - 1]
        if cur["high"] > peak_high:
            peak_high = cur["high"]

        dd_from_peak = (peak_high - cur["low"]) / peak_high if peak_high > 0 else 0.0
        chg_pct = ((cur["close"] - prev["close"]) / prev["close"]) * 100.0
        day_range = cur["high"] - cur["low"]
        in_upper_half = (
            cur["close"] >= cur["low"] + 0.5 * day_range
            if day_range > 1e-9
            else cur["close"] >= prev["close"]
        )
        is_up_or_upper = cur["close"] > prev["close"] or in_upper_half

        if state == "UPTREND_INTACT":
            # 回撤达到 >= 5% 且跌破近 10 日低位区，进入回调搜寻状态
            recent10_lo = min(b["low"] for b in window_bars[max(0, i - 10):i])
            if dd_from_peak >= correction_threshold and cur["low"] <= recent10_lo * 1.002:
                state = "CORRECTION_SEARCHING"
                health = "CORRECTION"
                rally_day = 0
                rally_low = None
                ftd_date = None
                ftd_low = None
                ftd_gain = None
                post_ftd_warning = False
                # 若当日本身走出下影线探底回升（收盘站上半区），可即刻记为 Day 1
                if in_upper_half and cur["close"] >= prev["close"] * 0.995:
                    state = "RALLY_ATTEMPT"
                    health = "ATTEMPTING"
                    rally_day = 1
                    rally_start_date = cur["date"]
                    rally_low = min(cur["low"], prev["low"])
            continue

        if state in ("CORRECTION_SEARCHING", "FTD_FAILED"):
            if is_up_or_upper:
                state = "RALLY_ATTEMPT"
                health = "ATTEMPTING"
                rally_day = 1
                rally_start_date = cur["date"]
                rally_low = min(cur["low"], prev["low"])
                ftd_date = None
                ftd_low = None
                ftd_gain = None
                post_ftd_warning = False
            continue

        if state == "RALLY_ATTEMPT":
            # 盘中最低价严格跌破 rallyLow -> 反弹尝试立即失败（相等保留）
            if rally_low is not None and cur["low"] < rally_low:
                state = "CORRECTION_SEARCHING"
                health = "CORRECTION"
                rally_day = 0
                rally_start_date = None
                rally_low = None
                continue
            rally_day += 1
            if (
                ftd_min_day <= rally_day <= ftd_max_day
                and chg_pct >= ftd_gain_pct
                and cur["vol"] > prev["vol"]
            ):
                state = "FTD_CONFIRMED"
                health = "HEALTHY"
                ftd_date = cur["date"]
                ftd_low = cur["low"]
                ftd_gain = round(chg_pct, 2)
                post_ftd_warning = False
            elif rally_day > ftd_max_day:
                # 超过 10 日窗口未放量确认，如已收复前高回归上升，否则继续观察
                if cur["close"] >= peak_high * 0.985:
                    state = "UPTREND_INTACT"
                    health = "HEALTHY"
                    rally_day = 0
                    rally_low = None
            continue

        if state == "FTD_CONFIRMED":
            # 盘中最低价严格跌破 rallyLow -> FTD 正式失败
            if rally_low is not None and cur["low"] < rally_low:
                state = "FTD_FAILED"
                health = "FAILED_BELOW_RALLY_LOW"
                rally_day = 0
                continue
            # 仅收盘低于 ftdLow -> 健康度预警，但保留 FTD 事件
            if ftd_low is not None and cur["close"] < ftd_low:
                post_ftd_warning = True
                health = "WARNING_BELOW_FTD_LOW"
            elif post_ftd_warning and ftd_low is not None and cur["close"] >= ftd_low * 1.01:
                post_ftd_warning = False
                health = "HEALTHY"
            # 创新高后回归正常上升态
            if cur["close"] >= peak_high * 0.995:
                state = "UPTREND_INTACT"
                health = "HEALTHY"

    label_map = {
        "UPTREND_INTACT": "🟢 趋势完好（无深调）",
        "CORRECTION_SEARCHING": "🛡️ 回调寻底（尚无反弹日）",
        "RALLY_ATTEMPT": f"⏳ 反弹尝试 Day {rally_day}（等第{ftd_min_day}~{ftd_max_day}日放量跟进）",
        "FTD_CONFIRMED": (
            f"🟡 FTD 已触发但跌破确认低点警戒 ({ftd_date})"
            if health == "WARNING_BELOW_FTD_LOW"
            else f"🚀 放量跟进日 FTD 确认 ({ftd_date} +{ftd_gain}%)"
        ),
        "FTD_FAILED": "🔴 前期 FTD 跌破起涨低点失效",
    }

    return {
        "available": True,
        "symbol": symbol,
        "name": name,
        "asOf": window_bars[-1]["date"],
        "state": state,
        "stateLabel": label_map.get(state, state),
        "health": health,
        "rallyDay": rally_day,
        "rallyStartDate": rally_start_date,
        "rallyLow": round(rally_low, 2) if rally_low is not None else None,
        "ftdDate": ftd_date,
        "ftdLow": round(ftd_low, 2) if ftd_low is not None else None,
        "ftdGainPct": ftd_gain,
        "note": "技术启发式状态机，非校准胜率概率",
    }


def evaluate_dual_index_regime(
    primary_bars: Sequence[dict],
    secondary_bars: Optional[Sequence[dict]] = None,
    *,
    primary_symbol: str = "sh000001",
    primary_name: str = "上证指数",
    secondary_symbol: str = "sh000852",
    secondary_name: str = "中证1000",
) -> Dict[str, Any]:
    """综合双宽基指数的派发日与 FTD 状态，输出统一市场状态简报。"""
    p_dd = analyze_distribution_days(primary_bars, symbol=primary_symbol, name=primary_name)
    p_ftd = analyze_ftd_state(primary_bars, symbol=primary_symbol, name=primary_name)
    s_dd = (
        analyze_distribution_days(secondary_bars, symbol=secondary_symbol, name=secondary_name)
        if secondary_bars is not None
        else None
    )
    s_ftd = (
        analyze_ftd_state(secondary_bars, symbol=secondary_symbol, name=secondary_name)
        if secondary_bars is not None
        else None
    )

    risk_order = {"UNAVAILABLE": -1, "NORMAL": 0, "CAUTION": 1, "HIGH": 2, "SEVERE": 3}
    dd_levels = [x["riskLevel"] for x in (p_dd, s_dd) if x and x.get("available")]
    worst_dd = max(dd_levels, key=lambda k: risk_order.get(k, -1)) if dd_levels else "UNAVAILABLE"

    ftd_states = [x["state"] for x in (p_ftd, s_ftd) if x and x.get("available")]
    any_ftd_healthy = any(
        x and x.get("available") and x.get("state") == "FTD_CONFIRMED" and x.get("health") == "HEALTHY"
        for x in (p_ftd, s_ftd)
    )
    any_ftd_failed = any(x and x.get("state") == "FTD_FAILED" for x in (p_ftd, s_ftd))

    if worst_dd == "UNAVAILABLE":
        posture, posture_label, cap = "UNAVAILABLE", "⚪ 指数状态数据不足", None
    elif worst_dd == "SEVERE" or any_ftd_failed:
        posture, posture_label, cap = "CASH_PRIORITY", "🔴 派发密集/FTD失效 · 现金优先", 20
    elif worst_dd == "HIGH":
        posture, posture_label, cap = "DEFENSIVE", "🟠 派发偏高 · 收缩防御", 40
    elif any_ftd_healthy:
        posture, posture_label, cap = "FTD_OFFENSIVE", "🚀 放量跟进日确认 · 先锋出击", 65
    elif worst_dd == "CAUTION" or "CORRECTION_SEARCHING" in ftd_states:
        posture, posture_label, cap = "SELECTIVE", "🟡 派发警戒/回调观察 · 精选轻仓", 50
    else:
        posture, posture_label, cap = "NORMAL_OFFENSIVE", "🟢 派发温和 · 顺势执行", 80

    summary_parts = []
    if p_dd.get("available"):
        summary_parts.append(f"{primary_name}{p_dd['riskLabel']}")
    if s_dd and s_dd.get("available"):
        summary_parts.append(f"{secondary_name}{s_dd['riskLabel']}")
    if p_ftd.get("available") and p_ftd["state"] != "UPTREND_INTACT":
        summary_parts.append(f"{primary_name}{p_ftd['stateLabel']}")
    elif s_ftd and s_ftd.get("available") and s_ftd["state"] != "UPTREND_INTACT":
        summary_parts.append(f"{secondary_name}{s_ftd['stateLabel']}")

    return {
        "posture": posture,
        "postureLabel": posture_label,
        "suggestedCapPct": cap,
        "worstDistributionRisk": worst_dd,
        "primary": {"distributionDays": p_dd, "ftd": p_ftd},
        "secondary": {"distributionDays": s_dd, "ftd": s_ftd} if s_dd is not None else None,
        "summary": " ｜ ".join(summary_parts) if summary_parts else posture_label,
        "note": "O'Neil 派发日与 FTD 状态属技术启发式预警，不代表校准胜率概率",
    }
