from __future__ import annotations

"""
买卖点契约闭环撮合评估器 (backend/contract_matcher.py)

与前端 src/services/positionSizing.js (resolveStockTradePlan) 及
src/services/tradingLifecycle.js (evaluateHoldingLifecycle) 100% 口径对齐：
1. 为每条策略推荐信号固化不可变买卖点契约 (buyLo~buyHi, stopPrice, tp1/tp2 分批止盈, maxHoldDays 时间止损)；
2. 严守 A 股底层交易约束：
   - T+1 锁仓铁律：买入当日绝不触发日内卖出，次一交易日方可止盈/止损；
   - 涨跌停可成交性校验：一字涨停排不进记 BLOCKED_LIMIT_UP，大幅高开偏离买区放弃追高记 SKIPPED_GAP，
     未回踩买区记 MISSED；卖出日若一字跌停或收盘封死跌停卖不出，自动顺延至首个开板日平仓；
   - 无乐观作弊保守撮合：单根日K同时触及止损价与止盈价时，一律按「先触发止损」结算；
     若提供分钟K线 (intraday_bars)，则按真实时间顺序逐根撮合；
3. 输出闭环净收益率、净 R 倍数、MFE/MAE、出场原因及持仓区间相对全A中位数/中证1000的真实超额 Alpha。
"""

from typing import Any, Dict, List, Optional, Sequence, Tuple

from .auction_execution import POST, CONFIRM_IMPACT, auction_execution
from .patterns import is_one_word_limit_bar, limit_pct_for_stock

DEFAULT_ROUND_TRIP_FEE = 0.00102  # 双边佣金万2.5*2 + 卖出印花税千0.5 + 双边过户费万0.1*2 = 0.102%
DEFAULT_SLIPPAGE_SIDE = 0.0010    # 单边真实盘口滑点默认 0.10% (往返 0.20%)

STATE_SEVERITY_RANK: Dict[str, int] = {
    "BROAD_SELLOFF": 5,
    "CLIMAX_TRANSITION": 4,
    "WASHOUT_BOUNCE": 3,
    "STRUCTURAL_ROTATION": 2,
    "BROAD_RALLY": 1,
}


def _sf(v: Any, default: float = 0.0) -> float:
    try:
        if v in (None, "", "-", "--", "—"):
            return default
        return float(v)
    except (TypeError, ValueError):
        return default


