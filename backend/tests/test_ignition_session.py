import asyncio
import datetime
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

try:
    import httpx  # noqa: F401
except ImportError:
    _httpx_stub = types.ModuleType("httpx")
    _httpx_stub.AsyncClient = object
    _httpx_stub.Response = object
    _httpx_stub.Timeout = lambda *a, **kw: None
    sys.modules["httpx"] = _httpx_stub

from backend import ignition as ign  # noqa: E402
from backend import ignition_regime as reg  # noqa: E402
from backend import ignition_session as sess  # noqa: E402
from backend import limitup as lu  # noqa: E402
from backend.trade_calendar import CN_TZ  # noqa: E402


def _make_bar(date_str: str, o: float, c: float, h: float, lo: float, vol: float) -> dict:
    return {
        "date": date_str,
        "open": o,
        "close": c,
        "high": h,
        "low": lo,
        "vol": vol,
        "amount": vol * c * 100.0,
        "amp": ((h - lo) / max(1e-6, o)) * 100.0,
        "pctChg": None,
        "turnover": 3.5,
    }


def _build_live_day_fixture(today_str: str = "2026-12-24", today_vol: float = 10000.0, today_close_mult: float = 1.005):
    """构造末端为 today_str 的横盘试盘起爆日/周/月 K 线。"""
    today_dt = datetime.date.fromisoformat(today_str)
    daily = []
    base_start = today_dt - datetime.timedelta(days=40)
    for i in range(35):
        d = (base_start + datetime.timedelta(days=i)).isoformat()
        px = 10.0 + (i % 4) * 0.06
        daily.append(_make_bar(d, px - 0.04, px, px + 0.08, px - 0.10, 10000.0))

    prev_c = daily[-1]["close"]
    zt_c = round(prev_c * 1.10, 2)
    daily.append(_make_bar((today_dt - datetime.timedelta(days=4)).isoformat(), prev_c, zt_c, zt_c, prev_c * 0.995, 40000.0))
    daily.append(_make_bar((today_dt - datetime.timedelta(days=3)).isoformat(), zt_c, round(zt_c * 0.99, 2), round(zt_c * 1.005, 2), round(zt_c * 0.98, 2), 20000.0))
    daily.append(_make_bar((today_dt - datetime.timedelta(days=2)).isoformat(), round(zt_c * 0.99, 2), round(zt_c * 0.985, 2), round(zt_c * 0.995, 2), round(zt_c * 0.97, 2), 18000.0))
    c_prev = round(zt_c * 0.988, 2)
    daily.append(_make_bar((today_dt - datetime.timedelta(days=1)).isoformat(), round(c_prev * 0.996, 2), c_prev, round(c_prev * 1.006, 2), round(c_prev * 0.94, 2), 16000.0))

    today_c = round(c_prev * today_close_mult, 2)
    today_o = c_prev
    today_h = max(today_o, today_c) * 1.005
    today_lo = min(today_o, today_c) * 0.995
    daily.append(_make_bar(today_str, today_o, today_c, round(today_h, 2), round(today_lo, 2), today_vol))

    weekly = []
    for i in range(12):
        d = (today_dt - datetime.timedelta(days=7 * (11 - i))).isoformat()
        c = round(9.2 + i * 0.18, 2)
        weekly.append(_make_bar(d, c - 0.1, c, c + 0.15, c - 0.20, 50000.0 + i * 3000.0))

    monthly = []
    for i in range(8):
        m_dt = today_dt - datetime.timedelta(days=30 * (7 - i))
        c = round(9.0 + i * 0.25, 2)
        vol = 420000.0 if i >= 6 else 180000.0
        monthly.append(_make_bar(m_dt.isoformat(), c - 0.2, c, c + 0.4, c - 0.35, vol))

    return daily, weekly, monthly


