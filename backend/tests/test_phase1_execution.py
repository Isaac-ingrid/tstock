"""Execution, trust, capture and admission regressions. No live provider or vault."""
import asyncio
from contextlib import redirect_stderr, redirect_stdout
from datetime import timedelta
from io import StringIO
import json
import os
import subprocess
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

from backend import execution_costs as costs, intraday_capture as capture, shadow_portfolio as shadow
from backend.contract_matcher import evaluate_signal_contract
from backend.contract_versioning import evaluate_ignition_rotation_gate as rotation, stamp
from backend.ignition_regime import fetch_macro_context, apply_regime_hysteresis_filter
from backend.paper_ledger import _actual, daily_book, build_daily_paper_attribution
from backend.readiness_audit import _reconciled_days, _pilot
from backend.tests.test_week2_execution import BARS, SIG
from backend.tests.test_week3_validation import DAYS, DATES, trade, portfolio
from scripts import run_week4_drills as drills


class ExecutionRegression(unittest.TestCase):
    def test_minute_utc_none_volume_and_empty(self):
        self.assertEqual(evaluate_signal_contract(SIG, BARS, intraday_bars=[]),
                         evaluate_signal_contract(SIG, BARS))
        bars = [dict(datetime=BARS[1]["date"]+"T01:30:00Z", open=10.034, volume=None, vol=1),
                dict(datetime=BARS[2]["date"]+"T01:30:00Z", open=9, low=9)]
        result = evaluate_signal_contract(SIG, BARS[:2], intraday_bars=bars)
        self.assertEqual(result["entryPrice"], 10.03)
        self.assertTrue(result["fillAt"].endswith("09:30:00+08:00"))
        self.assertEqual(evaluate_signal_contract(SIG, BARS, intraday_bars=bars)["exitReason"], "HARD_STOP")
        bars[0]["volume"] = 0
        self.assertEqual(evaluate_signal_contract(SIG, BARS, intraday_bars=bars)["fillStatus"],
                         "UNFILLED_POST_AUCTION")
        for impact in (-1, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                evaluate_signal_contract(SIG, BARS, confirmation_impact=impact)

    def test_weights_and_invalid_budget(self):
        self.assertEqual([costs.tp1_shares(n) for n in (100, 300)], [0, 100])
        for weight, shares in ((.6, [300, 200]), (1., [500])):
            pos = dict(code="600001", shares=500, remainingShares=500, tp1Weight=weight, tp1Date=DATES[1],
                       exitDate=DATES[2], tp1FillPrice=11, finalFillPrice=12, debit=5005, oneR=50, slip=0)
            orders = []
            funds = sum(costs.settle(pos, day, orders) for day in DATES[1:3])
            self.assertEqual([o["shares"] for o in orders], shares)
            self.assertEqual(pos["finalProceeds"], costs.cents(funds))
            self.assertEqual(pos["netPnl"], costs.cents(funds-5005))
            if weight == 1:
                self.assertEqual(funds, costs.order("TP1", 11, 500, 0)["cashDelta"])
        for key, value in (("cash", 0), ("price", -1), ("shares", 0), ("shares", 101),
                           ("cash", float("inf")), ("slip", float("nan")), ("price", None)):
            inputs = dict(shares=500, price=10, cash=8000, slip=.001)
            inputs[key] = value
            self.assertEqual(costs.affordable(**inputs), 0)

    def test_overdue_exit_before_next_open_and_old_price_fields(self):
        first, second = trade(1), trade(2, entry=3)
        first["contractEval"].update(fillCapShares=None, tp1Date=DATES[2], tp1Weight=.6, exitPrice=None,
                                     lastClosePx=11, finalFillPrice=None)
        result = shadow.simulate_shadow_portfolio([first, second], {"days": DAYS[:2]+DAYS[3:]},
            audit=True, freeze_l0_daily_proxy=False, max_positions=1)
        self.assertEqual([(o["side"], o["price"]) for o in result["curve"][2]["orders"]],
                         [("TP1", 10), ("EXIT", 11), ("BUY", 10)])

    def test_sparse_history_and_no_seed_legacy_thaw(self):
        old = [dict(trade(i, gain=-5), legacyMissingMeta=True) for i in range(12)]
        seed = trade(99)
        seed["contractEval"]["exitDate"] = "2025-05-30"
        rows = [trade(i) for i in range(20)]
        def enters(history, records, losses):
            p = portfolio(records+[trade(45, entry=4)], prior_records=history, legacy_live_records=losses)
            return bool(p["curve"][4]["orders"])
        self.assertFalse(enters([], rows[:19], old))
        self.assertTrue(enters([], rows, old))
        self.assertTrue(enters([seed], rows[:19], []))
        self.assertFalse(enters([seed], rows[:19], old))
        self.assertTrue(enters([seed], rows, old))

    def test_daily_gate_cache_parent_child_and_state_caps(self):
        rows = [trade(i) for i in range(20)]
        for strategy in ("steady", "ignition"):
            hist = [trade(i, strategy) for i in range(20)]
            for state, valve, cap in [("BROAD_SELLOFF", "GREEN", .5 if strategy == "steady" else 0),
                                      ("BROAD_SELLOFF", "RED", 0), ("UNKNOWN", "GREEN", 0), (None, "GREEN", 0)]:
                gates = shadow.compute_strategy_trust_gates(hist, [], dict(marketState=state, riskValve=valve))
                self.assertEqual(gates[strategy]["todayRecR"], cap)
        for parent, child in ((.4, .25), (.25, .4)):
            gate = dict(code="L2", recR=1, todayRecR=parent, subTypeGates={
                "CONVERGED_WAIT": dict(code="L2", recR=1, todayRecR=child)})
            with patch.object(shadow, "compute_strategy_trust_gates", return_value={"ignition": gate}) as compute:
                result = portfolio(rows + [trade(i, entry=4) for i in (25, 26)])
                self.assertEqual(compute.call_count, 1)
                self.assertEqual([d["sizeMultiplier"] for d in result["curve"][4]["decisions"]], [.25, .25])

    def test_ignition_regimes_and_provenance(self):
        self.assertEqual(rotation("BROAD_RALLY", 0, False, -3, False), (True, "BROAD_RALLY_EXEMPT"))
        for state in ("BROAD_SELLOFF", "UNKNOWN", None):
            self.assertFalse(rotation(state, 99, True, 10, True)[0])
        self.assertTrue(rotation("STRUCTURAL_ROTATION", 80, True, .8, False)[0])
        self.assertFalse(rotation("STRUCTURAL_ROTATION", 79, True, 2, True)[0])
        for state in ("CLIMAX_TRANSITION", "WASHOUT_BOUNCE", "BEAR_STRICT"):
            self.assertFalse(rotation(state, 81, True, 2, False)[0])
            self.assertTrue(rotation(state, 82, True, 1.2, False)[0])
        macro = dict(structure="RANGE", marketState="BROAD_RALLY")
        with patch("backend.limitup.get_limitup_pool", return_value={"macroTiming": macro}), patch(
                "backend.ignition_regime.update_macro_fallback"):
            self.assertEqual(asyncio.run(fetch_macro_context(None, DATES[0]))[0], macro)
        rows, *_ = apply_regime_hysteresis_filter([dict(code="600001", stage="CONVERGED_WAIT", **macro)],
            baseline_codes=set(), hysteresis_codes=set(), failure_reasons={}, regime_mode="BULL_NORMAL",
            regime_label="", sh_chg_1d=0, sh_chg_5d=0)
        self.assertTrue(rows[0]["rotationStrictQualified"])
        self.assertEqual(rows[0]["rotationGateTag"], "BROAD_RALLY_EXEMPT")
        self.assertEqual(stamp(SIG, 1)["strategyVersion"], "ignition-v3")
        self.assertEqual(stamp(dict(SIG, strategyVersion="ignition-v2"), 1)["strategyVersion"], "ignition-v2")

    def test_pair_evidence_and_symbol_normalization(self):
        row = trade(1)
        day = DATES[1]
        book = daily_book([row], portfolio([row], freeze_l0_daily_proxy=False),
                          {row["code"]: [dict(date=day, close=11)]}, DAYS[:2])
        buy = dict(source="broker_import", code="sh600001", date=day, qty=100, buy=10, fee=5)
        self.assertEqual([r["code"] for r in _actual([dict(buy, code=c) for c in
            ("sh600001", "000001.SZ", "bj920001", "bad", "60001", "x600001")], day)],
            ["600001", "000001", "920001"])
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            def count(report):
                report.update(reviewed=True, accountId="a")
                (root/"paper_broker_reconciliation.json").write_text(json.dumps(dict(accountId="a", reports=[report])))
                return _reconciled_days(root, day)[0]
            for direction in ("正T", "倒T"):
                pair = dict(buy, dir=direction, sell=11)
                report = build_daily_paper_attribution(book, vault_logs=[buy, pair])
                self.assertEqual(count(report), 1)
                for key, value in (("dir", "x"), ("buy", 0), ("sell", -2), ("qty", 0), ("fee", float("nan")),
                                   ("date", DATES[0])):
                    with patch.dict(report["BrokerActual"]["fills"][1], {key: value}):
                        self.assertEqual(count(report), 0)
                self.assertEqual(count(build_daily_paper_attribution(book, vault_logs=[pair])), 0)

    def test_limit_book_evidence(self):
        now = capture._target(DATES[0], "600001", "14:30")
        row = dict(code="600001", signalDate=DATES[0], point="14:30", sourceAt=now.isoformat(),
                   flowStart=(now-timedelta(minutes=30)).isoformat(), flowEnd=now.isoformat(),
                   price=10, amount=50, vwap=10, netFlow30m=0, bid1=9.99, ask1=10)
        for changes, side, spread in [({}, None, .01), (dict(bid1=10, ask1=0, limitUpPrice=10), "UP", None),
                                      (dict(bid1=0, limitDownPrice=10), "DOWN", None)]:
            result = capture.validate_snapshot(dict(row, **changes), now=now)
            self.assertEqual((result["limitSide"], result["spread"]), (side, spread))
        for changes in (dict(bid1=0), dict(ask1=0), dict(bid1=0, ask1=0), dict(bid1=-1), dict(ask1=9),
                        dict(code=1), dict(signalDate=1), dict(flowStart=1), dict(bid1=0, limitDownPrice=9.99)):
            with self.assertRaises(ValueError):
                capture.validate_snapshot(dict(row, **changes), now=now)
        with self.assertRaises(ValueError):
            capture.validate_snapshot(row, now=now.replace(tzinfo=None))

    def test_capture_across_processes(self):
        now = capture._target(DATES[0], "600001", "14:30")
        row = dict(code="600001", signalDate=DATES[0], point="14:30", sourceAt=now.isoformat(),
                   flowStart=(now-timedelta(minutes=30)).isoformat(), flowEnd=now.isoformat(),
                   price=10, amount=50, vwap=10, netFlow30m=0, bid1=10, ask1=0, limitUpPrice=10)
        with tempfile.TemporaryDirectory() as folder:
            processes = [subprocess.Popen(
                [sys.executable, "-m", "backend.intraday_capture"], cwd=Path(__file__).resolve().parents[2],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                env={**os.environ, "TSTOCK_DATA_DIR": folder, "PYTHONUTF8": "1"},
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) for _ in range(3)]
            for proc in processes:
                proc.stdin.write(json.dumps(row).encode())
                proc.stdin.close()
                proc.stdin = None
            results = [proc.communicate(timeout=15) for proc in processes]
            self.assertEqual(sum(p.returncode == 0 for p in processes), 1, results)
            self.assertEqual(sum(b"point already frozen" in err for _, err in results), 2)
            saved = capture.read_snapshots(DATES[0], "600001", as_of=now, data_dir=folder)
            self.assertEqual([x["limitSide"] for x in saved], ["UP"])

    def test_cli_and_pilot_errors(self):
        with patch("backend.readiness_audit.subprocess.run", return_value=SimpleNamespace(
                returncode=1, stderr=b"pilot diagnostic")):
            with self.assertRaisesRegex(ValueError, "pilot diagnostic"):
                _pilot()
        for engineering, forward, flag, code in [(False, True, "", 1), (True, False, "", 0),
                (True, False, "--require-engineering-pass", 0), (True, False, "--require-pilot-ready", 1),
                (True, True, "--require-pilot-ready", 0)]:
            report = dict(engineeringGate=dict(passed=engineering, checks={}), forwardSampleGate=dict(passed=forward))
            with (patch.object(sys, "argv", ["drills"]+([flag] if flag else [])), patch.object(
                    drills, "evaluate_live_readiness", return_value=report), patch.object(
                    drills.subprocess, "run", return_value=SimpleNamespace(returncode=0)), patch.object(
                    drills, "digest", return_value="stable"), patch.object(Path, "exists", return_value=True),
                    redirect_stderr(StringIO()), redirect_stdout(StringIO())):
                self.assertEqual(drills.main(), code)
