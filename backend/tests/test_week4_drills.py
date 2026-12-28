"""Week 4. All mutable fixtures live in temporary directories."""
import asyncio
import json
import os
import sys
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

import httpx

from backend import strategy_ledger as ledger
from backend.app import app
from backend.auth import derive_scram_credentials, compute_scram_proof
from backend.contract_matcher import evaluate_signal_contract
from backend.market_breadth import save_cached_symbol_bars
from backend.shadow_portfolio import simulate_shadow_portfolio, compute_strategy_trust_gates
from backend.readiness_audit import _trust_locks, _samples, _reconciled_days, verdict, evaluate_live_readiness
from backend.contract_versioning import stamp
from backend.trade_calendar import is_trade_day
from backend.tests.test_week2_execution import BARS, DAYS, SIG as BASE_SIG
from backend.tests.test_week3_validation import (
    DATES, DAYS as PAPER_DAYS, daily_book, portfolio, trade, build_daily_paper_attribution,
)


SIG = stamp(BASE_SIG, 1)


async def vault_bridge():
    """JSON lines transport for the Node hook drill. Never bind a TCP port."""
    with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, TSTOCK_DATA_DIR=tmp):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                     base_url="http://localhost") as client:
            salt, key, stored = derive_scram_credentials("alice", "DrillOnly428")
            res = await client.post("/api/auth/setup_owner", json={
                "username": "alice", "salt": salt, "storedKey": stored})
            res.raise_for_status()
            url = "/api/user/vault"
            snapshot = None
            for line in sys.stdin:
                op, body = json.loads(line)
                if op == "login":
                    challenge = await client.get("/api/auth/challenge?username=alice")
                    nonce = challenge.json()["nonce"]
                    res = await client.post("/api/auth/login", json=dict(
                        username="alice", nonce=nonce, clientProof=compute_scram_proof(key, stored, nonce)))
                elif op == "logout":
                    res = await client.post("/api/auth/logout")
                elif op == "rollback":
                    # Restore a previous snapshot of this disposable test vault only.
                    (Path(tmp) / "vaults/alice.json").write_bytes(snapshot)
                    res = await client.get(url)
                else:
                    res = await client.request(op, url, json=body)
                    if op == "POST" and res.is_success and snapshot is None:
                        snapshot = (Path(tmp) / "vaults/alice.json").read_bytes()
                print(json.dumps([res.status_code, res.json()]), flush=True)


