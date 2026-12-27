"""Execution invariants. Synthetic data only, including all ledger writes."""
import datetime as dt
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import strategy_ledger as ledger
from backend.contract_matcher import build_signal_contract, evaluate_signal_contract
from backend.contract_versioning import eligible, short_zone, stamp
from backend.execution_costs import affordable, order_fee, risk_distance, settle, tp1_shares
from backend.replay_experiments import capital_scale_test
from backend.shadow_portfolio import (build_five_state_breakdown, compute_strategy_trust_gates,
                                      simulate_shadow_portfolio)


DATES = [(dt.date(2026, 6, 1) + dt.timedelta(days=i)).isoformat() for i in range(26)]
DAYS = [dict(date=d, riskValve="GREEN", marketState="BROAD_RALLY", allowedCapPct=100) for d in DATES]
BARS = [dict(date=d, open=10., high=10.3, low=9.9, close=10.2, vol=100) for d in DATES]
BARS[0]["close"] = 10.
SIG = dict(strategy="ignition", code="600001", id="s", signalDate=DATES[0], refPrice=10., buy=10.,
           rotationStrictQualified=True, score=88)


def trade(code="600001", tp=2, exit_day=7):
    return dict(SIG, code=code, contractEval=dict(
        fillStatus="FILLED", closed=True, decisionState="BROAD_RALLY", entryState="BROAD_SELLOFF",
        entryDate=DATES[1], entryPrice=10., riskPct=3., exitPrice=11., finalFillPrice=11.5,
        tp1FillPrice=10.5, tp1Date=DATES[tp], tp1Hit=True, tp1Weight=.5, tp1NetPct=4.6,
        exitDate=DATES[exit_day], netReturnPct=9.6, rMultiple=3.2))


def run(rows, n=26, **opts):
    return simulate_shadow_portfolio(rows, {"days": DAYS[:n]}, audit=True, return_full_curve=True,
                                     bars_by_code={x["code"]: BARS[:n] for x in rows}, **opts)


