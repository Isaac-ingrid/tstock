"""Fixed paper experiments. Never feed ablation results back into the live gates."""
from collections import defaultdict
from datetime import date
from math import ceil
from statistics import mean
from .contract_versioning import ignition_subtype, IGNITION_TYPES
from .execution_costs import order
from .shadow_portfolio import simulate_shadow_portfolio, compute_causal_ewma_stats
from .replay_experiments import metrics

BOARD_TYPES = ("AUCTION", "RUSH", "RESEAL", "NORMAL", "BROKEN_BOARD", "UNRESOLVED")


def avg(values):
    values = list(values)
    return round(mean(values), 4) if values else None


def closed(rows):
    return [dict(r["contractEval"], code=r["code"], signalDate=r["signalDate"], id=r.get("id"),
                 broken=r.get("isBrokenBoard") or r.get("subType") == "BROKEN_BOARD",
                 opened=bool(r.get("zbc") or r.get("isBrokenBoard")) if "zbc" in r else None)
            for r in rows if r["contractEval"].get("closed") and not r["contractEval"].get("gateBlocked")
            and r["contractEval"].get("fillStatus") == "FILLED"
            and r["contractEval"].get("netReturnPct") is not None]


def summary(items):
    nets = sorted(x["netReturnPct"] for x in items)
    losses = -sum(n for n in nets if n < 0)
    ew = compute_causal_ewma_stats(items, span=25)
    return dict(closed=len(items), signalDays=len({x["signalDate"] for x in items}),
                symbols=len({x["code"] for x in items}), meanNetPct=avg(nets),
                winRate=avg(100 * (v > 0) for v in nets), avgR=avg(x.get("rMultiple") for x in items
                                                                  if x.get("rMultiple") is not None),
                profitFactor=round(sum(n for n in nets if n > 0) / losses, 3) if losses else None,
                ewmaR=ew["ewmaR"] if items else None, ewmaNetPct=ew["ewmaNetPct"] if items else None,
                exBest5MeanPct=avg(nets[:-5]), worstPct=min(nets, default=None))


def board_type(r):
    if r.get("isBrokenBoard") and r.get("subType") not in BOARD_TYPES:
        return "BROKEN_BOARD"
    return r.get("subType") if r.get("subType") in BOARD_TYPES else "UNRESOLVED"


def segment_stats(rows):
    ig = [r for r in rows if r["strategy"] == "ignition"]
    board = [r for r in rows if r["strategy"] == "board"]
    groups = {}
    for key in BOARD_TYPES:
        items = closed([r for r in board if board_type(r) == key])
        groups[key] = dict(summary(items), brokenRatePct=avg(100 * bool(x.get("broken")) for x in items),
                           openedRatePct=avg(100*x["opened"] for x in items if x["opened"] is not None),
                           nextDayGapStopMeanPct=avg(x["netReturnPct"] for x in items
                                                    if x.get("exitReason") == "STOP_GAP_OPEN" and x.get("heldDays") == 1))
    return dict(ignition={k: summary(closed([r for r in ig if ignition_subtype(r) == k]))
                          for k in (*IGNITION_TYPES, "OTHER")}, board=groups)


def weekly(items):
    batches = defaultdict(list)
    for x in items:
        batches[date.fromisoformat(x["signalDate"]).isocalendar()[:2]].append(x["netReturnPct"])
    days = sum(x["heldDays"] for x in items)
    return dict(summary(items), weeks=len(batches), batchWinRate=avg(100 * (mean(v) > 0) for v in batches.values()),
                batchMeanPct=avg(mean(v) for v in batches.values()),
                returnPerHeldDay=round(sum(x["netReturnPct"] for x in items) / days, 4) if days else None,
                rPerHeldDay=round(sum(x["rMultiple"] for x in items) / days, 4) if days else None)


