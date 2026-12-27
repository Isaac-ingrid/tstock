"""Synthetic paper books, isolated accounts and fixed counterfactuals."""
import asyncio
import datetime as dt
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

from backend import app as api
from backend import strategy_ledger as ledger
from backend import intraday_capture as capture
from backend import strategy_validation as validation
from backend.paper_ledger import build_daily_paper_attribution, build_four_ledgers, daily_book
from backend.shadow_portfolio import compute_strategy_trust_gates, simulate_shadow_portfolio

DATES = [(dt.date(2025, 6, 9) + dt.timedelta(days=i)).isoformat() for i in range(10)]
DAYS = [dict(date=d, riskValve="GREEN", marketState="BROAD_RALLY", allowedCapPct=100) for d in DATES]


def trade(i, strategy="ignition", stage="CONVERGED_WAIT", gain=5, entry=1):
    return dict(id=str(i), code=str(600000+i), strategy=strategy, strategyVersion=strategy + ("-v3" if strategy == "ignition" else "-v2"),
                rotationStrictQualified=True, passedHardGate=True, decisionState="BROAD_RALLY",
                signalDate=DATES[entry-1], subType=stage, contractEval=dict(
                    fillStatus="FILLED", closed=True, decisionState="BROAD_RALLY", gateBlocked=False,
                    entryDate=DATES[entry], entryPrice=10., exitDate=DATES[entry+1], heldDays=1,
                    exitReason="TIME_STOP", netReturnPct=gain, rMultiple=gain/5,
                    exitPrice=10+gain/10, finalFillPrice=10+gain/10, riskPct=5.))


def portfolio(rows, **kw):
    return simulate_shadow_portfolio(rows, {"days": DAYS}, audit=True, **kw)


