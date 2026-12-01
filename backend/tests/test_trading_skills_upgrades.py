import unittest

from backend import data_contract, market_regime, strategy_ledger


def _make_bar(day_idx: int, close: float, vol: float = 1000.0, high: float | None = None, low: float | None = None):
    h = high if high is not None else round(close * 1.008, 4)
    lo = low if low is not None else round(close * 0.992, 4)
    return {
        "date": f"2026-09-{(day_idx % 28) + 1:02d}",
        "open": round(close, 4),
        "close": round(close, 4),
        "high": h,
        "low": lo,
        "vol": vol,
    }


class TestTradingSkillsUpgrades(unittest.TestCase):
    def test_evaluation_coverage_invariants_and_provenance(self):
        c_full = data_contract.build_evaluation_coverage(50, 50, label="起爆扫描")
        self.assertEqual(c_full["verdict"], "complete")
        self.assertEqual(c_full["evaluated"] + c_full["not_evaluated"], c_full["universe_size"])
        self.assertEqual(c_full["coveragePct"], 100.0)

        c_part = data_contract.build_evaluation_coverage(
            100,
            72,
            {"kline_fetch_failed": 20, "insufficient_bars": 5},
            label="起爆扫描",
        )
        self.assertEqual(c_part["verdict"], "partial")
        self.assertEqual(c_part["evaluated"] + c_part["not_evaluated"], 100)
        # Remaining 3 unaccounted items automatically bucketed into unclassified_skipped
        self.assertEqual(c_part["not_evaluated_reasons"]["unclassified_skipped"], 3)

        c_empty = data_contract.build_evaluation_coverage(0, 0)
        self.assertEqual(c_empty["verdict"], "not_evaluable")

        prov = data_contract.build_data_provenance(
            provider="eastmoney",
            endpoint="getTopicZTPool",
            as_of="2026-12-01",
            adjusted=True,
            point_in_time=True,
            survivorship_bias_free=False,
            degraded=False,
        )
        self.assertEqual(prov["schema_version"], "1.0")
        self.assertEqual(prov["timezone"], "Asia/Shanghai")
        self.assertFalse(prov["survivorship_bias_free"])

    def test_ibd_distribution_days_window_invalidation_and_no_silent_sub(self):
        # 1) Missing low -> strict UNAVAILABLE (no silent close-for-low substitution)
        bad_bars = [_make_bar(i, 3000.0) for i in range(10)]
        bad_bars[5]["low"] = 0.0
        res_bad = market_regime.analyze_distribution_days(bad_bars)
        self.assertFalse(res_bad["available"])
        self.assertEqual(res_bad["riskLevel"], "UNAVAILABLE")

        # 2) Build 35 bars: 1 old DD (expired >25 sessions), 1 DD invalidated by +5% rally, 4 active recent DDs
        bars = [_make_bar(0, 3000.0, 1000.0)]
        # idx 1: old DD (will be >25 sessions ago when len=35)
        bars.append(_make_bar(1, 2980.0, 1500.0))
        for i in range(2, 12):
            bars.append(_make_bar(i, 3000.0, 1000.0))
        # idx 12 (within 25 window): DD at 2970, then idx 14 rallies >= 5% (3130 >= 2970*1.05=3118.5) -> invalidated!
        bars.append(_make_bar(12, 2970.0, 1400.0))
        bars.append(_make_bar(13, 3050.0, 1100.0))
        bars.append(_make_bar(14, 3130.0, 1200.0))
        # idx 15..29 flat around 3130
        for i in range(15, 30):
            bars.append(_make_bar(i, 3130.0, 1000.0))
        # idx 30: down on LOWER volume -> NOT a distribution day
        bars.append(_make_bar(30, 3100.0, 900.0))
        # idx 31..34: 4 genuine distribution days (each down >= 0.5% on strictly higher volume)
        bars.append(_make_bar(31, 3080.0, 1100.0))
        bars.append(_make_bar(32, 3060.0, 1250.0))
        bars.append(_make_bar(33, 3040.0, 1400.0))
        bars.append(_make_bar(34, 3020.0, 1600.0))

        res = market_regime.analyze_distribution_days(bars)
        self.assertTrue(res["available"])
        self.assertEqual(res["activeCount"], 4)
        self.assertEqual(res["d5Count"], 4)
        self.assertEqual(res["riskLevel"], "HIGH")  # 4 total with >=2 in last 5 sessions

    def test_ftd_state_machine_lifecycle_and_health_separation(self):
        # Peak at 3400 then steady 8% pullback down to 3120
        bars = [_make_bar(i, 3400.0, 1000.0, high=3410.0, low=3380.0) for i in range(15)]
        pullback_closes = [3340, 3280, 3220, 3160, 3120]
        for k, c in enumerate(pullback_closes):
            bars.append(_make_bar(15 + k, float(c), 1100.0, high=c + 20.0, low=c - 10.0))
        # Rally Attempt Day 1 (close up from 3120 -> 3145, rallyLow frozen at min(day1_low=3115, prev_low=3110) = 3110)
        bars.append(_make_bar(20, 3145.0, 1000.0, high=3155.0, low=3115.0))
        # Day 2, Day 3 hold above rallyLow 3110
        bars.append(_make_bar(21, 3155.0, 950.0, high=3170.0, low=3130.0))
        bars.append(_make_bar(22, 3160.0, 920.0, high=3175.0, low=3140.0))
        # Day 4: FTD (+2.0% = 3223.2 on higher volume 1500 > 920), ftdLow = 3165
        bars.append(_make_bar(23, 3224.0, 1500.0, high=3230.0, low=3165.0))

        res_ftd = market_regime.analyze_ftd_state(bars)
        self.assertTrue(res_ftd["available"])
        self.assertEqual(res_ftd["state"], "FTD_CONFIRMED")
        self.assertEqual(res_ftd["health"], "HEALTHY")
        self.assertEqual(res_ftd["rallyLow"], 3110.0)
        self.assertEqual(res_ftd["ftdLow"], 3165.0)

        # Next session closes below ftdLow (3150 < 3165) but stays above rallyLow (3135 > 3110) -> WARNING, NOT failed!
        bars_warn = list(bars) + [_make_bar(24, 3150.0, 1200.0, high=3180.0, low=3135.0)]
        res_warn = market_regime.analyze_ftd_state(bars_warn)
        self.assertEqual(res_warn["state"], "FTD_CONFIRMED")
        self.assertEqual(res_warn["health"], "WARNING_BELOW_FTD_LOW")

        # Next session breaks strictly below rallyLow (low=3100 < 3110) -> FTD_FAILED!
        bars_fail = list(bars_warn) + [_make_bar(25, 3105.0, 1600.0, high=3140.0, low=3100.0)]
        res_fail = market_regime.analyze_ftd_state(bars_fail)
        self.assertEqual(res_fail["state"], "FTD_FAILED")
        self.assertEqual(res_fail["health"], "FAILED_BELOW_RALLY_LOW")

    def test_signal_postmortem_four_quadrants(self):
        evaluated = [
            # 2 True Positives
            {"strategy": "short", "status": "active", "env": "OK", "retLatest": 3.2, "pullbackFilled": True},
            {"strategy": "tail", "status": "active", "env": "OK", "retLatest": 1.8},
            # 1 False Positive (good env, negative return)
            {"strategy": "short", "status": "active", "env": "OK", "retLatest": -2.1, "pullbackFilled": True},
            # 2 Regime Mismatches (bad env, negative return)
            {"strategy": "board", "status": "active", "env": "RED", "retLatest": -4.5},
            {"strategy": "ignition", "status": "active", "env": "BAD", "regimeMode": "BEAR_STRICT", "retLatest": -3.0},
            # 1 Missed Opportunity (blocked by bad env yet rallied >= +2%)
            {"strategy": "short", "status": "active", "env": "BAD", "retLatest": 4.2, "pullbackFilled": False},
        ]
        pm = strategy_ledger._build_signal_postmortem(evaluated)
        self.assertEqual(pm["totalSettled"], 6)
        self.assertEqual(pm["truePositive"]["count"], 2)
        self.assertEqual(pm["falsePositive"]["count"], 1)
        self.assertEqual(pm["regimeMismatch"]["count"], 2)
        self.assertEqual(pm["missedOpportunity"]["count"], 1)
        self.assertIn("大盘环境错配", pm["actionHint"])


if __name__ == "__main__":
    unittest.main()
