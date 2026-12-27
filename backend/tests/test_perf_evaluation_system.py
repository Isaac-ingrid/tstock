import os
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from backend import app as app_mod
from backend import contract_matcher, historical_replay, market_breadth, shadow_portfolio


def _make_daily_series(start_px: float, changes_pct: list[float], start_idx: int = 0) -> list[dict]:
    bars = []
    px = float(start_px)
    import datetime as dt

    cur_d = dt.date(2025, 1, 2) + dt.timedelta(days=start_idx)
    for chg in changes_pct:
        while cur_d.weekday() >= 5:
            cur_d += dt.timedelta(days=1)
        prev = px
        px = round(prev * (1.0 + chg / 100.0), 2)
        o = round(prev * (1.0 + (chg * 0.25) / 100.0), 2)
        hi = round(max(o, px) * 1.012, 2)
        lo = round(min(o, px) * 0.988, 2)
        bars.append({
            "date": cur_d.isoformat(),
            "open": o,
            "close": px,
            "high": hi,
            "low": lo,
            "vol": 15000.0 if chg > 1.5 else 9000.0,
            "amount": 1.2e8,
            "turnover": 2.5,
        })
        cur_d += dt.timedelta(days=1)
    return bars


class TestPerfEvaluationSystem(unittest.TestCase):
    def test_contract_matcher_t1_lock_and_conservative_same_bar_stop_priority(self):
        # 信号日 2025-01-02 (10.00)，T+1 (2025-01-03) 开盘 10.00 买入 (stop=9.55, tp1=10.50)
        # T+1 当天哪怕盘中跌到 9.20 也受 A 股 T+1 锁仓限制绝不能当天卖出！
        # T+2 (2025-01-06) 单根日K既摸到 10.80 (>=tp1) 又探到 9.40 (<=stop=9.55)，保守原则必须优先判 HARD_STOP！
        bars = [
            {"date": "2025-01-02", "open": 9.9, "close": 10.0, "high": 10.1, "low": 9.85, "vol": 10000},
            {"date": "2025-01-03", "open": 10.0, "close": 9.7, "high": 10.05, "low": 9.20, "vol": 12000},
            {"date": "2025-01-06", "open": 9.8, "close": 10.2, "high": 10.85, "low": 9.40, "vol": 15000},
        ]
        sig = {
            "strategy": "ignition",
            "signalDate": "2025-01-02",
            "code": "600100",
            "name": "同方股份",
            "refPrice": 10.0,
            "buy": 10.0,
            "stop": 9.55,
            "sell1": 10.50,
            "sell2": 11.00,
        }
        res = contract_matcher.evaluate_signal_contract(sig, bars, slippage_side=0.001)
        self.assertEqual(res["fillStatus"], "FILLED")
        self.assertTrue(res["closed"])
        self.assertEqual(res["entryDate"], "2025-01-03")
        self.assertEqual(res["exitDate"], "2025-01-06")
        self.assertEqual(res["exitReason"], "HARD_STOP")
        self.assertLess(res["netReturnPct"], -4.0)

    def test_contract_matcher_tp1_staged_breakeven_and_limit_down_delay(self):
        # 测试分批止盈 tp1 后推保本止损，以及一字跌停卖不出自动顺延至开板日
        bars = [
            {"date": "2025-02-03", "open": 10.0, "close": 10.0, "high": 10.1, "low": 9.9, "vol": 10000},
            {"date": "2025-02-04", "open": 10.0, "close": 10.2, "high": 10.3, "low": 9.95, "vol": 11000},
            # T+1 (02-05): 冲高 10.60 触发 tp1 (10.50) 兑现半仓，止损上移至保本 10.00
            {"date": "2025-02-05", "open": 10.2, "close": 10.4, "high": 10.60, "low": 10.15, "vol": 14000},
            # T+2 (02-06): 回落至 9.90 触发剩余半仓保本止损 (10.00) -> 综合净收益仍为正！
            {"date": "2025-02-06", "open": 10.3, "close": 9.95, "high": 10.35, "low": 9.90, "vol": 10000},
        ]
        sig = {
            "strategy": "ignition",
            "signalDate": "2025-02-03",
            "code": "600100",
            "name": "同方股份",
            "refPrice": 10.0,
            "buy": 10.0,
            "stop": 9.55,
            "sell1": 10.50,
            "sell2": 11.00,
        }
        res = contract_matcher.evaluate_signal_contract(sig, bars, slippage_side=0.0)
        self.assertTrue(res["tp1Hit"])
        self.assertEqual(res["exitReason"], "BREAKEVEN_STOP")
        self.assertGreater(res["netReturnPct"], 2.0)

        # 测试一字跌停无法卖出顺延
        ld_bars = [
            {"date": "2025-03-03", "open": 10.0, "close": 10.0, "high": 10.0, "low": 10.0, "vol": 10000},
            {"date": "2025-03-04", "open": 10.0, "close": 10.0, "high": 10.05, "low": 9.95, "vol": 10000},
            # 03-05 一字跌停 (-10%) 卖不出
            {"date": "2025-03-05", "open": 9.0, "close": 9.0, "high": 9.0, "low": 9.0, "vol": 2000},
            # 03-06 开板 8.60 得以止损卖出
            {"date": "2025-03-06", "open": 8.6, "close": 8.7, "high": 8.8, "low": 8.5, "vol": 25000},
        ]
        res_ld = contract_matcher.evaluate_signal_contract(
            {**sig, "signalDate": "2025-03-03"},
            ld_bars,
            slippage_side=0.0,
        )
        self.assertTrue(res_ld["delayedExit"])
        self.assertEqual(res_ld["exitDate"], "2025-03-06")
        self.assertAlmostEqual(res_ld["exitPrice"], 8.6, places=2)

    def test_five_state_market_breadth_and_shadow_portfolio_red_gate_zero_cap(self):
        # 构造涵盖上涨、暴跌与冰点反抽的 45 日指数与 20 只样本股序列
        idx_chgs = [0.4] * 20 + [1.6, 1.5, -1.8, -2.1, -1.9, 1.4] + [0.2] * 19
        sh_bars = _make_daily_series(3000.0, idx_chgs)
        sample_map = {}
        for k in range(20):
            bias = 0.25 if k < 14 else -0.15
            s_chgs = [c * 1.3 + (bias if c >= 0 else -0.3) for c in idx_chgs]
            sample_map[f"sh600{k:03d}"] = _make_daily_series(10.0 + k, s_chgs)

        breadth = market_breadth.build_breadth_series_from_bars(
            {"sh000001": sh_bars, "sh000852": sh_bars},
            sample_map,
            {},
            max_days=45,
        )
        self.assertTrue(breadth["ok"])
        self.assertEqual(breadth["totalDays"], 45)
        states_seen = {d["marketState"] for d in breadth["days"]}
        self.assertIn("BROAD_RALLY", states_seen)
        self.assertIn("BROAD_SELLOFF", states_seen)

        # 验证红灯/普跌日的信号在 L2 影子账户中严格不扣款开仓，且计入 gateSavedR
        selloff_day = next(d for d in breadth["days"] if d["riskValve"] == "RED")
        rally_day = next(d for d in breadth["days"] if d["riskValve"] == "GREEN")
        records = [
            {
                "id": "t1",
                "code": "600001",
                "name": "测试红灯拦截",
                "strategy": "ignition",
                "hybk": "软件开发",
                "score": 85,
                "signalDate": selloff_day["date"],
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": True,
                    "entryDate": selloff_day["date"],
                    "exitDate": breadth["days"][-1]["date"],
                    "entryPrice": 10.0,
                    "exitPrice": 9.2,
                    "exitReason": "HARD_STOP",
                    "netReturnPct": -8.0,
                    "riskPct": 4.0,
                    "rMultiple": -2.0,
                    "entryState": "BROAD_SELLOFF",
                    "worstHoldState": "BROAD_SELLOFF",
                },
            },
            {
                "id": "t2",
                "code": "600002",
                "name": "测试绿灯顺势",
                "strategy": "ignition",
                "hybk": "半导体",
                "score": 88,
                "isMainTheme": True,
                "signalDate": rally_day["date"],
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryDate": rally_day["date"],
                    "exitDate": breadth["days"][-1]["date"],
                    "entryPrice": 10.0,
                    "exitPrice": 10.8,
                    "exitReason": "TP2_TARGET",
                    "netReturnPct": 7.6,
                    "riskPct": 4.0,
                    "rMultiple": 1.9,
                    "entryState": "BROAD_RALLY",
                    "worstHoldState": "STRUCTURAL_ROTATION",
                },
            },
        ]
        sp = shadow_portfolio.simulate_shadow_portfolio(records, breadth, initial_capital=100000.0, warmup_mode="legacy_paper_1r")
        self.assertTrue(sp["ok"])
        self.assertEqual(sp["totalTrades"], 1)  # 红灯单被严格拦截，仅执行绿灯单
        self.assertEqual(sp["gateBlockedCount"], 1)
        self.assertAlmostEqual(sp["gateSavedR"], 2.0, places=2)  # 成功帮账户少亏 2.0R
        self.assertGreater(sp["finalEquity"], 100000.0)

        # 验证四级可信度准入评级：小样本自动锁在 L0，足量跨周期正期望解锁 L2，样本外恶化触发 L3 降级
        gates_small = shadow_portfolio.compute_strategy_trust_gates(records, [], breadth["latestRegime"])
        self.assertEqual(gates_small["ignition"]["tier"], "L0")

        big_hist = []
        cycle_states = ["BROAD_RALLY", "STRUCTURAL_ROTATION", "BROAD_SELLOFF", "CLIMAX_TRANSITION"]
        for idx_i in range(60):
            st_k = cycle_states[idx_i % len(cycle_states)]
            win = (idx_i % 3) != 0
            ret = 4.2 if win else -2.4
            big_hist.append({
                "id": f"h{idx_i}",
                "code": f"600{idx_i:03d}",
                "name": "样本",
                "strategy": "ignition",
                "signalDate": "2025-05-01",
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryDate": "2025-05-02",
                    "exitDate": "2025-05-08",
                    "entryPrice": 10.0,
                    "exitPrice": 10.42 if win else 9.76,
                    "netReturnPct": ret,
                    "riskPct": 3.0,
                    "rMultiple": round(ret / 3.0, 2),
                    "alphaVsMedianPct": 1.2 if win else -0.8,
                    "entryState": st_k,
                    "worstHoldState": st_k,
                },
            })
        gates_l2 = shadow_portfolio.compute_strategy_trust_gates(big_hist, [], {"marketState": "STRUCTURAL_ROTATION", "riskValve": "GREEN"})
        self.assertEqual(gates_l2["ignition"]["tier"], "L2")
        self.assertEqual(gates_l2["ignition"]["recR"], 1.0)

        # 构造 12 笔温和回撤的实盘前向样本外记录 (-0.30R) -> 触发 L3_DECAY_DOWNGRADE (0.5R 预警降档)
        mild_decay_live = [
            {
                **big_hist[0],
                "id": f"live_mild_{j}",
                "contractEval": {
                    **big_hist[0]["contractEval"],
                    "exitDate": f"2026-12-{(j % 20) + 1:02d}",
                    "netReturnPct": -0.9,
                    "rMultiple": -0.3,
                },
            }
            for j in range(12)
        ]
        gates_l3 = shadow_portfolio.compute_strategy_trust_gates(big_hist, mild_decay_live, {"marketState": "STRUCTURAL_ROTATION", "riskValve": "GREEN"})
        self.assertEqual(gates_l3["ignition"]["tier"], "L3")
        self.assertEqual(gates_l3["ignition"]["recR"], 0.5)

        # 构造 12 笔急性深度失血的实盘前向记录 (-0.85R, 模拟实盘13笔-0.87R) -> 不得因未满20笔放宽到L3，必须立即升级 L0_FREEZE (0R)！
        acute_bleed_live = [
            {
                **big_hist[0],
                "id": f"live_acute_{j}",
                "contractEval": {
                    **big_hist[0]["contractEval"],
                    "exitDate": f"2026-12-{(j % 20) + 1:02d}",
                    "netReturnPct": -2.55,
                    "rMultiple": -0.85,
                },
            }
            for j in range(12)
        ]
        gates_acute = shadow_portfolio.compute_strategy_trust_gates(big_hist, acute_bleed_live, {"marketState": "STRUCTURAL_ROTATION", "riskValve": "GREEN"})
        self.assertEqual(gates_acute["ignition"]["tier"], "L0")
        self.assertEqual(gates_acute["ignition"]["recR"], 0.0)

    def test_pit_sector_main_theme_and_causal_l0_freeze_vs_unfrozen(self):
        # 1. 验证申万行业截面真主线严格无前视偏差（篡改 t 之后未来 K 线绝不改变 t 当日主线判定）
        uni = [
            {"tcode": "sh600001", "code": "600001", "name": "半导体龙一", "hybk": "半导体"},
            {"tcode": "sh600002", "code": "600002", "name": "钢铁股", "hybk": "普钢"},
            {"tcode": "sh600003", "code": "600003", "name": "煤炭股", "hybk": "煤炭开采"},
            {"tcode": "sh600004", "code": "600004", "name": "地产股", "hybk": "房地产开发"},
            {"tcode": "sh600005", "code": "600005", "name": "纺织股", "hybk": "纺织制造"},
        ]
        bars_a = {
            "sh600001": _make_daily_series(20.0, [2.2] * 12 + [-3.0] * 5),
            "sh600002": _make_daily_series(10.0, [-0.4] * 12 + [4.5] * 5),
            "sh600003": _make_daily_series(10.0, [-0.2] * 17),
            "sh600004": _make_daily_series(10.0, [-0.3] * 17),
            "sh600005": _make_daily_series(10.0, [-0.5] * 17),
        }
        top_1 = historical_replay.compute_pit_top_sectors(uni, bars_a, top_quantile=0.25)
        probe_date = bars_a["sh600001"][10]["date"]
        self.assertIn("半导体", top_1[probe_date])
        self.assertNotIn("普钢", top_1[probe_date])

        # 剧烈篡改 probe_date 之后的未来涨跌幅，断言 probe_date 当日主线集合 100% 不变
        bars_b = {k: [dict(x) for x in v] for k, v in bars_a.items()}
        for idx_f in range(11, 17):
            bars_b["sh600001"][idx_f]["close"] = 1.0
            bars_b["sh600002"][idx_f]["close"] = 99.0
        top_2 = historical_replay.compute_pit_top_sectors(uni, bars_b, top_quantile=0.25)
        self.assertEqual(top_1[probe_date], top_2[probe_date])

        # 2. 验证影子账户因果 L0 自动冻结日线负期望代理赛道（tail isDailyProxy=True）显著提升净值
        sh_bars = _make_daily_series(3100.0, [0.3] * 30)
        breadth = {
            "ok": True,
            "totalDays": len(sh_bars),
            "days": [
                {
                    "date": b["date"],
                    "marketState": "STRUCTURAL_ROTATION",
                    "allowedCapPct": 80,
                    "riskValve": "GREEN",
                    "csi1000ChgPct": 0.1,
                    "medianChgPct": 0.1,
                }
                for b in sh_bars
            ],
        }
        mixed_records = []
        for k in range(25):
            ed = sh_bars[k]["date"]
            exd = sh_bars[min(len(sh_bars) - 1, k + 1)]["date"]
            mixed_records.append({
                "id": f"proxy_tail_{k}",
                "code": f"002{k:03d}",
                "name": "日线代理负期望",
                "strategy": "tail",
                "isDailyProxy": True,
                "hybk": f"行业{k}",
                "score": 82,
                "signalDate": ed,
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryDate": ed,
                    "exitDate": exd,
                    "entryPrice": 10.0,
                    "exitPrice": 9.8,
                    "exitReason": "HARD_STOP",
                    "netReturnPct": -2.0,
                    "riskPct": 2.0,
                    "rMultiple": -1.0,
                    "entryState": "STRUCTURAL_ROTATION",
                    "worstHoldState": "STRUCTURAL_ROTATION",
                },
            })
        mixed_records.append({
            "id": "good_ign_1",
            "code": "600888",
            "name": "主线起爆",
            "strategy": "ignition",
            "isDailyProxy": False,
            "hybk": "半导体",
            "score": 88,
            "isMainTheme": True,
            "signalDate": sh_bars[5]["date"],
            "contractEval": {
                "fillStatus": "FILLED",
                "closed": True,
                "gateBlocked": False,
                "entryDate": sh_bars[5]["date"],
                "exitDate": sh_bars[8]["date"],
                "entryPrice": 10.0,
                "exitPrice": 10.6,
                "exitReason": "TP2_TARGET",
                "netReturnPct": 6.0,
                "riskPct": 3.0,
                "rMultiple": 2.0,
                "entryState": "STRUCTURAL_ROTATION",
                "worstHoldState": "STRUCTURAL_ROTATION",
            },
        })

        sp_unfrozen = shadow_portfolio.simulate_shadow_portfolio(
            mixed_records, breadth, freeze_l0_daily_proxy=False
        )
        sp_frozen = shadow_portfolio.simulate_shadow_portfolio(
            mixed_records, breadth, freeze_l0_daily_proxy=True, warmup_mode="legacy_paper_1r"
        )
        self.assertGreater(sp_frozen["finalEquity"], sp_unfrozen["finalEquity"])
        self.assertIn("tail", sp_frozen["frozenL0Strategies"])
        self.assertEqual(sp_frozen["l0FrozenCount"], 25)
        self.assertGreater(sp_frozen["l0FrozenSavedR"], 20.0)

    def test_realtime_rotation_gate_and_ignition_strict_tags(self):
        from backend import ignition_regime, limitup

        # 1) STRUCTURAL_ROTATION 下：派发日 NORMAL + 上涨占比 >= 48% 放行短线；任一缺失则收紧暂停
        mt_normal = {
            "structure": "RANGE",
            "topDivergence": False,
            "oneilRegime": {
                "worstDistributionRisk": "NORMAL",
                "primary": {"distributionDays": {"riskLevel": "NORMAL"}},
            },
        }
        g_open = limitup.build_rotation_gate_snapshot(52.3, "GREEN", mt_normal)
        self.assertEqual(g_open["fiveState"], "STRUCTURAL_ROTATION")
        self.assertTrue(g_open["shortGateOpen"])

        g_low_breadth = limitup.build_rotation_gate_snapshot(43.5, "GREEN", mt_normal)
        self.assertEqual(g_low_breadth["fiveState"], "STRUCTURAL_ROTATION")
        self.assertFalse(g_low_breadth["shortGateOpen"])

        mt_caution = {
            "structure": "UPTREND",
            "topDivergence": False,
            "oneilRegime": {
                "worstDistributionRisk": "CAUTION",
                "primary": {"distributionDays": {"riskLevel": "CAUTION"}},
            },
        }
        g_caution = limitup.build_rotation_gate_snapshot(55.0, "GREEN", mt_caution)
        self.assertFalse(g_caution["shortGateOpen"])

        # 2) 起爆过滤挂载 rotationStrictQualified 与 rotationGateTag 且不破坏基准池滞回
        cands = [
            {
                "code": "600101",
                "name": "主线强RS达标",
                "price": 10.5,
                "chg": 1.8,
                "chg5d": 3.5,
                "higherLow3d": True,
                "ma5": 10.3,
                "ma20": 10.0,
                "aboveMa20": True,
                "supportFloor": 9.9,
                "volShrinkRatio": 0.55,
                "stage": "SHAKEOUT_READY",
                "isMainTheme": True,
                "ignitionScore": 84,
            },
            {
                "code": "600102",
                "name": "非主线弱RS潜伏",
                "price": 10.2,
                "chg": 0.2,
                "chg5d": -0.3,
                "higherLow3d": True,
                "ma5": 10.2,
                "ma20": 10.0,
                "aboveMa20": True,
                "supportFloor": 9.8,
                "volShrinkRatio": 0.62,
                "stage": "CONVERGED_WAIT",
                "isMainTheme": False,
                "ignitionScore": 78,
            },
        ]
        active, _, _, _ = ignition_regime.apply_regime_hysteresis_filter(
            [dict(row, marketState="STRUCTURAL_ROTATION") for row in cands],
            baseline_codes=set(),
            hysteresis_codes=set(),
            failure_reasons={},
            regime_mode="RANGE_SELECTIVE",
            regime_label="震荡去弱留强",
            sh_chg_1d=0.2,
            sh_chg_5d=0.5,
        )
        self.assertEqual(len(active), 2)
        by_c = {x["code"]: x for x in active}
        self.assertTrue(by_c["600101"]["rotationStrictQualified"])
        self.assertIn("达标", by_c["600101"]["rotationGateTag"])
        self.assertFalse(by_c["600102"]["rotationStrictQualified"])
        self.assertIn("分化慎入", by_c["600102"]["rotationGateTag"])

    def test_perf_backtest_api_route_auth_guard(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            env = {
                "TSTOCK_DATA_DIR": tmpdir,
                "TSTOCK_DISABLE_WARMUP": "1",
                "TSTOCK_INTERNAL_CRON_TOKEN": "cron-secret-eval",
            }
            with patch.dict(os.environ, env, clear=False):
                with TestClient(app_mod.app) as client:
                    client.post(
                        "/api/auth/setup_owner",
                        json={"username": "evaladmin", "displayName": "Admin", "password": "StrongPassword!2026"},
                    )
                    client.cookies.clear()
                    r_unauth = client.post("/api/stock/perf_backtest_run", json={"days": 120, "universeSize": 40})
                    self.assertEqual(r_unauth.status_code, 401)

                    with patch.object(
                        app_mod,
                        "run_historical_replay",
                        new=AsyncMock(return_value={"ok": True, "actualTradingDays": 120, "totalSignals": 42, "records": [{"id": "x"}]}),
                    ):
                        r_ok = client.post(
                            "/api/stock/perf_backtest_run",
                            json={"days": 120, "universeSize": 40},
                            headers={"X-Internal-Cron-Token": "cron-secret-eval"},
                        )
                        self.assertEqual(r_ok.status_code, 200)
                        body_ok = r_ok.json()
                        self.assertEqual(body_ok["totalSignals"], 42)
                        self.assertNotIn("records", body_ok)

                    # GET /api/stock/market_breadth?refresh=true 必须强制鉴权，未登录返回 401
                    r_b_unauth = client.get("/api/stock/market_breadth?refresh=true&days=30")
                    self.assertEqual(r_b_unauth.status_code, 401)
                    with patch.object(
                        app_mod,
                        "ensure_market_breadth_ledger",
                        new=AsyncMock(return_value={"ok": True, "totalDays": 30, "days": []}),
                    ) as mock_ensure:
                        r_b_ok = client.get(
                            "/api/stock/market_breadth?refresh=true&days=30",
                            headers={"X-Internal-Cron-Token": "cron-secret-eval"},
                        )
                        self.assertEqual(r_b_ok.status_code, 200)
                        # 短窗口 days=30 禁止覆写全局长周期账本
                        self.assertFalse(mock_ensure.await_args.kwargs.get("persist", True))

    def test_contract_matcher_no_ghost_fill_and_conservative_steady_t(self):
        # M5: 当 buyHi < open <= maxChase 且全天最低价 > buyHi 时，严禁以低于 low 的幽灵价成交（使用 steady 真实命中 else 撮合分支）
        sig = {
            "strategy": "steady",
            "code": "600000",
            "name": "测试",
            "signalDate": "2026-05-01",
            "refPrice": 10.0,
            "buy": 10.0,
            "stop": 9.3,
            "sell1": 10.5,
            "sell2": 11.5,
        }
        bars = [
            {"date": "2026-05-01", "open": 10.0, "high": 10.1, "low": 9.9, "close": 10.0, "vol": 1000},
            {"date": "2026-05-04", "open": 10.19, "high": 10.5, "low": 10.19, "close": 10.4, "vol": 1200},
            {"date": "2026-05-05", "open": 10.4, "high": 10.8, "low": 10.35, "close": 10.7, "vol": 1200},
        ]
        res = contract_matcher.evaluate_signal_contract(sig, bars, slippage_side=0.001)
        self.assertEqual(res["fillStatus"], "FILLED")
        self.assertGreaterEqual(res["entryPrice"], bars[1]["low"])
        self.assertAlmostEqual(res["entryPrice"], 10.19, places=2)

    def test_zero_lookahead_pit_mv_and_trust_gate_ascending_sort(self):
        # M2: 无 turnover 时严禁使用 bars[-1]["close"] 未来价反推市值
        self.assertIsNone(historical_replay._estimate_pit_mv_yi({"close": 5.0, "amount": 0.0, "turnover": None}, 20.0, 120.0))
        self.assertAlmostEqual(
            historical_replay._estimate_pit_mv_yi({"close": 10.0, "amount": 2e8, "turnover": 2.0}, 20.0, 120.0),
            100.0,
            places=2,
        )

        # M6: 倒序历史 records 必须按日期升序排序后再取最近 8 笔，防止 2024 年旧亏损误触发熔断
        hist_desc = []
        for i in range(25):
            is_old = i >= 17
            d = f"2024-03-{10 + (24 - i):02d}" if is_old else f"2026-11-{25 - i:02d}"
            hist_desc.append({
                "strategy": "bottom",
                "signalDate": d,
                "code": "600000",
                "marketState": "STRUCTURAL_ROTATION",
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryState": "STRUCTURAL_ROTATION",
                    "exitDate": d,
                    "rMultiple": -1.0 if is_old else 2.0,
                    "netReturnPct": -3.0 if is_old else 6.0,
                    "alphaVsMedianPct": 0.5,
                },
            })
        tg = shadow_portfolio.compute_strategy_trust_gates(
            hist_desc, [], {"marketState": "STRUCTURAL_ROTATION", "riskValve": "GREEN"}
        )["bottom"]
        self.assertEqual(tg["recentAvgR"], 2.0)
        self.assertNotEqual(tg["tier"], "L0")

    def test_kline_cache_nan_filter_tcode_validation_and_qfq_seam_guard(self):
        # NaN 穿透防护与非法路径拦截
        cleaned = market_breadth._clean_bars([
            {"date": "2026-05-01", "open": 10.0, "high": 11.0, "low": 9.0, "close": float("nan"), "vol": 100},
            {"date": "2026-05-02", "open": 10.0, "high": 10.5, "low": 9.8, "close": 10.2, "vol": 1000, "amount": 1e8, "turnover": 2.0},
        ])
        self.assertEqual(len(cleaned), 1)
        self.assertEqual(cleaned[0]["date"], "2026-05-02")

        with tempfile.TemporaryDirectory() as tmpdir:
            self.assertEqual(market_breadth.save_cached_symbol_bars("sh/../xx", cleaned, data_dir=tmpdir), [])
            # 1) 合并保留既有 amount/turnover，不因精简写入抹零
            base_bars = [
                {"date": "2026-05-01", "open": 10.0, "high": 10.2, "low": 9.8, "close": 10.0, "vol": 1000, "amount": 5e7, "turnover": 1.8},
                {"date": "2026-05-02", "open": 10.0, "high": 10.5, "low": 9.9, "close": 10.2, "vol": 1200, "amount": 6e7, "turnover": 2.1},
            ]
            market_breadth.save_cached_symbol_bars("sh600001", base_bars, data_dir=tmpdir)
            inc_no_to = [
                {"date": "2026-05-02", "open": 10.0, "high": 10.5, "low": 9.9, "close": 10.2, "vol": 1200},
                {"date": "2026-05-03", "open": 10.2, "high": 10.6, "low": 10.1, "close": 10.4, "vol": 1100},
            ]
            merged = market_breadth.save_cached_symbol_bars("sh600001", inc_no_to, data_dir=tmpdir)
            self.assertEqual(len(merged), 3)
            self.assertAlmostEqual(merged[1]["turnover"], 2.1, places=2)
            self.assertGreater(merged[1]["amount"], 0.0)

            # 2) 前复权除权接缝跳变检测 (>0.2%)：自动丢弃旧除权序列，严防制造假跳空断崖
            split_bars = [
                {"date": "2026-05-02", "open": 6.67, "high": 7.0, "low": 6.6, "close": 6.8, "vol": 1800},
                {"date": "2026-05-03", "open": 6.8, "high": 7.1, "low": 6.75, "close": 6.95, "vol": 1700},
            ]
            self.assertTrue(market_breadth._has_qfq_seam_mismatch(merged, split_bars))
            replaced = market_breadth.save_cached_symbol_bars("sh600001", split_bars, data_dir=tmpdir)
            self.assertEqual(len(replaced), 2)
            self.assertAlmostEqual(replaced[0]["close"], 6.8, places=2)

    def test_limitup_rotation_gate_five_states_downtrend_and_missing_breadth(self):
        from backend import limitup

        mt_normal = {
            "structure": "RANGE",
            "topDivergence": False,
            "bottomDivergence": False,
            "oneilRegime": {"worstDistributionRisk": "NORMAL", "primary": {"distributionDays": {"riskLevel": "NORMAL"}}},
        }
        # 缺失广度必须 Fail-Closed，既不误放行也不误判普跌
        g_missing = limitup.build_rotation_gate_snapshot(None, "GREEN", mt_normal)
        self.assertEqual(g_missing["fiveState"], "STRUCTURAL_ROTATION")
        self.assertFalse(g_missing["hasBreadth"])
        self.assertFalse(g_missing["shortGateOpen"])

        # 大盘 DOWNTREND 必须强制防守，不得放行短线
        g_down = limitup.build_rotation_gate_snapshot(55.0, "GREEN", {**mt_normal, "structure": "DOWNTREND"})
        self.assertEqual(g_down["fiveState"], "BROAD_SELLOFF")
        self.assertFalse(g_down["shortGateOpen"])

        # 冰点修复 WASHOUT_BOUNCE 正常输出
        g_wash = limitup.build_rotation_gate_snapshot(
            54.0, "RED", {**mt_normal, "structure": "DOWNTREND", "bottomDivergence": True}
        )
        self.assertEqual(g_wash["fiveState"], "WASHOUT_BOUNCE")
        self.assertFalse(g_wash["shortGateOpen"])

        # 顶背离 + 高上涨占比优先进入 CLIMAX_TRANSITION（与 JS 端严格同口径）
        g_top = limitup.build_rotation_gate_snapshot(70.0, "GREEN", {**mt_normal, "topDivergence": True})
        self.assertEqual(g_top["fiveState"], "CLIMAX_TRANSITION")
        self.assertFalse(g_top["shortGateOpen"])

    def test_causal_rolling_25_l0_circuit_breaker_stops_h2_regime_bleed_and_recovers(self):
        # 模拟非日线代理策略（如 bottom）在 H1 前 25 笔连赢攒下丰厚累计正期望 (+30R)，
        # 随后在 H2 风格切换期遭遇 45 笔持续失血 (-0.6R/笔，累计仍余 +3R 未破全历史累计红线)，再在末尾 28 笔重新转强 (+1.0R/笔)：
        # 1) 仅靠全历史累计均值 (rolling_l0_window=0) 会因吃 H1 老本而全程不熔断，承受完整 H2 回撤；
        # 2) 开启近 25 笔滚动因果熔断 (rolling_l0_window=25) 后，H2 失血期自动触发滚动 L0 冻结止血，
        #    且待背景纸面信号近 25 笔期望恢复为正后自动解冻恢复实盘开仓。
        bars = _make_daily_series(3200.0, [0.2] * 105)
        breadth = {
            "ok": True,
            "totalDays": len(bars),
            "days": [
                {
                    "date": b["date"],
                    "marketState": "STRUCTURAL_ROTATION",
                    "allowedCapPct": 80,
                    "riskValve": "GREEN",
                    "csi1000ChgPct": 0.0,
                    "medianChgPct": 0.0,
                }
                for b in bars
            ],
        }

        records = []
        # 阶段一 (索引 0..24, 25笔): H1 顺风大赚 (+1.2R, +3.6%) -> 累计 +30.0R
        # 阶段二 (索引 25..69, 45笔): H2 逆风持续钝刀失血 (-0.6R, -1.8%) -> 累计最低仍为 +3.0R > 0，但滚动25笔跌至 -0.6R
        # 阶段三 (索引 70..97, 28笔): 风格修复重回正期望 (+1.0R, +3.0%) -> 滚动25笔转正后自动解冻
        for k in range(98):
            ed = bars[k + 1]["date"]
            exd = bars[k + 2]["date"]
            if k < 25:
                r_mult, net_pct, ex_px, reason = 1.2, 3.6, 10.36, "TP2_TARGET"
            elif k < 70:
                r_mult, net_pct, ex_px, reason = -0.6, -1.8, 9.82, "HARD_STOP"
            else:
                r_mult, net_pct, ex_px, reason = 1.0, 3.0, 10.30, "TP2_TARGET"
            records.append({
                "id": f"bot_roll_{k}",
                "code": f"601{k:03d}",
                "name": f"抄底样本{k}",
                "strategy": "bottom",
                "isDailyProxy": False,
                "hybk": f"细分行业{k % 10}",
                "score": 84,
                "signalDate": bars[k]["date"],
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryDate": ed,
                    "exitDate": exd,
                    "entryPrice": 10.0,
                    "exitPrice": ex_px,
                    "exitReason": reason,
                    "netReturnPct": net_pct,
                    "riskPct": 3.0,
                    "rMultiple": r_mult,
                    "entryState": "STRUCTURAL_ROTATION",
                    "worstHoldState": "STRUCTURAL_ROTATION",
                },
            })

        sp_cum_only = shadow_portfolio.simulate_shadow_portfolio(
            records,
            breadth,
            warmup_mode="legacy_paper_1r", rolling_l0_window=0,
        )
        sp_dual_l0 = shadow_portfolio.simulate_shadow_portfolio(
            records,
            breadth,
            warmup_mode="legacy_paper_1r", rolling_l0_window=25,
        )

        # 仅全历史累计模式下吃老本未触发任何冻结；双重因果熔断模式精准拦截阶段二中后段失血单
        self.assertEqual(sp_cum_only["l0FrozenCount"], 0)
        self.assertGreater(sp_dual_l0["l0RollingFrozenCount"], 20)
        self.assertIn("bottom", sp_dual_l0["frozenL0Strategies"])
        self.assertGreater(sp_dual_l0["finalEquity"], sp_cum_only["finalEquity"])
        self.assertGreater(sp_dual_l0["maxDrawdownPct"], sp_cum_only["maxDrawdownPct"])  # 回撤更浅（负数更大）

        # 验证阶段三滚动窗口修复后已自动解冻恢复开仓（最近成交记录中包含阶段三索引 >=90 的标的）
        recent_codes = {t["code"] for t in sp_dual_l0["recentTrades"]}
        self.assertTrue(any(int(c[-3:]) >= 90 for c in recent_codes))

    def test_unbiased_universe_broken_board_zt_entry_and_no_default_steady_t(self):
        # 1) 无前视偏差样本池严格来自 ashare_universe.json 主板轮询，不再注入后期 steady-pool 赢家名单
        uni = market_breadth.build_stratified_sample_universe(120)
        self.assertEqual(len(uni), 120)
        self.assertTrue(all(u["role"] == "sector_rep" for u in uni))
        self.assertTrue(all(u["code"].startswith(("00", "60")) for u in uni))
        sz_cnt = sum(1 for u in uni if u["code"].startswith("00"))
        sh_cnt = sum(1 for u in uni if u["code"].startswith("60"))
        self.assertGreater(sz_cnt, 20)
        self.assertGreater(sh_cnt, 20)

        # 2) 炸板样本 (BROKEN_BOARD) 必须按触板涨停价而非炸板收盘价结算买入，真实暴露当日大面亏损
        zb_bars = [
            {"date": "2026-12-17", "open": 10.0, "close": 10.0, "high": 10.1, "low": 9.9, "vol": 10000},
            {"date": "2026-12-18", "open": 10.2, "close": 10.1, "high": 11.0, "low": 10.0, "vol": 25000},
            {"date": "2026-12-21", "open": 10.0, "close": 10.2, "high": 10.3, "low": 9.9, "vol": 18000},
        ]
        # 模拟旧账本误把炸板收盘价 10.10 存为 refPrice：contract_matcher 必须按当日最高触板价 11.00 核定真实买入成本
        zb_sig = {
            "strategy": "board",
            "subType": "BROKEN_BOARD",
            "isBrokenBoard": True,
            "signalDate": "2026-12-18",
            "code": "600123",
            "name": "炸板测试",
            "refPrice": 10.1,
            "buy": 10.1,
        }
        ce_zb = contract_matcher.evaluate_signal_contract(zb_sig, zb_bars, slippage_side=0.0)
        self.assertEqual(ce_zb["fillStatus"], "FILLED")
        self.assertAlmostEqual(ce_zb["entryPrice"], 11.0, places=2)
        self.assertLess(ce_zb["netReturnPct"], -6.0)

        # 3) steady 默认关闭日K倒T代理 (tAlphaPct == 0.0)
        st_bars = [
            {"date": "2026-05-01", "open": 10.0, "close": 10.0, "high": 10.1, "low": 9.9, "vol": 10000},
            {"date": "2026-05-04", "open": 10.0, "close": 10.05, "high": 10.1, "low": 9.95, "vol": 10000},
            {"date": "2026-05-05", "open": 10.1, "close": 10.02, "high": 10.35, "low": 9.98, "vol": 12000},
            {"date": "2026-05-06", "open": 10.05, "close": 10.60, "high": 11.05, "low": 10.0, "vol": 15000},
        ]
        st_sig = {"strategy": "steady", "signalDate": "2026-05-01", "code": "600500", "name": "稳健测试", "refPrice": 10.0, "buy": 10.0, "amp20": 2.5}
        ce_st = contract_matcher.evaluate_signal_contract(st_sig, st_bars, slippage_side=0.0)
        self.assertEqual(ce_st["tAlphaPct"], 0.0)

    def test_unified_trust_gate_prevents_short_live_override_and_escalates_to_l0(self):
        # 1) 历史 680 日负期望 (board: 40 笔 -0.30R)，哪怕短期实盘有 80 笔正收益也不得覆盖 histStats 或解冻 L0！
        bad_hist_board = [
            {
                "id": f"hb_{i}",
                "code": f"600{i:03d}",
                "strategy": "board",
                "isDailyProxy": True,
                "signalDate": f"2025-01-{(i % 20) + 1:02d}",
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryDate": f"2025-01-{(i % 20) + 1:02d}",
                    "exitDate": f"2025-01-{(i % 20) + 2:02d}",
                    "netReturnPct": -1.5,
                    "riskPct": 4.5,
                    "rMultiple": -0.33,
                    "entryState": "STRUCTURAL_ROTATION",
                },
            }
            for i in range(40)
        ]
        fake_good_live_board = [
            {
                "id": f"lb_{i}",
                "code": f"601{i:03d}",
                "strategy": "board",
                "signalDate": "2026-11-27",
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryDate": "2026-11-27",
                    "exitDate": "2026-11-30",
                    "netReturnPct": 4.0,
                    "riskPct": 4.5,
                    "rMultiple": 0.89,
                    "entryState": "BROAD_RALLY",
                },
            }
            for i in range(80)
        ]
        tg_b = shadow_portfolio.compute_strategy_trust_gates(
            bad_hist_board, fake_good_live_board, {"marketState": "STRUCTURAL_ROTATION", "riskValve": "GREEN"}
        )["board"]
        self.assertEqual(tg_b["tier"], "L0")
        self.assertEqual(tg_b["recR"], 0.0)
        self.assertEqual(tg_b["histStats"]["count"], 40)
        self.assertEqual(tg_b["liveStats"]["count"], 80)

        # 2) 历史达 L2 但实盘前向 >=20 笔触发统一 EWMA/累计熔断 -> 从 L2 直接升级锁死 L0 (0R)
        cycle_states = ["BROAD_RALLY", "STRUCTURAL_ROTATION", "BROAD_SELLOFF", "CLIMAX_TRANSITION"]
        good_hist_ign = [
            {
                "id": f"hi_{i}",
                "code": f"602{i:03d}",
                "strategy": "ignition",
                "signalDate": f"2025-{(i % 9) + 1:02d}-{(i % 20) + 1:02d}",
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryDate": f"2025-{(i % 9) + 1:02d}-{(i % 20) + 1:02d}",
                    "exitDate": f"2025-{(i % 9) + 1:02d}-{(i % 20) + 2:02d}",
                    "netReturnPct": 3.6 if i % 3 != 0 else -2.1,
                    "riskPct": 3.0,
                    "rMultiple": 1.2 if i % 3 != 0 else -0.7,
                    "alphaVsMedianPct": 0.8,
                    "entryState": cycle_states[i % len(cycle_states)],
                },
            }
            for i in range(60)
        ]
        bleed_live_ign = [
            {
                "id": f"li_{j}",
                "code": f"603{j:03d}",
                "strategy": "ignition",
                "signalDate": f"2026-12-{(j % 20) + 1:02d}",
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryDate": f"2026-12-{(j % 20) + 1:02d}",
                    "exitDate": f"2026-12-{(j % 20) + 2:02d}",
                    "netReturnPct": -2.4,
                    "riskPct": 3.0,
                    "rMultiple": -0.8,
                    "entryState": "STRUCTURAL_ROTATION",
                },
            }
            for j in range(24)
        ]
        tg_ign = shadow_portfolio.compute_strategy_trust_gates(
            good_hist_ign, bleed_live_ign, {"marketState": "STRUCTURAL_ROTATION", "riskValve": "GREEN"}
        )["ignition"]
        self.assertEqual(tg_ign["tier"], "L0")
        self.assertEqual(tg_ign["recR"], 0.0)
        self.assertEqual(tg_ign["causalHealth"]["liveAction"], "FREEZE")

    def test_slippage_stress_test_monotone_cost_impact(self):
        bars = _make_daily_series(10.0, [0.4, 2.5, 3.0, 2.0, -0.5, 1.0, 2.2, 1.8, -0.3, 1.5])
        breadth = {
            "ok": True,
            "totalDays": len(bars),
            "days": [
                {
                    "date": b["date"],
                    "marketState": "BROAD_RALLY",
                    "allowedCapPct": 80,
                    "riskValve": "GREEN",
                    "csi1000ChgPct": 0.1,
                    "medianChgPct": 0.1,
                }
                for b in bars
            ],
        }
        sig = {
            "id": "st_1",
            "strategy": "ignition",
            "signalDate": bars[0]["date"],
            "code": "600001",
            "name": "滑点压测样本",
            "hybk": "半导体",
            "score": 85,
            "isMainTheme": True,
            "refPrice": bars[0]["close"],
            "buy": bars[0]["close"],
            "stop": round(bars[0]["close"] * 0.95, 2),
            "sell1": round(bars[0]["close"] * 1.04, 2),
            "sell2": round(bars[0]["close"] * 1.08, 2),
        }
        ce0 = contract_matcher.evaluate_signal_contract(sig, bars, slippage_side=historical_replay.REPLAY_SLIPPAGE_SIDE)
        rec = {**sig, "contractEval": ce0}
        stress = historical_replay.build_slippage_stress_test([rec], {"600001": bars}, breadth, shadow_kwargs={"warmup_mode": "legacy_paper_1r"})
        self.assertEqual(len(stress), 3)
        self.assertGreaterEqual(stress[0]["totalTrades"], 1)
        self.assertGreaterEqual(stress[0]["totalReturnPct"], stress[1]["totalReturnPct"])
        self.assertGreaterEqual(stress[1]["totalReturnPct"], stress[2]["totalReturnPct"])

    def test_prior_l0_seeding_steady_date_healing_pit_mv_and_badge_alignment(self):
        from backend import strategy_ledger

        # 1) 实盘影子账户继承 680 日历史 L0 先验 (prior_records)：开局第 1 笔起即冻结已证伪负期望赛道，不白吃前 20 笔亏损
        prior_hist = [
            {
                "id": f"ph_tail_{i}",
                "code": f"002{i:03d}",
                "strategy": "tail",
                "isDailyProxy": True,
                "signalDate": f"2025-05-{(i % 20) + 1:02d}",
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryDate": f"2025-05-{(i % 20) + 1:02d}",
                    "exitDate": f"2025-05-{(i % 20) + 2:02d}",
                    "netReturnPct": -1.8,
                    "riskPct": 2.0,
                    "rMultiple": -0.9,
                    "entryState": "STRUCTURAL_ROTATION",
                },
            }
            for i in range(30)
        ]
        live_bars = _make_daily_series(3200.0, [0.3] * 12, start_idx=600)
        live_breadth = {
            "ok": True,
            "totalDays": len(live_bars),
            "days": [
                {
                    "date": b["date"],
                    "marketState": "STRUCTURAL_ROTATION",
                    "allowedCapPct": 80,
                    "riskValve": "GREEN",
                    "csi1000ChgPct": 0.0,
                    "medianChgPct": 0.0,
                }
                for b in live_bars
            ],
        }
        # 实盘前向 10 笔亏损 tail（注意实盘 tail 记录 isDailyProxy=False）
        live_bleed_tail = [
            {
                "id": f"lv_tail_{k}",
                "code": f"600{k:03d}",
                "name": f"实盘尾盘{k}",
                "strategy": "tail",
                "isDailyProxy": False,
                "hybk": f"行业{k}",
                "score": 82,
                "signalDate": live_bars[k]["date"],
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryDate": live_bars[k]["date"],
                    "exitDate": live_bars[k + 1]["date"],
                    "entryPrice": 10.0,
                    "exitPrice": 9.8,
                    "exitReason": "HARD_STOP",
                    "netReturnPct": -2.0,
                    "riskPct": 2.0,
                    "rMultiple": -1.0,
                    "entryState": "STRUCTURAL_ROTATION",
                },
            }
            for k in range(10)
        ]
        sp_cold = shadow_portfolio.simulate_shadow_portfolio(live_bleed_tail, live_breadth, warmup_mode="legacy_paper_1r")
        sp_seeded = shadow_portfolio.simulate_shadow_portfolio(
            live_bleed_tail, live_breadth, prior_records=prior_hist
        )
        self.assertEqual(sp_cold["totalTrades"], 10)
        self.assertLess(sp_cold["finalEquity"], 100000.0)
        self.assertEqual(sp_seeded["l0PriorSeededCount"], 30)
        self.assertEqual(sp_seeded["totalTrades"], 0)
        self.assertEqual(sp_seeded["l0FrozenCount"], 10)
        self.assertEqual(sp_seeded["finalEquity"], 100000.0)

        # 2) steady 早期 11-06 -> 11-10 错位日期自愈 + 实盘默认关闭日K倒T代理
        legacy_map = {
            "steady:2026-11-10:600066": {
                "id": "steady:2026-11-10:600066",
                "strategy": "steady",
                "signalDate": "2026-11-10",
                "sourceDate": "2026-11-06",
                "code": "600066",
                "refPrice": 31.1,
                "buy": 31.1,
            }
        }
        healed_n = strategy_ledger._heal_legacy_steady_dates(legacy_map)
        self.assertEqual(healed_n, 1)
        self.assertNotIn("steady:2026-11-10:600066", legacy_map)
        self.assertEqual(legacy_map["steady:2026-11-06:600066"]["signalDate"], "2026-11-06")

        ev_st = strategy_ledger._evaluate_signal_record(
            legacy_map["steady:2026-11-06:600066"],
            [
                {"date": "2026-11-06", "open": 31.0, "close": 31.1, "high": 31.3, "low": 30.9, "vol": 10000},
                {"date": "2026-11-09", "open": 31.1, "close": 31.3, "high": 31.9, "low": 31.0, "vol": 12000},
                {"date": "2026-11-10", "open": 31.3, "close": 31.8, "high": 32.2, "low": 31.2, "vol": 13000},
            ],
        )
        self.assertEqual(ev_st["tAlphaPct"], 0.0)
        self.assertEqual(ev_st["totalReturnWithT"], ev_st["retLatest"])

        # 3) steady 无前视动态大市值过滤 (Fail-Closed >= 200 亿) 与 board 缺炸板幸存者偏差徽章对齐
        no_to_bars = [{"date": f"2026-06-{i+1:02d}", "open": 10.0, "close": 10.0, "high": 10.1, "low": 9.9, "vol": 50000, "amount": 0.0, "turnover": None} for i in range(5)]
        self.assertIsNone(historical_replay._estimate_pit_mv_yi_window(no_to_bars, 4, 20))
        big_cap_bars = [{"date": f"2026-06-{i+1:02d}", "open": 20.0, "close": 20.0, "high": 20.2, "low": 19.8, "vol": 100000, "amount": 3.0e8, "turnover": 1.0} for i in range(5)]
        self.assertAlmostEqual(historical_replay._estimate_pit_mv_yi_window(big_cap_bars, 4, 20), 300.0, places=1)

        fake_board_evals = [
            {
                "strategy": "board",
                "status": "active",
                "signalDate": f"2026-11-{(i % 15) + 10:02d}",
                "env": "GREEN",
                "isBrokenBoard": False,
                "retLatest": 3.0,
                "horizons": {"t1": 3.0, "t1Open": 1.5},
            }
            for i in range(30)
        ]
        bd_sum = strategy_ledger._build_strategy_summaries(
            fake_board_evals,
            {},
            trust_gates={"board": {"tier": "L0", "closedCount": 659, "histStats": {"avgR": -0.13}}},
        )["board"]
        self.assertTrue(bd_sum["unpairedSurvivorBias"])
        self.assertEqual(bd_sum["expectancyStatus"], "NEGATIVE_EXPECTANCY_FREEZE")

    def test_turnover_backfill_strictly_preserves_qfq_ohlcv_and_sohu_fallback(self):
        import asyncio
        import httpx

        # 1) 验证搜狐 hisHq GBK JSONP 解析：万元准确折算为元，换手率百分比准确解析，不携带未复权价格
        sohu_jsonp = (
            'historySearchHandler([{"status":0,"hq":['
            '["2026-06-03","55.00","54.30","-0.60","-1.09%","54.10","55.20","408704","222536.17","0.38%"],'
            '["2026-06-02","54.50","54.90","0.40","0.73%","54.20","55.00","350000","191500.00","0.33%"]'
            '],"code":"cn_601318"}])\n'
        ).encode("gbk")
        parsed_sohu = market_breadth._parse_sohu_hishq_turnover(sohu_jsonp)
        self.assertEqual(len(parsed_sohu), 2)
        self.assertAlmostEqual(parsed_sohu["2026-06-03"][0], 2225361700.0, places=1)
        self.assertAlmostEqual(parsed_sohu["2026-06-03"][1], 0.38, places=4)

        # 2) 验证增量回填严格锁定本地前复权 (qfq) OHLCV 序列一字不改，且东财断连时自动降级搜狐补齐
        with tempfile.TemporaryDirectory() as tmpdir:
            # 刻意设置前复权价格 (42.15 / 42.68) 与搜狐未复权价格 (54.30 / 54.90) 完全不同，检验只读锁
            qfq_bars = [
                {"date": "2026-06-01", "open": 41.80, "close": 42.00, "high": 42.10, "low": 41.70, "vol": 310000.0, "amount": 1.65e9, "turnover": 0.29},
                {"date": "2026-06-02", "open": 42.05, "close": 42.68, "high": 42.80, "low": 41.95, "vol": 350000.0, "amount": 0.0, "turnover": None},
                {"date": "2026-06-03", "open": 42.75, "close": 42.15, "high": 42.90, "low": 42.01, "vol": 408704.0, "amount": 0.0, "turnover": None},
            ]
            market_breadth.save_cached_symbol_bars("sh601318", qfq_bars, data_dir=tmpdir, replace=True)
            before_ohlcv = [
                (b["date"], b["open"], b["close"], b["high"], b["low"], b["vol"])
                for b in market_breadth.load_cached_symbol_bars("sh601318", data_dir=tmpdir)
            ]

            def _mock_handler(request: httpx.Request) -> httpx.Response:
                host = request.url.host or ""
                if "eastmoney.com" in host:
                    raise httpx.RemoteProtocolError("Server disconnected without sending a response.")
                if "sohu.com" in host:
                    return httpx.Response(200, content=sohu_jsonp)
                return httpx.Response(404)

            async def _run_backfill():
                prev_fails = market_breadth._EM_TURNOVER_FAILS
                prev_cd = market_breadth._EM_TURNOVER_COOLDOWN_UNTIL
                market_breadth._EM_TURNOVER_FAILS = 0
                market_breadth._EM_TURNOVER_COOLDOWN_UNTIL = 0.0
                try:
                    transport = httpx.MockTransport(_mock_handler)
                    async with httpx.AsyncClient(transport=transport) as mock_client:
                        return await market_breadth.backfill_cached_turnover_metadata(
                            ["sh601318"],
                            http_client=mock_client,
                            data_dir=tmpdir,
                        )
                finally:
                    market_breadth._EM_TURNOVER_FAILS = prev_fails
                    market_breadth._EM_TURNOVER_COOLDOWN_UNTIL = prev_cd

            rep = asyncio.run(_run_backfill())
            self.assertTrue(rep["ok"])
            self.assertEqual(rep["backfilledSymbols"], 1)
            self.assertEqual(rep["backfilledBars"], 2)
            self.assertEqual(rep["sources"].get("sohu"), 1)
            self.assertEqual(rep["turnoverCoveragePctAfter"], 100.0)

            after_bars = market_breadth.load_cached_symbol_bars("sh601318", data_dir=tmpdir)
            after_ohlcv = [(b["date"], b["open"], b["close"], b["high"], b["low"], b["vol"]) for b in after_bars]
            # 核心不变量：前复权 OHLCV 100% 零改动，绝不被未复权价格污染
            self.assertEqual(before_ohlcv, after_ohlcv)
            # 原有 06-01 非空 turnover=0.29 保持不变；06-02 / 06-03 精确补齐
            self.assertAlmostEqual(after_bars[0]["turnover"], 0.29, places=4)
            self.assertAlmostEqual(after_bars[1]["turnover"], 0.33, places=4)
            self.assertAlmostEqual(after_bars[2]["turnover"], 0.38, places=4)
            self.assertGreater(after_bars[2]["amount"], 2.2e9)
            # 动态流通市值还原 > 5000 亿，顺利通过 steady >= 200 亿大盘门槛
            pit_mv = historical_replay._estimate_pit_mv_yi_window(after_bars, 2, 20)
            self.assertIsNotNone(pit_mv)
            self.assertGreater(pit_mv, 5000.0)

    def test_core2_exp_a_steady_ma60_defense_and_exp_b_ignition_red_auction(self):
        # 1) Exp-B: ignition 次日 09:25 集合竞价 0.0%~+2.5% 红开承接确认
        ign_sig = {
            "strategy": "ignition",
            "signalDate": "2026-06-01",
            "code": "600100",
            "name": "起爆竞价测试",
            "refPrice": 10.0,
            "buy": 10.0,
            "stop": 9.55,
            "sell1": 10.50,
            "sell2": 11.00,
        }
        # (a) T+1 绿开 (-0.5%, open=9.95) -> 即使盘中拉高也不后验追入，09:25 直接判 SKIPPED_WEAK_AUCTION
        weak_auc_bars = [
            {"date": "2026-06-01", "open": 9.9, "close": 10.0, "high": 10.1, "low": 9.85, "vol": 10000},
            {"date": "2026-06-02", "open": 9.95, "close": 10.4, "high": 10.6, "low": 9.90, "vol": 15000},
            {"date": "2026-06-03", "open": 10.4, "close": 10.7, "high": 10.8, "low": 10.3, "vol": 16000},
        ]
        res_weak = contract_matcher.evaluate_signal_contract(ign_sig, weak_auc_bars, slippage_side=0.0012)
        self.assertEqual(res_weak["fillStatus"], "SKIPPED_WEAK_AUCTION")
        self.assertEqual(res_weak["exitReason"], "SKIPPED_WEAK_AUCTION")

        # (b) T+1 过热巨幅高开 (+3.2%, open=10.32 > +2.5%) -> 09:25 直接判 SKIPPED_GAP
        hot_auc_bars = [
            {"date": "2026-06-01", "open": 9.9, "close": 10.0, "high": 10.1, "low": 9.85, "vol": 10000},
            {"date": "2026-06-02", "open": 10.32, "close": 9.9, "high": 10.35, "low": 9.85, "vol": 18000},
            {"date": "2026-06-03", "open": 9.9, "close": 9.7, "high": 9.95, "low": 9.65, "vol": 12000},
        ]
        res_hot = contract_matcher.evaluate_signal_contract(ign_sig, hot_auc_bars, slippage_side=0.0012)
        self.assertEqual(res_hot["fillStatus"], "SKIPPED_GAP")

        # (c) T+1 温和红开 (+1.2%, open=10.12) -> 正常成交并闭环止盈
        sweet_auc_bars = [
            {"date": "2026-06-01", "open": 9.9, "close": 10.0, "high": 10.1, "low": 9.85, "vol": 10000},
            {"date": "2026-06-02", "open": 10.12, "close": 10.35, "high": 10.4, "low": 10.08, "vol": 14000},
            {"date": "2026-06-03", "open": 10.38, "close": 11.15, "high": 11.25, "low": 10.35, "vol": 20000},
        ]
        res_sweet = contract_matcher.evaluate_signal_contract(ign_sig, sweet_auc_bars, slippage_side=0.0012)
        self.assertEqual(res_sweet["fillStatus"], "FILLED")
        self.assertAlmostEqual(res_sweet["idealOpenPrice"], 10.12, places=2)
        self.assertAlmostEqual(res_sweet["entryPrice"], 10.13, places=2)
        self.assertGreater(res_sweet["netReturnPct"], 5.0)

        # 2) Exp-A: steady 废除 15 日机械 TIME_STOP（第18日仍在 MA60 上方微盈 +1% 不被强平，后续跌破 MA60*0.99 连续2日触发 MA60_TREND_STOP）
        st_bars = _make_daily_series(20.0, [0.05] * 62)  # 前62根缓慢抬升建立 MA60 ≈ 20.3
        sig_d = st_bars[-1]["date"]
        sig_px = st_bars[-1]["close"]
        # 追加20根盘整微涨 (+1.2% < 旧版3.0%门槛，跨过第15日仍站在 MA60 上方)，随后连续2日跌破 MA60*0.99 (但未破 -7% 硬止损)
        import datetime as dt
        cur_d = dt.date.fromisoformat(sig_d)
        for step_i in range(22):
            cur_d += dt.timedelta(days=1)
            while cur_d.weekday() >= 5:
                cur_d += dt.timedelta(days=1)
            if step_i == 0:
                px = sig_px  # T+1 入场日
            elif step_i <= 18:
                px = round(sig_px * 1.012, 2)  # 持仓满18日浮盈仅+1.2%，旧版15日会TIME_STOP，新版继续沿MA60持有
            else:
                px = round(sig_px * 0.968, 2)  # 跌破 MA60*0.99 约 -3.2%，但高于 -7% 硬止损
            st_bars.append({
                "date": cur_d.isoformat(),
                "open": sig_px if step_i == 0 else px,
                "close": px,
                "high": round(px * 1.005, 2),
                "low": round(px * 0.995, 2),
                "vol": 10000.0,
            })
        st_sig = {"strategy": "steady", "signalDate": sig_d, "code": "601318", "name": "稳健MA60测试", "refPrice": sig_px, "buy": sig_px}
        res_st = contract_matcher.evaluate_signal_contract(st_sig, st_bars, slippage_side=0.0)
        self.assertEqual(res_st["fillStatus"], "FILLED")
        self.assertGreater(res_st["heldDays"], 18)  # 确认跨过15日未被机械时间止损截断
        self.assertEqual(res_st["exitReason"], "MA60_TREND_STOP")

    def test_code_review_must_fix_regressions_and_trust_gate_monotonicity_sweep_grid(self):
        from backend import strategy_ledger

        # 1) Trust Gate 单调性穷举格（Sweep Grid）：历史尾部衰减时，实盘连续追加亏损单绝不能出现 9->10 笔从 0.5R 反向升到 1.0R
        hist_decay = []
        states_cycle = ["BROAD_RALLY", "STRUCTURAL_ROTATION", "CLIMAX_TRANSITION", "BROAD_SELLOFF"]
        for i in range(60):
            r_val = 0.85 if i < 42 else -0.65  # 整体均值仍 +0.40R (PF > 2.0)，但尾部 EWMA 深度衰减 FREEZE
            hist_decay.append({
                "id": f"hd_{i}",
                "strategy": "ignition",
                "code": f"60{i:04d}",
                "signalDate": f"2025-{(i // 20) + 1:02d}-{(i % 20) + 1:02d}",
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryDate": f"2025-{(i // 20) + 1:02d}-{(i % 20) + 2:02d}",
                    "exitDate": f"2025-{(i // 20) + 1:02d}-{(i % 20) + 3:02d}",
                    "netReturnPct": round(r_val * 3.0, 2),
                    "rMultiple": r_val,
                    "alphaVsMedianPct": 0.6 if r_val > 0 else -0.4,
                    "entryState": states_cycle[i % 4],
                    "worstHoldState": states_cycle[i % 4],
                },
            })
        live_seq = []
        prev_rec_r = 1.0
        for j in range(24):
            if j > 0:
                live_seq.append({
                    **hist_decay[0],
                    "id": f"lv_loss_{j}",
                    "contractEval": {
                        **hist_decay[0]["contractEval"],
                        "entryDate": f"2026-11-{(j % 25) + 1:02d}",
                        "exitDate": f"2026-11-{(j % 25) + 2:02d}",
                        "netReturnPct": -0.30,
                        "rMultiple": -0.10,
                    },
                })
            g = shadow_portfolio.compute_strategy_trust_gates(
                hist_decay, live_seq, {"marketState": "STRUCTURAL_ROTATION", "riskValve": "GREEN"}
            )["ignition"]
            self.assertLessEqual(
                g["recR"],
                prev_rec_r,
                f"第 {len(live_seq)} 笔实盘亏损后 recR 从 {prev_rec_r} 反向跳升至 {g['recR']}，违背单调性不变量",
            )
            self.assertLessEqual(g["recR"], 0.5)
            prev_rec_r = g["recR"]

        # 2) 影子组合 late_exits_today 日内因果上限：当日收盘才平仓的持仓在早盘必须继续占用 max_positions 槽位
        cal_days = [
            {"date": "2026-06-01", "marketState": "BROAD_RALLY", "riskValve": "GREEN", "allowedCapPct": 80, "csi1000ChgPct": 0.5, "medianChgPct": 0.5},
            {"date": "2026-06-02", "marketState": "BROAD_RALLY", "riskValve": "GREEN", "allowedCapPct": 80, "csi1000ChgPct": 0.5, "medianChgPct": 0.5},
            {"date": "2026-06-03", "marketState": "BROAD_RALLY", "riskValve": "GREEN", "allowedCapPct": 80, "csi1000ChgPct": 0.5, "medianChgPct": 0.5},
        ]
        late_recs = [
            {
                "id": "p1",
                "code": "600001",
                "name": "旧仓",
                "strategy": "ignition",
                "hybk": "半导体",
                "score": 90,
                "signalDate": "2026-05-29",
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryDate": "2026-06-01",
                    "exitDate": "2026-06-02",
                    "entryPrice": 10.0,
                    "exitPrice": 10.5,
                    "exitReason": "TP1_EXIT",
                    "netReturnPct": 4.5,
                    "riskPct": 4.0,
                    "rMultiple": 1.1,
                },
            },
            {
                "id": "p2",
                "code": "600002",
                "name": "早盘抢位新仓",
                "strategy": "ignition",
                "hybk": "电力",
                "score": 95,
                "signalDate": "2026-06-01",
                "contractEval": {
                    "fillStatus": "FILLED",
                    "closed": True,
                    "gateBlocked": False,
                    "entryDate": "2026-06-02",
                    "exitDate": "2026-06-03",
                    "entryPrice": 10.0,
                    "exitPrice": 10.6,
                    "exitReason": "TP1_EXIT",
                    "netReturnPct": 5.5,
                    "riskPct": 4.0,
                    "rMultiple": 1.3,
                },
            },
        ]
        sp_cap = shadow_portfolio.simulate_shadow_portfolio(
            late_recs,
            {"days": cal_days},
            max_positions=1,
            freeze_l0_daily_proxy=False,
        )
        self.assertEqual(sp_cap["totalTrades"], 1)  # p1 06-02 收盘才平仓，早盘不得放行 p2 击穿 max_positions=1

        # 3) contract_matcher: TP1 同日回落破成本保本止损 + buyLo 跳空深低开拒买 + 精确 +2.50% 不误杀
        sig_tp1_rev = {"strategy": "steady", "signalDate": "2026-06-01", "code": "600010", "refPrice": 10.0, "buy": 10.0, "stop": 9.3, "sell1": 10.5, "sell2": 11.5}
        bars_tp1_rev = [
            {"date": "2026-06-01", "open": 9.9, "close": 10.0, "high": 10.05, "low": 9.85, "vol": 1000},
            {"date": "2026-06-02", "open": 10.0, "close": 10.05, "high": 10.1, "low": 9.95, "vol": 1000},
            {"date": "2026-06-03", "open": 10.05, "close": 9.92, "high": 10.6, "low": 9.90, "vol": 2000},  # 冲过 TP1(10.5) 后收盘砸穿成本 10.0
            {"date": "2026-06-04", "open": 11.6, "close": 11.8, "high": 11.9, "low": 11.5, "vol": 2000},  # 若未同日保本出清则会误按 TP2 结算
        ]
        r_rev = contract_matcher.evaluate_signal_contract(sig_tp1_rev, bars_tp1_rev, slippage_side=0.0)
        self.assertEqual(r_rev["exitReason"], "BREAKEVEN_STOP")
        self.assertEqual(r_rev["exitDate"], "2026-06-03")

        bars_gap_dn = [
            {"date": "2026-06-01", "open": 9.9, "close": 10.0, "high": 10.05, "low": 9.85, "vol": 1000},
            {"date": "2026-06-02", "open": 9.10, "close": 9.05, "high": 9.20, "low": 9.00, "vol": 2000},  # 远低于 buyLo(9.60)
        ]
        r_dn = contract_matcher.evaluate_signal_contract(sig_tp1_rev, bars_gap_dn, slippage_side=0.0)
        self.assertEqual(r_dn["fillStatus"], "SKIPPED_GAP_DOWN")

        sig_exact_25 = {"strategy": "ignition", "signalDate": "2026-06-01", "code": "600011", "refPrice": 12.0, "buy": 12.0}
        bars_exact_25 = [
            {"date": "2026-06-01", "open": 11.9, "close": 12.0, "high": 12.1, "low": 11.85, "vol": 1000},
            {"date": "2026-06-02", "open": 12.30, "close": 12.5, "high": 12.6, "low": 12.2, "vol": 1200},  # 精确 +2.50%
            {"date": "2026-06-03", "open": 12.5, "close": 12.9, "high": 13.0, "low": 12.4, "vol": 1200},
        ]
        r_ex25 = contract_matcher.evaluate_signal_contract(sig_exact_25, bars_exact_25, slippage_side=0.0)
        self.assertEqual(r_ex25["fillStatus"], "FILLED")

        # 4) fillRatePct 分母不得混入 gateBlocked=True 的未成交单
        recs_fr = [
            {"strategy": "short", "contractEval": {"fillStatus": "FILLED", "closed": True, "gateBlocked": False, "netReturnPct": 2.0, "rMultiple": 0.5}},
            {"strategy": "short", "contractEval": {"fillStatus": "MISSED", "closed": False, "gateBlocked": False}},
            {"strategy": "short", "contractEval": {"fillStatus": "MISSED", "closed": False, "gateBlocked": True}},
            {"strategy": "short", "contractEval": {"fillStatus": "SKIPPED_GAP", "closed": False, "gateBlocked": True}},
        ]
        sm_fr = historical_replay.summarize_contract_strategies(recs_fr)["short"]
        self.assertEqual(sm_fr["missedOrSkippedCount"], 1)
        self.assertAlmostEqual(sm_fr["fillRatePct"], 50.0, places=1)

        # 5) 北交所 92xxxx 代码映射修复
        self.assertEqual(strategy_ledger._to_tcode("920001"), "bj920001")
        self.assertEqual(strategy_ledger._to_em_secid("920001"), "0.920001")

        # 6) API 匿名冷启动拦截 + 切片 stateCounts/stateDistribution 重算
        with tempfile.TemporaryDirectory() as tmpdir:
            env = {"TSTOCK_DATA_DIR": tmpdir, "TSTOCK_DISABLE_WARMUP": "1", "TSTOCK_INTERNAL_CRON_TOKEN": "cron-sec-2"}
            with patch.dict(os.environ, env, clear=False):
                with TestClient(app_mod.app) as client:
                    # 缓存为空时未登录 GET /api/stock/market_breadth 必须拦截 401，禁止匿名触发 184 路抓取
                    r_cold = client.get("/api/stock/market_breadth?days=60")
                    self.assertEqual(r_cold.status_code, 401)
                    fake_days = [
                        {"date": f"2026-01-{(i % 28) + 1:02d}", "marketState": "BROAD_RALLY" if i >= 40 else "BROAD_SELLOFF"}
                        for i in range(60)
                    ]
                    with patch.object(
                        app_mod,
                        "load_saved_market_breadth",
                        return_value={"ok": True, "totalDays": 60, "days": fake_days, "stateCounts": {"BROAD_SELLOFF": 40, "BROAD_RALLY": 20}},
                    ):
                        r_slice = client.get("/api/stock/market_breadth?days=30")
                        self.assertEqual(r_slice.status_code, 200)
                        b_sl = r_slice.json()
                        self.assertEqual(b_sl["totalDays"], 30)
                        self.assertEqual(sum(b_sl["stateCounts"].values()), 30)
                        self.assertEqual(b_sl["stateCounts"]["BROAD_RALLY"], 20)
                        self.assertEqual(b_sl["stateCounts"]["BROAD_SELLOFF"], 10)
                        self.assertIsInstance(b_sl["stateDistribution"], list)
                        self.assertEqual(sum(x["days"] for x in b_sl["stateDistribution"]), 30)


if __name__ == "__main__":
    unittest.main()
