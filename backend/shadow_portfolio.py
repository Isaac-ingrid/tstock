from __future__ import annotations

"""
L2 影子标准账户仿真、五态环境分层归因与四级可信度准入引擎 (backend/shadow_portfolio.py)

核心职责：
1. L2 影子标准账户 (Shadow Portfolio)：
   严格镜像前端 positionSizing.js 与 tradingLifecycle.js 的仓位与风控契约：
   - 初始本金 ¥100,000（可配），单笔以损定仓 1R = 1.5% 净值，单票上限 30%；
   - 严格尊重五态天时总仓门禁：RED/普跌退潮期 0% 空仓锁死（仅冰点修复抄底例外）、YELLOW 40%、GREEN 80%；
   - A 股 100 股整手取整、同板块限持 1 只防集中踩雷、同日多信号按「主线共振 > 高分 > 策略优先级」排队抢资金；
   - 基于每日真实前复权收盘价逐日盯市 (Mark-to-Market)，输出跨年度账户净值曲线、最大回撤、水下修复期、夏普/卡玛比与红灯闸门累计减亏 R。
2. 五态市场阶段 × 六大策略分层表现矩阵 (Regime Breakdown) 与超额 Alpha 剥离；
3. 「买入日环境 -> 持仓最差环境」状态转移矩阵 (Regime Transition Matrix)；
4. L0~L3 四级可信度与实盘仓位准入闸门 (Trust & Sizing Gate)：双轨交叉比对近 3 年历史回溯与近期实盘前向样本外表现。
"""

import math
import statistics
from . import execution_costs as costs
from .contract_versioning import IGNITION_TYPES, eligible, ignition_subtype
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .market_breadth import FIVE_STATE_META, FIVE_STATE_ORDER

STRATEGY_KEYS: Tuple[str, ...] = ("steady", "short", "tail", "board", "ignition", "bottom")
CORE_POSITIVE_STRATEGIES: Tuple[str, ...] = ("ignition", "steady")


def compress_equity_curve(raw_curve: Sequence[Dict[str, Any]], max_points: int = 260) -> List[Dict[str, Any]]:
    """按均匀步长压缩净值曲线至 <= max_points（保留首尾与最大回撤极值点）。"""
    items = list(raw_curve or [])
    if len(items) <= max_points:
        return items
    target_n = max(20, max_points - 10)
    step = len(items) / float(target_n)
    picked_idx = {0, len(items) - 1}
    min_dd_idx = min(range(len(items)), key=lambda i: float(items[i].get("drawdownPct") or 0.0))
    picked_idx.add(min_dd_idx)
    for k in range(target_n):
        picked_idx.add(min(len(items) - 1, int(round(k * step))))
    return [items[i] for i in sorted(picked_idx)]

# 统一因果 L0/L3 熔断参数（回测 simulate_shadow_portfolio 与实盘 compute_strategy_trust_gates 单一真源）
DEFAULT_CAUSAL_MIN_SAMPLES: int = 20
DEFAULT_CAUSAL_EWMA_SPAN: int = 25
DEFAULT_CAUSAL_CUM_FREEZE_R: float = 0.0
DEFAULT_CAUSAL_CUM_FREEZE_NET: float = 0.0
DEFAULT_CAUSAL_EWMA_FREEZE_R: float = -0.10
DEFAULT_CAUSAL_EWMA_FREEZE_NET: float = -0.30
DEFAULT_CAUSAL_EWMA_THROTTLE_R: float = 0.0


def compute_causal_ewma_stats(
    items: Sequence[Dict[str, Any]],
    *,
    span: int = DEFAULT_CAUSAL_EWMA_SPAN,
) -> Dict[str, Any]:
    """
    严格按时间升序计算策略已结清闭环交易的累计均值与平滑 EWMA（消除固定箱型滚动窗口单笔出队断崖）。
    """
    ordered = sorted(
        list(items or []),
        key=lambda x: (
            str(x.get("exitDate") or ""),
            str(x.get("entryDate") or x.get("signalDate") or ""),
            str(x.get("code") or ""),
            str(x.get("id") or ""),
        ),
    )
    cnt = len(ordered)
    if cnt == 0:
        return {
            "count": 0,
            "cumAvgR": 0.0,
            "cumMeanNetPct": 0.0,
            "ewmaR": 0.0,
            "ewmaNetPct": 0.0,
            "span": max(0, int(span or 0)),
        }
    eff_span = max(5, int(span)) if int(span or 0) > 0 else 0
    alpha = (2.0 / (eff_span + 1.0)) if eff_span > 0 else 0.0
    sum_r = 0.0
    sum_net = 0.0
    ewma_r = 0.0
    ewma_net = 0.0
    for idx, tr in enumerate(ordered):
        r_val = float(tr.get("rMultiple") or 0.0)
        n_val = float(tr.get("netReturnPct") or 0.0)
        sum_r += r_val
        sum_net += n_val
        if idx == 0:
            ewma_r = r_val
            ewma_net = n_val
        elif alpha > 0.0:
            ewma_r = alpha * r_val + (1.0 - alpha) * ewma_r
            ewma_net = alpha * n_val + (1.0 - alpha) * ewma_net
    return {
        "count": cnt,
        "cumAvgR": round(sum_r / cnt, 4),
        "cumMeanNetPct": round(sum_net / cnt, 4),
        "ewmaR": round(ewma_r, 4),
        "ewmaNetPct": round(ewma_net, 4),
        "span": eff_span,
    }


def evaluate_causal_strategy_health(
    *,
    count: int,
    cum_avg_r: float,
    cum_mean_net: float,
    ewma_r: float,
    ewma_net: float,
    is_daily_proxy: bool = False,
    min_samples: int = DEFAULT_CAUSAL_MIN_SAMPLES,
    ewma_span: int = DEFAULT_CAUSAL_EWMA_SPAN,
    cum_freeze_r: float = DEFAULT_CAUSAL_CUM_FREEZE_R,
    cum_freeze_net: float = DEFAULT_CAUSAL_CUM_FREEZE_NET,
    ewma_freeze_r: float = DEFAULT_CAUSAL_EWMA_FREEZE_R,
    ewma_freeze_net: float = DEFAULT_CAUSAL_EWMA_FREEZE_NET,
    ewma_throttle_r: float = DEFAULT_CAUSAL_EWMA_THROTTLE_R,
) -> Dict[str, Any]:
    """
    回测影子账户与实盘 Trust Gate 共享的统一因果健康度判定器（三档平滑降级：1.0R 正常 / 0.5R 降档 / 0.0R 熔断）。
    - 日线代理策略 (is_daily_proxy=True)：在满 min_samples 且累计与 EWMA 均为正前保持 0.0R 熔断；
    - 常规策略：满 min_samples 后累计负期望触发 cumulative 0R 熔断；EWMA 跌破 freeze 阈值触发 rolling 0R 熔断；
      EWMA 处于 (freeze, throttle] 灰色带时平滑降至 0.5R 减半试错，消除二值断崖抖动。
    """
    eff_min = max(1, int(min_samples))
    use_ewma = int(ewma_span or 0) > 0

    if is_daily_proxy:
        if count < eff_min or cum_avg_r <= 0.0 or cum_mean_net <= 0.0:
            return {"action": "FREEZE", "mode": "cumulative", "sizeMultiplier": 0.0}
        if use_ewma and (ewma_r <= 0.0 or ewma_net <= 0.0):
            return {"action": "FREEZE", "mode": "rolling", "sizeMultiplier": 0.0}
        return {"action": "ACTIVE", "mode": None, "sizeMultiplier": 1.0}

    if count < eff_min:
        return {"action": "WARMING_UP", "mode": "warmup", "sizeMultiplier": 1.0}

    if cum_avg_r <= cum_freeze_r or cum_mean_net <= cum_freeze_net:
        return {"action": "FREEZE", "mode": "cumulative", "sizeMultiplier": 0.0}

    if use_ewma:
        if ewma_r <= ewma_freeze_r or ewma_net <= ewma_freeze_net:
            return {"action": "FREEZE", "mode": "rolling", "sizeMultiplier": 0.0}
        if ewma_throttle_r > ewma_freeze_r and (ewma_r <= ewma_throttle_r or ewma_net <= 0.0):
            return {"action": "THROTTLE", "mode": "throttle", "sizeMultiplier": 0.5}

    return {"action": "ACTIVE", "mode": None, "sizeMultiplier": 1.0}