def inventory_t(logs):
    # End shares unchanged: subtracting the same position's natural holding P&L
    # cancels both marks. Only the two cash legs and their combined fee remain.
    gains = []
    for row in logs:
        if row.get("dir") not in ("正T", "倒T") or not row.get("date") or not row.get("code"):
            continue
        if any(row.get(k, row["date"]) != row["date"] for k in ("buyDate", "sellDate")):
            continue
        try:
            buy, sell, qty, fee = (float(row[k]) for k in ("buy", "sell", "qty", "fee"))
        except (ValueError, TypeError, KeyError):
            continue
        if all(0 < n < float("inf") for n in (buy, sell, qty)) and qty.is_integer() and 0 <= fee < float("inf"):
            gains.append(round((sell - buy) * qty - fee, 2))
    return dict(benchmark="same_inventory_no_T", pairs=len(gains),
                tAlphaNet=round(sum(gains), 2) if gains else None, source="paired_logs_only")


def short_pullback(rows):
    allowed = [r for r in rows if not r["contractEval"]["gateBlocked"]
               and r["contractEval"]["fillStatus"] != "PENDING"]
    items = closed(allowed)
    def one_lot(x, slip):
        debit = -order("BUY", x["entryPrice"], 100, slip)["cashDelta"]
        proceeds = order("EXIT", x["finalFillPrice"], 100, slip)["cashDelta"]
        return (proceeds / debit - 1) * 100
    gaps = [x for x in items if x["exitReason"] == "STOP_GAP_OPEN"]
    return dict(summary(items), attempts=len(allowed),
                missedPct=avg(100 * (x["contractEval"]["fillStatus"] != "FILLED") for x in allowed),
                gapStops=len(gaps), gapMeanPct=avg(one_lot(x, .0012) for x in gaps),
                net100SharesPct={str(v): avg(one_lot(x, v / 100) for x in items) for v in (.12, .25)})


def tails(trades):
    run = longest = 0
    for x in trades:
        run = run + 1 if x["netPnl"] < 0 else 0
        longest = max(longest, run)
    nets = sorted(x["netReturnPct"] for x in trades)
    return dict(closed=len(nets), signalDays=len({x["signalDate"] for x in trades}),
                maxLossStreak=longest, p5Pct=nets[ceil(.05 * len(nets))-1] if nets else None,
                worstPct=min(nets, default=None), meanNetPct=avg(nets), netPnl=round(sum(x["netPnl"] for x in trades), 2))


def simulate(rows, bars, breadth, strategies, **opts):
    p = simulate_shadow_portfolio(rows, breadth, bars_by_code=bars, include_strategies=strategies,
                                  initial_capital=100000, risk_per_trade_pct=1.5, audit=True, **opts)
    curve = p["curve"]
    trades = p.get("closedTrades", [])
    result = dict(metrics(p), **tails(trades),
                  worstDayPct=min((round((day["equity"] / prev - 1) * 100, 4)
                                   for day, prev in zip(curve, [100000]+[x["equity"] for x in curve])), default=None),
                  slotConflicts=p.get("slotConflicts", 0), fundingConflicts=p.get("fundingConflicts", 0),
                  capOrCashSkips=p.get("skippedByCapOrCash", 0), sectorSkips=p.get("skippedBySectorGuard", 0),
                  budgetLimited=sum(bool(d.get("budgetLimited")) for x in curve for d in x["decisions"]))
    for label, key in (("byExitYear", lambda x: x["exitDate"][:4]), ("byDecisionState", lambda x: x["decisionState"])):
        groups = defaultdict(list)
        for x in trades:
            groups[key(x)].append(x)
        result[label] = {k: tails(v) for k, v in groups.items()}
    return result