def build_signal_contract(sig: Dict[str, Any]) -> Dict[str, Any]:
    """根据策略类型与信号快照，提取不可变买卖点与持有生命周期契约。"""
    strategy = str(sig.get("strategy") or "short").strip()
    ref_px = round(_sf(sig.get("refPrice") or sig.get("buy") or sig.get("price")), 2)
    buy_anchor = round(_sf(sig.get("buy"), ref_px), 2)

    if strategy == "tail":
        stop_px = round(_sf(sig.get("stop"), buy_anchor * 0.982), 2)
        tp1_px = round(_sf(sig.get("sell1"), buy_anchor * 1.025), 2)
        tp2_px = round(_sf(sig.get("sell2"), buy_anchor * 1.045), 2)
        return {
            "engine": "tail",
            "strategy": "tail",
            "entryTiming": "T0_TAIL",
            "refPrice": ref_px,
            "buyLo": round(buy_anchor * 0.985, 2),
            "buyHi": round(buy_anchor * 1.012, 2),
            "stopPrice": stop_px if 0 < stop_px < buy_anchor else round(buy_anchor * 0.982, 2),
            "tp1": tp1_px,
            "tp2": tp2_px,
            "tp1Weight": 0.60,
            "maxHoldDays": 1,
            "timeStopGainGatePct": 99.0,  # T+1 必须按隔夜快刀了结
        }

    if strategy == "board":
        stop_px = round(_sf(sig.get("stop"), buy_anchor * 0.955), 2)
        tp1_px = round(_sf(sig.get("sell1"), buy_anchor * 1.038), 2)
        tp2_px = round(_sf(sig.get("sell2"), buy_anchor * 1.085), 2)
        return {
            "engine": "board",
            "strategy": "board",
            "entryTiming": "T0_BOARD",
            "refPrice": ref_px,
            "buyLo": buy_anchor,
            "buyHi": buy_anchor,
            "stopPrice": stop_px if 0 < stop_px < buy_anchor else round(buy_anchor * 0.955, 2),
            "tp1": tp1_px,
            "tp2": tp2_px,
            "tp1Weight": 0.50,
            "maxHoldDays": 2,
            "timeStopGainGatePct": 8.5,  # 连板断板即走，晋级才留至 T+2
        }

    if strategy == "short":
        buy_lo = round(_sf(sig.get("buyLo"), buy_anchor * 0.985), 2)
        buy_hi = round(_sf(sig.get("buyHi"), buy_anchor * 1.006), 2)
        stop_px = round(_sf(sig.get("stop"), buy_anchor * 0.978), 2)
        tp1_px = round(_sf(sig.get("sell1"), buy_anchor * 1.022), 2)
        tp2_px = round(_sf(sig.get("sell2"), buy_anchor * 1.042), 2)
        return {
            "engine": "ignition",
            "strategy": "short",
            "entryTiming": "T1_ZONE",
            "refPrice": ref_px,
            "buyLo": buy_lo,
            "buyHi": buy_hi,
            "maxChaseOpenRatio": 1.015,
            "stopPrice": stop_px if 0 < stop_px < buy_anchor else round(buy_anchor * 0.978, 2),
            "tp1": tp1_px,
            "tp2": tp2_px,
            "tp1Weight": 0.50,
            "maxHoldDays": 4,
            "timeStopGainGatePct": 3.5,
        }

    if strategy == "bottom":
        stop_px = round(_sf(sig.get("stop"), buy_anchor * 0.940), 2)
        tp1_px = round(_sf(sig.get("sell1"), buy_anchor * 1.055), 2)
        tp2_px = round(_sf(sig.get("sell2"), buy_anchor * 1.110), 2)
        return {
            "engine": "ignition",
            "strategy": "bottom",
            "entryTiming": "T1_CONFIRM",
            "refPrice": ref_px,
            "buyLo": round(buy_anchor * 0.965, 2),
            "buyHi": round(buy_anchor * 1.025, 2),
            "maxChaseOpenRatio": 1.028,
            "stopPrice": stop_px if 0 < stop_px < buy_anchor else round(buy_anchor * 0.940, 2),
            "tp1": tp1_px,
            "tp2": tp2_px,
            "tp1Weight": 0.50,
            "maxHoldDays": 8,
            "timeStopGainGatePct": 4.5,
        }

    if strategy == "steady":
        stop_px = round(_sf(sig.get("stop"), buy_anchor * 0.930), 2)
        tp1_px = round(_sf(sig.get("sell1"), buy_anchor * 1.048), 2)
        tp2_px = round(_sf(sig.get("sell2"), buy_anchor * 1.150), 2)
        return {
            "engine": "long",
            "strategy": "steady",
            "entryTiming": "T1_CONFIRM",
            "refPrice": ref_px,
            "buyLo": round(buy_anchor * 0.960, 2),
            "buyHi": round(buy_anchor * 1.018, 2),
            "maxChaseOpenRatio": 1.020,
            "stopPrice": stop_px if 0 < stop_px < buy_anchor else round(buy_anchor * 0.930, 2),
            "tp1": tp1_px,
            "tp2": tp2_px,
            "tp1Weight": 0.50,
            "maxHoldDays": 60,
            "timeStopGainGatePct": 0.0,  # 废除15日短线机械时间止损，改为保留TP1推保本 + MA60中长线趋势防守
            "trendDefense": "MA60",
            "ma60BufferRatio": 0.990,
            "ma60ConfirmDays": 2,
            "ma60DeepBreakRatio": 0.975,
        }

    # 默认横盘起爆潜伏 (ignition)：T+1 09:25 集合竞价 0.0%~+2.5% 温和红开承接确认
    stop_px = round(_sf(sig.get("stop") or sig.get("stopPrice"), buy_anchor * 0.955), 2)
    tp1_px = round(_sf(sig.get("sell1") or sig.get("targetPrice"), buy_anchor * 1.050), 2)
    tp2_px = round(_sf(sig.get("sell2") or sig.get("targetPrice2"), buy_anchor * 1.100), 2)
    return {
        "engine": "ignition",
        "strategy": strategy,
        "entryTiming": "T1_CONFIRM",
        "refPrice": ref_px,
        "buyLo": round(buy_anchor * 0.970, 2),
        "buyHi": round(buy_anchor * 1.022, 2),
        "maxChaseOpenRatio": 1.025,
        "minAuctionOpenPct": float(_sf(sig.get("minAuctionOpenPct"), 0.0)),
        "maxAuctionOpenPct": float(_sf(sig.get("maxAuctionOpenPct"), 2.5)),
        "stopPrice": stop_px if 0 < stop_px < buy_anchor else round(buy_anchor * 0.955, 2),
        "tp1": tp1_px,
        "tp2": tp2_px,
        "tp1Weight": 0.50,
        "maxHoldDays": int(_sf(sig.get("maxDays"), 5)) or 5,
        "timeStopGainGatePct": 5.0,
    }


def _find_anchor_index(bars: Sequence[dict], sig_date: str) -> int:
    for i, b in enumerate(bars):
        if b["date"] == sig_date:
            return i
    idx = -1
    for i, b in enumerate(bars):
        if b["date"] <= sig_date:
            idx = i
    return idx


def _is_limit_down_sealed(bar: dict, prev_close: float, lim_pct: float) -> bool:
    if prev_close <= 0:
        return False
    chg = ((bar["close"] - prev_close) / prev_close) * 100.0
    return chg <= -(lim_pct - 0.35) and abs(bar["close"] - bar["low"]) <= max(0.005, prev_close * 0.001)


def _is_one_word_limit_down(bar: dict, prev_close: float, lim_pct: float) -> bool:
    if prev_close <= 0:
        return False
    chg = ((bar["close"] - prev_close) / prev_close) * 100.0
    return chg <= -(lim_pct - 0.45) and abs(bar["high"] - bar["low"]) <= max(0.005, prev_close * 0.001)