STRATEGY_PRIORITY: Dict[str, int] = {
    "ignition": 6,
    "short": 5,
    "bottom": 4,
    "tail": 4,
    "steady": 3,
    "board": 2,
}

TRUST_TIER_META: Dict[str, Dict[str, Any]] = {
    "L0_FREEZE": {
        "tier": "L0",
        "code": "L0_FREEZE",
        "badge": "🛑 L0 冻结观察 (0R)",
        "recR": 0.0,
        "tone": "risk",
    },
    "L1_HALF_R_TRIAL": {
        "tier": "L1",
        "code": "L1_HALF_R_TRIAL",
        "badge": "⚖️ L1 顺风试错 (0.5R)",
        "recR": 0.5,
        "tone": "warn",
    },
    "L2_VERIFIED_1R": {
        "tier": "L2",
        "code": "L2_VERIFIED_1R",
        "badge": "✅ L2 跨周期可信 (1.0R)",
        "recR": 1.0,
        "tone": "ok",
    },
    "L3_DECAY_DOWNGRADE": {
        "tier": "L3",
        "code": "L3_DECAY_DOWNGRADE",
        "badge": "⚠️ L3 边际衰减降级 (0.5R)",
        "recR": 0.5,
        "tone": "warn",
    },
}


def _agg_contract_metrics(items: Sequence[Dict[str, Any]], big_loss_thresh: float = -5.0) -> Dict[str, Any]:
    if not items:
        return {
            "count": 0,
            "winRate": None,
            "meanNetPct": None,
            "medianNetPct": None,
            "avgR": None,
            "totalR": 0.0,
            "profitFactor": None,
            "bigLossRate": None,
            "alphaVsMedianPct": None,
            "alphaVsCsi1000Pct": None,
        }
    nets = [float(x["netReturnPct"]) for x in items if x.get("netReturnPct") is not None]
    if not nets:
        return {
            "count": 0,
            "winRate": None,
            "meanNetPct": None,
            "medianNetPct": None,
            "avgR": None,
            "totalR": 0.0,
            "profitFactor": None,
            "bigLossRate": None,
            "alphaVsMedianPct": None,
            "alphaVsCsi1000Pct": None,
        }
    rs = [float(x.get("rMultiple") or 0.0) for x in items if x.get("netReturnPct") is not None]
    a_med = [float(x.get("alphaVsMedianPct") or 0.0) for x in items if x.get("alphaVsMedianPct") is not None]
    a_csi = [float(x.get("alphaVsCsi1000Pct") or 0.0) for x in items if x.get("alphaVsCsi1000Pct") is not None]

    wins = [v for v in nets if v > 0.0]
    losses = [v for v in nets if v <= 0.0]
    pos_sum = sum(wins)
    neg_sum = abs(sum(losses))
    pf = round(pos_sum / neg_sum, 2) if neg_sum > 1e-9 else (99.0 if pos_sum > 0 else 0.0)
    big_loss_cnt = sum(1 for v in nets if v <= big_loss_thresh)

    return {
        "count": len(nets),
        "winRate": round((len(wins) / len(nets)) * 100.0, 1),
        "meanNetPct": round(sum(nets) / len(nets), 2),
        "medianNetPct": round(statistics.median(nets), 2),
        "avgR": round(sum(rs) / len(rs), 2) if rs else 0.0,
        "totalR": round(sum(rs), 2),
        "profitFactor": pf,
        "bigLossRate": round((big_loss_cnt / len(nets)) * 100.0, 1),
        "alphaVsMedianPct": round(sum(a_med) / len(a_med), 2) if a_med else None,
        "alphaVsCsi1000Pct": round(sum(a_csi) / len(a_csi), 2) if a_csi else None,
    }


def _extract_closed_evals(records: Sequence[Dict[str, Any]], *, include_open=False) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for r in records or []:
        ce = r.get("contractEval")
        if not isinstance(ce, dict):
            continue
        if r.get("track") != "historical" and (r.get("strategyVersion") or r.get("action")) and not eligible(r):
            continue
        if r.get("legacyMissingMeta") or (r.get("executablePlan") is False and r.get("track") != "historical"):
            continue
        if ce.get("fillStatus") == "FILLED" and (include_open or (ce.get("closed") and ce.get("netReturnPct") is not None)):
            is_proxy = bool(
                r.get("isDailyProxy")
                or "日线" in str(r.get("fidelityNote") or "")
                or "日K代理" in str(r.get("subType") or "")
            )
            out.append({
                "id": r.get("id"),
                "ignitionSubtype": ignition_subtype(r),
                "code": str(r.get("code") or "").zfill(6),
                "name": r.get("name") or "",
                "strategy": r.get("strategy") or "short",
                "hybk": str(r.get("hybk") or ""),
                "score": float(r.get("score") or 0.0),
                "isMainTheme": bool(r.get("isMainTheme")),
                "isSectorMainTheme": bool(r.get("isSectorMainTheme")),
                "isDailyProxy": is_proxy,
                "signalDate": str(r.get("signalDate") or "")[:10],
                **ce,
                "decisionState": ce.get("decisionState") or r.get("decisionState") or ce.get("signalMarketState") or ce.get("entryState"),
                "eodState": ce.get("eodState") or ce.get("entryState"),
            })
    return out