class TestIgnitionSessionStability(unittest.TestCase):
    def setUp(self):
        sess.clear_session_runtime_caches()

    def tearDown(self):
        sess.clear_session_runtime_caches()

    def test_intraday_u_curve_monotonic_morning_and_liquidity_normalization(self):
        # 校验早盘 09:30~10:00 单调平滑递增（消除原 31 分钟恒定 0.12 平台）
        f_0930 = sess.get_intraday_vol_fraction(datetime.datetime(2026, 12, 24, 9, 30, tzinfo=CN_TZ))
        f_0940 = sess.get_intraday_vol_fraction(datetime.datetime(2026, 12, 24, 9, 40, tzinfo=CN_TZ))
        f_0950 = sess.get_intraday_vol_fraction(datetime.datetime(2026, 12, 24, 9, 50, tzinfo=CN_TZ))
        f_1000 = sess.get_intraday_vol_fraction(datetime.datetime(2026, 12, 24, 10, 0, tzinfo=CN_TZ))
        f_1300 = sess.get_intraday_vol_fraction(datetime.datetime(2026, 12, 24, 13, 0, tzinfo=CN_TZ))
        f_1400 = sess.get_intraday_vol_fraction(datetime.datetime(2026, 12, 24, 14, 0, tzinfo=CN_TZ))
        f_close = sess.get_intraday_vol_fraction(datetime.datetime(2026, 12, 24, 15, 0, tzinfo=CN_TZ))

        self.assertLess(f_0930, f_0940)
        self.assertLess(f_0940, f_0950)
        self.assertLess(f_0950, f_1000)
        self.assertAlmostEqual(f_1000, 0.22, places=2)
        self.assertAlmostEqual(f_1300, 0.55, places=2)
        self.assertAlmostEqual(f_1400, 0.73, places=2)
        self.assertEqual(f_close, 1.0)

        q_mid = {"price": 11.0, "amount": 2.5e7}
        self.assertTrue(sess.is_liquid_for_breakout_scan(q_mid, vol_fraction=f_1300))
        self.assertFalse(sess.is_liquid_for_breakout_scan(q_mid, vol_fraction=1.0, in_baseline=False))
        self.assertTrue(sess.is_liquid_for_breakout_scan(q_mid, vol_fraction=1.0, in_baseline=True))

    def test_1300_vs_1400_projection_and_1457_close_no_cliff_and_gravestone_no_exempt(self):
        t_1300 = datetime.datetime(2026, 12, 24, 13, 0, tzinfo=CN_TZ)
        t_1400 = datetime.datetime(2026, 12, 24, 14, 0, tzinfo=CN_TZ)
        t_1456 = datetime.datetime(2026, 12, 24, 14, 56, tzinfo=CN_TZ)
        t_1457 = datetime.datetime(2026, 12, 24, 14, 57, tzinfo=CN_TZ)
        t_1505 = datetime.datetime(2026, 12, 24, 15, 5, tzinfo=CN_TZ)

        # 1) 13:00 vs 14:00 匀速缩量一致性
        d_1300, _, _ = _build_live_day_fixture("2026-12-24", today_vol=8800.0, today_close_mult=1.002)
        d_1400, _, _ = _build_live_day_fixture("2026-12-24", today_vol=11680.0, today_close_mult=1.002)
        f1 = ign._extract_daily_ignition_features("600519", d_1300, lookback_days=20, min_days_after_zt=2, now=t_1300)
        f2 = ign._extract_daily_ignition_features("600519", d_1400, lookback_days=20, min_days_after_zt=2, now=t_1400)
        self.assertTrue(f1["intradayVolNormalized"])
        self.assertAlmostEqual(f1["volShrinkRatio"], f2["volShrinkRatio"], delta=0.02)

        # 2) M3 回归：放量点火股在 14:56 / 14:57 / 15:05 均保持豁免，且不得误贴“地量小阳抬头”
        d_ignite, _, _ = _build_live_day_fixture("2026-12-24", today_vol=85000.0, today_close_mult=1.035)
        for ts in (t_1456, t_1457, t_1505):
            pre, fail_reason, _ = ign._eval_daily_breakout_detailed("600519", d_ignite, lookback_days=20, now=ts)
            self.assertIsNone(fail_reason, f"放量点火股在 {ts.strftime('%H:%M')} 不应被误杀")
            self.assertIsNotNone(pre)
            self.assertTrue(pre["isIntradayIgniting"])
            self.assertLessEqual(pre["volShrinkRatio"], 0.60)
            self.assertNotIn("地量小阳抬头", pre["shakeoutSignals"])

        # 3) S2 回归：高位天量避雷针（长上影收阳）绝不享受点火缩量豁免，单股体检也不得误判缩量
        d_grave, w_g, m_g = _build_live_day_fixture("2026-12-24", today_vol=90000.0, today_close_mult=1.012)
        # 造出高位放量长上影避雷针（最高冲 +9%，收盘仅 +1.2%，上影占比 > 75%）
        last = d_grave[-1]
        last["high"] = round(last["open"] * 1.09, 2)
        last["low"] = round(last["open"] * 0.998, 2)
        f_grave = ign._extract_daily_ignition_features("600519", d_grave, lookback_days=20, min_days_after_zt=2, now=t_1400)
        self.assertTrue(f_grave["hasBearishKline"])
        self.assertFalse(f_grave["isIntradayIgniting"])
        self.assertGreater(f_grave["volShrinkRatio"], 0.88)
        diag_grave = ign.evaluate_ignition_six_dims("600519", d_grave, w_g, m_g, cur_price=last["close"], day_chg=1.2, now=t_1400)
        daily_dim = next(d for d in diag_grave["checklist"] if d["id"] == "daily")
        self.assertIs(daily_dim["passed"], False)

        # 4) 小阴放量分歧淘汰 + 阴包阳一票否决永不滞回
        d_churn, _, _ = _build_live_day_fixture("2026-12-24", today_vol=55000.0, today_close_mult=0.992)
        pre_churn, fail_churn, _ = ign._eval_daily_breakout_detailed("600519", d_churn, lookback_days=20, now=t_1400)
        self.assertIsNone(pre_churn)
        self.assertEqual(fail_churn[0], "INVALIDATED")

        d_dump, _, _ = _build_live_day_fixture("2026-12-24", today_vol=55000.0, today_close_mult=0.97)
        pre_dump, fail_dump, _ = ign._eval_daily_breakout_detailed("600519", d_dump, lookback_days=20, in_baseline=True, now=t_1400)
        self.assertIsNone(pre_dump)
        self.assertEqual(fail_dump[0], "BEARISH_VETO")

    def test_resolve_session_trade_date_immune_to_first_suspended_stock(self):
        # M4 回归：首只为停牌半年的旧日期个股，绝不可毒化全盘 session_trade_date
        obs = ["2026-06-15", "2026-12-24", "2026-12-24"]
        self.assertEqual(ign._resolve_session_trade_date("2026-12-24", obs), "2026-12-24")
        # 全部为历史夹具日期时仍隔离至夹具最大日期
        self.assertEqual(ign._resolve_session_trade_date("2026-12-24", ["2025-12-10", "2025-12-12"]), "2025-12-12")

    def test_persistence_protects_disk_on_read_error_and_detects_external_mtime_change(self):
        # M5 回归：坏盘读取绝不覆盖清空 + 外部修改 mtime 自动重载 + 尊重 TSTOCK_DATA_DIR + 5 日淘汰
        async def _run():
            with tempfile.TemporaryDirectory() as tmpdir:
                tmp_path = Path(tmpdir)
                bfile = tmp_path / sess.SESSION_BASELINE_FILENAME

                # 1) 正常落盘 6 个交易日，应自动裁剪为最近 5 日
                for day_n in range(18, 24):
                    td = f"2026-12-{day_n:02d}"
                    await sess.reconcile_session_baseline(
                        trade_date=td,
                        include_cyb=False,
                        lookback_days=20,
                        active_items=[{"code": "600101", "name": "测试", "price": 10.0, "chg": 1.0, "stage": "CONVERGED_WAIT"}],
                        extended_candidates=[],
                        failure_reasons={},
                        live_quotes={},
                        regime_label="震荡",
                        vol_fraction=1.0,
                        macro_source="live",
                        now_str=f"{td} 14:00:00",
                        data_dir=tmp_path,
                    )
                disk_raw = json.loads(bfile.read_text(encoding="utf-8"))
                self.assertEqual(len(disk_raw["sessions"]), sess.MAX_BASELINE_DAYS)
                self.assertNotIn("2026-12-18:0:20", disk_raw["sessions"])

                # 2) 模拟外部进程直接写入新标的（mtime/size 变更），当前进程无需清空缓存即可读到最新盘面
                disk_raw["sessions"]["2026-12-23:0:20"]["entries"]["600999"] = {
                    "code": "600999",
                    "name": "外部写入",
                    "firstSeenAt": "10:15",
                    "firstSeenPrice": 20.0,
                }
                bfile.write_text(json.dumps(disk_raw, ensure_ascii=False), encoding="utf-8")
                loaded = await sess.load_session_baseline("2026-12-23:0:20", data_dir=tmp_path)
                self.assertIn("600999", loaded["entries"])

                # 3) 模拟损坏/瞬时不可读文件：绝不覆写破坏磁盘原内容
                sess.clear_session_runtime_caches()
                corrupted_text = "{invalid-json-transient"
                bfile.write_text(corrupted_text, encoding="utf-8")
                await sess.reconcile_session_baseline(
                    trade_date="2026-12-24",
                    include_cyb=False,
                    lookback_days=20,
                    active_items=[{"code": "600101", "name": "测试", "price": 10.0, "chg": 1.0, "stage": "CONVERGED_WAIT"}],
                    extended_candidates=[],
                    failure_reasons={},
                    live_quotes={},
                    regime_label="震荡",
                    vol_fraction=1.0,
                    macro_source="live",
                    now_str="2026-12-24 14:00:00",
                    data_dir=tmp_path,
                )
                self.assertEqual(bfile.read_text(encoding="utf-8"), corrupted_text)

                # 4) TSTOCK_DATA_DIR 环境变量生效
                with patch.dict(os.environ, {"TSTOCK_DATA_DIR": tmpdir}, clear=False):
                    self.assertEqual(Path(sess._resolve_baseline_file(None)).parent.resolve(), tmp_path.resolve())

        asyncio.run(_run())

    def test_session_baseline_1300_to_1400_with_real_hysteresis_and_closed_counts(self):
        """
        端到端 13:00 -> 14:00 演练（含真实触发 MA20+RS5d 滞回验证与闭环计数校验）：
        - 600101：14:00 放量收阳点火 -> ACTIVE_IGNITING
        - 600102：14:00 急拉偏离（PULLBACK_RISK） -> retiredItems[EXTENDED]
        - 600103：14:00 跌破防守线 -> retiredItems[INVALIDATED]
        - 600104：14:00 真实跌破 MA20（位于 MA20 下方 0.9%，处于 0.985 滞回带内）且 RS5d = -0.6% -> 滞回保留（retainedByHysteresis=True）
        - 600105：与 600104 相同K线但未在 13:00 基准池 -> 14:00 正常被 RANGE_SELECTIVE 拦截
        """
        t_1300 = datetime.datetime(2026, 12, 24, 13, 0, tzinfo=CN_TZ)
        t_1400 = datetime.datetime(2026, 12, 24, 14, 0, tzinfo=CN_TZ)

        base_d, base_w, base_m = _build_live_day_fixture("2026-12-24", today_vol=9000.0, today_close_mult=1.005)
        support_floor = min(base_d[-5]["open"], base_d[-5]["low"])

        # 构造一只基准 MA20 ~ 10.31 的标准横盘股；14:00 让 600104 现价压到 10.22（MA20*0.991 < MA20*0.995 且 >= MA20*0.985）
        d_104_14, _, _ = _build_live_day_fixture("2026-12-24", today_vol=12000.0, today_close_mult=0.985)
        ma20_est = sum(b["close"] for b in d_104_14[-20:]) / 20.0
        border_px = round(ma20_est * 0.990, 2)  # 刚好低于 MA20 1.0%（破 0.995，守 0.985，且高于 support_floor ~10.07）
        d_104_14[-1]["close"] = border_px
        d_104_14[-1]["open"] = border_px
        d_104_14[-1]["low"] = round(border_px * 0.996, 2)
        d_104_14[-1]["high"] = round(border_px * 1.004, 2)
        # 调整 6 天前收盘价使 5 日涨幅略低于大盘 5 日涨幅 (sh_chg_5d = +1.50)，保证 rs5d 落在 (-1.2, 0.0)
        d_104_14[-6]["close"] = round(border_px / 1.009, 2)  # chg5d ≈ +0.9% -> rs5d ≈ -0.6%

        d_101, _, _ = _build_live_day_fixture("2026-12-24", today_vol=36000.0, today_close_mult=1.032)
        d_102, _, _ = _build_live_day_fixture("2026-12-24", today_vol=42000.0, today_close_mult=1.075)
        d_103, _, _ = _build_live_day_fixture("2026-12-24", today_vol=14000.0, today_close_mult=0.84)
        d_103[-1]["close"] = round(support_floor * 0.90, 2)
        d_103[-1]["low"] = round(support_floor * 0.89, 2)

        klines_1300 = {c: [dict(b) for b in base_d] for c in ("600101", "600102", "600103", "600104")}
        quotes_1300 = {
            c: {"name": f"测试{c[-2:]}", "price": base_d[-1]["close"], "chg": 0.5, "turnover": 2.8, "amount": 2.6e7, "mcap": 100e8}
            for c in ("600101", "600102", "600103", "600104")
        }
        klines_1400 = {
            "600101": d_101,
            "600102": d_102,
            "600103": d_103,
            "600104": d_104_14,
            "600105": [dict(b) for b in d_104_14],  # 未入 13:00 基准池的对照组
        }
        quotes_1400 = {
            "600101": {"name": "测试01", "price": d_101[-1]["close"], "chg": 3.2, "turnover": 4.5, "amount": 9.5e7, "mcap": 100e8},
            "600102": {"name": "测试02", "price": d_102[-1]["close"], "chg": 7.5, "turnover": 6.1, "amount": 1.2e8, "mcap": 100e8},
            "600103": {"name": "测试03", "price": d_103[-1]["close"], "chg": -6.8, "turnover": 3.8, "amount": 5.5e7, "mcap": 100e8},
            "600104": {"name": "测试04", "price": border_px, "chg": -1.0, "turnover": 2.9, "amount": 4.5e7, "mcap": 100e8},
            "600105": {"name": "对照05", "price": border_px, "chg": -1.0, "turnover": 2.9, "amount": 4.5e7, "mcap": 100e8},
        }
        state = {"codes": ("600101", "600102", "600103", "600104"), "klines": klines_1300, "quotes": quotes_1300, "fail_macro": False}

        async def _fake_zt_day(client, d_str, sem, today_compact=""):
            return d_str, [{"c": c, "n": f"测试{c[-2:]}", "hybk": "半导体", "lbc": 1, "p": 11.0} for c in state["codes"]]

        async def _fake_quotes(client, codes):
            return {c: state["quotes"][c] for c in codes if c in state["quotes"]}

        async def _fake_klines(client, secid, klt, lmt, sem=None, tcode_fallback=None, ttl=300.0):
            code = secid.split(".")[-1]
            if klt == 101:
                return state["klines"].get(code, [])
            return base_w if klt == 102 else base_m

        async def _fake_notices(client, codes, max_live=16, budget_sec=1.2):
            return [{"riskLevel": "安全", "redFlags": [], "yellowAlerts": [], "noticeUnchecked": False} for _ in codes]

        async def _fake_limitup(http_client=None, **kwargs):
            if state["fail_macro"]:
                raise asyncio.TimeoutError("simulated timeout")
            return {
                "sentiment": {"riskValve": "GREEN"},
                "macroTiming": {"structure": "RANGE", "structureLabel": "震荡结构", "anchorChg": 0.35, "anchorChg5d": 1.50},
                "mainThemes": {"themes": [{"name": "半导体", "cycleStage": "MAIN_RISE", "stocks": [{"code": "600101"}]}]},
            }

        async def _run():
            with tempfile.TemporaryDirectory() as tmpdir:
                with (
                    patch.object(ign, "DATA_DIR", Path(tmpdir)),
                    patch.object(ign, "_fetch_zt_pool_day", side_effect=_fake_zt_day),
                    patch.object(ign, "_fetch_batch_quotes", side_effect=_fake_quotes),
                    patch.object(ign, "_fetch_em_klines", side_effect=_fake_klines),
                    patch.object(ign, "_batch_notice_fast", side_effect=_fake_notices),
                    patch.object(lu, "get_limitup_pool", side_effect=_fake_limitup),
                ):
                    r13 = await ign.scan_breakout_ignition(object(), include_cyb=False, lookback_days=20, now=t_1300)
                    self.assertEqual({x["code"] for x in r13["items"]}, {"600101", "600102", "600103", "600104"})

                    state["codes"] = ("600101", "600102", "600103", "600104", "600105")
                    state["klines"] = klines_1400
                    state["quotes"] = quotes_1400
                    state["fail_macro"] = True
                    r14 = await ign.scan_breakout_ignition(object(), include_cyb=False, lookback_days=20, now=t_1400)

                    self.assertEqual(r14["stats"]["marketRegime"]["macroSource"], "cached_fallback")
                    active_map = {x["code"]: x for x in r14["items"]}
                    retired_map = {x["code"]: x for x in r14["retiredItems"]}

                    # S4 真实滞回断言：600104 破 MA20 且 rs5d<0 仍凭滞回保留，对照组 600105 被正常拦下
                    self.assertIn("600104", active_map)
                    self.assertTrue(active_map["600104"]["retainedByHysteresis"])
                    self.assertLess(active_map["600104"]["rs5d"], 0.0)
                    self.assertNotIn("600105", active_map)

                    # 600101 点火、600102 急拉分流（不计入弱势剔除 filteredOutCount）、600103 破底失效
                    self.assertEqual(active_map["600101"]["sessionStatus"], "ACTIVE_IGNITING")
                    self.assertEqual(retired_map["600102"]["sessionStatus"], "EXTENDED")
                    self.assertEqual(retired_map["600103"]["sessionStatus"], "INVALIDATED")
                    self.assertEqual(r14["stats"]["filteredOutCount"], 1)  # 仅 600105
                    self.assertEqual(r14["stats"]["extendedDivertedCount"], 1)  # 600102

                    # S3 基准池严格闭环不变量：watch + igniting + baselineExtended + invalidated == baselineCount
                    sb14 = r14["stats"]["sessionBaseline"]
                    self.assertEqual(
                        sb14["watchCount"] + sb14["ignitingCount"] + sb14["baselineExtendedCount"] + sb14["invalidatedCount"],
                        sb14["baselineCount"],
                    )

                    # 重置基准池后，非基准急拉股 600102 不污染 baselineCount 且不伪造初见时间
                    r_reset = await ign.scan_breakout_ignition(
                        object(), include_cyb=False, lookback_days=20, reset_baseline=True, now=t_1400
                    )
                    sb_r = r_reset["stats"]["sessionBaseline"]
                    self.assertEqual(sb_r["baselineCount"], 1)  # 仅 600101（600104 失去滞回）
                    self.assertEqual(sb_r["baselineExtendedCount"], 0)
                    self.assertEqual(sb_r["externalExtendedCount"], 1)
                    self.assertEqual(
                        sb_r["watchCount"] + sb_r["ignitingCount"] + sb_r["baselineExtendedCount"] + sb_r["invalidatedCount"],
                        sb_r["baselineCount"],
                    )
                    ext_after = next(x for x in r_reset["retiredItems"] if x["code"] == "600102")
                    self.assertFalse(ext_after["wasInBaseline"])
                    self.assertEqual(ext_after["firstSeenAt"], "")

        asyncio.run(_run())

    def test_get_ignition_pool_reset_baseline_does_not_join_stale_singleflight(self):
        """M2 回归：普通扫描在途时触发 reset_baseline=True，必须独立重扫且旧扫描不得污染缓存。"""
        async def _run():
            await ign._RESULT_CACHE.clear()
            started_first = asyncio.Event()
            release_first = asyncio.Event()
            calls = []

            async def _fake_breakout(client, include_cyb=False, lookback_days=20, **kwargs):
                is_reset = bool(kwargs.get("reset_baseline"))
                calls.append(("reset" if is_reset else "normal", kwargs.get("expected_epoch")))
                if not is_reset:
                    started_first.set()
                    await release_first.wait()
                    return {
                        "items": [{"code": "600001", "name": "旧结果", "latestDate": "2026-12-24", "price": 10.0, "chg": 1.0, "stage": "CONVERGED_WAIT"}],
                        "retiredItems": [],
                        "stats": {"seedCount": 10},
                    }
                return {
                    "items": [{"code": "600888", "name": "重置后新结果", "latestDate": "2026-12-24", "price": 15.0, "chg": 2.0, "stage": "SHAKEOUT_READY"}],
                    "retiredItems": [],
                    "stats": {"seedCount": 10},
                }

            async def _fake_dip(client, **kwargs):
                return {"items": [], "usRadar": [], "deepBoards": [], "stats": {}}

            async def _fake_quotes(client, codes):
                return {c: {"price": 15.0, "chg": 2.0} for c in codes}

            with tempfile.TemporaryDirectory() as tmpdir:
                with (
                    patch.object(ign, "DATA_DIR", Path(tmpdir)),
                    patch.object(ign, "latest_or_current_trade_day", return_value="2026-12-24"),
                    patch.object(ign, "scan_breakout_ignition", side_effect=_fake_breakout),
                    patch.object(ign, "scan_dip_leaders", side_effect=_fake_dip),
                    patch.object(ign, "_fetch_batch_quotes", side_effect=_fake_quotes),
                    patch.object(ign, "get_ignition_tracking_pool", return_value={"ok": True, "summary": {}, "items": []}),
                    patch.object(ign, "_save_latest_sync", side_effect=lambda p: None),
                ):
                    t_normal = asyncio.create_task(ign.get_ignition_pool(force_refresh=True, http_client=object()))
                    await started_first.wait()

                    # 重置请求不应复用旧任务，且立即拿到新结果
                    r_reset = await ign.get_ignition_pool(reset_baseline=True, http_client=object())
                    self.assertEqual(r_reset["breakout"]["items"][0]["code"], "600888")
                    self.assertEqual(len(calls), 2)
                    self.assertEqual(calls[1][0], "reset")

                    # 释放滞后的旧扫描后，旧结果绝不覆盖 _RESULT_CACHE 中的重置结果
                    release_first.set()
                    await t_normal
                    r_cached = await ign.get_ignition_pool(force_refresh=False, http_client=object())
                    self.assertEqual(r_cached["breakout"]["items"][0]["code"], "600888")

        asyncio.run(_run())

    def test_macro_task_cancelled_cleanly_when_scan_fails_midway(self):
        """S1 回归：scan_breakout_ignition 中途抛异常时，并发 macro_task 必须被取消回收，无孤儿任务。"""
        async def _run():
            cancelled_flag = {"cancelled": False}

            async def _slow_macro(*args, **kwargs):
                try:
                    await asyncio.sleep(30.0)
                except asyncio.CancelledError:
                    cancelled_flag["cancelled"] = True
                    raise

            async def _boom_quotes(*args, **kwargs):
                raise RuntimeError("quote network boom")

            async def _fake_zt_day(client, d_str, sem, today_compact=""):
                return d_str, [{"c": "600101", "n": "测试", "hybk": "半导体", "lbc": 1, "p": 11.0}]

            with tempfile.TemporaryDirectory() as tmpdir:
                with (
                    patch.object(ign, "DATA_DIR", Path(tmpdir)),
                    patch.object(ign, "fetch_macro_context", side_effect=_slow_macro),
                    patch.object(ign, "_fetch_zt_pool_day", side_effect=_fake_zt_day),
                    patch.object(ign, "_fetch_batch_quotes", side_effect=_boom_quotes),
                ):
                    with self.assertRaises(RuntimeError):
                        await ign.scan_breakout_ignition(object(), include_cyb=False, lookback_days=20)
            self.assertTrue(cancelled_flag["cancelled"])

        asyncio.run(_run())

    def test_decision_grid_regime_hysteresis_and_veto_invariants(self):
        """
        多维决策空间 Sweep Grid（S2/S3 核心不变量穷举）：
        覆盖 regime_mode × in_baseline × riskLevel × stage × chg，验证：
        1) 高风险公告雷在 BEAR_STRICT 绝不入活跃池，且基准股标记 RISK_VETO（对账后强制 INVALIDATED 而非 EXTENDED）；
        2) PULLBACK_RISK 与 chg>=8.5% 在所有三种天时模式均分流至 EXTENDED 且不计入 weak_filtered_out_cnt；
        3) 实时转跌（chg=-2.0%）强制撤销旧 K 线缓存上的 isIntradayIgniting。
        """
        for mode in ("BEAR_STRICT", "RANGE_SELECTIVE", "BULL_NORMAL"):
            for in_base in (False, True):
                for risk_lv in ("安全", "高风险"):
                    for stage in ("SHAKEOUT_READY", "PULLBACK_RISK"):
                        for chg_v in (-2.0, 2.0, 9.2):
                            item = {
                                "code": "600519",
                                "name": "格点样本",
                                "price": 10.5,
                                "chg": chg_v,
                                "chg5d": 4.0,
                                "higherLow3d": True,
                                "ma5": 10.3,
                                "ma20": 10.1,
                                "aboveMa20": True,
                                "supportFloor": 10.0,
                                "volShrinkRatio": 0.55,
                                "biasMa5": 6.0 if stage == "PULLBACK_RISK" else 1.5,
                                "gainSinceZt": 16.0 if stage == "PULLBACK_RISK" else 3.0,
                                "stage": stage,
                                "riskLevel": risk_lv,
                                "isIntradayIgniting": True,
                                "rightSideConfirm": chg_v > 0,
                                "ignitionScore": 85,
                            }
                            fails = {}
                            active, ext, weak_cnt, ext_cnt = reg.apply_regime_hysteresis_filter(
                                [item],
                                baseline_codes={"600519"} if in_base else set(),
                                hysteresis_codes=set(),
                                failure_reasons=fails,
                                regime_mode=mode,
                                regime_label=mode,
                                sh_chg_1d=0.0,
                                sh_chg_5d=0.0,
                            )
                            # 不变量 1：任何时刻 active + ext <= 1，且实时跌 -2% 必撤销点火标记
                            self.assertLessEqual(len(active) + len(ext), 1)
                            if chg_v < 0:
                                self.assertFalse(item["isIntradayIgniting"])

                            # 不变量 2：BEAR_STRICT + 高风险公告雷必须走 RISK_VETO，绝不进 active 或 ext
                            if mode == "BEAR_STRICT" and risk_lv == "高风险":
                                self.assertEqual(len(active), 0)
                                self.assertEqual(len(ext), 0)
                                self.assertEqual(weak_cnt, 1)
                                if in_base:
                                    self.assertEqual(fails["600519"][0], "RISK_VETO")
                            # 不变量 3：非 BEAR 高风险雷下，急拉 >=8.5% 或 PULLBACK_RISK 在三模式全分流至 ext 且 weak_cnt=0
                            elif chg_v >= 8.5 or stage == "PULLBACK_RISK":
                                self.assertEqual(len(active), 0)
                                self.assertEqual(len(ext), 1)
                                self.assertEqual(weak_cnt, 0)
                                self.assertEqual(ext_cnt, 1)

        # 验证 RISK_VETO 在对账时即使涨幅 +7% 也严守 INVALIDATED，绝不标 EXTENDED
        async def _check_veto():
            with tempfile.TemporaryDirectory() as tmpdir:
                p = Path(tmpdir)
                await sess.reconcile_session_baseline(
                    trade_date="2026-12-24",
                    include_cyb=False,
                    lookback_days=20,
                    active_items=[{"code": "600519", "name": "测试", "price": 10.0, "chg": 1.0, "stage": "SHAKEOUT_READY"}],
                    extended_candidates=[],
                    failure_reasons={},
                    live_quotes={},
                    regime_label="退潮",
                    vol_fraction=0.7,
                    macro_source="live",
                    now_str="2026-12-24 13:00:00",
                    data_dir=p,
                )
                _, retired, _ = await sess.reconcile_session_baseline(
                    trade_date="2026-12-24",
                    include_cyb=False,
                    lookback_days=20,
                    active_items=[],
                    extended_candidates=[],
                    failure_reasons={"600519": ("RISK_VETO", "触发高风险公告雷")},
                    live_quotes={"600519": {"price": 10.8, "chg": 7.5}},
                    regime_label="退潮",
                    vol_fraction=0.7,
                    macro_source="live",
                    now_str="2026-12-24 14:00:00",
                    data_dir=p,
                )
                self.assertEqual(retired[0]["sessionStatus"], "INVALIDATED")

        asyncio.run(_check_veto())

    def test_reset_baseline_endpoint_requires_auth_post_only(self):
        """M1 回归：POST /api/stock/ignition_baseline_reset 必须鉴权（未登录 401，登录后 200）。"""
        from fastapi.testclient import TestClient
        from backend import app as app_mod

        with tempfile.TemporaryDirectory() as tmpdir:
            env = {"TSTOCK_DATA_DIR": tmpdir, "TSTOCK_DISABLE_WARMUP": "1"}
            with patch.dict(os.environ, env, clear=False):
                with TestClient(app_mod.app) as client:
                    # 初始化 owner 账号拿到 Bearer Token
                    r_setup = client.post(
                        "/api/auth/setup_owner",
                        json={"username": "ign_boss", "displayName": "Boss", "password": "StrongPassword!2026"},
                    )
                    self.assertEqual(r_setup.status_code, 200)
                    token = r_setup.json()["token"]
                    client.cookies.clear()

                    # 未登录 POST 重置 -> 401
                    r_unauth = client.post("/api/stock/ignition_baseline_reset", json={"includeCyb": False, "lookbackDays": 20})
                    self.assertEqual(r_unauth.status_code, 401)

                    # 已登录 POST 重置 -> 200 且透传 reset_baseline=True
                    mock_pool = AsyncMock(return_value={"ok": True, "breakout": {"items": [], "retiredItems": []}})
                    with patch.object(app_mod, "get_ignition_pool", new=mock_pool):
                        r_ok = client.post(
                            "/api/stock/ignition_baseline_reset",
                            json={"includeCyb": True, "lookbackDays": 10},
                            headers={"Authorization": f"Bearer {token}"},
                        )
                        self.assertEqual(r_ok.status_code, 200)
                        self.assertTrue(r_ok.json()["ok"])
                        _, kw = mock_pool.call_args
                        self.assertTrue(kw["reset_baseline"])
                        self.assertTrue(kw["include_cyb"])
                        self.assertEqual(kw["lookback_days"], 10)

    def test_notice_neutral_rank_stars_prevents_timeout_rank_shuffle(self):
        checked_safe = {"dragonStars": 4.5, "riskLevel": "安全", "noticeUnchecked": False}
        unchecked_same_tech = {"dragonStars": 4.0, "riskLevel": "未核验", "noticeUnchecked": True}
        warn_notice = {"dragonStars": 4.0, "riskLevel": "留意", "noticeUnchecked": False}
        self.assertEqual(sess.notice_neutral_rank_stars(checked_safe), 4.5)
        self.assertEqual(sess.notice_neutral_rank_stars(unchecked_same_tech), 4.5)
        self.assertEqual(sess.notice_neutral_rank_stars(warn_notice), 4.0)

    def test_hysteresis_retains_baseline_stock_on_borderline_vol_shrink_while_blocking_new_entry(self):
        t_1400 = datetime.datetime(2026, 12, 24, 14, 0, tzinfo=CN_TZ)
        d_border, _, _ = _build_live_day_fixture("2026-12-24", today_vol=52500.0, today_close_mult=0.996)
        d_border[-2]["vol"] = 18000.0
        d_border[-3]["vol"] = 20000.0

        pre_new, fail_new, hyst_new = ign._eval_daily_breakout_detailed(
            "600519", d_border, lookback_days=20, in_baseline=False, now=t_1400
        )
        self.assertIsNone(pre_new)
        self.assertIsNotNone(fail_new)
        self.assertFalse(hyst_new)

        pre_base, fail_base, hyst_base = ign._eval_daily_breakout_detailed(
            "600519", d_border, lookback_days=20, in_baseline=True, now=t_1400
        )
        self.assertIsNotNone(pre_base)
        self.assertIsNone(fail_base)
        self.assertTrue(hyst_base)

    def test_refresh_payload_quotes_updates_retired_items_and_intraday_delta(self):
        async def _run():
            payload = {
                "ok": True,
                "date": "2026-12-24",
                "breakout": {
                    "items": [{"code": "600101", "price": 10.0, "chg": 1.0, "firstSeenPrice": 10.0, "intradayDeltaPct": 0.0}],
                    "retiredItems": [{"code": "600102", "price": 10.5, "chg": 6.0, "firstSeenPrice": 10.0, "intradayDeltaPct": 5.0}],
                },
                "dipLeaders": {"items": []},
            }

            async def _fake_quotes(_client, codes):
                return {
                    "600101": {"price": 10.30, "chg": 3.0},
                    "600102": {"price": 10.80, "chg": 8.0},
                }

            with (
                patch.object(ign, "_fetch_batch_quotes", side_effect=_fake_quotes),
                patch.object(ign, "get_ignition_tracking_pool", return_value={"ok": True, "summary": {}, "items": []}),
            ):
                refreshed = await ign._refresh_payload_quotes_and_tracking(payload, http_client=object())
                self.assertEqual(refreshed["breakout"]["items"][0]["price"], 10.30)
                self.assertAlmostEqual(refreshed["breakout"]["items"][0]["intradayDeltaPct"], 3.0)
                self.assertEqual(refreshed["breakout"]["retiredItems"][0]["price"], 10.80)
                self.assertAlmostEqual(refreshed["breakout"]["retiredItems"][0]["intradayDeltaPct"], 8.0)

        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()