def _net_leg_return_pct(
    entry_px: float,
    exit_px: float,
    *,
    fee_rate: float,
    slippage_side: float,
) -> float:
    if entry_px <= 0 or exit_px <= 0:
        return 0.0
    eff_buy = entry_px * (1.0 + slippage_side)
    eff_sell = exit_px * (1.0 - slippage_side)
    gross_ratio = eff_sell / eff_buy
    return (gross_ratio * (1.0 - fee_rate) - 1.0) * 100.0


def _compute_benchmark_window(
    entry_date: str,
    exit_date: str,
    breadth_by_date: Optional[Dict[str, Dict[str, Any]]],
    bars_slice: Sequence[dict],
    fallback_state: str = "STRUCTURAL_ROTATION",
    include_entry_day: bool = False,
) -> Dict[str, Any]:
    if not breadth_by_date or not entry_date or not exit_date:
        fb = fallback_state if fallback_state and fallback_state != "UNKNOWN" else "STRUCTURAL_ROTATION"
        return {
            "entryState": fb,
            "worstHoldState": fb,
            "exitState": fb,
            "benchMedianPct": 0.0,
            "benchCsi1000Pct": 0.0,
        }

    entry_info = breadth_by_date.get(entry_date) or {}
    exit_info = breadth_by_date.get(exit_date) or entry_info
    entry_state = str(entry_info.get("marketState") or fallback_state or "STRUCTURAL_ROTATION")
    exit_state = str(exit_info.get("marketState") or entry_state)

    worst_state = entry_state
    worst_rank = STATE_SEVERITY_RANK.get(entry_state, 2)
    cum_med = 1.0
    cum_csi = 1.0

    # T+1 开盘入场含入场当日整日市场基准收益；T0 尾盘/打板自次日 (bars_slice[1:]) 起计基准
    window_bars = bars_slice if include_entry_day else bars_slice[1:]
    for b in window_bars:
        ds = b["date"]
        d_info = breadth_by_date.get(ds)
        if not d_info:
            continue
        st = str(d_info.get("marketState") or "STRUCTURAL_ROTATION")
        rk = STATE_SEVERITY_RANK.get(st, 2)
        if rk > worst_rank:
            worst_rank = rk
            worst_state = st
        cum_med *= 1.0 + float(d_info.get("medianChgPct") or 0.0) / 100.0
        cum_csi *= 1.0 + float(d_info.get("csi1000ChgPct") or 0.0) / 100.0

    return {
        "entryState": entry_state,
        "worstHoldState": worst_state,
        "exitState": exit_state,
        "benchMedianPct": round((cum_med - 1.0) * 100.0, 2),
        "benchCsi1000Pct": round((cum_csi - 1.0) * 100.0, 2),
    }