def bottom_study(rows, bars, breadth):
    # Isolate the market gate. Fixed 1R probe, same 30% name limit, no strategy trust filter.
    result = {}
    for mode in ("original_gate", "all_observe_paper", "washout_confirmed_paper"):
        inputs, calendar = rows, breadth
        if mode != "original_gate":
            inputs = [dict(r, contractEval=dict(r["contractEval"], gateBlocked=False)) for r in rows
                      if mode == "all_observe_paper" or (r["decisionState"] == "WASHOUT_BOUNCE"
                          and r.get("rightSideConfirm") and 0 < r.get("volumeRatio5", 0) <= 1)]
            calendar = {"days": [dict(d, riskValve="GREEN", allowedCapPct=30)
                                 if d.get("riskValve") == "RED" else d for d in breadth["days"]]}
        result[mode] = simulate(inputs, bars, calendar, ("bottom",), freeze_l0_daily_proxy=False)
    return result


def board_study(rows, bars, breadth):
    # Daily stress bounds, not an estimate of queue priority. 1/100000 of reported
    # daily volume (lots) as a participation ceiling for sealed boards.
    out = {}
    for mode in ("optimistic", "volume_capped", "adverse_selection"):
        inputs = []
        for r in rows:
            ce = r["contractEval"]
            weak = (board_type(r) == "BROKEN_BOARD" or r.get("isBrokenBoard") or r.get("weakSeal")
                    or (r.get("openBoardCount") or r.get("zbc") or 0) > 0)
            if mode == "adverse_selection" and (r.get("oneWord") or r.get("instantSeal") or not weak):
                continue
            if mode == "volume_capped" and not weak:
                limit = int((r.get("dayVolLots") or 0) // 100000) * 100
                if limit < 100:
                    continue
                ce = dict(ce, fillCapShares=limit)
            inputs.append(dict(r, contractEval=ce))
        out[mode] = dict(contract=summary(closed(inputs)),
                         portfolio=simulate(inputs, bars, breadth, ("board",), freeze_l0_daily_proxy=False))
    return out


def validate(records, bars, breadth):
    groups = defaultdict(list)
    for row in records:
        groups[row["strategy"]].append(row)
    core = groups["ignition"] + groups["steady"]
    both = ("ignition", "steady")
    scenarios = {k: simulate(core, bars, breadth, (k,)) for k in both}
    scenarios["CONVERGED_WAIT"] = simulate(core, bars, breadth, ("ignition",), candidate_subtype="CONVERGED_WAIT")
    scenarios["Core-2"] = simulate(core, bars, breadth, both)
    base = scenarios["ignition"]
    for p in scenarios.values():
        p["deltaVsIgnition"] = {k: round(p[k]-base[k], 3) for k in ("totalReturnPct", "maxDrawdownPct", "sharpeRatio")}
    off = simulate(core, bars, breadth, both, daily_strategy_max_r=float("inf"), daily_total_max_r=float("inf"))
    steady = closed(groups["steady"])
    cut = breadth["days"][len(breadth["days"])//2]["date"]
    return dict(segment_stats(records), portfolios=scenarios, dailyBudget=dict(off=off, on=scenarios["Core-2"]),
                steadyWeeks=dict(all=weekly(steady), first=weekly([x for x in steady if x["signalDate"] < cut]),
                                 second=weekly([x for x in steady if x["signalDate"] >= cut]), splitDate=cut),
                short_pullback=short_pullback(groups["short"]), inventory_T=inventory_t([]),
                bottom=bottom_study(groups["bottom"], bars, breadth), boardStress=board_study(groups["board"], bars, breadth),
                assumptions=dict(capital=100000, dailyStrategyR=1.5, dailyTotalR=2, sectorLimit=1,
                                 probes="bottom/board: fixed 1R, trust disabled; paper only",
                                 board="Daily touch pool excludes one-word. Sealed volume cap 0.001%, adverse fills only proven weak/broken.",
                                 bottom="Same preselected pool; red bypass capped at 30%; washout requires right confirmation and volume <= previous 5-day mean",
                                 tail="PAPER_ONLY", inventory_T="No inference from daily extremes"))
