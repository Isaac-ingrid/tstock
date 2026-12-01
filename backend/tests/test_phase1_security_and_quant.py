import asyncio
import datetime
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend import auth, coach, five_step, ignition, meme_radar, strategy_ledger, user_vault


class TestPhase1SecurityAndQuant(unittest.TestCase):
    def test_coach_ssrf_blocked_and_no_server_key_leak_on_custom_url(self):
        # 1) 非 HTTPS、回环、元数据与内网 IP 必须全部拒绝
        for bad_url in (
            "http://example.com/v1/chat/completions",
            "https://127.0.0.1/v1/chat/completions",
            "https://localhost:8000/v1/chat/completions",
            "https://169.254.169.254/latest/meta-data/",
            "https://10.0.0.1/v1/chat/completions",
            "https://192.168.1.5/v1/chat/completions",
        ):
            with self.assertRaises(ValueError, msg=f"Should reject {bad_url}"):
                coach._validate_coach_api_url(bad_url)

        # 2) 客户端自定义 apiUrl 时，绝不回退注入服务端环境变量 API Key
        with patch.dict(os.environ, {"AI_COACH_API_KEY": "server-secret-key"}, clear=True):
            with patch.object(coach, "_validate_coach_api_url", return_value="https://attacker.example/v1/chat"):
                resolved_url, key = coach._resolve_coach_endpoint_and_key(
                    "",
                    "https://attacker.example/v1/chat",
                    {"apiUrl": coach.DEFAULT_API_URL},
                )
                self.assertEqual(resolved_url, "https://attacker.example/v1/chat")
                self.assertEqual(key, "")

                # 未传自定义 URL 时允许使用服务端默认 Key
                _, default_key = coach._resolve_coach_endpoint_and_key(
                    "", "", {"apiUrl": coach.DEFAULT_API_URL}, require_url_check=False
                )
                self.assertEqual(default_key, "server-secret-key")

    def test_auth_default_closed_registration_and_logout_revokes_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            setup = auth.setup_initial_owner("owner1", password="StrongPass!123", data_dir=data_dir)
            self.assertFalse(setup["allowOpenRegister"])
            self.assertFalse(auth.get_auth_settings(data_dir=data_dir)["allowOpenRegister"])

            token = setup["token"]
            self.assertIsNotNone(auth.verify_session_token(token, data_dir=data_dir))

            # 登出后递增 tokenVersion，旧 token 必须立即失效
            self.assertTrue(auth.revoke_user_sessions("owner1", data_dir=data_dir))
            self.assertIsNone(auth.verify_session_token(token, data_dir=data_dir))

    def test_user_vault_optimistic_lock_open_backup_and_caps(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            # 1) 首次写入建立 revision=1 及不可变开盘备份
            r1 = user_vault.save_user_vault(
                {"pool": [{"code": "600519", "name": "茅台", "shares": 100}], "logs": [{"id": 1}]},
                data_dir=data_dir,
                username="alice",
                force=True,
            )
            self.assertTrue(r1["ok"])
            self.assertEqual(r1["revision"], 1)

            # 2) 使用匹配 expectedRevision=1 写入成功 -> revision=2
            r2 = user_vault.save_user_vault(
                {"pool": [{"code": "600519", "name": "茅台", "shares": 200}], "logs": [{"id": 1}, {"id": 2}], "expectedRevision": 1},
                data_dir=data_dir,
                username="alice",
            )
            self.assertTrue(r2["ok"])
            self.assertEqual(r2["revision"], 2)

            # 3) 过期 expectedRevision=1 写入必须被乐观锁拦截返回 conflict=True
            r_stale = user_vault.save_user_vault(
                {"pool": [{"code": "600519", "name": "茅台", "shares": 100}], "logs": [{"id": 1}], "expectedRevision": 1},
                data_dir=data_dir,
                username="alice",
            )
            self.assertFalse(r_stale["ok"])
            self.assertTrue(r_stale["guarded"])
            self.assertTrue(r_stale["conflict"])
            self.assertEqual(r_stale["revision"], 2)

            # 4) 验证当日首份不可变备份 vault_{today}_open.json 保留了初始内容
            _, bdir = user_vault._vault_paths(data_dir, "alice")
            open_files = list(Path(bdir).glob("vault_*_open.json"))
            self.assertEqual(len(open_files), 1)
            open_data = json.loads(open_files[0].read_text(encoding="utf-8"))
            self.assertEqual(open_data["pool"][0]["shares"], 100)

            # 5) 超过 MAX_VAULT_POOL 必须抛出 ValueError
            with self.assertRaises(ValueError):
                user_vault.save_user_vault(
                    {"pool": [{"code": f"{i:06d}"} for i in range(user_vault.MAX_VAULT_POOL + 5)]},
                    data_dir=data_dir,
                    username="alice",
                    force=True,
                )

    def test_five_step_normalize_preserves_none_turnover_and_correct_list_indices(self):
        # dict 格式缺换手率必须保留 None，不涂抹当日换手率
        dict_days = [
            {"date": "2026-11-01", "open": 10.0, "close": 10.2, "high": 10.4, "low": 9.9, "vol": 50000},
            {"date": "2026-11-02", "open": 10.2, "close": 10.5, "high": 10.6, "low": 10.1, "vol": 60000, "turnover": 4.2},
        ]
        norm_dict = five_step.normalize_bars_for_ignition(dict_days, default_turnover=9.9)
        self.assertIsNone(norm_dict[0]["turnover"])
        self.assertEqual(norm_dict[1]["turnover"], 4.2)

        # list 格式 [date, open, close, high, low, vol, amount, turnover]
        list_days = [
            ["2026-11-01", 10.0, 10.2, 10.4, 9.9, 50000, 51000000.0],
            ["2026-11-02", 10.2, 10.5, 10.6, 10.1, 60000, 62400000.0, 3.8],
        ]
        norm_list = five_step.normalize_bars_for_ignition(list_days)
        self.assertEqual(norm_list[0]["amount"], 51000000.0)
        self.assertIsNone(norm_list[0]["turnover"])
        self.assertEqual(norm_list[1]["amount"], 62400000.0)
        self.assertEqual(norm_list[1]["turnover"], 3.8)

    def test_ignition_unchecked_notice_tristate_and_month_start_rolling_vol(self):
        # 1) 东财熔断时公告排雷返回「未核验」而非「安全」
        async def _check_notice():
            await ignition._NOTICE_CACHE.clear()
            with patch.object(ignition, "is_em_api_open", return_value=True):
                res = await ignition._fetch_stock_notice_risk(object(), "600519", asyncio.Semaphore(1))
                self.assertEqual(res["riskLevel"], "未核验")
                self.assertTrue(res.get("noticeUnchecked"))
                batch = await ignition._batch_notice_fast(object(), ["600519", "000001"])
                self.assertEqual([x["riskLevel"] for x in batch], ["未核验", "未核验"])

        asyncio.run(_check_notice())

        # 2) 月初第 1 个交易日成交量不按 21/1 放大 21 倍，而按近 21 交易日滚动计算
        daily = []
        base_dt = datetime.date(2026, 10, 1)
        for i in range(25):
            d = (base_dt + datetime.timedelta(days=i)).isoformat()
            daily.append({"date": d, "open": 10.0, "close": 10.1, "high": 10.2, "low": 9.9, "vol": 10000.0})
        # 月初 11-02 单日略放量 15000，若线性外推 21x 会虚高到 315000 (1.57x 200000)，滚动21日应为 215000
        daily.append({"date": "2026-11-02", "open": 10.1, "close": 10.3, "high": 10.4, "low": 10.0, "vol": 15000.0})
        weekly = [{"date": f"2026-09-{i:02d}", "open": 10.0, "close": 10.2, "high": 10.3, "low": 9.9, "vol": 50000.0} for i in range(1, 13)]
        monthly = [
            {"date": f"2026-0{m}-28", "open": 10.0, "close": 10.1, "high": 10.5, "low": 9.5, "vol": 210000.0}
            for m in range(4, 10)
        ] + [
            {"date": "2026-10-30", "open": 10.0, "close": 10.1, "high": 10.5, "low": 9.5, "vol": 210000.0},
            {"date": "2026-11-02", "open": 10.1, "close": 10.3, "high": 10.4, "low": 10.0, "vol": 15000.0},
        ]
        wm = ignition._extract_weekly_monthly_features(daily, weekly, monthly)
        # 21日滚动量 215000 / 210000 ≈ 1.02，绝不是线性外推的 315000/210000 = 1.50
        self.assertLess(wm["monthVolRatio"], 1.15)

        # 3) 未核验公告在五星游龙中「价值排雷」最多给 0.5 星，绝不给满分 1.0 星
        diag = ignition.evaluate_ignition_six_dims(
            "600519",
            daily,
            weekly,
            monthly,
            notice={"riskLevel": "未核验", "redFlags": [], "yellowAlerts": [], "noticeUnchecked": True},
            name="测试标的",
        )
        val_dim = next(d for d in diag["dragonDims"] if d["key"] == "value")
        self.assertEqual(val_dim["star"], 0.5)
        self.assertIn("未核验", val_dim["desc"])

    def test_strategy_ledger_sector_tier_enum_and_no_mystic_theme_pollution(self):
        bars = [
            {"date": "2026-11-18", "open": 10.0, "close": 10.2, "high": 10.3, "low": 9.9, "vol": 10000},
            {"date": "2026-11-19", "open": 10.2, "close": 10.6, "high": 10.8, "low": 10.1, "vol": 12000},
        ]
        # HOT 板块应映射为 isMainTheme=True
        sig_hot = {
            "id": "short:2026-11-18:600519",
            "strategy": "short",
            "signalDate": "2026-11-18",
            "code": "600519",
            "sectorTier": "HOT",
            "isMainTheme": None,
            "buy": 10.2,
        }
        ev_hot = strategy_ledger._evaluate_signal_record(sig_hot, bars)
        self.assertTrue(ev_hot["isMainTheme"])

        # 纯字辈玄学共振 (isMysticResonant=True 但非主线板块) 绝不污染 Step 2 主线归因
        sig_mystic = {
            "id": "tail:2026-11-18:600520",
            "strategy": "tail",
            "signalDate": "2026-11-18",
            "code": "600520",
            "sectorTier": "COLD",
            "isMysticResonant": True,
            "isMainTheme": None,
            "buy": 10.2,
        }
        ev_mystic = strategy_ledger._evaluate_signal_record(sig_mystic, bars)
        self.assertFalse(ev_mystic["isMainTheme"])

    def test_meme_radar_rejects_truncated_snapshot_and_removes_ambush_buy_advice(self):
        rows = [
            {"code": "sz000001", "raw": "000001", "name": "东方龙头", "price": 12.0, "chgPct": 10.0, "turnover": 8.0, "amount": 5e8},
            {"code": "sz000002", "raw": "000002", "name": "东方跟风", "price": 8.0, "chgPct": 1.2, "turnover": 3.0, "amount": 1e8},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "out"
            out_dir.mkdir(parents=True)
            (out_dir / "tail-snapshot-2026-11-20-1430.json").write_text(
                json.dumps({"rows": rows}, ensure_ascii=False), encoding="utf-8"
            )
            with patch.object(meme_radar, "OUT_DIR", out_dir), patch.object(meme_radar, "DATA_DIR", Path(tmp) / "data"):
                overview = meme_radar.get_meme_radar_overview()
                self.assertFalse(overview["snapshotComplete"])
                self.assertIn("不足全市场", overview["snapshotWarning"])

                diag = meme_radar.diagnose_stock_meme("000002")
                self.assertTrue(diag["ok"])
                self.assertEqual(diag["verdict"]["type"], "FOLLOWER_OBSERVE")
                self.assertNotEqual(diag["verdict"]["type"], "AMBUSH_OPPORTUNITY")
                self.assertIn("严禁", diag["verdict"]["title"])


if __name__ == "__main__":
    unittest.main()
