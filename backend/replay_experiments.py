"""Fixed-order counterfactual comparisons. No selection or tuning against returns."""
from .auction_execution import IDEAL, POST, CONFIRM_IMPACT
from .contract_matcher import evaluate_signal_contract
from .shadow_portfolio import simulate_shadow_portfolio, CORE_POSITIVE_STRATEGIES

METRICS = ("finalEquity", "totalReturnPct", "sharpeRatio", "maxDrawdownPct", "profitFactor",
           "totalTrades", "openPositionsCount", "maxUnderwaterDays", "winRate", "cagrPct")


def metrics(portfolio):
    return {k: portfolio.get(k) for k in METRICS}


def rematch(records, bars, breadth, mode, slip):
    days = {day["date"]: day for day in breadth["days"]}
    result = []
    for row in records:
        if row["strategy"] not in CORE_POSITIVE_STRATEGIES:
            continue
        ce = evaluate_signal_contract(row, bars[row["code"]], breadth_by_date=days,
                                      execution_mode=mode, slippage_side=slip)
        if row["contractEval"].get("gateBlocked"):
            ce["gateBlocked"] = True
        result.append({**row, "contractEval": ce})
    return result


def capital_scale_test(records, bars, breadth, risk=1.5):
    return [dict(initialCapital=capital, **metrics(simulate_shadow_portfolio(
        records, breadth, bars_by_code=bars, initial_capital=capital,
        risk_per_trade_pct=risk, include_strategies=CORE_POSITIVE_STRATEGIES)))
            for capital in (10000, 20000, 50000, 100000, 300000)]


def experiments(records, bars, breadth, capital, risk, stress, legacy=None):
    kwargs = dict(bars_by_code=bars, initial_capital=capital, risk_per_trade_pct=risk,
                  include_strategies=CORE_POSITIVE_STRATEGIES)

    def run(rows, **changes):
        return metrics(simulate_shadow_portfolio(rows, breadth, **kwargs, **changes))

    comparison = []
    for tier in stress:
        slip = tier["slippageSidePct"] / 100
        ideal = rematch(records, bars, breadth, IDEAL, slip)
        comparison.append({"slippageSidePct": tier["slippageSidePct"], IDEAL: run(ideal),
                           POST: metrics(tier)})
    out = dict(capitalScaleTest=capital_scale_test(records, bars, breadth, risk),
               executionComparison=comparison, confirmationImpactPct=CONFIRM_IMPACT * 100)
    if not legacy:
        return out

    # Isolate inventory/warmup on the original frozen set before rescanning the PIT universe.
    current = run(records)
    subtype_only = run(records, daily_strategy_max_r=float("inf"), daily_total_max_r=float("inf"))
    kwargs.update(subtype_gates=False, daily_strategy_max_r=float("inf"), daily_total_max_r=float("inf"))
    steps = []
    def add(label, stats):
        diff = stats["totalReturnPct"] - steps[-1]["totalReturnPct"] if steps else 0
        steps.append(dict(step=label, deltaPctPoints=round(diff, 2), **stats))

    add("saved", metrics(legacy["optimizationComparison"]["core2Shadow"]))
    if (legacy["startDate"], legacy["endDate"], legacy["shadowPortfolio"]["initialCapital"]) != (
            breadth["days"][0]["date"], breadth["days"][-1]["date"], capital):
        raise ValueError("baseline calendar or capital mismatch")
    original = legacy["records"]
    old = dict(production_gates=False, use_atr=False, real_lots=False)
    add("open_inventory", run(original, warmup_mode="legacy_paper_1r", **old))
    add("strict_warmup", run(original, **old))
    # No backwards use of EOD state: before this step the old health gate ignores state.
    regrouped = [{**r, "contractEval": {**r["contractEval"], "decisionState": r["marketState"]}}
                 for r in original if r["strategy"] in CORE_POSITIVE_STRATEGIES]
    add("decision_state_reporting", run(regrouped, **old))
    out["stateReclassification"] = {
        sk: sum(r["strategy"] == sk and ce["closed"] and not ce["gateBlocked"]
                and ce["decisionState"] != ce["entryState"]
                for r in regrouped for ce in [r["contractEval"]])
        for sk in CORE_POSITIVE_STRATEGIES}
    ideal = rematch(records, bars, breadth, IDEAL, .0012)
    add("cutoff_and_rescan", run(ideal, **old))
    add("production_trust_and_state", run(ideal, real_lots=False, use_atr=False))
    add("atr", run(ideal, real_lots=False))
    add("post_auction", run(records, real_lots=False))
    add("board_lots_fees", run(records))
    add("ignition_subtypes", subtype_only)
    add("shared_daily_budget", current)
    out["core2Waterfall"] = steps
    return out