class ExecutionTests(unittest.TestCase):
    def setUp(self):
        sandbox = tempfile.TemporaryDirectory()
        self.addCleanup(sandbox.cleanup)
        self.root = Path(sandbox.name)
        env = patch.dict(os.environ, {"TSTOCK_DATA_DIR": sandbox.name})
        env.start()
        self.addCleanup(env.stop)

    def test_prefix_exact_including_delayed_tp1_and_unclosed(self):
        long = [trade(), trade("600002", tp=6, exit_day=13), trade("600003", tp=3, exit_day=4)]
        short = [trade(), trade("600002", tp=6, exit_day=13), trade("600003", tp=3, exit_day=4)]
        for row in short[:2]:
            row["contractEval"].update(closed=False, exitDate=None, exitPrice=None,
                                       finalFillPrice=None, netReturnPct=None, rMultiple=None)
        short[1]["contractEval"].update(tp1Date=None, tp1Hit=False, tp1FillPrice=None)
        opts = dict(warmup_mode="legacy_paper_1r", initial_capital=10000)
        a, b, c = run(short, 6, **opts), run(long, 26, **opts), run(long, 6, **opts)
        self.assertEqual(a["curve"], b["curve"][:6])
        self.assertEqual(a["curve"], c["curve"])
        self.assertEqual(a["totalTrades"], 1)
        self.assertEqual(a["openPositionsCount"], 2)
        self.assertEqual([p["shares"] for p in a["openPositions"]], [200, 300])
        self.assertEqual(a["curve"][-1]["paperCount"]["ignition"], 1)
        self.assertEqual(a["finalEquity"], round(a["curve"][-1]["cash"] + 500 * 10.2, 2))
        self.assertEqual(b["curve"][-1]["paperCount"]["ignition"], 3)

    def test_cash_and_board_lot_conservation(self):
        self.assertEqual([tp1_shares(n) for n in (100, 200, 300, 400)], [0, 100, 100, 200])
        self.assertEqual(order_fee(1000), 5.01)
        self.assertEqual(order_fee(1000, True), 5.51)
        self.assertEqual(affordable(100, 10, 1005, 0), 0)
        for cash, quantities in [(4000, [100, 100]), (10000, [300, 100, 200])]:
            p = run([trade()], initial_capital=cash, warmup_mode="legacy_paper_1r")
            orders = [leg for d in p["curve"] for leg in d["orders"]]
            self.assertEqual([leg["shares"] for leg in orders], quantities)
            self.assertTrue(all(leg["fee"] >= 5 for leg in orders))
            self.assertTrue(all(d["cash"] >= 0 for d in p["curve"]))
            self.assertEqual(p["finalEquity"], round(cash + sum(x["cashDelta"] for x in orders), 2))
            self.assertEqual(p["recentTrades"][0]["netPnl"], round(p["finalEquity"] - cash, 2))

    def test_strict_l0_and_paper_thaw(self):
        rows = [trade(str(600001+i)) for i in range(20)]
        late = trade("600028", 10, 12)
        late["contractEval"]["entryDate"] = DATES[8]
        late["signalDate"] = DATES[7]
        result = run(rows + [late])
        self.assertEqual(result["curve"][1]["orders"], [])
        self.assertEqual(result["curve"][7]["paperCount"]["ignition"], 20)
        self.assertEqual(result["curve"][8]["decisions"][0]["sizeMultiplier"], .5)
        self.assertEqual(result["totalTrades"], 1)
        self.assertEqual(result["curve"][:6], run(rows + [late], 6)["curve"])

    def test_atr_and_capital_scale(self):
        bars = [dict(b, high=11, low=9, close=10) for b in BARS]
        candidate = dict(strategy="ignition", entryPrice=10, entryDate=DATES[15], stopPrice=9.7)
        self.assertEqual(risk_distance(candidate, bars), 10)
        rows = [trade(str(600001+i)) for i in range(20)]
        late = trade("600028", 18, 19)
        late["contractEval"].update(entryDate=DATES[15], stopPrice=9.7)
        late["signalDate"] = DATES[14]
        result = simulate_shadow_portfolio(rows + [late], {"days": DAYS}, audit=True,
                                           bars_by_code={"600028": bars})
        self.assertEqual(result["curve"][15]["orders"][0]["shares"], 700)
        self.assertEqual(risk_distance(dict(candidate, stopPrice=10), []), 3)
        self.assertEqual(risk_distance(dict(candidate, strategy="tail", stopPrice=10), []), 2)
        self.assertEqual([x["initialCapital"] for x in capital_scale_test([trade()], {}, {"days": DAYS})],
                         [10000, 20000, 50000, 100000, 300000])

    def test_legacy_veto_only_and_recovery(self):
        hist = [trade() for _ in range(25)]
        old = [dict(trade(), legacyMissingMeta=True) for _ in range(13)]
        for row in old:
            row["contractEval"].update(netReturnPct=-3.61, rMultiple=-0.8)
        new = [dict(trade(), strategyVersion="ignition-v3") for _ in range(20)]

        def gate(rows):
            return compute_strategy_trust_gates(hist, rows, legacy_live_records=old)["ignition"]

        self.assertGreater(compute_strategy_trust_gates(hist, [])["ignition"]["recR"], 0)
        for n in (0, 19):
            g = gate(new[:n])
            self.assertEqual((g["code"], g["recR"], g["todayRecR"]), ("L0_FREEZE", 0, 0))
            self.assertEqual(g["liveClosedCount"], n)
            self.assertIn("防版本洗白", g["reason"])
        self.assertTrue(gate([dict(r, strategyVersion="ignition-v2") for r in new])["legacyVeto"])
        self.assertFalse(gate(new)["legacyVeto"])
        self.assertGreater(gate(new)["recR"], 0)
        for row in new[-6:]:
            row["contractEval"].update(netReturnPct=-20, rMultiple=-6)
        self.assertTrue(gate(new)["legacyVeto"])
        winners = [dict(trade(), legacyMissingMeta=True) for _ in range(25)]
        g = compute_strategy_trust_gates([], winners, legacy_live_records=winners)["ignition"]
        self.assertEqual((g["liveClosedCount"], g["recR"]), (0, 0))

    def test_legacy_observers_and_six_trade_sentinel(self):
        old = [dict(trade(), strategy="short", legacyMissingMeta=True, action="观察") for _ in range(6)]
        for row in old:
            row["contractEval"].update(netReturnPct=-1, rMultiple=-.25)
        def gate():
            return compute_strategy_trust_gates([], [], legacy_live_records=old)["short"]
        self.assertEqual(gate()["legacyClosedCount"], 0)
        for row in old:
            row["action"] = "按计划挂单"
        self.assertTrue(gate()["legacyVeto"])
        old[0]["contractEval"]["gateBlocked"] = True
        self.assertFalse(gate()["legacyVeto"])
        evaluated = ledger._evaluate_signal_record(SIG, BARS)
        self.assertEqual(compute_strategy_trust_gates([], [], legacy_live_records=[evaluated])
                         ["ignition"]["legacyClosedCount"], 1)

    def test_calendar_gap_settles_both_legs_once(self):
        for split in (False, True):
            pos = dict(code="600001", shares=300, remainingShares=300, debit=3005.03,
                       oneR=100, slip=0, tp1Date=DATES[2], tp1FillPrice=11,
                       exitDate=DATES[4], finalFillPrice=12)
            orders = []
            credit = settle(pos, DATES[3], orders) if split else 0
            credit += settle(pos, DATES[5], orders)
            self.assertEqual([(o["side"], o["shares"]) for o in orders], [("TP1", 100), ("EXIT", 200)])
            self.assertEqual(pos["remainingShares"], 0)
            self.assertAlmostEqual(credit, 3500 - order_fee(1100, True) - order_fee(2400, True))
            self.assertAlmostEqual(pos["netPnl"], credit - pos["debit"])

    def test_direct_final_fill_daily_and_minutes(self):
        bars = BARS[:2] + [dict(BARS[2], open=10.2, low=9.95, high=10.7, close=9.985)]
        minutes = [dict(BARS[1], time="09:30"), dict(bars[2], time="10:00")]
        for mb in (None, minutes):
            result = evaluate_signal_contract(SIG, bars, intraday_bars=mb)
            self.assertTrue(result["tp1Hit"])
            self.assertEqual(result["finalFillPrice"], round(9.985, 2))
            contract = dict(build_signal_contract(SIG), tp1Weight=1.)
            with patch("backend.contract_matcher.build_signal_contract", return_value=contract):
                full = evaluate_signal_contract(SIG, bars, intraday_bars=mb)
            self.assertTrue(full["closed"])
            self.assertEqual(full["finalFillPrice"], full["tp1FillPrice"])
        self.assertIsNone(evaluate_signal_contract(SIG, BARS[:2])["finalFillPrice"])

    def test_post_auction_execution(self):
        minutes = [dict(date=DATES[1], time=time, open=px) for time, px in
                   [("09:25", 10), ("09:30", 10.05), ("09:31", 10.09)]]
        for delay, px in [(0, 10.05), (30, 10.09), (60, 10.09)]:
            res = evaluate_signal_contract(SIG, BARS, intraday_bars=minutes, delay_seconds=delay)
            self.assertEqual(res["entryPrice"], px)
            self.assertLess(res["auctionFinalAt"], res["submittedAt"])
            self.assertLessEqual(res["submittedAt"], res["fillAt"])
        self.assertEqual(evaluate_signal_contract(SIG, BARS, intraday_bars=minutes[:1])["fillStatus"],
                         "UNFILLED_POST_AUCTION")
        for close in (9.95, 10.22):
            bars = [BARS[0], dict(BARS[1], close=close)]
            self.assertEqual(evaluate_signal_contract(SIG, bars)["effectiveEntryPrice"], 10.01)
        self.assertEqual(evaluate_signal_contract(SIG, BARS, execution_mode="legacy_open_ideal")["entryPrice"], 10)
        self.assertEqual(evaluate_signal_contract(SIG, [BARS[0], dict(BARS[1], high=10, close=9.9)])["fillStatus"], "FILLED")
        self.assertEqual(evaluate_signal_contract(SIG, BARS, confirmation_impact=.10)["fillStatus"],
                         "UNFILLED_POST_AUCTION")
        locked = [BARS[0], dict(BARS[1], open=11, high=11, low=11, close=11)]
        self.assertEqual(evaluate_signal_contract(SIG, locked)["fillStatus"], "BLOCKED_LIMIT_UP")

    def test_decision_not_eod(self):
        by_date = {b["date"]: b for b in DAYS}
        by_date[DATES[1]] = dict(DAYS[1], marketState="BROAD_SELLOFF")
        res = evaluate_signal_contract(SIG, BARS, breadth_by_date=by_date)
        self.assertEqual(res["decisionState"], "BROAD_RALLY")
        self.assertEqual(res["eodState"], "BROAD_SELLOFF")
        stats = compute_strategy_trust_gates([trade()], [], DAYS[0])
        self.assertEqual(stats["ignition"]["todayEnvStats"]["count"], 1)
        groups = build_five_state_breakdown([trade()], {"days": DAYS})["byStrategyState"]["ignition"]
        self.assertEqual(groups["BROAD_RALLY"]["count"], 1)
        self.assertEqual(groups["BROAD_SELLOFF"]["count"], 0)

    def test_versions_and_first_snapshot(self):
        signals = {}
        ledger._upsert_signal(signals, SIG)
        ledger._upsert_signal(signals, dict(SIG, buy=9, score=40, latestPrice=11), True)
        row = signals["s"]
        self.assertEqual(row["initialSnapshot"]["score"], 88)
        self.assertEqual(row["buy"], 10)
        self.assertEqual(row["latestPrice"], 11)
        self.assertFalse(eligible(stamp(dict(SIG, rotationStrictQualified=None), 1)))
        self.assertTrue(ledger._evaluate_signal_record(SIG, BARS)["legacyMissingMeta"])
        for name in ("strategyVersion", "universeVersion", "featureVersion", "executionContractVersion",
                     "asOf", "decisionState", "selectionRank", "eligibilityReasons"):
            self.assertIn(name, row)

    def test_node_ingestion_and_observation_isolation(self):
        date = "2026-12-11"
        (self.root / ("plan-" + date + ".json")).write_text(json.dumps(dict(
            date=date, env=dict(level="WARN", rotationGate=dict(fiveState="STRUCTURAL_ROTATION")),
            rows=[dict(code="600001", pc=10, action="观察，不挂单", rotationStrictPass=True),
                  dict(code="600002", pc=10, action="按计划挂单", rotationStrictPass=True)])))
        (self.root / ("steady-" + date + ".json")).write_text(json.dumps(dict(
            date=date, top=[dict(code="600003", close=10, passedHardGate=True)])))
        (self.root / "ashare_universe.json").write_text(json.dumps([["sh600003", "name", "sector"]]))
        signals = {}
        with patch.object(ledger, "ENGINE_OUT_DIR", str(self.root)), patch.object(ledger, "DATA_DIR", str(self.root)):
            ledger._ingest_node_engine_outputs_sync(signals, date)
        denied, accepted, steady = signals.values()
        self.assertFalse(eligible(denied))
        missing = dict(accepted, rotationStrictPass=None, contractEval=trade()["contractEval"])
        self.assertEqual(compute_strategy_trust_gates([], [missing])["short"]["liveClosedCount"], 0)
        self.assertTrue(eligible(accepted))
        self.assertEqual((accepted["buyLo"], accepted["buyHi"]), short_zone(10))
        self.assertEqual((steady["env"], steady["hybk"]), ("WARN", "sector"))
        denied["contractEval"] = trade()["contractEval"]
        self.assertEqual(compute_strategy_trust_gates([], [denied])["short"]["liveClosedCount"], 0)
