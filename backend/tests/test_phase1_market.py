"""Offline regression tests for freshness, isolation, and quote coverage."""
import asyncio
import os
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

from backend import app as api, market_breadth as breadth, market_data as market, strategy_ledger as ledger
from backend.contract_versioning import stamp
from backend.limitup import _breadth_provenance
from backend.tests.test_week2_execution import BARS, DAYS, DATES, SIG, trade


class MarketRegression(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.enterContext(patch.dict(os.environ, TSTOCK_DATA_DIR=temp.name))
        self.enterContext(patch.object(ledger, "_PERF_CACHE", {}))

    async def test_long_breadth_crosses_session_and_preserves_increment(self):
        old = [dict(b, amount=123, turnover=3) for b in BARS[:20]]
        inc = [dict(b, amount=0, turnover=None) for b in BARS[18:21]]
        with patch.object(breadth, "load_cached_symbol_bars", return_value=old), patch.object(
                breadth, "fetch_em_klines", return_value=inc) as fetch:
            result = await breadth.fetch_or_cache_symbol_bars(
                None, "sh600001", min_bars=20, persist=False, latest_expected_date=DATES[20])
            self.assertEqual(fetch.await_args.kwargs["ttl"], 0)
            self.assertEqual((result[-2]["amount"], result[-2]["turnover"]), (123, 3))
            self.assertEqual(result[-1]["date"], DATES[20])
        saved = dict(totalDays=680, endDate=DATES[19])
        with patch.object(breadth, "load_saved_market_breadth", return_value=saved), patch.object(
                breadth, "fetch_or_cache_symbol_bars", return_value=result) as quotes, patch.object(
                breadth, "_load_close_snapshots_breadth", return_value={}), patch.object(
                breadth, "build_breadth_series_from_bars", return_value={"ok": True}):
            await breadth.ensure_market_breadth_ledger(http_client=object(), days=680,
                expected_end_date=DATES[20], sample_bars_override={}, persist=False)
            self.assertEqual(quotes.await_count, len(breadth.BENCHMARK_INDICES))
            self.assertTrue(all(c.kwargs["latest_expected_date"] == DATES[20] for c in quotes.await_args_list))

    async def test_expired_120s_cache_bypasses_provider_300s(self):
        cache = ledger.BoundedTTLCache(maxsize=5, default_ttl=120)
        with patch.object(ledger, "_KLINE_MEM_CACHE", cache), patch.object(
                ledger, "fetch_em_klines", side_effect=[BARS[:2], BARS[:3]]) as fetch:
            for _ in range(2):
                await ledger._fetch_daily_bars(None, SIG["code"], asyncio.Semaphore(1), DATES[2])
                self.assertEqual(fetch.await_args.kwargs["ttl"], 0)
                if fetch.await_count == 1:
                    self.assertIsNone(await cache.get(SIG["code"]))
            self.assertEqual((await cache.get(SIG["code"]))[-1]["date"], DATES[2])

    async def test_inactive_and_frozen_only_symbols(self):
        frozen = stamp(dict(SIG, frozenContractEval=trade()["contractEval"]), 1)
        retired = dict(frozen, code="600002", executablePlan=False, frozenContractEval=None)
        state = dict(signals={"a": frozen, "b": retired})
        saved = dict(ok=True, days=DAYS, endDate=DATES[-1])
        with patch.object(ledger, "load_saved_market_breadth", return_value=saved), patch.object(
                ledger, "_resolve_live_bar_freshness", return_value=(DATES[-1], True)), patch.object(
                ledger, "_fetch_daily_bars", return_value=[]) as fetch:
            perf = await ledger._get_strategy_performance_locked(http_client=object(), state=state)
            self.assertNotIn(SIG["code"], [c.args[1] for c in fetch.await_args_list])
            self.assertFalse(perf["dataProvenance"]["degraded"])
            self.assertEqual(perf["summaries"]["ignition"]["pendingCount"], 0)
            state["signals"]["shared"] = dict(frozen, id="shared", frozenContractEval=None)
            perf = await ledger._get_strategy_performance_locked(http_client=object(), state=state)
            self.assertTrue(perf["dataProvenance"]["degraded"])
            self.assertEqual(perf["dataProvenance"]["qualityFlags"]["missingKlines"], 1)

    async def test_snapshot_write_invalidates_paper_and_epoch(self):
        epoch = ledger._PERF_CACHE_EPOCH
        ledger._PERF_CACHE["paper"] = time.monotonic()+45, {}
        with patch.object(ledger, "_ingest_node_engine_outputs_sync", return_value=0), patch.object(
                ledger, "_ingest_ignition_signals", return_value=dict(ignitionAdded=0, bottomAdded=0)):
            await ledger.snapshot_strategies(fast_local_only=True)
        self.assertGreater(ledger._PERF_CACHE_EPOCH, epoch)
        self.assertFalse(ledger._PERF_CACHE)

    async def test_epoch_during_work_and_paper_rollover(self):
        async def snapshot(**kwargs):
            ledger.invalidate_strategy_perf_cache()
            return {"signals": {}}
        with patch.object(ledger, "snapshot_strategies", side_effect=snapshot), patch.object(
                ledger, "load_saved_market_breadth", return_value=dict(ok=True, days=DAYS, endDate=DATES[-1])), patch.object(
                ledger, "_resolve_live_bar_freshness", return_value=(DATES[1], True)):
            await ledger.get_strategy_performance()
            self.assertNotIn("perf", ledger._PERF_CACHE)
        ledger._PERF_CACHE["perf"] = time.monotonic()+45, {"dailyPaper": {"date": "not-on-disk"}}
        with patch.object(ledger, "_resolve_live_bar_freshness") as fresh, patch.object(
                ledger, "_get_strategy_performance_locked", side_effect=[
                    {"dailyPaper": {"date": d}} for d in DATES[:2]]) as compute:
            for d in DATES[:2]:
                fresh.return_value = d, True
                self.assertEqual((await ledger.read_daily_paper())["date"], d)
            self.assertEqual(compute.await_count, 2)

    async def test_curve_and_prior_session(self):
        from datetime import date, timedelta
        days = [dict(DAYS[0], date=(date(2024, 1, 1)+timedelta(days=i)).isoformat()) for i in range(310)]
        signal = stamp(dict(SIG, signalDate=days[0]["date"]), 1)
        old = dict(signal, id="old", executablePlan=False, signalDate=days[-2]["date"])
        with patch.object(ledger, "load_saved_market_breadth", return_value=dict(ok=True, days=days)):
            perf = await ledger._get_strategy_performance_locked(cache_only=True, state=dict(signals={"a": signal}))
            self.assertLessEqual(len(perf["liveEvaluation"]["shadowPortfolio"]["curve"]), 260)
            perf = await ledger._get_strategy_performance_locked(cache_only=True, state=dict(signals={
                "a": dict(signal, signalDate=days[-1]["date"]), "old": old}))
            self.assertEqual(perf["dailyPaper"]["denied"][0]["id"], "old")

    async def test_refresh_auth_and_corrupt_vault(self):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=api.app), base_url="http://localhost") as client:
            with patch.object(api, "verify_session_token", return_value=None), patch.object(
                    api, "get_strategy_performance", return_value={}) as compute:
                self.assertEqual((await client.get("/api/stock/strategy_perf?refresh=true")).status_code, 401)
                compute.assert_not_called()
                self.assertEqual((await client.get("/api/stock/strategy_perf")).status_code, 200)
            for vault in [None, [], {"logs": {}}, {"logs": None}]:
                with patch.object(api, "_require_user", return_value={"username": "test"}), patch.object(
                        api, "load_user_vault", return_value=dict(username="test", ok=True, vault=vault)):
                    self.assertEqual((await client.get("/api/stock/paper_attribution")).status_code, 503)

    async def test_new_user_and_broken_existing_vault(self):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=api.app), base_url="http://localhost") as client:
            for exists, vault, status in [(False, None, 200), (True, {}, 200), (True, None, 503), (True, [], 503)]:
                with patch.object(api, "_require_user", return_value={"username": "test"}), patch.object(
                        api, "load_user_vault", return_value=dict(username="test", ok=True, exists=exists, vault=vault)), patch.object(
                        api, "read_daily_paper", return_value=ledger.daily_book([], {"curve": []}, {}, DAYS)):
                    res = await client.get("/api/stock/paper_attribution")
                    self.assertEqual(res.status_code, status)
                    if status == 200:
                        self.assertEqual(res.json()["BrokerActual"]["fills"], [])

    async def test_real_quote_counts_and_fallback_levels(self):
        universe = [("sh"+str(600000+i), "A", "") for i in range(81)]
        def line(i):
            fields = ["0"] * 50
            fields[2:5] = [str(600000+i), "10", "9"]
            fields[30] = "20260601150000"
            return "~".join(fields)
        client = AsyncMock()
        client.get.side_effect = [SimpleNamespace(status_code=200, text=";".join(
            line(i) for i in [*range(80), 0, 99])), TimeoutError()]
        with patch.object(market, "load_ashare_universe", return_value=universe), patch.object(
                market, "_QQ_MARKET_SNAP_CACHE", AsyncMock(get=AsyncMock(return_value=None))), patch.object(
                market, "_QUOTE_CACHE", AsyncMock()):
            snap = await market.fetch_tencent_market_snapshot(client)
        self.assertEqual([snap[k] for k in ("expectedSymbols", "fetchedSymbols", "failedBatches", "totalBatches",
                                            "dominantQuoteDate")], [81, 80, 1, 2, "20260601"])
        self.assertAlmostEqual(snap["coveragePct"], 8000/81)
        for source, has, level in [(None, True, "NORMAL"), (None, False, "BLOCKED"), (snap, True, "BLOCKED"),
                (dict(snap, failedBatches=0, coveragePct=80), False, "LIMITED_SENTIMENT"),
                (dict(snap, failedBatches=0, coveragePct=79.99), True, "BLOCKED"),
                (dict(snap, failedBatches=0, flatCount=0), False, "BLOCKED")]:
            proof = _breadth_provenance(has, source)
            self.assertEqual(proof["degradationLevel"], level)
            self.assertEqual(proof["breadthVerified"], level != "BLOCKED")
            self.assertEqual(proof["degraded"], level != "NORMAL")


class LoopIsolation(unittest.TestCase):
    def test_contended_locks_per_loop(self):
        async def exercise():
            lock = ledger._perf_cache_lock()
            async def worker():
                async with ledger._perf_cache_lock():
                    await asyncio.sleep(0)
            await asyncio.gather(worker(), worker())
            return lock
        self.assertIsNot(asyncio.run(exercise()), asyncio.run(exercise()))