def build_five_state_breakdown(
    records: Sequence[Dict[str, Any]],
    breadth_ledger: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """按五态市场阶段拆分全部策略与各子策略的真实契约收益、胜率、超额 Alpha 与风控闸门减亏贡献。"""
    closed_all = _extract_closed_evals(records)
    state_days_map = (breadth_ledger or {}).get("stateCounts") or {}
    total_cal_days = int((breadth_ledger or {}).get("totalDays") or 0)

    states_out: List[Dict[str, Any]] = []
    by_strategy_state: Dict[str, Dict[str, Any]] = {sk: {} for sk in STRATEGY_KEYS}

    for st_key in FIVE_STATE_ORDER:
        meta = FIVE_STATE_META[st_key]
        def _norm_state(x: Dict[str, Any]) -> str:
            es = x.get("decisionState")
            if es in FIVE_STATE_ORDER:
                return es
            ss = x.get("signalMarketState")
            if ss in FIVE_STATE_ORDER:
                return ss
            return "STRUCTURAL_ROTATION"

        st_items = [x for x in closed_all if _norm_state(x) == st_key]
        exec_items = [x for x in st_items if not x.get("gateBlocked")]
        blocked_items = [x for x in st_items if x.get("gateBlocked")]

        exec_stats = _agg_contract_metrics(exec_items)
        blocked_stats = _agg_contract_metrics(blocked_items)
        # 红灯闸门减亏 R：若被拦截信号实际平均亏损，取其负向总 R 的相反数代表「成功少亏了多少 R」
        blocked_total_r = float(blocked_stats.get("totalR") or 0.0)
        gate_saved_r = round(-blocked_total_r, 2) if blocked_items else 0.0

        per_strat: Dict[str, Any] = {}
        for sk in STRATEGY_KEYS:
            sk_exec = [x for x in exec_items if x["strategy"] == sk]
            sk_blk = [x for x in blocked_items if x["strategy"] == sk]
            sk_st = _agg_contract_metrics(sk_exec)
            sk_st["blockedCount"] = len(sk_blk)
            sk_st["gateSavedR"] = round(-sum(float(b.get("rMultiple") or 0.0) for b in sk_blk), 2) if sk_blk else 0.0
            per_strat[sk] = sk_st
            by_strategy_state[sk][st_key] = sk_st

        cal_days = int(state_days_map.get(st_key) or 0)
        states_out.append({
            **meta,
            "calendarDays": cal_days,
            "calendarSharePct": round((cal_days / total_cal_days) * 100.0, 1) if total_cal_days > 0 else 0.0,
            "execStats": exec_stats,
            "blockedCount": len(blocked_items),
            "blockedMeanNetPct": blocked_stats["meanNetPct"],
            "gateSavedR": gate_saved_r,
            "byStrategy": per_strat,
        })

    total_saved_r = round(sum(s["gateSavedR"] for s in states_out), 2)
    total_blocked = sum(s["blockedCount"] for s in states_out)
    return {
        "totalClosedSignals": len(closed_all),
        "totalExecutedSignals": sum(s["execStats"]["count"] for s in states_out),
        "totalGateBlockedSignals": total_blocked,
        "totalGateSavedR": total_saved_r,
        "states": states_out,
        "byStrategyState": by_strategy_state,
    }


def build_regime_transition_matrix(records: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """
    构建「买入日市场阶段 -> 持仓期最差市场阶段」转移矩阵，
    精准定位『普涨高潮尾声买进 -> 次日切入退潮大面』等高危亏损路径。
    """
    closed_exec = [x for x in _extract_closed_evals(records) if not x.get("gateBlocked")]
    cells: Dict[Tuple[str, str], List[Dict[str, Any]]] = {}
    for item in closed_exec:
        es = str(item.get("decisionState") or "STRUCTURAL_ROTATION")
        ws = str(item.get("worstHoldState") or es)
        if es not in FIVE_STATE_META:
            es = "STRUCTURAL_ROTATION"
        if ws not in FIVE_STATE_META:
            ws = es
        cells.setdefault((es, ws), []).append(item)

    rows: List[Dict[str, Any]] = []
    danger_paths: List[Dict[str, Any]] = []
    golden_paths: List[Dict[str, Any]] = []

    for (es, ws), bucket in sorted(cells.items(), key=lambda kv: -len(kv[1])):
        stats = _agg_contract_metrics(bucket)
        row = {
            "entryState": es,
            "entryLabel": FIVE_STATE_META[es]["shortLabel"],
            "worstHoldState": ws,
            "worstHoldLabel": FIVE_STATE_META[ws]["shortLabel"],
            "transitionLabel": f"{FIVE_STATE_META[es]['shortLabel']} → {FIVE_STATE_META[ws]['shortLabel']}",
            **stats,
        }
        rows.append(row)
        if stats["count"] >= 5 and (stats["avgR"] or 0.0) <= -0.15:
            danger_paths.append(row)
        elif stats["count"] >= 5 and (stats["avgR"] or 0.0) >= 0.20:
            golden_paths.append(row)

    danger_paths.sort(key=lambda r: float(r.get("avgR") or 0.0))
    golden_paths.sort(key=lambda r: -float(r.get("avgR") or 0.0))

    return {
        "totalEvaluated": len(closed_exec),
        "transitions": rows[:16],
        "dangerPaths": danger_paths[:4],
        "goldenPaths": golden_paths[:4],
    }


def simulate_shadow_portfolio(
    records: Sequence[Dict[str, Any]],
    breadth_ledger: Optional[Dict[str, Any]],
    *,
    bars_by_code: Optional[Dict[str, List[dict]]] = None,
    prior_records: Optional[Sequence[Dict[str, Any]]] = None,
    initial_capital: float = 100000.0,
    risk_per_trade_pct: float = 1.5,
    single_max_pct: float = 30.0,
    max_positions: int = 4,
    include_strategies: Sequence[str] = ("ignition", "tail", "short", "bottom", "steady"),
    freeze_l0_daily_proxy: bool = True,
    min_l0_freeze_samples: int = DEFAULT_CAUSAL_MIN_SAMPLES,
    rolling_l0_window: int = DEFAULT_CAUSAL_EWMA_SPAN,
    rolling_l0_min_avg_r: float = DEFAULT_CAUSAL_EWMA_FREEZE_R,
    rolling_l0_min_net_pct: float = DEFAULT_CAUSAL_EWMA_FREEZE_NET,
    return_full_curve: bool = False,
    warmup_mode: str = "strict_l0",
    real_lots: bool = True,
    production_gates: bool = True,
    use_atr: bool = True,
    audit: bool = False,
    daily_strategy_max_r: float = 1.5,
    daily_total_max_r: float = 2.0,
    subtype_gates: bool = True,
    legacy_live_records=None,
    candidate_subtype=None,
) -> Dict[str, Any]:
    """
    L2 影子标准账户逐日仿真：
    在真实本金、天时总仓上限、1R 以损定仓、100股整手、板块互斥、T+1 锁仓与「全历史累计 + 平滑 EWMA」统一因果 L0/L3 熔断约束下，回放策略净值与最大回撤。
    """
    days_list = (breadth_ledger or {}).get("days") or []
    by_date = (breadth_ledger or {}).get("byDate") or {d["date"]: d for d in days_list if d.get("date")}

    if any(math.isnan(v) or v < 0 for v in (daily_strategy_max_r, daily_total_max_r)):
        raise ValueError("invalid daily risk budget")
    allowed_strats = set(include_strategies)
    if warmup_mode not in ("strict_l0", "legacy_paper_1r"):
        raise ValueError("invalid warmup_mode")
    filled = [x for x in _extract_closed_evals(records, include_open=True) if x["strategy"] in allowed_strats]

    if not days_list and filled:
        all_ds = sorted({x["entryDate"] for x in filled if x.get("entryDate")} | {x["exitDate"] for x in filled if x.get("exitDate")})
        days_list = [
            {
                "date": ds,
                "marketState": "STRUCTURAL_ROTATION",
                "allowedCapPct": 80,
                "riskValve": "GREEN",
                "csi1000ChgPct": 0.0,
                "medianChgPct": 0.0,
            }
            for ds in all_ds
        ]
        by_date = {d["date"]: d for d in days_list}

    if not days_list:
        return {
            "ok": False,
            "initialCapital": initial_capital,
            "finalEquity": initial_capital,
            "totalReturnPct": 0.0,
            "totalTrades": 0,
            "curve": [],
        }

    cal_first = days_list[0]["date"]
    cal_last = days_list[-1]["date"]

    # 构建每只股票 date -> close 快速查找表用于每日盯市估值
    close_lookup: Dict[str, Dict[str, float]] = {}
    if bars_by_code:
        for c6, blist in bars_by_code.items():
            key6 = str(c6).zfill(6)
            close_lookup[key6] = {b["date"]: float(b["close"]) for b in (blist or []) if b.get("date") and b.get("close")}

    # 按入场日分组可执行信号，统计红灯闸门拦截信号，并按平仓日索引纸面信号供因果 L0 追踪
    entries_by_date: Dict[str, List[Dict[str, Any]]] = {}
    gate_blocked_list: List[Dict[str, Any]] = []
    paper_exits_by_date: Dict[str, List[Dict[str, Any]]] = {}
    for tr in filled:
        ed = tr.get("entryDate")
        if not ed or ed < cal_first or ed > cal_last:
            continue
        if not tr.get("closed") or not tr.get("exitDate") or tr["exitDate"] > cal_last or tr.get("netReturnPct") is None:
            tr.update(exitDate=None, exitPrice=None, finalFillPrice=None, closed=False,
                      rMultiple=None, netReturnPct=None, exitReason="OPEN")
        if tr.get("tp1Date") and tr["tp1Date"] > cal_last:
            tr.update(tp1Date=None, tp1NetPct=None, tp1FillPrice=None)
        if tr.get("gateBlocked"):
            gate_blocked_list.append(tr)
            continue
        if not candidate_subtype or tr.get("ignitionSubtype") == candidate_subtype:
            entries_by_date.setdefault(ed, []).append(tr)
        if tr["closed"]:
            paper_exits_by_date.setdefault(tr["exitDate"], []).append(tr)

    for ed, bucket in entries_by_date.items():
        bucket.sort(
            key=lambda x: (
                1 if x.get("isMainTheme") else 0,
                STRATEGY_PRIORITY.get(x["strategy"], 1),
                float(x.get("score") or 0.0),
            ),
            reverse=True,
        )

    for ex_d, ex_bucket in paper_exits_by_date.items():
        ex_bucket.sort(
            key=lambda x: (
                str(x.get("entryDate") or ""),
                str(x.get("code") or ""),
                str(x.get("id") or ""),
            )
        )

    rolling_win = max(5, int(rolling_l0_window)) if int(rolling_l0_window or 0) > 0 else 0
    ewma_alpha = (2.0 / (rolling_win + 1.0)) if rolling_win > 0 else 0.0
    causal_paper_cnt: Dict[str, int] = {sk: 0 for sk in STRATEGY_KEYS}
    causal_paper_sum_r: Dict[str, float] = {sk: 0.0 for sk in STRATEGY_KEYS}
    causal_paper_sum_net: Dict[str, float] = {sk: 0.0 for sk in STRATEGY_KEYS}
    causal_ewma_r: Dict[str, float] = {sk: 0.0 for sk in STRATEGY_KEYS}
    causal_ewma_net: Dict[str, float] = {sk: 0.0 for sk in STRATEGY_KEYS}
    prior_seeded_cnt = 0
    paper = {sk: [] for sk in STRATEGY_KEYS}
    seeds = {sk: [] for sk in STRATEGY_KEYS}

    def _observe(p_tr):
        psk = p_tr["strategy"]
        p_r = float(p_tr.get("rMultiple") or 0.0)
        p_net = float(p_tr.get("netReturnPct") or 0.0)
        prev_c = causal_paper_cnt.get(psk, 0)
        if prev_c == 0:
            causal_ewma_r[psk] = p_r
            causal_ewma_net[psk] = p_net
        elif ewma_alpha > 0.0:
            causal_ewma_r[psk] = ewma_alpha * p_r + (1.0 - ewma_alpha) * causal_ewma_r[psk]
            causal_ewma_net[psk] = ewma_alpha * p_net + (1.0 - ewma_alpha) * causal_ewma_net[psk]
        causal_paper_cnt[psk] = prev_c + 1
        causal_paper_sum_r[psk] = causal_paper_sum_r.get(psk, 0.0) + p_r
        causal_paper_sum_net[psk] = causal_paper_sum_net.get(psk, 0.0) + p_net

    if prior_records:
        prior_closed = [
            p
            for p in _extract_closed_evals(prior_records)
            if not p.get("gateBlocked")
            and p["strategy"] in STRATEGY_KEYS
            and str(p.get("exitDate") or p.get("entryDate") or p.get("signalDate") or "") < cal_first
        ]
        prior_closed.sort(
            key=lambda x: (
                str(x.get("exitDate") or ""),
                str(x.get("entryDate") or x.get("signalDate") or ""),
                str(x.get("code") or ""),
                str(x.get("id") or ""),
            )
        )
        for p_tr in prior_closed:
            psk = p_tr["strategy"]
            _observe(p_tr)
            seeds[psk].append({"strategy": psk, "ignitionSubtype": p_tr["ignitionSubtype"], "contractEval": p_tr})
            prior_seeded_cnt += 1
    l0_frozen_list: List[Dict[str, Any]] = []
    l0_rolling_frozen_cnt = 0
    l3_throttled_cnt = 0
    frozen_strat_set: set[str] = set()
    frozen_by_strat: Dict[str, Dict[str, float]] = {}

    def _evaluate_causal_l0_gate(cand_item: Dict[str, Any]) -> Dict[str, Any]:
        if not freeze_l0_daily_proxy:
            return {"action": "ACTIVE", "mode": None, "sizeMultiplier": 1.0}
        sk = cand_item["strategy"]
        cnt = causal_paper_cnt.get(sk, 0)
        if warmup_mode == "strict_l0" and cnt < min_l0_freeze_samples:
            return dict(action="FREEZE", mode="warmup", sizeMultiplier=0.0)
        if production_gates and warmup_mode == "strict_l0":
            history = seeds[sk] or paper[sk]
            live = paper[sk]
            known_day = by_date.get(cand_item.get("signalDate")) if cand_item.get("signalDate", "") < ds else None
            regime = {**(known_day or prev_day_obj or {}), "marketState": cand_item.get("decisionState")}
            key = (sk, regime["marketState"], regime.get("date"))
            if key not in gate_cache:
                gate_cache[key] = compute_strategy_trust_gates(
                    history, live, regime, ewma_span=rolling_win, min_samples=min_l0_freeze_samples,
                    strategies=(sk,), legacy_live_records=known_legacy, split_subtypes=subtype_gates)[sk]
            gate = gate_cache[key]
            child = gate.get("subTypeGates", {}).get(cand_item["ignitionSubtype"])
            mult = min(gate["recR"], gate["todayRecR"])
            if child and min(child["recR"], child["todayRecR"]) < mult:
                gate = child
                mult = min(child["recR"], child["todayRecR"])
            return dict(action="FREEZE" if not mult else "THROTTLE" if mult < 1 else "ACTIVE",
                        mode=gate["code"], sizeMultiplier=mult)
        avg_r_so_far = (causal_paper_sum_r.get(sk, 0.0) / cnt) if cnt > 0 else 0.0
        mean_net_so_far = (causal_paper_sum_net.get(sk, 0.0) / cnt) if cnt > 0 else 0.0
        return evaluate_causal_strategy_health(
            count=cnt,
            cum_avg_r=avg_r_so_far,
            cum_mean_net=mean_net_so_far,
            ewma_r=causal_ewma_r.get(sk, 0.0),
            ewma_net=causal_ewma_net.get(sk, 0.0),
            is_daily_proxy=bool(cand_item.get("isDailyProxy")),
            min_samples=min_l0_freeze_samples,
            ewma_span=rolling_win,
            cum_freeze_r=DEFAULT_CAUSAL_CUM_FREEZE_R,
            cum_freeze_net=DEFAULT_CAUSAL_CUM_FREEZE_NET,
            ewma_freeze_r=rolling_l0_min_avg_r,
            ewma_freeze_net=rolling_l0_min_net_pct,
            ewma_throttle_r=DEFAULT_CAUSAL_EWMA_THROTTLE_R,
        )

    cash = float(initial_capital)
    open_positions: List[Dict[str, Any]] = []
    executed_trades: List[Dict[str, Any]] = []
    skipped_cash_or_cap = 0
    slot_conflicts = funding_conflicts = 0
    skipped_sector_dup = 0

    peak_equity = float(initial_capital)
    max_dd_pct = 0.0
    cur_underwater = 0
    max_underwater = 0

    csi_norm = 1.0
    med_norm = 1.0
    daily_rets: List[float] = []
    prev_equity = float(initial_capital)
    raw_curve: List[Dict[str, Any]] = []
    prev_day_obj: Optional[Dict[str, Any]] = None

    for day_obj in days_list:
        ds = day_obj["date"]
        gate_cache = {}
        orders, decisions = [], []
        used_total, used = 0., {}
        known_legacy = [r for r in legacy_live_records or () if r.get("legacyMissingMeta")
                        and (r.get("contractEval") or {}).get("exitDate")
                        and r["contractEval"]["exitDate"] < ds] if ds in entries_by_date else []

        # 1. 先处理早盘兑现平仓的隔夜尾盘单 (释放现金供当日后续使用)
        still_open: List[Dict[str, Any]] = []
        late_exits_today: List[Dict[str, Any]] = []
        for pos in open_positions:
            if pos["exitDate"] and pos["exitDate"] <= ds:
                if real_lots and pos["exitDate"] < ds:
                    cash = costs.cents(cash + costs.settle(pos, ds, orders))
                    executed_trades.append(pos)
                elif not real_lots and (pos["strategy"] == "tail" or pos["exitDate"] < ds):
                    cash += pos["finalProceeds"]
                    executed_trades.append(pos)
                else:
                    late_exits_today.append(pos)
            else:
                still_open.append(pos)
        open_positions = still_open

        # 严格因果：盘前/早盘开仓估值仅使用前一日已知收盘价 lastClosePx；已触发 TP1 半仓锁盈后按剩余权重盯市
        def _pos_prev_mtm(p: Dict[str, Any], *, exposure_only: bool = False) -> float:
            px_prev = float(p.get("lastClosePx") or 0.0)
            if real_lots:
                return p["remainingShares"] * px_prev
            tp1_d = p.get("tp1Date")
            after_tp1 = bool(tp1_d and ds > tp1_d)
            rem_w = max(0.0, 1.0 - float(p.get("tp1Weight") or 0.5)) if after_tp1 else 1.0
            live_val = (p["shares"] * rem_w * px_prev) if px_prev > 0 else (p["investedAmt"] * rem_w)
            if exposure_only or not after_tp1:
                return live_val
            tp1_w = 1.0 - rem_w
            tp1_net = float(p.get("tp1NetPct") or 0.0)
            locked_val = p["investedAmt"] * tp1_w * (1.0 + tp1_net / 100.0)
            return locked_val + live_val

        # 收盘后盯市：更新并沿用最近有效收盘价（停牌日不再回跳至初始成本；TP1 后仅对剩余半仓盯市）
        def _pos_eod_mtm(p: Dict[str, Any], d_str: str) -> float:
            px_d = (close_lookup.get(p["code"]) or {}).get(d_str)
            if px_d and px_d > 0:
                p["lastClosePx"] = px_d
            px_eff = float(p.get("lastClosePx") or 0.0)
            if real_lots:
                return p["remainingShares"] * px_eff
            tp1_d = p.get("tp1Date")
            after_tp1 = bool(tp1_d and d_str >= tp1_d)
            rem_w = max(0.0, 1.0 - float(p.get("tp1Weight") or 0.5)) if after_tp1 else 1.0
            live_val = (p["shares"] * rem_w * px_eff) if px_eff > 0 else (p["investedAmt"] * rem_w)
            if not after_tp1:
                return live_val
            tp1_w = 1.0 - rem_w
            tp1_net = float(p.get("tp1NetPct") or 0.0)
            locked_val = p["investedAmt"] * tp1_w * (1.0 + tp1_net / 100.0)
            return locked_val + live_val

        cur_open_val = sum(_pos_prev_mtm(p) for p in open_positions) + sum(_pos_prev_mtm(p) for p in late_exits_today)
        est_equity = max(1.0, cash + cur_open_val)

        # 2. 按因果已知天时总仓上限、统一因果 L0/L3 熔断降档（累计 + 平滑 EWMA）与 1R 以损定仓尝试开新仓
        cands = entries_by_date.get(ds) or []
        for cand in cands:
            l0_gate = _evaluate_causal_l0_gate(cand)
            decisions.append(dict(code=cand["code"], strategy=cand["strategy"], **l0_gate))
            if l0_gate["action"] == "FREEZE":
                frz_mode = l0_gate["mode"]
                l0_frozen_list.append(cand)
                if frz_mode == "rolling":
                    l0_rolling_frozen_cnt += 1
                c_sk = cand["strategy"]
                frozen_strat_set.add(c_sk)
                st_b = frozen_by_strat.setdefault(c_sk, {"count": 0.0, "rollingCount": 0.0, "savedR": 0.0})
                st_b["count"] += 1.0
                if frz_mode == "rolling":
                    st_b["rollingCount"] += 1.0
                st_b["savedR"] += -float(cand.get("rMultiple") or 0.0)
                continue
            size_mult = float(l0_gate.get("sizeMultiplier") or 1.0)
            if l0_gate["action"] == "THROTTLE":
                l3_throttled_cnt += 1
            # 严格因果：当日收盘才平仓的 late_exits_today 在早盘开新仓时仍占用持仓槽位、同股/同板块与仓位上限
            active_morning = open_positions + late_exits_today
            if len(active_morning) >= max_positions:
                slot_conflicts += 1
                skipped_cash_or_cap += 1
                continue
            if any(p["code"] == cand["code"] for p in active_morning):
                continue
            sec = cand.get("hybk") or ""
            if sec and sec not in ("其他", "综合", "其他板块") and any(p.get("hybk") == sec for p in active_morning):
                skipped_sector_dup += 1
                continue

            # 因果天时门禁：T+1 入场信号仅读取信号日/前一日已知收盘天时 (prev_day_obj)，严禁窥视 ds 收盘宽度
            sig_d = str(cand.get("signalDate") or "")[:10]
            if sig_d and sig_d < ds:
                causal_day = by_date.get(sig_d) or prev_day_obj or {}
            elif cand["strategy"] in ("tail", "board"):
                causal_day = prev_day_obj or {}
            else:
                causal_day = prev_day_obj if prev_day_obj is not None else day_obj

            allowed_cap_pct = float(
                causal_day.get("allowedCapPct") if causal_day.get("allowedCapPct") is not None else 80.0
            )
            if causal_day.get("riskValve") == "RED":
                allowed_cap_pct = 0.0

            eff_cap_pct = (
                30.0
                if (cand["strategy"] == "bottom" and causal_day.get("marketState") == "WASHOUT_BOUNCE" and allowed_cap_pct <= 0)
                else allowed_cap_pct
            )
            if eff_cap_pct <= 0.0:
                skipped_cash_or_cap += 1
                continue

            cur_invested_val = sum(_pos_prev_mtm(p, exposure_only=True) for p in active_morning)
            cap_rem = max(0.0, est_equity * (eff_cap_pct / 100.0) - cur_invested_val)
            single_cap = est_equity * (single_max_pct / 100.0)
            entry_px = float(cand["entryPrice"] or 0.0)
            if entry_px <= 0 or cap_rem < entry_px * 100 or cash < entry_px * 100 * (1 if real_lots else 1.002):
                funding_conflicts += 1
                skipped_cash_or_cap += 1
                continue

            base_one_r_amt = est_equity * (risk_per_trade_pct / 100.0)
            base_one_r_amt = costs.cents(base_one_r_amt) if real_lots else base_one_r_amt
            sk = cand["strategy"]
            remaining = max(0., min(daily_total_max_r - used_total, daily_strategy_max_r - used.get(sk, 0.)))
            one_r_amt = base_one_r_amt * min(remaining, size_mult)
            eff_risk_pct = max(float(cand.get("riskPct") or 3.0), 2.0 if cand["strategy"] == "tail" else 3.0)
            if use_atr:
                eff_risk_pct = costs.risk_distance(cand, (bars_by_code or {}).get(cand["code"], []))
            risk_per_share = max(0.01, entry_px * (eff_risk_pct / 100.0))
            one_r_shares = math.floor((one_r_amt / risk_per_share) / 100.0) * 100
            if cand.get("fillCapShares") is not None:
                one_r_shares = min(one_r_shares, cand["fillCapShares"])
            max_afford_shares = math.floor((min(single_cap, cap_rem, cash * 0.998) / entry_px) / 100.0) * 100
            shares = int(max(0, min(one_r_shares, max_afford_shares)))
            slip = cand.get("slippageSide", 0.0)
            if real_lots:
                shares = costs.affordable(min(one_r_shares, math.floor(min(single_cap, cap_rem) / entry_px / 100) * 100),
                                          entry_px, cash, slip)
            if remaining < size_mult and one_r_shares < math.floor(base_one_r_amt * size_mult / risk_per_share / 100) * 100:
                decisions[-1]["budgetLimited"] = True
            if shares < 100:
                if one_r_shares >= 100:
                    funding_conflicts += 1
                skipped_cash_or_cap += 1
                continue

            actual_r = shares * risk_per_share / base_one_r_amt
            used_total += actual_r
            used[sk] = used.get(sk, 0.) + actual_r
            decisions[-1]["usedR"] = actual_r
            invested_amt = round(shares * entry_px, 2)
            net_ret_ratio = float(cand.get("netReturnPct") or 0) / 100.0
            net_pnl = round(invested_amt * net_ret_ratio, 2)
            final_proceeds = round(invested_amt + net_pnl, 2)
            debit = invested_amt
            if real_lots:
                leg = costs.order("BUY", entry_px, shares, slip)
                debit = -leg["cashDelta"]
                orders.append(dict(code=cand["code"], signalId=cand["id"], strategy=sk, usedR=actual_r, **leg))
            cash = costs.cents(cash - debit)

            pos_record = {
                "signalId": cand["id"], "signalDate": cand.get("signalDate"), "usedR": actual_r,
                "code": cand["code"],
                "name": cand["name"],
                "strategy": cand["strategy"],
                "hybk": sec,
                "entryDate": ds,
                "exitDate": cand["exitDate"],
                "entryPrice": entry_px,
                "lastClosePx": entry_px,
                "exitPrice": cand.get("exitPrice"),
                "exitReason": cand.get("exitReason"),
                "decisionState": cand.get("decisionState"), "eodState": cand.get("eodState"),
                "remainingShares": shares, "slip": slip, "oneR": max(base_one_r_amt, 1),
                "debit": debit, "tp1FillPrice": cand.get("tp1FillPrice") or cand.get("tp1Price") or cand.get("exitPrice") or entry_px,
                "finalFillPrice": cand.get("finalFillPrice") or cand.get("exitPrice") or cand.get("lastClosePx") or entry_px,
                "shares": shares,
                "investedAmt": invested_amt,
                "netPnl": net_pnl,
                "finalProceeds": final_proceeds,
                "netReturnPct": cand["netReturnPct"],
                "accountR": round(net_pnl / max(1.0, base_one_r_amt), 2),
                "sizeMultiplier": size_mult,
                "entryState": cand.get("entryState"),
                "worstHoldState": cand.get("worstHoldState"),
                "tp1Date": cand.get("tp1Date"),
                "tp1Weight": cand.get("tp1Weight"),
                "tp1NetPct": cand.get("tp1NetPct"),
            }
            if cand["exitDate"] and cand["exitDate"] == ds:
                late_exits_today.append(pos_record)
            else:
                open_positions.append(pos_record)

        # 3. 收盘结算今日尾盘/收盘平仓单（资金次日可用）
        if real_lots:
            for pos in open_positions + late_exits_today:
                cash = costs.cents(cash + costs.settle(pos, ds, orders))
        for pos in late_exits_today:
            if not real_lots:
                cash += pos["finalProceeds"]
            executed_trades.append(pos)

        # 4. 收盘后将今日已结清纸面信号纳入因果历史池与平滑 EWMA（仅供次日及之后判断 L0/L3 准入，严防前视偏差）
        for p_tr in paper_exits_by_date.get(ds) or []:
            psk = p_tr["strategy"]
            paper[psk].append({"strategy": psk, "ignitionSubtype": p_tr["ignitionSubtype"], "contractEval": p_tr})
            _observe(p_tr)

        # 5. 收盘总净值、回撤与基准同步推进
        eod_pos_val = sum(_pos_eod_mtm(p, ds) for p in open_positions)
        prev_day_obj = day_obj
        eod_equity = round(cash + eod_pos_val, 2)
        pos_rate_pct = round((eod_pos_val / max(1.0, eod_equity)) * 100.0, 1)

        d_ret = (eod_equity / prev_equity) - 1.0 if prev_equity > 0 else 0.0
        daily_rets.append(d_ret)
        prev_equity = eod_equity

        if eod_equity >= peak_equity:
            peak_equity = eod_equity
            dd_pct = 0.0
            cur_underwater = 0
        else:
            dd_pct = round(((eod_equity - peak_equity) / peak_equity) * 100.0, 2)
            max_dd_pct = min(max_dd_pct, dd_pct)
            cur_underwater += 1
            max_underwater = max(max_underwater, cur_underwater)

        csi_norm *= 1.0 + float(day_obj.get("csi1000ChgPct") or 0.0) / 100.0
        med_norm *= 1.0 + float(day_obj.get("medianChgPct") or 0.0) / 100.0

        raw_curve.append({
            "date": ds,
            "equity": eod_equity,
            "cash": round(cash, 2),
            **({"positions": costs.visible_positions(open_positions), "orders": orders, "decisions": decisions,
                "paperCount": causal_paper_cnt.copy(), "ewmaR": causal_ewma_r.copy(),
                "ewmaNet": causal_ewma_net.copy()} if audit else {}),
            "equityNorm": round(eod_equity / initial_capital, 4),
            "csi1000Norm": round(csi_norm, 4),
            "allAMedianNorm": round(med_norm, 4),
            "drawdownPct": dd_pct,
            "posRatePct": pos_rate_pct,
            "marketState": day_obj.get("marketState", "STRUCTURAL_ROTATION"),
        })

    final_equity = raw_curve[-1]["equity"] if raw_curve else initial_capital
    total_ret_pct = round(((final_equity - initial_capital) / initial_capital) * 100.0, 2)
    n_days = max(1, len(raw_curve))
    years = n_days / 242.0
    cagr_pct = round((((final_equity / initial_capital) ** (1.0 / max(0.25, years))) - 1.0) * 100.0, 2) if final_equity > 0 else -100.0

    # 年化夏普与卡玛比率
    mean_d = sum(daily_rets) / len(daily_rets) if daily_rets else 0.0
    std_d = math.sqrt(sum((x - mean_d) ** 2 for x in daily_rets) / max(1, len(daily_rets) - 1)) if len(daily_rets) > 2 else 0.0
    rf_daily = 0.018 / 242.0
    sharpe = round(((mean_d - rf_daily) / std_d) * math.sqrt(242.0), 2) if std_d > 1e-9 else 0.0
    calmar = round(cagr_pct / abs(max_dd_pct), 2) if abs(max_dd_pct) > 0.05 else (round(cagr_pct, 2) if cagr_pct > 0 else 0.0)

    wins = [t for t in executed_trades if t["netPnl"] > 0]
    losses = [t for t in executed_trades if t["netPnl"] <= 0]
    pos_pnl = sum(t["netPnl"] for t in wins)
    neg_pnl = abs(sum(t["netPnl"] for t in losses))
    pf = round(pos_pnl / neg_pnl, 2) if neg_pnl > 1e-6 else (99.0 if pos_pnl > 0 else 0.0)
    avg_acc_r = round(sum(t["accountR"] for t in executed_trades) / len(executed_trades), 2) if executed_trades else 0.0

    gate_saved_r = round(-sum(float(b.get("rMultiple") or 0.0) for b in gate_blocked_list), 2) if gate_blocked_list else 0.0
    l0_frozen_saved_r = round(-sum(float(b.get("rMultiple") or 0.0) for b in l0_frozen_list), 2) if l0_frozen_list else 0.0

    # 抽样压缩前端图表点至最多 260 点（保留首尾与最大回撤极值点），保证静态包与 API 轻快响应
    compact_curve = raw_curve if return_full_curve or audit else compress_equity_curve(raw_curve, max_points=260)

    bench_csi_ret = round((csi_norm - 1.0) * 100.0, 2)
    bench_med_ret = round((med_norm - 1.0) * 100.0, 2)

    return {
        "ok": True,
        "startDate": cal_first,
        "endDate": cal_last,
        "tradingDays": n_days,
        "initialCapital": round(initial_capital, 2),
        "finalEquity": final_equity,
        "totalReturnPct": total_ret_pct,
        "cagrPct": cagr_pct,
        "benchmarkCsi1000Pct": bench_csi_ret,
        "benchmarkAllAMedianPct": bench_med_ret,
        "excessVsCsi1000Pct": round(total_ret_pct - bench_csi_ret, 2),
        "excessVsAllAMedianPct": round(total_ret_pct - bench_med_ret, 2),
        "maxDrawdownPct": round(max_dd_pct, 2),
        "maxUnderwaterDays": max_underwater,
        "sharpeRatio": sharpe,
        "calmarRatio": calmar,
        "totalTrades": len(executed_trades),
        "openPositions": costs.visible_positions(open_positions),
        "warmupMode": warmup_mode, "realLots": real_lots,
        "openPositionsCount": len(open_positions),
        "winRate": round((len(wins) / len(executed_trades)) * 100.0, 1) if executed_trades else None,
        "profitFactor": pf,
        "avgAccountR": avg_acc_r,
        "totalAccountR": round(sum(t["accountR"] for t in executed_trades), 2),
        "gateBlockedCount": len(gate_blocked_list),
        "gateSavedR": gate_saved_r,
        "freezeL0Enabled": bool(freeze_l0_daily_proxy),
        "l0Mode": "EWMA_CUMULATIVE_UNIFIED" if rolling_win > 0 else "CUMULATIVE_ONLY",
        "l0PriorSeededCount": prior_seeded_cnt,
        "l0RollingWindow": rolling_win,
        "l3ThrottledCount": l3_throttled_cnt,
        "frozenL0Strategies": sorted(frozen_strat_set),
        "l0FrozenCount": len(l0_frozen_list),
        "l0RollingFrozenCount": l0_rolling_frozen_cnt,
        "l0FrozenSavedR": l0_frozen_saved_r,
        "l0FrozenBreakdown": {
            sk: {
                "count": int(v["count"]),
                "rollingCount": int(v["rollingCount"]),
                "savedR": round(v["savedR"], 2),
            }
            for sk, v in sorted(frozen_by_strat.items())
        },
        "skippedByCapOrCash": skipped_cash_or_cap,
        "slotConflicts": slot_conflicts, "fundingConflicts": funding_conflicts,
        "skippedBySectorGuard": skipped_sector_dup,
        "avgPosRatePct": round(sum(c["posRatePct"] for c in raw_curve) / max(1, len(raw_curve)), 1),
        **({"closedTrades": executed_trades} if audit else {}),
        "recentTrades": executed_trades[-25:][::-1],
        "curve": compact_curve,
    }


def _legacy_losses(records, span, minimum):
    """Isolated negative evidence. Never feed these rows into performance or warmup."""
    grouped = {}
    for row in records or ():
        ce = row.get("contractEval") or {}
        if (not row.get("legacyMissingMeta") or row.get("executablePlan") is False
                or ce.get("gateBlocked") or ce.get("fillStatus") != "FILLED"
                or not ce.get("closed") or ce.get("netReturnPct") is None):
            continue
        sk = row.get("strategy")
        if sk == "short" and not str(row.get("action") or "").startswith("按计划挂单"):
            continue
        grouped.setdefault(sk, []).append(dict(ce, signalDate=row.get("signalDate"),
                                                code=row.get("code"), id=row.get("id")))
    evidence = {}
    for sk, items in grouped.items():
        items.sort(key=lambda x: (x.get("exitDate") or "", x.get("signalDate") or "", x.get("code") or ""))
        stats = compute_causal_ewma_stats(items, span=span)
        health = evaluate_causal_strategy_health(
            count=len(items), cum_avg_r=stats["cumAvgR"], cum_mean_net=stats["cumMeanNetPct"],
            ewma_r=stats["ewmaR"], ewma_net=stats["ewmaNetPct"], is_daily_proxy=False,
            ewma_span=span, min_samples=minimum)
        acute = len(items) >= 10 and (stats["cumAvgR"] <= -0.50 or stats["ewmaR"] <= -0.55)
        recent = len(items) >= 6 and _agg_contract_metrics(items[-8:])["avgR"] <= -0.25
        evidence[sk] = (len(items), acute or recent or health["action"] == "FREEZE")
    return evidence


def compute_strategy_trust_gates(
    hist_records: Sequence[Dict[str, Any]],
    live_records: Sequence[Dict[str, Any]],
    latest_regime: Optional[Dict[str, Any]] = None,
    *,
    ewma_span: int = DEFAULT_CAUSAL_EWMA_SPAN,
    min_samples: int = DEFAULT_CAUSAL_MIN_SAMPLES,
    strategies: Sequence[str] = STRATEGY_KEYS,
    legacy_live_records: Optional[Sequence[Dict[str, Any]]] = None,
    split_subtypes: bool = True,
) -> Dict[str, Dict[str, Any]]:
    """
    综合「近2.5~3年跨周期历史回溯」与「实盘前向样本外账本」，
    使用与 simulate_shadow_portfolio 同源的 evaluate_causal_strategy_health（累计 + 平滑 EWMA）评定 L0~L3 四级可信度：
    1. 历史长周期库存在时，histStats 始终以长周期为准（绝不被短期多笔实盘爆发样本反向覆盖）；
    2. 双轨从严（Fail-Closed）：历史长周期为负直接锁死 L0；历史合格但实盘前向或平滑 EWMA 触发衰减时自动降档 L3 (0.5R) 或熔断 L0 (0R)。
    """
    legacy = _legacy_losses(legacy_live_records, ewma_span, min_samples)
    hist_closed = [x for x in _extract_closed_evals(hist_records) if not x.get("gateBlocked")]
    live_closed = [x for x in _extract_closed_evals(live_records) if not x.get("gateBlocked")]

    today_state = str((latest_regime or {}).get("marketState") or "UNKNOWN")
    today_label = FIVE_STATE_META.get(today_state, {}).get("shortLabel", "未知")
    today_valve = str((latest_regime or {}).get("riskValve") or "GREEN")

    out: Dict[str, Dict[str, Any]] = {}
    for sk in strategies:
        h_items = sorted(
            [x for x in hist_closed if x["strategy"] == sk],
            key=lambda r: (r.get("exitDate") or "", r.get("signalDate") or ""),
        )
        l_items = sorted(
            [x for x in live_closed if x["strategy"] == sk],
            key=lambda r: (r.get("exitDate") or "", r.get("signalDate") or ""),
        )

        # 无种子时两轨共用同一组前向记录，不能重复计数。
        primary = h_items if len(h_items) >= min_samples or hist_records is live_records else h_items + l_items
        p_stats = _agg_contract_metrics(primary)
        l_stats = _agg_contract_metrics(l_items)

        n_cnt = p_stats["count"]
        avg_r = float(p_stats["avgR"] or 0.0)
        mean_net = float(p_stats["meanNetPct"] or 0.0)
        pf = float(p_stats["profitFactor"] or 0.0)

        # 检查是否跨越普涨、结构分化与逆风/拐点多阶段
        covered_states = {x.get("decisionState") for x in primary if x.get("decisionState")}
        spans_full_cycle = bool(
            "BROAD_RALLY" in covered_states
            and "STRUCTURAL_ROTATION" in covered_states
            and bool(covered_states & {"CLIMAX_TRANSITION", "BROAD_SELLOFF", "WASHOUT_BOUNCE"})
        )
        rot_items = [x for x in primary if x.get("decisionState") == "STRUCTURAL_ROTATION"]
        rot_stats = _agg_contract_metrics(rot_items)
        rot_alpha = float(rot_stats.get("alphaVsMedianPct") or 0.0) if rot_stats["count"] > 0 else 0.0

        # 统一平滑 EWMA 健康度（同源于 simulate_shadow_portfolio）
        hist_ewma = compute_causal_ewma_stats(primary, span=ewma_span)
        live_ewma = compute_causal_ewma_stats(l_items, span=ewma_span)
        is_proxy_strat = any(bool(x.get("isDailyProxy")) for x in primary)

        hist_health = evaluate_causal_strategy_health(
            count=hist_ewma["count"],
            cum_avg_r=hist_ewma["cumAvgR"],
            cum_mean_net=hist_ewma["cumMeanNetPct"],
            ewma_r=hist_ewma["ewmaR"],
            ewma_net=hist_ewma["ewmaNetPct"],
            is_daily_proxy=is_proxy_strat,
            ewma_span=ewma_span, min_samples=min_samples,
        )
        live_health = evaluate_causal_strategy_health(
            count=live_ewma["count"],
            cum_avg_r=live_ewma["cumAvgR"],
            cum_mean_net=live_ewma["cumMeanNetPct"],
            ewma_r=live_ewma["ewmaR"],
            ewma_net=live_ewma["ewmaNetPct"],
            is_daily_proxy=False,
            ewma_span=ewma_span, min_samples=min_samples,
        )

        # 近期 8 笔急挫哨兵（仅实盘满 6 笔才切换，避免 5 笔时 len(recent_live)<6 绕过熔断检查）
        recent_live = l_items[-8:] if len(l_items) >= 6 else primary[-8:]
        recent_avg_r = (
            round(sum(float(x.get("rMultiple") or 0.0) for x in recent_live) / len(recent_live), 2)
            if recent_live
            else 0.0
        )

        # L0~L3 四级可信度双轨从严判定（与 simulate_shadow_portfolio 共享 DEFAULT_CAUSAL_CUM_FREEZE_* 阈值）
        hist_falsified = bool(
            len(h_items) >= min_samples
            and (avg_r <= DEFAULT_CAUSAL_CUM_FREEZE_R or mean_net <= DEFAULT_CAUSAL_CUM_FREEZE_NET)
        )
        allow_proxy_trial = bool(
            sk in ("tail", "board")
            and not hist_falsified
            and len(l_items) < min_samples
            and not (len(l_items) >= 8 and float(l_stats["avgR"] or 0.0) <= -0.25)
        )

        # 急性失血硬熔断：哪怕实盘前向尚未攒满 20 笔，只要 >= 10 笔且均 R <= -0.50R 或 EWMA <= -0.55R
        # （例如实盘 13 笔平均 -0.87R），立即锁死 L0_FREEZE (0R)，严禁因笔数跌破 20 被反向放宽至 L3 (0.5R)
        acute_live_blowup = bool(
            len(l_items) >= 10
            and (
                float(l_stats["avgR"] or 0.0) <= -0.50
                or live_ewma["ewmaR"] <= -0.55
            )
        )

        old_count, old_loss = legacy.get(sk, (0, False))
        recovered = (len(l_items) >= min_samples and live_health["action"] == "ACTIVE"
                     and live_ewma["cumAvgR"] > 0 and live_ewma["cumMeanNetPct"] > 0
                     and live_ewma["ewmaR"] > 0 and live_ewma["ewmaNetPct"] > 0)
        legacy_veto = old_loss and not recovered
        if legacy_veto:
            code = "L0_FREEZE"
            allow_proxy_trial = False
            reason = ("旧版实盘前向亏损尚未被足够新版正期望样本证伪，维持 L0 冻结防版本洗白"
                      f"（旧版 {old_count} 笔，新版 {len(l_items)}/{min_samples} 笔，需累计及 EWMA 均转正）")
        elif n_cnt < min_samples:
            code = "L0_FREEZE"
            reason = f"跨周期闭环样本仅 {n_cnt}/{min_samples} 笔，统计置信度不足，仅作影子观察"
        elif avg_r <= DEFAULT_CAUSAL_CUM_FREEZE_R or mean_net <= DEFAULT_CAUSAL_CUM_FREEZE_NET:
            code = "L0_FREEZE"
            reason = f"跨周期扣费滑点后闭环净期望为负 (E[R]={avg_r:+.2f}R, 均值{mean_net:+.2f}%)，禁止实盘上仓"
        elif len(l_items) >= min_samples and live_health["action"] == "FREEZE":
            code = "L0_FREEZE"
            reason = (
                f"实盘前向样本外({len(l_items)}笔)触发统一因果熔断 "
                f"(累计 {live_ewma['cumAvgR']:+.2f}R / EWMA({ewma_span}) {live_ewma['ewmaR']:+.2f}R)，锁定 0R 止血"
            )
        elif acute_live_blowup:
            code = "L0_FREEZE"
            reason = (
                f"实盘前向样本外({len(l_items)}笔)出现急性深度失血 "
                f"(累计 {float(l_stats['avgR'] or 0.0):+.2f}R / EWMA({ewma_span}) {live_ewma['ewmaR']:+.2f}R)，"
                "立即升级 L0 熔断锁仓 0R 止血"
            )
        elif n_cnt >= 50 and spans_full_cycle and avg_r >= 0.12 and pf >= 1.20 and rot_alpha >= -0.15:
            # 历史达到 L2 基准：检查实盘前向衰减或历史尾部 EWMA 衰减（单调性不变量：实盘未真正转正修复前绝不因满 10 笔反而升级 1.0R）
            live_avg_r_val = float(l_stats["avgR"] or 0.0)
            live_proven_recovery = bool(
                len(l_items) >= 10 and live_avg_r_val >= 0.05 and live_ewma["ewmaR"] >= 0.0
            )
            if len(l_items) >= 10 and (
                live_avg_r_val <= -0.18
                or recent_avg_r <= -0.25
                or live_health["action"] == "THROTTLE"
            ):
                code = "L3_DECAY_DOWNGRADE"
                reason = (
                    f"历史跨周期正期望 ({avg_r:+.2f}R)，但实盘样本外({len(l_items)}笔)跌至 "
                    f"{live_avg_r_val:+.2f}R (EWMA {live_ewma['ewmaR']:+.2f}R)，触发风格漂移降仓保护"
                )
            elif hist_health["action"] in ("FREEZE", "THROTTLE") and not live_proven_recovery:
                code = "L3_DECAY_DOWNGRADE"
                reason = (
                    f"历史长周期整体正期望 ({avg_r:+.2f}R)，但尾部平滑 EWMA({ewma_span})={hist_ewma['ewmaR']:+.2f}R 走弱"
                    + (
                        f"且实盘({len(l_items)}笔 {live_avg_r_val:+.2f}R / EWMA {live_ewma['ewmaR']:+.2f}R)尚未确认修复"
                        if len(l_items) > 0
                        else ""
                    )
                    + "，维持降档 0.5R 观察风格修复"
                )
            else:
                code = "L2_VERIFIED_1R"
                reason = (
                    f"经 {n_cnt} 笔跨牛熊五态检验 (E[R]={avg_r:+.2f}R, PF={pf:.2f}, "
                    f"EWMA({ewma_span})={hist_ewma['ewmaR']:+.2f}R, 分化期超额 {rot_alpha:+.2f}%)，模型稳健可信"
                )
        else:
            if recent_avg_r <= -0.30 and len(recent_live) >= 6:
                code = "L0_FREEZE"
                reason = f"近期滚动 {len(recent_live)} 笔平均 {recent_avg_r:+.2f}R 连续受挫，触发熔断冷静期"
            elif (
                len(l_items) < min_samples
                and hist_health["action"] == "FREEZE"
                and (len(l_items) < 6 or live_ewma["ewmaR"] <= 0.0)
            ):
                code = "L0_FREEZE"
                reason = (
                    f"历史整体微正 ({avg_r:+.2f}R) 但尾部 EWMA({ewma_span}) 跌至 {hist_ewma['ewmaR']:+.2f}R"
                    + (f" 且实盘 EWMA={live_ewma['ewmaR']:+.2f}R 未转强" if len(l_items) >= 6 else "")
                    + "，触发统一因果熔断观察"
                )
            else:
                code = "L1_HALF_R_TRIAL"
                reason = (
                    f"累计 {n_cnt} 笔整体正期望 ({avg_r:+.2f}R, EWMA({ewma_span})={hist_ewma['ewmaR']:+.2f}R)，"
                    "但跨逆风期样本或分化超额尚待补强，限 0.5R 轻仓"
                )

        # 结合今日五态环境计算该策略在「今日当前环境」下的历史专项胜率与今日建议仓位
        today_env_items = [x for x in primary if x.get("decisionState") == today_state]
        today_env_stats = _agg_contract_metrics(today_env_items)
        base_rec_r = TRUST_TIER_META[code]["recR"]

        if today_state not in FIVE_STATE_ORDER or (today_state == "BROAD_SELLOFF" and sk != "steady"):
            today_rec_r = 0.0
            today_advice = "环境未知或普跌禁入，锁仓 0R"
        elif today_valve == "RED" and not (sk == "bottom" and today_state == "WASHOUT_BOUNCE"):
            today_rec_r = 0.0
            today_advice = f"🛑 今日处于「{today_label}·红灯门禁」，系统锁仓 0R 观望避险"
        elif today_env_stats["count"] >= 8 and float(today_env_stats["avgR"] or 0.0) < -0.05:
            today_rec_r = 0.0
            today_advice = (
                f"⚠️ 该策略在「{today_label}」历史 {today_env_stats['count']} 笔期望为负 "
                f"({today_env_stats['avgR']:+.2f}R)，今日暂停该赛道"
            )
        elif today_state == "BROAD_SELLOFF" or (today_state == "CLIMAX_TRANSITION" and sk in ("board", "short")):
            today_rec_r = min(base_rec_r, 0.5) if base_rec_r > 0 else 0.0
            today_advice = f"🟠 今日「{today_label}」追高易吃面，最高限 {today_rec_r}R 严选活口"
        else:
            today_rec_r = min(base_rec_r, 0.5) if today_valve == "YELLOW" and sk != "steady" else base_rec_r
            if today_rec_r >= 1.0:
                today_advice = f"✅ 适配今日「{today_label}」，可按标准 1.0R 契约执行"
            elif today_rec_r > 0:
                today_advice = f"⚖️ 今日「{today_label}」建议按 {today_rec_r}R 轻仓择优执行"
            else:
                today_advice = "🛑 当前未达实盘准入标准，仅跟踪影子账本"

        meta = TRUST_TIER_META[code]
        out[sk] = {
            **meta,
            "strategy": sk,
            "reason": reason,
            "closedCount": n_cnt,
            "liveClosedCount": l_stats["count"],
            "legacyClosedCount": old_count,
            "legacyVeto": legacy_veto,
            "histFalsified": hist_falsified,
            "allowProxyTrial": allow_proxy_trial,
            "spansFullCycle": spans_full_cycle,
            "coveredStates": sorted(covered_states),
            "histStats": p_stats,
            "liveStats": l_stats,
            "rotationAlphaPct": round(rot_alpha, 2),
            "recentAvgR": recent_avg_r,
            "causalHealth": {
                "ewmaSpan": ewma_span,
                "histEwmaR": hist_ewma["ewmaR"],
                "histAction": hist_health["action"],
                "liveEwmaR": live_ewma["ewmaR"] if len(l_items) > 0 else None,
                "liveAction": live_health["action"] if len(l_items) > 0 else None,
            },
            "todayMarketState": today_state,
            "todayMarketLabel": today_label,
            "todayEnvStats": today_env_stats,
            "todayRecR": today_rec_r,
            "todayAdvice": today_advice,
        }

    if split_subtypes and "ignition" in out:
        parent = out["ignition"]
        parent["subTypeGates"] = {}
        for subtype in IGNITION_TYPES:
            def subset(rows):
                return [r for r in rows or () if r.get("strategy") == "ignition"
                        and ignition_subtype(r) == subtype]
            child_history = subset(hist_records)
            child_live = child_history if hist_records is live_records else subset(live_records)
            child = compute_strategy_trust_gates(
                child_history, child_live, latest_regime,
                strategies=("ignition",), ewma_span=ewma_span, min_samples=min_samples,
                legacy_live_records=subset(legacy_live_records), split_subtypes=False)["ignition"]
            # Keep the child's own evidence separate from the parent-imposed risk ceiling.
            child["inheritedLegacyVeto"] = parent["legacyVeto"]
            if parent["code"] == "L0_FREEZE" or parent["recR"] == 0:
                child.update(TRUST_TIER_META["L0_FREEZE"], todayRecR=0.,
                             reason="继承父策略冻结：" + parent["reason"], todayAdvice=parent["todayAdvice"])
            else:
                if parent["recR"] < child["recR"]:
                    child.update(TRUST_TIER_META[parent["code"]], reason="父策略限仓：" + parent["reason"])
                if parent["todayRecR"] < child["todayRecR"]:
                    child.update(todayRecR=parent["todayRecR"], todayAdvice=parent["todayAdvice"])
            parent["subTypeGates"][subtype] = child
    return out