def evaluate_signal_contract(
    sig: Dict[str, Any],
    daily_bars: Sequence[dict],
    *,
    intraday_bars: Optional[Sequence[dict]] = None,
    breadth_by_date: Optional[Dict[str, Dict[str, Any]]] = None,
    fee_rate: float = DEFAULT_ROUND_TRIP_FEE,
    slippage_side: float = DEFAULT_SLIPPAGE_SIDE,
    simulate_steady_t: bool = False,
    execution_mode: str = POST,
    delay_seconds: int = 0,
    confirmation_impact: float = CONFIRM_IMPACT,
) -> Dict[str, Any]:
    """
    对单条信号执行完整的买卖点契约闭环撮合，返回确定性的成交状态、出场原因、净收益与净 R 倍数。
    """
    contract = build_signal_contract(sig)
    code = str(sig.get("code") or "")
    name = str(sig.get("name") or "")
    sig_date = str(sig.get("signalDate") or "")[:10]
    lim_pct = limit_pct_for_stock(code, name)
    fidelity = "INTRADAY_BARS" if intraday_bars else "DAILY_CONSERVATIVE"

    # An intraday decision can use its own frozen snapshot, never that session's EOD valve.
    intraday_decision = contract["entryTiming"].startswith("T0_")
    sig_day_info = {} if intraday_decision else (breadth_by_date or {}).get(sig_date) or {}
    state = sig.get("decisionState")
    if not state or state == "UNKNOWN":
        state = sig.get("marketState") or sig_day_info.get("marketState")
    sig_market_state = str(state or ("UNKNOWN" if sig.get("strategyVersion") else "STRUCTURAL_ROTATION"))
    gate_blocked = bool(
        sig.get("gateBlocked") or sig_market_state == "UNKNOWN"
        or str(sig.get("env") or "").upper() in ("BAD", "RED")
        or str(sig.get("regimeMode") or "") == "BEAR_STRICT"
        or sig_day_info.get("riskValve") == "RED"
    )
    # 深跌抗跌抄底在冰点修复日允许逆势试错，不视为违纪强冲红灯
    if contract["strategy"] == "bottom" and sig_market_state == "WASHOUT_BOUNCE":
        gate_blocked = False

    base_res = {
        "contract": contract,
        "fidelity": fidelity,
        "signalMarketState": sig_market_state,
        "decisionState": sig_market_state,
        "eodState": None,
        "slippageSide": slippage_side,
        "executionMode": execution_mode if contract["strategy"] == "ignition" else contract["entryTiming"],
        "auctionFinalAt": None, "decisionAt": None, "submittedAt": None,
        "idealOpenPrice": None, "effectiveEntryPrice": None, "implementationShortfallPct": None,
        "gateBlocked": gate_blocked,
        "fillStatus": "PENDING",  # FILLED | MISSED | SKIPPED_GAP | BLOCKED_LIMIT_UP | PENDING
        "closed": False,
        "entryDate": None,
        "entryPrice": None,
        "exitDate": None,
        "exitPrice": None,
        "finalFillPrice": None,
        "exitReason": "PENDING",
        "heldDays": 0,
        "delayedExit": False,
        "tp1Hit": False,
        "netReturnPct": None,
        "grossReturnPct": None,
        "riskPct": None,
        "rMultiple": None,
        "mfePct": None,
        "maePct": None,
        "benchMedianPct": 0.0,
        "benchCsi1000Pct": 0.0,
        "alphaVsMedianPct": None,
        "alphaVsCsi1000Pct": None,
        "entryState": sig_market_state,  # compatibility: EOD state once a fill is available
        "worstHoldState": sig_market_state,
        "exitState": None,
    }

    if not daily_bars:
        return base_res

    anchor_idx = _find_anchor_index(daily_bars, sig_date)
    if anchor_idx < 0 or daily_bars[anchor_idx]["date"] != sig_date:
        return {**base_res, "exitReason": "MISSING_SIGNAL_BAR"}

    anchor_bar = daily_bars[anchor_idx]
    prev_anchor_close = daily_bars[anchor_idx - 1]["close"] if anchor_idx >= 1 else anchor_bar["open"]

    # ---------------- 1. 买点可成交性与成交价核定 ----------------
    entry_idx = -1
    entry_px = 0.0
    timing = contract["entryTiming"]

    if timing in ("T0_TAIL", "T0_BOARD"):
        if timing == "T0_BOARD" and is_one_word_limit_bar(anchor_bar, prev_anchor_close, code, name):
            return {**base_res, "fillStatus": "BLOCKED_LIMIT_UP", "exitReason": "BLOCKED_LIMIT_UP"}
        entry_idx = anchor_idx
        entry_px = round(contract["refPrice"] if contract["refPrice"] > 0 else anchor_bar["close"], 2)
        # 炸板样本（BROKEN_BOARD）真实买入价为盘中触及涨停板价（至少不低于当日最高触板价），防止用炸板收盘价低估当日回撤
        if timing == "T0_BOARD" and sig.get("isBrokenBoard") and anchor_bar["high"] > entry_px:
            entry_px = round(anchor_bar["high"], 2)
    else:
        # T+1 入场契约 (ignition / bottom / short / steady)
        if anchor_idx + 1 >= len(daily_bars):
            return base_res
        b1 = daily_bars[anchor_idx + 1]
        pc0 = anchor_bar["close"]
        open_chg_pct = ((b1["open"] - pc0) / pc0) * 100.0 if pc0 > 0 else 0.0
        if contract["strategy"] == "ignition":
            base_res.update(idealOpenPrice=b1["open"], auctionFinalAt=b1["date"] + "T09:25:00+08:00",
                            decisionAt=b1["date"] + "T09:25:00+08:00")
        if open_chg_pct >= lim_pct - 0.35 or (contract["strategy"] != "ignition" and is_one_word_limit_bar(b1, pc0, code, name) and b1["close"] > pc0):
            return {**base_res, "fillStatus": "BLOCKED_LIMIT_UP", "exitReason": "BLOCKED_LIMIT_UP"}

        buy_lo = float(contract.get("buyLo") or 0.0)
        buy_hi = contract["buyHi"]
        max_chase = contract.get("maxChaseOpenRatio", 1.025)
        if contract["strategy"] == "short":
            # 短线契约严格要求进入回踩买区；大幅低开破买区下沿拒接飞刀，大幅高开未回踩判踏空
            if buy_lo > 0 and b1["open"] < buy_lo:
                return {**base_res, "fillStatus": "SKIPPED_GAP_DOWN", "exitReason": "SKIPPED_GAP_DOWN"}
            if b1["low"] > buy_hi:
                reason = "SKIPPED_GAP" if b1["open"] > buy_hi * 1.01 else "MISSED"
                return {**base_res, "fillStatus": reason, "exitReason": reason}
            entry_px = round(min(b1["open"], buy_hi), 2)
        elif contract["strategy"] == "ignition":
            # 横盘起爆 T+1 09:25 集合竞价红开承接确认（严格因果：仅依据 09:25 定盘开盘价与昨收，绝不窥视盘中高低收）
            min_auc_pct = float(contract.get("minAuctionOpenPct", 0.0))
            max_auc_pct = float(contract.get("maxAuctionOpenPct", 2.5))
            if pc0 <= 0 or open_chg_pct < min_auc_pct - 1e-6:
                return {**base_res, "fillStatus": "SKIPPED_WEAK_AUCTION", "exitReason": "SKIPPED_WEAK_AUCTION"}
            if open_chg_pct > max_auc_pct + 1e-6:
                return {**base_res, "fillStatus": "SKIPPED_GAP", "exitReason": "SKIPPED_GAP"}
            meta, refusal = auction_execution(b1, pc0, lim_pct, intraday_bars or None, execution_mode,
                                              delay_seconds, confirmation_impact)
            base_res.update(meta)
            if refusal:
                return {**base_res, "fillStatus": refusal, "exitReason": refusal}
            entry_px = meta["effectiveEntryPrice"]
        else:
            # 抄底 / 稳健：拒绝次日大幅跳空低开（破买区下沿/跌停利空接飞刀）与无回踩过热高开
            if buy_lo > 0 and b1["open"] < buy_lo:
                return {**base_res, "fillStatus": "SKIPPED_GAP_DOWN", "exitReason": "SKIPPED_GAP_DOWN"}
            if b1["open"] > contract["refPrice"] * max_chase and b1["low"] > buy_hi:
                return {**base_res, "fillStatus": "SKIPPED_GAP", "exitReason": "SKIPPED_GAP"}
            # 严守物理成交边界：仅当日内最低价真正触及 buy_hi 时才允许按 buy_hi 成交，否则按真实开盘价成交
            if b1["open"] > buy_hi:
                entry_px = round(buy_hi if b1["low"] <= buy_hi else b1["open"], 2)
            else:
                entry_px = round(b1["open"], 2)
        entry_idx = anchor_idx + 1

    if entry_idx < 0 or entry_px <= 0:
        return base_res

    entry_bar = daily_bars[entry_idx]
    entry_date = entry_bar["date"]

    # 按实际成交价等比校准止损与止盈位（保持契约盈亏比结构一致，且确保 stop < entry）
    ref_base = contract["refPrice"] if contract["refPrice"] > 0 else entry_px
    scale = entry_px / ref_base if ref_base > 0 else 1.0
    init_stop = round(min(entry_px * 0.985, contract["stopPrice"] * scale), 2)
    tp1_px = round(max(entry_px * 1.018, contract["tp1"] * scale), 2)
    tp2_px = round(max(tp1_px * 1.015, contract["tp2"] * scale), 2)
    min_floor_pct = 2.0 if contract["engine"] == "tail" else 3.0
    risk_pct = max(min_floor_pct, ((entry_px - init_stop) / entry_px) * 100.0)

    base_res["entryState"] = ((breadth_by_date or {}).get(entry_date) or {}).get("marketState") or sig_market_state
    base_res.update(effectiveEntryPrice=entry_px, stopPrice=init_stop,
                    eodState=((breadth_by_date or {}).get(entry_date) or {}).get("marketState"),
                    tp1Price=tp1_px, tp2Price=tp2_px)
    # T+0 当日仅记录不利波动 (如打板炸板或尾盘跳水)，严守 T+1 锁仓绝不当天卖出
    max_hi = max(entry_px, entry_bar["close"])
    min_lo = min(entry_px, entry_bar["low"] if timing != "T0_TAIL" else entry_bar["close"])

    if entry_idx + 1 >= len(daily_bars):
        # 刚刚建仓尚处于 T+0 锁仓，未到 T+1
        cur_unreal = _net_leg_return_pct(entry_px, entry_bar["close"], fee_rate=fee_rate, slippage_side=slippage_side)
        return {
            **base_res,
            "fillStatus": "FILLED",
            "closed": False,
            "entryDate": entry_date,
            "entryPrice": round(entry_px, 2),
            "exitDate": None, "markDate": entry_date,
            "exitPrice": entry_bar["close"],
            "exitReason": "OPEN_T0_LOCKED",
            "heldDays": 0,
            "netReturnPct": round(cur_unreal, 2),
            "riskPct": round(risk_pct, 2),
            "rMultiple": round(cur_unreal / risk_pct, 2),
            "mfePct": round(((max_hi - entry_px) / entry_px) * 100.0, 2),
            "maePct": round(((min_lo - entry_px) / entry_px) * 100.0, 2),
        }

    # ---------------- 2. T+1 起逐日保守契约撮合 ----------------
    closes_prefix = [0.0] * (len(daily_bars) + 1)
    for k_i, kb in enumerate(daily_bars):
        closes_prefix[k_i + 1] = closes_prefix[k_i] + float(kb["close"])

    def _pit_ma(idx_k: int, w: int) -> float:
        s_k = max(0, idx_k - w + 1)
        return (closes_prefix[idx_k + 1] - closes_prefix[s_k]) / max(1, idx_k + 1 - s_k)

    rem_weight = 1.0
    realized_weighted_net = 0.0
    realized_weighted_px = 0.0
    active_stop = init_stop
    tp1_hit = False
    tp1_idx = -1
    tp1_leg_net = 0.0
    tp1_w = contract["tp1Weight"]
    max_hold = contract["maxHoldDays"]
    hard_cap_days = (
        max_hold
        if contract["strategy"] == "steady"
        else (max(max_hold + 4, int(max_hold * 1.8)) if contract["engine"] != "tail" else 1)
    )
    delayed_exit = False
    final_reason = "OPEN_HOLDING"
    exit_idx = len(daily_bars) - 1
    closed = False
    final_fill_px = None
    below_ma60_streak = 0

    # 若提供分钟线，构建按日期分组的分钟序列以消除同日先后歧义
    intraday_by_date: Dict[str, List[dict]] = {}
    if intraday_bars:
        for mb in sorted(intraday_bars, key=lambda b: str(b.get("time") or b.get("datetime") or b.get("date") or "")):
            mds = str(mb.get("date") or mb.get("datetime") or mb.get("time") or "")[:10]
            if len(mds) == 10:
                intraday_by_date.setdefault(mds, []).append(mb)

    for idx in range(entry_idx + 1, len(daily_bars)):
        bar = daily_bars[idx]
        prev_c = daily_bars[idx - 1]["close"]
        held_days = idx - entry_idx
        max_hi = max(max_hi, bar["high"])
        min_lo = min(min_lo, bar["low"])

        # 一字跌停全天封死无法卖出：强制顺延至下一交易日
        if _is_one_word_limit_down(bar, prev_c, lim_pct):
            delayed_exit = True
            continue

        sealed_down_close = _is_limit_down_sealed(bar, prev_c, lim_pct)
        mb_list = intraday_by_date.get(bar["date"])

        if mb_list:
            # 分钟线时间轴精确撮合
            for mb in mb_list:
                mo = _sf(mb.get("open"), bar["open"])
                mh = _sf(mb.get("high"), mo)
                ml = _sf(mb.get("low"), mo)
                mc = _sf(mb.get("close"), mo)
                if ml <= active_stop:
                    if sealed_down_close and active_stop <= bar["low"] * 1.002:
                        delayed_exit = True
                        break
                    fill_px = min(mo, active_stop)
                    leg_ret = _net_leg_return_pct(entry_px, fill_px, fee_rate=fee_rate, slippage_side=slippage_side)
                    realized_weighted_net += rem_weight * leg_ret
                    realized_weighted_px += rem_weight * fill_px
                    final_fill_px = round(fill_px, 2)
                    rem_weight = 0.0
                    final_reason = "BREAKEVEN_STOP" if tp1_hit else "HARD_STOP"
                    exit_idx = idx
                    closed = True
                    break
                if not tp1_hit and mh >= tp1_px:
                    fill1 = max(mo, tp1_px)
                    leg1 = _net_leg_return_pct(entry_px, fill1, fee_rate=fee_rate, slippage_side=slippage_side)
                    realized_weighted_net += tp1_w * leg1
                    realized_weighted_px += tp1_w * fill1
                    rem_weight = round(1.0 - tp1_w, 4)
                    tp1_hit = True
                    tp1_idx = idx
                    tp1_leg_net = leg1
                    if rem_weight == 0:
                        final_fill_px = round(fill1, 2)
                        final_reason = "TP1_FULL"
                        exit_idx = idx
                        closed = True
                        break
                    active_stop = entry_px  # 推保本零风险安全垫
                    if mc <= active_stop and rem_weight > 0:
                        fill_be = min(mc, active_stop)
                        leg_be = _net_leg_return_pct(entry_px, fill_be, fee_rate=fee_rate, slippage_side=slippage_side)
                        realized_weighted_net += rem_weight * leg_be
                        realized_weighted_px += rem_weight * fill_be
                        final_fill_px = round(fill_be, 2)
                        rem_weight = 0.0
                        final_reason = "BREAKEVEN_STOP"
                        exit_idx = idx
                        closed = True
                        break
                if tp1_hit and rem_weight > 0 and mh >= tp2_px:
                    fill2 = max(mo, tp2_px)
                    leg2 = _net_leg_return_pct(entry_px, fill2, fee_rate=fee_rate, slippage_side=slippage_side)
                    realized_weighted_net += rem_weight * leg2
                    realized_weighted_px += rem_weight * fill2
                    final_fill_px = round(fill2, 2)
                    rem_weight = 0.0
                    final_reason = "TP2_TARGET"
                    exit_idx = idx
                    closed = True
                    break
            if closed:
                break
        else:
            # 日K无乐观作弊保守撮合
            o, h, lo, c = bar["open"], bar["high"], bar["low"], bar["close"]

            # (a) 开盘直接跳空跌破止损线 -> 按开盘价立即止损
            if o <= active_stop:
                if sealed_down_close and abs(o - lo) <= max(0.005, prev_c * 0.001):
                    delayed_exit = True
                    continue
                fill_px = o
                leg_ret = _net_leg_return_pct(entry_px, fill_px, fee_rate=fee_rate, slippage_side=slippage_side)
                realized_weighted_net += rem_weight * leg_ret
                realized_weighted_px += rem_weight * fill_px
                final_fill_px = round(fill_px, 2)
                rem_weight = 0.0
                final_reason = "STOP_GAP_OPEN" if not tp1_hit else "BREAKEVEN_STOP"
                exit_idx = idx
                closed = True
                break

            # (b) 保守铁律：盘中最低价触及当前止损线，优先于同日任何止盈判定！
            if lo <= active_stop:
                if sealed_down_close and active_stop <= lo * 1.002:
                    # 跌停封死且止损挂在跌停附近，按无法成交顺延次日处理
                    delayed_exit = True
                    continue
                fill_px = active_stop
                leg_ret = _net_leg_return_pct(entry_px, fill_px, fee_rate=fee_rate, slippage_side=slippage_side)
                realized_weighted_net += rem_weight * leg_ret
                realized_weighted_px += rem_weight * fill_px
                final_fill_px = round(fill_px, 2)
                rem_weight = 0.0
                final_reason = "HARD_STOP" if not tp1_hit else "BREAKEVEN_STOP"
                exit_idx = idx
                closed = True
                break

            # (c) 未触及止损的前提下，检查分批止盈 tp1 / tp2
            if not tp1_hit and h >= tp1_px:
                fill1 = max(o, tp1_px)
                leg1 = _net_leg_return_pct(entry_px, fill1, fee_rate=fee_rate, slippage_side=slippage_side)
                realized_weighted_net += tp1_w * leg1
                realized_weighted_px += tp1_w * fill1
                rem_weight = round(1.0 - tp1_w, 4)
                tp1_hit = True
                tp1_idx = idx
                tp1_leg_net = leg1
                if rem_weight == 0:
                    final_fill_px = round(fill1, 2)
                    final_reason = "TP1_FULL"
                    exit_idx = idx
                    closed = True
                    break
                active_stop = entry_px  # 止盈半仓后剩余仓位推至成本保本线

                # 若当日强势大阳线同时穿过 tp2 且收盘站稳 tp1 上方，兑现剩余仓位
                if h >= tp2_px and c >= tp1_px:
                    fill2 = max(o, tp2_px)
                    leg2 = _net_leg_return_pct(entry_px, fill2, fee_rate=fee_rate, slippage_side=slippage_side)
                    realized_weighted_net += rem_weight * leg2
                    realized_weighted_px += rem_weight * fill2
                    final_fill_px = round(fill2, 2)
                    rem_weight = 0.0
                    final_reason = "TP2_FULL_SURGE"
                    exit_idx = idx
                    closed = True
                    break
                # 保守闭环：同日冲高触及 TP1 后收盘跌破成本保本线，按介值定理必回穿保本线，强制当日保本止损
                if rem_weight > 0 and c <= active_stop:
                    if sealed_down_close and active_stop <= lo * 1.002:
                        delayed_exit = True
                        continue
                    fill_be = min(c, active_stop)
                    leg_be = _net_leg_return_pct(entry_px, fill_be, fee_rate=fee_rate, slippage_side=slippage_side)
                    realized_weighted_net += rem_weight * leg_be
                    realized_weighted_px += rem_weight * fill_be
                    final_fill_px = round(fill_be, 2)
                    rem_weight = 0.0
                    final_reason = "BREAKEVEN_STOP"
                    exit_idx = idx
                    closed = True
                    break
            elif tp1_hit and rem_weight > 0 and h >= tp2_px:
                fill2 = max(o, tp2_px)
                leg2 = _net_leg_return_pct(entry_px, fill2, fee_rate=fee_rate, slippage_side=slippage_side)
                realized_weighted_net += rem_weight * leg2
                realized_weighted_px += rem_weight * fill2
                final_fill_px = round(fill2, 2)
                rem_weight = 0.0
                final_reason = "TP2_TARGET"
                exit_idx = idx
                closed = True
                break

        # (d) 生命周期时间止损 / MA60中长线趋势防守 / 隔夜快刀截止平仓
        cur_float_pct = ((bar["close"] - entry_px) / entry_px) * 100.0
        must_time_exit = False
        reason_if_exit = "TIME_STOP"

        if contract["engine"] == "tail" and held_days >= 1:
            must_time_exit = True
            reason_if_exit = "TAIL_T1_CUTOFF"
        elif contract["engine"] == "board":
            # 连板打板若次日断板未封涨停，按纪律收盘出清不恋战
            is_promoted = ((bar["close"] - prev_c) / prev_c) * 100.0 >= (lim_pct - 0.45) if prev_c > 0 else False
            if not is_promoted or held_days >= max_hold:
                must_time_exit = True
                reason_if_exit = "BOARD_UNSEALED_EXIT" if not is_promoted else "BOARD_CYCLE_EXIT"
        elif contract["strategy"] == "steady":
            # 稳健底仓：保留 TP1=+4.8% 半仓锁盈推保本，取消 15 日机械时间止损，改用严格因果 MA60 趋势防守（样本不足20日不误判）
            if idx + 1 >= 20:
                ma60_now = _pit_ma(idx, 60)
                ma60_buf = float(contract.get("ma60BufferRatio", 0.990))
                ma60_deep = float(contract.get("ma60DeepBreakRatio", 0.975))
                ma60_confirm = max(1, int(contract.get("ma60ConfirmDays", 2)))
                if bar["close"] < ma60_now * ma60_buf:
                    below_ma60_streak += 1
                else:
                    below_ma60_streak = 0
                if below_ma60_streak >= ma60_confirm or bar["close"] < ma60_now * ma60_deep:
                    must_time_exit = True
                    reason_if_exit = "MA60_TREND_STOP"
            if not must_time_exit and held_days >= hard_cap_days:
                must_time_exit = True
                reason_if_exit = "CYCLE_TAKE_PROFIT" if cur_float_pct > 0 else "CYCLE_REVIEW_EXIT"
        elif held_days >= max_hold and cur_float_pct < contract["timeStopGainGatePct"]:
            must_time_exit = True
            reason_if_exit = "TIME_STOP"
        elif held_days >= hard_cap_days:
            must_time_exit = True
            reason_if_exit = "CYCLE_TAKE_PROFIT" if cur_float_pct > 0 else "TIME_STOP"

        if must_time_exit and rem_weight > 0:
            if sealed_down_close:
                delayed_exit = True
                continue
            fill_c = bar["close"]
            leg_c = _net_leg_return_pct(entry_px, fill_c, fee_rate=fee_rate, slippage_side=slippage_side)
            realized_weighted_net += rem_weight * leg_c
            realized_weighted_px += rem_weight * fill_c
            final_fill_px = round(fill_c, 2)
            rem_weight = 0.0
            final_reason = reason_if_exit
            exit_idx = idx
            closed = True
            break

    # 若尚未触发平仓（仍在生命周期持有期内的在途单），按最新收盘价计浮动市值
    if not closed and rem_weight > 0:
        last_b = daily_bars[-1]
        exit_idx = len(daily_bars) - 1
        leg_open = _net_leg_return_pct(entry_px, last_b["close"], fee_rate=fee_rate, slippage_side=slippage_side)
        total_net_pct = realized_weighted_net + rem_weight * leg_open
        avg_exit_px = realized_weighted_px + rem_weight * last_b["close"]
        final_reason = "OPEN_AFTER_TP1" if tp1_hit else "OPEN_HOLDING"
    else:
        total_net_pct = realized_weighted_net
        avg_exit_px = realized_weighted_px

    # 稳健底仓默认关闭无分钟线的日K倒T代理（历史680日验证负贡献且非精确盘口撮合），仅显式 simulate_steady_t=True 时启用
    t_alpha_pct = 0.0
    if simulate_steady_t and contract["strategy"] == "steady" and exit_idx > entry_idx + 1:
        vol_pct = max(1.8, min(6.0, _sf(sig.get("atrPct"), _sf(sig.get("amp20"), 2.5))))
        step = max(0.012, min(0.028, (vol_pct / 100.0) * 0.48))
        pc_t = daily_bars[entry_idx]["close"]
        for t_i in range(entry_idx + 1, exit_idx):
            tb = daily_bars[t_i]
            if pc_t > 0 and tb["high"] >= pc_t * (1.0 + step):
                s_fill = max(tb["open"], pc_t * (1.0 + step))
                upper_pullback = tb["high"] - tb["close"]
                is_fade_bar = (tb["close"] < tb["open"]) or (upper_pullback >= pc_t * step * 0.45)
                if tb["close"] >= s_fill * 0.996 or not is_fade_bar:
                    b_back = tb["close"]
                elif tb["low"] <= pc_t * (1.0 + step * 0.35):
                    b_back = max(tb["low"], min(tb["close"], pc_t * (1.0 + step * 0.35)))
                else:
                    b_back = tb["close"]
                eff_s = s_fill * (1.0 - slippage_side)
                eff_b = b_back * (1.0 + slippage_side)
                d_ret = (eff_s / max(1e-6, eff_b) - 1.0 - fee_rate) * 100.0
                active_w = 0.30 * ((1.0 - tp1_w) if (tp1_idx > 0 and t_i > tp1_idx) else 1.0)
                t_alpha_pct += d_ret * active_w
            pc_t = tb["close"]
        total_net_pct += t_alpha_pct

    exit_date = daily_bars[exit_idx]["date"]
    held_trade_days = max(0, exit_idx - entry_idx)
    gross_pct = ((avg_exit_px - entry_px) / entry_px) * 100.0
    r_mult = total_net_pct / risk_pct if risk_pct > 0 else 0.0

    bench_win = _compute_benchmark_window(
        entry_date,
        exit_date,
        breadth_by_date,
        daily_bars[entry_idx : exit_idx + 1],
        fallback_state=sig_market_state,
        include_entry_day=contract["entryTiming"] in ("T1_CONFIRM", "T1_ZONE"),
    )
    net_rounded = round(total_net_pct, 2)

    return {
        **base_res,
        "fillStatus": "FILLED",
        "closed": closed,
        "entryDate": entry_date,
        "entryPrice": round(entry_px, 2),
        "stopPrice": init_stop,
        "tp1Price": tp1_px,
        "tp2Price": tp2_px,
        "exitDate": exit_date if closed else None, "markDate": exit_date,
        "exitPrice": round(avg_exit_px, 2),
        "exitReason": final_reason,
        "heldDays": held_trade_days,
        "delayedExit": delayed_exit,
        "tp1Hit": tp1_hit,
        "tp1Date": daily_bars[tp1_idx]["date"] if tp1_hit and tp1_idx >= 0 else None,
        "tp1FillPrice": fill1 if tp1_hit else None,
        "finalFillPrice": final_fill_px if closed else None,
        "tp1Weight": tp1_w,
        "tp1NetPct": round(tp1_leg_net, 2) if tp1_hit else None,
        "tAlphaPct": round(t_alpha_pct, 2),
        "grossReturnPct": round(gross_pct, 2),
        "netReturnPct": net_rounded,
        "riskPct": round(risk_pct, 2),
        "rMultiple": round(r_mult, 2),
        "mfePct": round(((max_hi - entry_px) / entry_px) * 100.0, 2),
        "maePct": round(((min_lo - entry_px) / entry_px) * 100.0, 2),
        **bench_win,
        "exitState": bench_win["exitState"] if closed else None,
        "alphaVsMedianPct": round(net_rounded - bench_win["benchMedianPct"], 2),
        "alphaVsCsi1000Pct": round(net_rounded - bench_win["benchCsi1000Pct"], 2),
    }