class Week3Tests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        env = patch.dict(os.environ, TSTOCK_DATA_DIR=temp.name)
        env.start()
        self.addCleanup(env.stop)

    def test_raw_eligible_l0_and_daily_bridge(self):
        passed, bad, missed = trade(1), trade(2), trade(3)
        bad["executablePlan"] = False
        missed["contractEval"].update(fillStatus="MISSED", closed=False, entryDate=None)
        rows = [passed, bad, missed]
        p = portfolio([passed])
        books = build_four_ledgers(rows, p)
        self.assertEqual(books["RawSignal"]["rejected"], 1)
        self.assertEqual(books["EligiblePaper"]["closed"], 1)
        self.assertEqual(books["PortfolioPaper"]["totalTrades"], 0)
        self.assertFalse(books["BrokerActual"]["authenticated"])
        bars = {r["code"]: [dict(date=DATES[1], close=11)] for r in rows}
        book = daily_book(rows, p, bars, DAYS[:2])
        self.assertEqual(book["statuses"], {"FILLED": 1, "MISSED": 1})
        self.assertEqual(build_daily_paper_attribution(book)["BrokerActual"]["fills"], [])
        log = dict(code=passed["code"], date=DATES[1], buy=10.1, qty=100, fee=5)
        out = build_daily_paper_attribution(book, vault_logs=[log])
        self.assertEqual(out["comparison"][0]["vsEligibleSlipPct"], 1)
        attr = out["attribution"]
        self.assertEqual(attr["brokerNet"], 85)
        self.assertEqual(attr["gate"], -100)
        self.assertAlmostEqual(sum(attr[k] for k in ("selection", "gate", "execution", "sizingAndExits", "manual")), 85)
        active = portfolio([passed], freeze_l0_daily_proxy=False)
        book = daily_book(rows, active, bars, DAYS[:2])
        cmp = build_daily_paper_attribution(book, vault_logs=[log])["comparison"][0]
        self.assertIsNotNone(cmp["vsPaperFee"])
        self.assertIsNotNone(cmp["vsPaperSlipPct"])

    def test_real_route_is_private_and_identity_bound(self):
        vaults = self.root / "vaults"
        vaults.mkdir()
        for name, code in (("alice", "600001"), ("bob", "600002")):
            (vaults / (name+".json")).write_text(json.dumps(dict(logs=[
                dict(date=DATES[1], code=code, buy=10, qty=100, fee=5)])))
        book = daily_book([], {"curve": []}, {}, DAYS[:2])

        async def request():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=api.app), base_url="http://localhost") as client:
                url = "/api/stock/paper_attribution?username=bob"
                with patch.object(api, "verify_session_token", return_value=None), patch.object(api, "load_user_vault") as read:
                    self.assertEqual((await client.get(url)).status_code, 401)
                    read.assert_not_called()
                for name, code in (("alice", "600001"), ("bob", "600002")):
                    with patch.object(api, "verify_session_token", return_value={"username": name}), patch.object(
                            api, "read_daily_paper", return_value=book):
                        res = await client.get(url)
                        self.assertEqual(res.status_code, 200)
                        self.assertIn("no-store", res.headers["cache-control"])
                        self.assertEqual([x["code"] for x in res.json()["BrokerActual"]["fills"]], [code])
                self.assertNotIn("BrokerActual", book)
        asyncio.run(request())

    def test_concurrent_cold_paper_reads_share_only_public_book(self):
        async def run():
            async def compute(*, cache_only):
                self.assertTrue(cache_only)
                await asyncio.sleep(0)
                return {"dailyPaper": {"date": DATES[1]}, "other": "not cached"}

            with patch.object(ledger, "_PERF_CACHE", {}), \
                    patch.object(ledger, "_get_strategy_performance_locked", side_effect=compute) as call:
                books = await asyncio.gather(*(ledger.read_daily_paper() for _ in range(12)))
                self.assertEqual(books, [{"date": DATES[1]}] * 12)
                call.assert_awaited_once_with(cache_only=True)
                self.assertEqual(ledger._PERF_CACHE["paper"][1], {"dailyPaper": books[0], "expectedBarDate": ledger._resolve_live_bar_freshness()[0]})
                self.assertNotIn("perf", ledger._PERF_CACHE)
                ledger.invalidate_strategy_perf_cache()
                await ledger.read_daily_paper()
                self.assertEqual(call.await_count, 2)
        asyncio.run(run())

    def test_suspended_mark_keeps_gate_attribution_without_future_bar(self):
        allowed, denied = trade(1), dict(trade(2), executablePlan=False)
        bars = {allowed["code"]: [dict(date=DATES[1], close=11)],
                denied["code"]: [dict(date=DATES[2], close=99), dict(date=DATES[1], close=float("nan")),
                                 dict(date=DATES[0], close=12), dict(date="2025-06-06", close=8)]}
        book = daily_book([allowed, denied], {"curve": []}, bars, DAYS[:2])
        self.assertEqual(book["marks"][denied["code"]], 12)
        attr = build_daily_paper_attribution(book)["attribution"]
        self.assertEqual((attr["selection"], attr["gate"]), (300, -200))
        bars[denied["code"]] = bars[denied["code"]][:1]
        self.assertNotIn(denied["code"], daily_book([denied], {"curve": []}, bars, DAYS[:2])["marks"])

    def test_parent_caps_nonlegacy_acute_decay_and_today(self):
        # Put the regime-specific losing cohort before the gains to isolate the daily cap from EWMA decay.
        hist = [trade(i, entry=2) for i in range(60)]
        for i, row in enumerate(hist):
            row["contractEval"]["decisionState"] = ("BROAD_RALLY", "STRUCTURAL_ROTATION", "BROAD_SELLOFF")[i % 3]
        def gates(live):
            parent = compute_strategy_trust_gates(hist, live, DAYS[0])["ignition"]
            return parent, parent["subTypeGates"]["CONVERGED_WAIT"]

        self.assertEqual(gates([])[1]["recR"], 1)
        for gain, expected in ((-4, "L0_FREEZE"), (-1, "L3_DECAY_DOWNGRADE")):
            live = [trade(i, stage="CONVERGED_WAIT" if i < 4 else "SHAKEOUT_READY", gain=gain)
                    for i in range(10)]
            parent, child = gates(live)
            self.assertEqual(parent["code"], expected)
            self.assertEqual(child["liveClosedCount"], 4)
            self.assertFalse(child["legacyVeto"] or child["inheritedLegacyVeto"])
            for k in ("code", "recR", "todayRecR"):
                self.assertEqual(child[k], parent[k])
            if gain == -4:
                self.assertIn("继承父策略冻结", child["reason"])
                self.assertIn("急性", child["reason"])
        hist.extend(trade(100+i, stage="SHAKEOUT_READY", gain=-6) for i in range(20))
        parent, child = gates([])
        self.assertEqual((parent["recR"], parent["todayRecR"]), (1., 0.))
        self.assertEqual((child["recR"], child["todayRecR"]), (1., 0.))

    def test_parent_veto_child_veto_and_paper_thaw(self):
        hist = [trade(i) for i in range(20)]
        rows = hist + [trade(40, entry=4), trade(41, stage="SHAKEOUT_READY", entry=4)]
        p = portfolio(rows)
        self.assertEqual([x["code"] for x in p["curve"][4]["orders"]], ["600040"])
        old = [dict(trade(i, gain=-4), legacyMissingMeta=True) for i in range(12)]
        def trust(live):
            return compute_strategy_trust_gates(hist, live, legacy_live_records=old)["ignition"]
        g = trust([])
        self.assertTrue(g["legacyVeto"])
        self.assertTrue(g["subTypeGates"]["SHAKEOUT_READY"]["inheritedLegacyVeto"])
        self.assertFalse(g["subTypeGates"]["SHAKEOUT_READY"]["legacyVeto"])
        self.assertTrue(all(v["recR"] == 0 for v in g["subTypeGates"].values()))
        g = trust([trade(i, stage="SHAKEOUT_READY") for i in range(20)])
        self.assertFalse(g["legacyVeto"])
        self.assertTrue(g["subTypeGates"]["CONVERGED_WAIT"]["legacyVeto"])
        self.assertFalse(trust(hist)["subTypeGates"]["CONVERGED_WAIT"]["legacyVeto"])

    def test_daily_limits_and_sector(self):
        same = [trade(i) for i in range(4)]
        def orders(rows, **kw):
            return portfolio(rows, freeze_l0_daily_proxy=False, **kw)["curve"][1]["orders"]
        used = sum(x["usedR"] for x in orders(same))
        self.assertGreater(used, 1.)
        self.assertLessEqual(used, 1.5)
        self.assertEqual(len(orders(same, daily_strategy_max_r=0)), 0)
        mixed = same[:2]+[trade(7, "steady"), trade(8, "steady")]
        self.assertLessEqual(sum(x["usedR"] for x in orders(mixed)), 2.)
        self.assertEqual(len(orders([dict(x, hybk="bank") for x in same])), 1)
        self.assertEqual(len(orders(same, daily_total_max_r=5, daily_strategy_max_r=5)), 4)

    def test_batches_and_paper_probes(self):
        rows = [trade(i, "steady") for i in range(3)]
        self.assertEqual(validation.weekly(validation.closed(rows))["weeks"], 1)
        rows += [dict(trade(i, "bottom", gain=-5), rightSideConfirm=True,
                      decisionState="WASHOUT_BOUNCE", volumeRatio5=.8) for i in range(4, 6)]
        result = validation.validate(rows, {}, {"days": DAYS})
        self.assertEqual(len(result["portfolios"]), 4)
        self.assertEqual(result["portfolios"]["Core-2"]["deltaVsIgnition"]["totalReturnPct"], 0)
        self.assertEqual(len(result["bottom"]), 3)
        for scenario in result["bottom"].values():
            self.assertLess(scenario["p5Pct"], 0)
            self.assertGreater(scenario["maxLossStreak"], 0)
            self.assertIn("2025", scenario["byExitYear"])
        self.assertIn("deltaVsIgnition", result["portfolios"]["Core-2"])

    def test_pullback_and_t(self):
        x = trade(1, "short")
        x["contractEval"]["exitReason"] = "STOP_GAP_OPEN"
        metrics = validation.short_pullback([x])
        self.assertGreater(metrics["net100SharesPct"]["0.12"], metrics["net100SharesPct"]["0.25"])
        self.assertEqual(metrics["gapStops"], 1)
        t = dict(code="600001", date=DATES[1], qty=100, buy=10, sell=11, fee=11)
        self.assertIsNone(validation.inventory_t([dict(t, high=20, low=1)])["tAlphaNet"])
        self.assertEqual(validation.inventory_t([dict(t, dir=d) for d in ("正T", "倒T")])["tAlphaNet"], 178)
        self.assertIsNone(validation.inventory_t([dict(t, dir="正T", sellDate=DATES[2])])["tAlphaNet"])

    def test_micro_contract(self):
        def sample(point):
            stamp = capture._target(DATES[0], "600111", point)
            return dict(code="600111", signalDate=DATES[0], point=point, sourceAt=stamp.isoformat(),
                        flowStart=(stamp-dt.timedelta(minutes=30)).isoformat(), flowEnd=stamp.isoformat(),
                        price=10, vwap=10, amount=1000, bid1=9.99, ask1=10, netFlow30m=-30)
        cutoff = capture._target(DATES[0], "600111", "10:00")
        with self.assertRaisesRegex(ValueError, "future"):
            capture.capture(sample("10:00"), data_dir=self.root, now=cutoff-dt.timedelta(seconds=1))
        for point in capture.TAIL + capture.EXIT:
            capture.capture(sample(point), data_dir=self.root, now=cutoff)
            with (self.root / "intraday_paper" / DATES[0] / "600111.jsonl").open("a") as stream:
                stream.write("\n  \t\n")
        self.assertEqual(len(capture.read_snapshots(DATES[0], "600111", as_of=cutoff, data_dir=self.root)), 7)
        as_of = capture._target(DATES[0], "600111", "14:40")
        self.assertEqual(len(capture.read_snapshots(DATES[0], "600111", data_dir=self.root, as_of=as_of)), 2)
        for r in (dict(sample("14:40"), sourceAt=sample("14:50")["sourceAt"]),
                  dict(sample("10:00"), high=20), dict(sample("10:00"), close=11),
                  dict(sample("10:00"), code="../bad"), dict(sample("10:00"), price=float("nan"))):
            with self.assertRaises(ValueError):
                capture.validate_snapshot(r)
        with self.assertRaises(ValueError):
            capture.capture(sample("14:40"), data_dir=self.root, now=cutoff)

    def test_board_stress(self):
        rows = [dict(trade(1, "board", "RUSH"), dayVolLots=1000),
                dict(trade(2, "board", "BROKEN_BOARD", -8), isBrokenBoard=True)]
        scenarios = validation.board_study(rows, {}, {"days": DAYS})
        self.assertEqual(scenarios["optimistic"]["contract"]["closed"], 2)
        self.assertEqual(scenarios["volume_capped"]["contract"]["closed"], 1)
        self.assertEqual(scenarios["adverse_selection"]["contract"]["meanNetPct"], -8)
        self.assertLess(scenarios["adverse_selection"]["portfolio"]["maxDrawdownPct"], 0)
