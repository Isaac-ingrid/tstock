import asyncio
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import diagnosis, strategy_ledger


class TestPhase2QuantConvergence(unittest.TestCase):
    def test_diagnosis_single_stock_position_advice_caps_at_30pct(self):
        src = Path(__file__).resolve().parent.parent / "diagnosis.py"
        text = src.read_text(encoding="utf-8")
        self.assertNotIn("30% ~ 50%", text)
        self.assertIn("20% ~ 30%", text)

    def test_limitup_no_blind_market_order_chase_copy(self):
        src = Path(__file__).resolve().parent.parent / "limitup.py"
        text = src.read_text(encoding="utf-8")
        self.assertNotIn("挂市价单抢筹", text)
        self.assertIn("严禁盲挂市价单", text)

    def test_strategy_ledger_ingests_zb_pool_and_t1_weighted_t_sim(self):
        # 1) 验证 _ingest_board_signals 同步纳入 zbPool 炸板样本消除幸存者偏差
        fake_lp = {
            "ok": True,
            "date": "2026-11-25",
            "sentiment": {"riskValve": "GREEN"},
            "strongPool": [],
            "items": [
                {
                    "code": "600519",
                    "name": "封板样本",
                    "hybk": "白酒",
                    "lbc": 2,
                    "price": 100.0,
                    "buyWindow": "NORMAL",
                    "score": 82,
                }
            ],
            "zbPool": [
                {
                    "code": "600001",
                    "name": "炸板失败样本",
                    "hybk": "科技",
                    "lbc": 1,
                    "price": 12.5,
                    "zbc": 2,
                    "score": 70,
                }
            ],
        }

        async def _run_ingest():
            signals = {}
            with patch.object(strategy_ledger, "get_limitup_pool", return_value=fake_lp):
                res = await strategy_ledger._ingest_board_signals(signals, "2026-11-25")
            self.assertEqual(res["added"], 2)
            self.assertEqual(res["addedBroken"], 1)
            self.assertIn("board:2026-11-25:600519", signals)
            self.assertIn("board:2026-11-25:600001", signals)
            self.assertTrue(signals["board:2026-11-25:600001"]["isBrokenBoard"])
            self.assertEqual(signals["board:2026-11-25:600001"]["subType"], "BROKEN_BOARD")

        asyncio.run(_run_ingest())

        # 2) 验证 T+1 严守：仅 1 根建仓日 K 线时（hold_bars 长度 = 1），正T/倒T 触发次数必为 0
        one_day = [{"date": "2026-11-26", "open": 10.0, "high": 10.5, "low": 9.8, "close": 10.2}]
        sig = {"buy": 10.0, "buyHi": 10.05, "sell1": 10.2, "stop": 9.85, "atrPct": 3.0}
        res_short_1d = strategy_ledger._sim_daily_t_short(sig, one_day, 10.0)
        res_steady_1d = strategy_ledger._sim_daily_t_steady(sig, one_day, 10.0)
        self.assertEqual(res_short_1d["tTriggeredDays"], 0)
        self.assertEqual(res_short_1d["tAlphaPct"], 0.0)
        self.assertEqual(res_steady_1d["tTriggeredDays"], 0)
        self.assertEqual(res_steady_1d["tAlphaPct"], 0.0)

        # 3) 验证 T+2 起算且按 0.30 机动仓折算（单日 2% 正T 折算后 <= 0.7%，绝不线性满仓叠加 2%）
        two_days = [
            {"date": "2026-11-26", "open": 10.0, "high": 10.2, "low": 9.9, "close": 10.0},
            {"date": "2026-11-27", "open": 9.98, "high": 10.30, "low": 9.90, "close": 10.25},
        ]
        res_short_2d = strategy_ledger._sim_daily_t_short(sig, two_days, 10.0)
        self.assertEqual(res_short_2d["tTriggeredDays"], 1)
        self.assertEqual(res_short_2d["tBucketWeight"], 0.30)
        self.assertGreater(res_short_2d["tAlphaPct"], 0.0)
        self.assertLess(res_short_2d["tAlphaPct"], 0.8)


if __name__ == "__main__":
    unittest.main()