class Drills(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        env = patch.dict(os.environ, TSTOCK_DATA_DIR=temp.name)
        env.start()
        self.addCleanup(env.stop)

    def save(self, name, obj):
        (self.root / name).write_text(json.dumps(obj), encoding="utf8")

    def test_cross_day_timeout_then_recovery(self):

        self.save("strategy_ledger.json", dict(signals={"a": SIG, "b": dict(SIG, code="600002", id="b")}))
        save_cached_symbol_bars("sh600001", BARS[:4])
        self.save("market_breadth_ledger.json", dict(ok=True, days=DAYS[:3], endDate=DAYS[2]["date"]))
        before = {p: p.read_bytes() for p in self.root.rglob("*.json")}
        target = DAYS[5]["date"]

        async def run():
            cache = ledger.BoundedTTLCache(maxsize=10, default_ttl=120)
            await cache.set(SIG["code"], BARS[:2])
            with patch.object(ledger, "_KLINE_MEM_CACHE", cache), patch.object(
                    ledger, "_resolve_live_bar_freshness", return_value=(target, True)), patch.object(
                    ledger, "fetch_em_klines", side_effect=TimeoutError) as upstream, patch(
                    "backend.market_breadth.fetch_em_klines", side_effect=TimeoutError):
                result = await ledger._get_strategy_performance_locked()
                self.assertEqual(upstream.await_count, 2)
                provenance = result["dataProvenance"]
                self.assertTrue(provenance["degraded"])
                self.assertEqual(provenance["qualityFlags"], dict(
                    staleKlines=1, fallbackDiskBars=1, missingKlines=1,
                    staleBreadth=True, cacheOnly=False, windowSlidOut=0, allKlinesStale=False))
                self.assertEqual(len(await cache.get(SIG["code"])), 2)
                ttl = {call.args[1]: call.kwargs["ttl"] for call in upstream.await_args_list}
                self.assertEqual(ttl[ledger._to_em_secid(SIG["code"])], 0)
                upstream.side_effect = None
                upstream.return_value = BARS[:6]
                fresh = await ledger._fetch_daily_bars(None, SIG["code"], asyncio.Semaphore(1), target)
                self.assertEqual(fresh[-1]["date"], target)
                self.assertEqual(upstream.await_args.kwargs["ttl"], 0)
                self.assertEqual(upstream.await_count, 3)
                offline = await ledger._get_strategy_performance_locked(cache_only=True)
                self.assertTrue(offline["dataProvenance"]["qualityFlags"]["cacheOnly"])
                self.assertEqual(upstream.await_count, 3)

        with patch.dict(ledger._PERF_CACHE, clear=True):
            asyncio.run(run())
        self.assertEqual(before, {p: p.read_bytes() for p in self.root.rglob("*.json")})

    def test_live_partial_staleness_and_global_faults(self):
        target = DAYS[4]["date"]
        self.save("strategy_ledger.json", dict(signals={
            "a": SIG, "b": dict(SIG, code="600002", id="b")}))
        self.save("market_breadth_ledger.json", dict(ok=True, days=DAYS[:5], endDate=target))
        save_cached_symbol_bars("sh600002", BARS[:3])

        async def evaluate(first, second, stale_breadth=False):
            async def upstream(client, secid, **kwargs):
                result = first if secid == ledger._to_em_secid(SIG["code"]) else second
                if result is None:
                    raise TimeoutError
                return result

            if stale_breadth:
                self.save("market_breadth_ledger.json", dict(ok=True, days=DAYS[:4], endDate=DAYS[3]["date"]))
            cache = ledger.BoundedTTLCache(maxsize=10, default_ttl=120)
            with patch.object(ledger, "_KLINE_MEM_CACHE", cache), patch.object(
                    ledger, "_resolve_live_bar_freshness", return_value=(target, True)), patch.object(
                    ledger, "fetch_em_klines", side_effect=upstream), patch(
                    "backend.market_breadth.fetch_em_klines", side_effect=TimeoutError):
                perf = await ledger._get_strategy_performance_locked()
                return perf["dataProvenance"]

        fresh, old = BARS[:5], BARS[:3]
        with patch.dict(ledger._PERF_CACHE, clear=True):
            for a, b, flag, degraded in [
                (fresh, old, "staleKlines", False),
                (fresh[1:], fresh, "windowSlidOut", False),
                (old, old, "allKlinesStale", True),
                (fresh, None, "fallbackDiskBars", True),
                ([], fresh, "missingKlines", True),
                (fresh, fresh, "staleBreadth", True),
            ]:
                with self.subTest(flag=flag):
                    prov = asyncio.run(evaluate(a, b, flag == "staleBreadth"))
                    self.assertIs(prov["degraded"], degraded)
                    flags = prov["qualityFlags"]
                    self.assertEqual(flags[flag], 1)
                    self.assertIs(flags["allKlinesStale"], flag == "allKlinesStale")
                    self.assertEqual(flags["missingKlines"], int(flag == "missingKlines"))
                    self.assertEqual(flags["fallbackDiskBars"], int(flag == "fallbackDiskBars"))
                    self.assertIs(flags["staleBreadth"], flag == "staleBreadth")

    def test_freeze_terminal_rejections_and_legacy(self):
        signals = {"old": dict(BASE_SIG), "new": dict(SIG)}
        bars = [BARS[0], dict(BARS[1], open=9.95)]
        self.assertEqual(ledger.freeze_closed_signals(signals, {"600001": bars}, {}, as_of=DATES[1]), 1)
        self.assertNotIn("frozenContractEval", signals["old"])
        ce = signals["new"]["frozenContractEval"]
        self.assertEqual(ce["fillStatus"], "SKIPPED_WEAK_AUCTION")
        self.assertEqual(ledger.freeze_closed_signals(signals, {"600001": BARS}, {}, as_of=DATES[5]), 0)
        self.assertIs(signals["new"]["frozenContractEval"], ce)

    def test_freeze_requires_exact_anchor(self):
        signals = {"new": dict(SIG, signalDate=BARS[1]["date"])}
        bars = [BARS[0], *BARS[2:]]
        self.assertEqual(ledger._find_anchor_idx(bars, BARS[1]["date"])[1], "prev_bar")
        with patch.object(ledger, "_evaluate_signal_record") as evaluate:
            self.assertEqual(ledger.freeze_closed_signals(signals, {"600001": bars}, {}, as_of=DATES[5]), 0)
            evaluate.assert_not_called()
        self.assertNotIn("frozenContractEval", signals["new"])

    def test_freeze_waits_for_breadth_and_final_candle(self):
        signals = {"s": dict(SIG)}
        save_cached_symbol_bars("sh600001", BARS)
        exit_date = evaluate_signal_contract(SIG, BARS)["exitDate"]
        days = [day for day in DAYS if day["date"] <= exit_date]
        with patch.object(ledger, "cn_now_str", return_value=exit_date + " 15:05:00") as clock, patch.object(
                ledger, "load_saved_market_breadth") as breadth:
            for partial in [[], days[:-1], days[:1] + days[2:]]:
                breadth.return_value = {"days": partial}
                self.assertEqual(ledger._freeze_cached(signals), 0)
                self.assertNotIn("frozenContractEval", signals["s"])
            breadth.return_value = {"days": days}
            clock.return_value = exit_date + " 15:04:59"
            self.assertEqual(ledger._freeze_cached(signals), 0)
            clock.return_value = exit_date + " 15:05:00"
            self.assertEqual(ledger._freeze_cached(signals), 1)
            self.assertEqual(signals["s"]["frozenDataAsOf"], exit_date)

    def test_snapshot_freezes_first_close(self):
        self.save("strategy_ledger.json", dict(signals={"s": dict(SIG, ignitionSubtype="CONVERGED_WAIT")}))
        self.save("market_breadth_ledger.json", dict(ok=True, days=DAYS, endDate=DAYS[-1]["date"]))
        save_cached_symbol_bars("sh600001", BARS)
        with patch.object(ledger, "STRATEGY_BASELINE_DATE", SIG["signalDate"]), patch.object(
                ledger, "_ingest_node_engine_outputs_sync", return_value=0), patch.object(
                ledger, "_ingest_ignition_signals", return_value=dict(ignitionAdded=0, bottomAdded=0)):
            def snapshot():
                asyncio.run(ledger.snapshot_strategies(fast_local_only=True, persist=True))
                return json.loads((self.root / "strategy_ledger.json").read_text("utf8"))["signals"]["s"]

            first = snapshot()
            ce = first["frozenContractEval"]
            self.assertTrue(ce["exitDate"])
            save_cached_symbol_bars("sh600001", [dict(BARS[-1], date=str(date(2026, 7, 1)+timedelta(days=i)))
                                                  for i in range(200)], replace=True)
            self.assertEqual(snapshot(), first)
            perf = asyncio.run(ledger._get_strategy_performance_locked(cache_only=True))
            row = perf["records"][0]
            self.assertEqual(row["contractEval"], ce)
            sample = _samples([row], perf["trustGates"]["ignition"])
            self.assertEqual((sample["liveVersionedClosedCount"], sample["meanNetPct"], sample["avgR"]),
                             (1, ce["netReturnPct"], ce["rMultiple"]))

    def test_closed_contract_and_slid_window(self):
        ce = evaluate_signal_contract(SIG, BARS)
        self.assertTrue(ce["closed"])
        sig = dict(SIG, frozenContractEval=ce)
        result = ledger._evaluate_signal_record(sig, BARS[15:])
        self.assertEqual(result["contractEval"], ce)
        self.assertIsNot(result["contractEval"], ce)
        missing = ledger._evaluate_signal_record(SIG, BARS[15:])
        self.assertTrue(missing["windowSlidOut"])
        self.assertEqual(missing["contractEval"]["fillStatus"], "WINDOW_SLID_OUT")

    def test_limit_down_and_slippage(self):
        bars = [dict(b, close=10.) for b in BARS[:7]]
        for i, px in enumerate([9., 8.1, 7.29], 2):
            bars[i].update(open=px, low=px, high=px, close=px)
        bars[5].update(open=7, low=6.9, high=7.5, close=7.1)
        equity = []
        for slip in (.0012, .0025, .0035, .005):
            ce = evaluate_signal_contract(SIG, bars, slippage_side=slip,
                                          breadth_by_date={d["date"]: d for d in DAYS})
            self.assertTrue(ce["delayedExit"])
            self.assertEqual((ce["exitDate"], ce["exitPrice"]), (bars[5]["date"], 7))
            p = simulate_shadow_portfolio([dict(SIG, contractEval=ce)], {"days": DAYS[:7]},
                                          audit=True, bars_by_code={SIG["code"]: bars},
                                          freeze_l0_daily_proxy=False)
            self.assertEqual([i for i, d in enumerate(p["curve"]) if d["orders"]], [1, 5])
            for day in p["curve"]:
                self.assertGreaterEqual(day["cash"], 0)
                for order in day["orders"]:
                    self.assertGreater(order["shares"], 0)
                    self.assertEqual(order["shares"] % 100, 0)
            equity.append(p["finalEquity"])
        self.assertTrue(all(a > b for a, b in zip([100000] + equity, equity)))
        bars[2].update(open=9.7, high=9.9)
        bars[3].update(open=8.7, high=8.9, low=8.5, close=8.8)
        ce = evaluate_signal_contract(dict(SIG, stop=9.), bars[:4])
        self.assertTrue(ce["delayedExit"])
        self.assertEqual((ce["exitDate"], ce["exitPrice"]), (bars[3]["date"], 8.7))

    def test_structural_locks_reject_invalid_gates(self):
        gates = compute_strategy_trust_gates([], [], DAYS[0])
        for k in ("tail", "board"):
            gates[k]["paperOnly"] = True
        parent = gates["ignition"]
        child = parent["subTypeGates"]["CONVERGED_WAIT"]
        gates["steady"].update(tier="L2", code="L2_VERIFIED_1R", recR=1., todayRecR=1.)
        parent.update(tier="L1", code="L1_HALF_R_TRIAL", recR=.5, todayRecR=.25)
        child.update(tier="L1", code="L1_HALF_R_TRIAL", recR=.5, todayRecR=.25)
        self.assertTrue(_trust_locks(gates))
        for gate, changes in [
            (gates["tail"], dict(paperOnly=False)), (gates["board"], dict(recR=.5)),
            (gates["steady"], dict(recR=1.1)), (parent, dict(legacyVeto=True)),
            (child, dict(inheritedLegacyVeto=True)), (child, dict(recR=1.)),
            (child, dict(todayRecR=.5)), (child, dict(todayRecR=-.1)),
            (parent, dict(subTypeGates={})),
        ]:
            with self.subTest(changes=changes), patch.dict(gate, changes):
                self.assertFalse(_trust_locks(gates))

    def test_ignition_can_qualify_without_steady(self):
        dates = [date(2026, 3, 2) + timedelta(days=i) for i in range(90)]
        dates = [d.isoformat() for d in dates if is_trade_day(d)]
        history, live = dates[:22], dates[-22:]
        days = [dict(DAYS[0], date=d) for d in live]
        target = live[-1]

        def signal(i, timeline):
            row = trade(i)
            row.update(signalDate=timeline[i], refPrice=10., buy=10., score=88)
            row["contractEval"].update(entryDate=timeline[i+1], exitDate=timeline[i+2])
            return row

        self.save("historical_replay_ledger.json", dict(
            ok=True, actualTradingDays=681, dataProvenance=dict(point_in_time=True),
            records=[dict(signal(i, history), track="historical") for i in range(20)],
            core2SlippageStressTest=[dict(slippageSidePct=.25, passLiveFloor=True, totalReturnPct=1,
                                           sharpeRatio=.5, profitFactor=1.15)],
            capitalScaleTest=[dict(initialCapital=c, totalReturnPct=1, sharpeRatio=.5)
                              for c in (10000, 20000, 50000)]))
        self.save("latest.json", dict(tradeDate=target, dataProvenance=dict(degraded=False, as_of=target),
                  evaluationCoverage=dict(verdict="complete", evaluated=4, universe_size=4, not_evaluated=0)))
        self.save("market_breadth_ledger.json", dict(ok=True, days=days, endDate=target))
        rows = [signal(i, live) for i in range(20)]
        bars = {r["code"]: [dict(BARS[1], date=d) for d in live] for r in rows}
        signals = {}
        for row in rows:
            save_cached_symbol_bars("sh" + row["code"], bars[row["code"]])
            record = stamp(row, 1)
            record["frozenContractEval"] = record.pop("contractEval")
            signals[row["id"]] = record
        # One legacy suspended symbol with its anchor outside the retained window.
        signals["old"] = dict(BASE_SIG, id="old", code="600099", signalDate=history[0])
        signals["active"] = dict(SIG, id="active", code="600098", signalDate=target)
        save_cached_symbol_bars("sh600098", bars[rows[0]["code"]])
        save_cached_symbol_bars("sh600099", bars[rows[0]["code"]][:-1])
        self.save("strategy_ledger.json", dict(signals=signals))
        paper = simulate_shadow_portfolio(rows, {"days": days}, audit=True, bars_by_code=bars,
                                          freeze_l0_daily_proxy=False)
        reports = []
        for i, row in enumerate(rows[:10]):
            book = daily_book(rows, paper, bars, days[:i+2])
            fill = dict(source="broker_import", date=live[i+1], code=row["code"], qty=100, buy=10.1, fee=5.01)
            sells = [dict(source="broker_import", date=live[i+1], code=o["code"], qty=o["shares"], sell=o["price"], fee=o["fee"])
                     for o in book["orders"] if o["side"] != "BUY"]
            report = build_daily_paper_attribution(book, vault_logs=[fill, *sells])
            reports.append(dict(report, accountId="alice", reviewed=True))
        self.save("paper_broker_reconciliation.json", dict(accountId="alice", totalAssets=50000, reports=reports))

        with patch.object(ledger, "cn_now_str", return_value=target + " 16:00:00"):
            result = evaluate_live_readiness(self.root)
            self.assertEqual(result["overallVerdict"], "READY_FOR_LIMITED_PILOT", result)
            self.assertEqual(result["authorizedCandidates"],
                             [dict(candidate="ignition.CONVERGED_WAIT", strategyVersion="ignition-v3")])
            from backend.readiness_audit import _slippage_floor
            tier = dict(slippageSidePct=.25, passLiveFloor=True, totalReturnPct=1, sharpeRatio=.5, profitFactor=1.15)
            self.assertFalse(_slippage_floor({}, []))
            self.assertFalse(_slippage_floor(dict(core2SlippageStressTest=[dict(tier, passLiveFloor=False)]), []))
            self.assertFalse(_slippage_floor(dict(core2SlippageStressTest=[tier],
                candidateSlippageStressTest={"ignition.CONVERGED_WAIT": [dict(tier, sharpeRatio=.49)]}),
                ["ignition.CONVERGED_WAIT"]))
            eng, forward = result["engineeringGate"], result["forwardSampleGate"]
            self.assertEqual(eng["activeStrategies"], ["ignition"])
            self.assertTrue(eng["dataProvenance"]["degraded"])  # offline, yet current
            self.assertEqual(eng["dataProvenance"]["qualityFlags"]["staleKlines"], 0)
            self.assertEqual(eng["dataProvenance"]["qualityFlags"]["ignoredInactiveKlines"], 21)
            self.assertEqual(eng["dataProvenance"]["qualityFlags"]["windowSlidOut"], 1)
            self.assertEqual(forward["paperVsBrokerReconciledDays"], 10)
            self.assertTrue(forward["checks"]["currentData"])
            for key in ("passedCandidates", "todayAllowedCandidates"):
                self.assertCountEqual(forward[key], ["ignition.CONVERGED_WAIT"])
            sample = forward["strategies"]["ignition.CONVERGED_WAIT"]
            self.assertEqual((sample["liveVersionedClosedCount"], sample["liveSignalDays"],
                              sample["liveSymbols"]), (20, 20, 20))
            reconciliation = self.root / "paper_broker_reconciliation.json"
            saved = reconciliation.read_bytes()
            reconciliation.write_text("{", encoding="utf8")

            async def audit_in_loop():
                return evaluate_live_readiness(self.root)
            broken = asyncio.run(audit_in_loop())
            self.assertEqual(broken["overallVerdict"], "PAPER_ONLY")
            self.assertEqual(broken["forwardSampleGate"]["paperVsBrokerReconciledDays"], 0)
            self.assertTrue(broken["forwardSampleGate"]["reconciliationError"])
            reconciliation.write_bytes(saved)

            for row in list(signals.values())[:10]:
                row["ignitionSubtype"] = "SHAKEOUT_READY"
            self.save("strategy_ledger.json", dict(signals=signals))
            split = evaluate_live_readiness(self.root)["forwardSampleGate"]
            self.assertTrue(split["strategies"]["ignition"]["passed"])
            self.assertEqual(split["passedCandidates"], [])
            self.assertEqual(split["todayAllowedCandidates"], [])
            for row in list(signals.values())[:10]:
                row["ignitionSubtype"] = "CONVERGED_WAIT"
            self.save("strategy_ledger.json", dict(signals=signals))
            days[-1]["riskValve"] = "RED"
            self.save("market_breadth_ledger.json", dict(ok=True, days=days, endDate=target))
            red = evaluate_live_readiness(self.root)
            self.assertEqual(red["overallVerdict"], "PAPER_ONLY")
            self.assertEqual(red["forwardSampleGate"]["todayAllowedCandidates"], [])
            self.assertTrue(red["forwardSampleGate"]["checks"]["independentSamples"])

            days[-1]["riskValve"] = "GREEN"
            self.save("market_breadth_ledger.json", dict(ok=True, days=days, endDate=target))
            save_cached_symbol_bars("sh600098", bars[rows[0]["code"]][:-1], replace=True)
            for code, series in bars.items():
                save_cached_symbol_bars("sh" + code, series[:-1], replace=True)
            stale = evaluate_live_readiness(self.root)
            self.assertEqual(stale["overallVerdict"], "PAPER_ONLY")
            self.assertTrue(stale["engineeringGate"]["dataProvenance"]["qualityFlags"]["allKlinesStale"])
            self.assertEqual([k for k, ok in stale["forwardSampleGate"]["checks"].items() if not ok],
                             ["currentData"])

    def test_readiness_cannot_pool_versions_or_bypass_engineering(self):
        self.assertEqual(evaluate_live_readiness(self.root)["overallVerdict"], "BLOCKED")
        self.assertEqual(verdict(False, True), "BLOCKED")
        self.assertEqual(verdict(True, False), "PAPER_ONLY")
        self.assertEqual(verdict(True, True), "READY_FOR_LIMITED_PILOT")
        gate = dict(tier="L3", code="L3_DECAY_DOWNGRADE", recR=.5, todayRecR=.5,
                    legacyClosedCount=80, legacyVeto=False)
        rows = [stamp(dict(trade(i, strategy="steady"), signalDate=f"2025-06-{i:02d}"), 1)
                for i in range(1, 21)]
        self.assertTrue(_samples(rows, gate)["passed"])
        self.assertFalse(_samples(rows, dict(gate, legacyVeto=True))["passed"])
        rows[0]["strategyVersion"] = "older"
        sample = _samples(rows + rows, gate)
        self.assertEqual(sample["liveVersionedClosedCount"], 19)
        self.assertFalse(sample["passed"])

    def test_review_route(self):
        row = trade(1)
        day = DATES[1]
        book = daily_book([row], portfolio([row], freeze_l0_daily_proxy=False),
                          {row["code"]: [dict(date=day, close=11)]}, PAPER_DAYS[:2])
        fill = dict(date=day, code=row["code"], qty=100, buy=10.1, fee=5.01, source="manual")
        path = self.root / "paper_broker_reconciliation.json"
        user = dict(username="alice")
        url = "/api/stock/paper_reconciliation"
        audit = "/api/stock/readiness_audit"
        body = dict(reviewed=True, totalAssets=50000)

        async def run():
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as c:
                self.assertEqual((await c.get(audit)).status_code, 401)
                self.assertEqual((await c.post(url, json=body)).status_code, 401)
                with patch("backend.app._require_user", return_value=user), patch(
                        "backend.app.load_user_vault", side_effect=lambda username: dict(
                            ok=True, username=username, vault=dict(logs=[fill]))), patch(
                        "backend.app.read_daily_paper", return_value=book), patch(
                        "backend.reconciliation_store.cn_today_iso", return_value=day), patch(
                        "backend.readiness_audit.evaluate_live_readiness", return_value={}) as evaluate:
                    for invalid in (dict(body, reviewed=1), dict(body, totalAssets=True), dict(body, totalAssets=-1)):
                        self.assertEqual((await c.post(url, json=invalid)).status_code, 400)
                    self.assertFalse((await c.post(url, json=body)).json()["qualified"])
                    self.assertFalse(path.exists())
                    for _ in range(2):
                        self.assertIn("no-store", (await c.get(audit)).headers["cache-control"])
                    self.assertEqual(evaluate.call_count, 1)
                    fill.update(source="broker_import", fee=None)
                    self.assertFalse((await c.post(url, json=body)).json()["qualified"])
                    self.assertFalse(path.exists())
                    fill.update(fee=5, feeEstimated=True)
                    self.assertFalse((await c.post(url, json=body)).json()["qualified"])
                    fill.pop("feeEstimated")
                    for fee in (5, 6):
                        fill.update(fee=fee)
                        preview = (await c.get("/api/stock/paper_attribution")).json()
                        self.assertTrue(preview["qualified"])
                        self.assertFalse(preview["todayReconciled"])
                        res = await c.post(url, json=body)
                        self.assertTrue(res.json()["qualified"], res.text)
                        self.assertEqual(res.json()["reconciledDays"], 1)
                        self.assertTrue(res.json()["todayReconciled"])
                        self.assertTrue((await c.get("/api/stock/paper_attribution")).json()["todayReconciled"])
                    await c.get(audit)
                    self.assertEqual(evaluate.call_count, 2)
                    ledger.invalidate_strategy_perf_cache()
                    await c.get(audit)
                    self.assertEqual(evaluate.call_count, 3)
                    before = path.read_bytes()
                    user.update(username="bob")
                    self.assertFalse((await c.post(url, json=body)).json()["qualified"])
                    self.assertEqual(before, path.read_bytes())
                    self.assertEqual(len(json.loads(before)["reports"]), 1)
        asyncio.run(run())

    def test_broker_fees_and_account_isolation(self):
        row = trade(1)
        book = daily_book([row], portfolio([row], freeze_l0_daily_proxy=False),
                          {row["code"]: [dict(date=DATES[1], close=11)]}, PAPER_DAYS[:2])
        for px, net, slip in [(10.1, 84.99, 1.), (9.95, 99.99, -.5)]:
            fill = dict(source="broker_import", date=DATES[1], code=row["code"], qty=100, buy=px, fee=5.01)
            report = build_daily_paper_attribution(book, vault_logs=[fill])
            cmp, = report["comparison"]
            self.assertEqual([cmp[k] for k in ("vsPaperSlipPct", "vsEligibleSlipPct",
                                               "vsPaperFee", "vsEligibleFee")], [slip, slip, -2.79, 0])
            a = report["attribution"]
            self.assertEqual(a["brokerNet"], net)
            self.assertAlmostEqual(sum(a[k] for k in (
                "selection", "gate", "execution", "sizingAndExits", "manual")), net)
        self.assertFalse(build_daily_paper_attribution(book)["BrokerActual"]["fills"])
        report.update(accountId="alice", reviewed=True)
        manual = build_daily_paper_attribution(book, vault_logs=[dict(fill, source="manual")])
        manual.update(accountId="alice", reviewed=True)
        self.assertFalse(manual["BrokerActual"]["brokerVerified"])
        other = dict(report, accountId="bob")
        missing = build_daily_paper_attribution(book, vault_logs=[dict(fill, fee=None)])
        missing.update(accountId="alice", reviewed=True)
        path = self.root / "paper_broker_reconciliation.json"
        for reports, count in [([manual], 0), ([other, missing], 0), ([report, report, other, missing], 1)]:
            path.write_text(json.dumps(dict(accountId="alice", reports=reports)), encoding="utf8")
            self.assertEqual(_reconciled_days(self.root, DATES[1])[0], count)


if __name__ == "__main__":
    asyncio.run(vault_bridge()) if "--bridge" in sys.argv else unittest.main()
