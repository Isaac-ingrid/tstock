import os
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from backend import app as app_mod
from backend import strategy_ledger


class Phase3ApiAndStatsTests(unittest.TestCase):
    def test_security_headers_owner_logout_and_route_guards(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            env = {
                "TSTOCK_DATA_DIR": tmpdir,
                "TSTOCK_DISABLE_WARMUP": "1",
                "TSTOCK_INTERNAL_CRON_TOKEN": "cron-secret-phase3",
            }
            with patch.dict(os.environ, env, clear=False):
                with TestClient(app_mod.app) as client:
                    # 1. Health endpoint carries defensive security headers
                    r_health = client.get("/health")
                    self.assertEqual(r_health.status_code, 200)
                    self.assertEqual(r_health.headers.get("x-content-type-options"), "nosniff")
                    self.assertEqual(r_health.headers.get("x-frame-options"), "DENY")
                    self.assertEqual(
                        r_health.headers.get("referrer-policy"),
                        "strict-origin-when-cross-origin",
                    )

                    # 2. Setup initial owner under X-Forwarded-Proto: https -> Secure + HttpOnly cookie, open register closed
                    r_setup = client.post(
                        "/api/auth/setup_owner",
                        json={
                            "username": "boss01",
                            "displayName": "Boss",
                            "password": "StrongPassword!2026",
                        },
                        headers={"X-Forwarded-Proto": "https"},
                    )
                    self.assertEqual(r_setup.status_code, 200)
                    setup_body = r_setup.json()
                    token = setup_body["token"]
                    self.assertTrue(token)
                    set_cookie = r_setup.headers.get("set-cookie", "").lower()
                    self.assertIn("httponly", set_cookie)
                    self.assertIn("secure", set_cookie)

                    # Verify default allowOpenRegister is False
                    r_inv = client.get(
                        "/api/auth/invites",
                        headers={"Authorization": f"Bearer {token}"},
                    )
                    self.assertEqual(r_inv.status_code, 200)
                    self.assertFalse(r_inv.json()["settings"]["allowOpenRegister"])

                    # 3. Authenticated vault read succeeds
                    r_vault_ok = client.get(
                        "/api/user/vault",
                        headers={"Authorization": f"Bearer {token}"},
                    )
                    self.assertEqual(r_vault_ok.status_code, 200)

                    # 4. Unauthenticated /api/proxy & /api/stock/strategy_snapshot are blocked (401)
                    client.cookies.clear()
                    r_proxy_unauth = client.get(
                        "/api/proxy",
                        params={"url": "https://qt.gtimg.cn/q=sh605128"},
                    )
                    self.assertEqual(r_proxy_unauth.status_code, 401)

                    r_snap_unauth = client.post("/api/stock/strategy_snapshot")
                    self.assertEqual(r_snap_unauth.status_code, 401)

                    r_snap_bad_cron = client.post(
                        "/api/stock/strategy_snapshot",
                        headers={"X-Internal-Cron-Token": "wrong-secret"},
                    )
                    self.assertEqual(r_snap_bad_cron.status_code, 401)

                    # Valid internal cron token succeeds (mocking network snapshot)
                    with patch.object(
                        app_mod,
                        "snapshot_strategies",
                        new=AsyncMock(return_value={"ok": True, "added": 0}),
                    ):
                        r_snap_ok = client.post(
                            "/api/stock/strategy_snapshot",
                            headers={"X-Internal-Cron-Token": "cron-secret-phase3"},
                        )
                        self.assertEqual(r_snap_ok.status_code, 200)
                        self.assertTrue(r_snap_ok.json()["ok"])

                    # 5. Logout revokes token immediately so old Bearer token becomes 401
                    r_logout = client.post(
                        "/api/auth/logout",
                        headers={"Authorization": f"Bearer {token}"},
                    )
                    self.assertEqual(r_logout.status_code, 200)

                    r_vault_after = client.get(
                        "/api/user/vault",
                        headers={"Authorization": f"Bearer {token}"},
                    )
                    self.assertEqual(r_vault_after.status_code, 401)

    def test_welch_t_test_accuracy_and_anti_false_positive(self):
        # Verify exact critical t values for 95% CI
        self.assertAlmostEqual(strategy_ledger._student_t_crit_95(10.0), 2.2281, places=3)
        self.assertAlmostEqual(strategy_ledger._student_t_crit_95(30.0), 2.0423, places=3)
        self.assertAlmostEqual(strategy_ledger._student_t_crit_95(1000.0), 1.9623, places=3)

        # High-variance noisy samples: N=20 vs 20, meanSpread=+0.5%, but p >= 0.05 -> must NOT be verified
        noisy_pos = [10.0, -8.0, 11.0, -9.0, 9.0, -7.0, 12.0, -10.0, 8.0, -6.0] * 2
        noisy_neg = [9.0, -8.0, 10.0, -9.0, 8.0, -7.0, 11.0, -10.0, 7.0, -6.0] * 2
        evaluated_noisy = []
        for idx, val in enumerate(noisy_pos):
            evaluated_noisy.append({
                "id": f"p{idx}",
                "strategy": "short",
                "status": "active",
                "env": "OK",
                "isMainTheme": True,
                "dragonStars": 4.5,
                "rightSideConfirm": True,
                "retLatest": val,
                "horizons": {"t1": val, "t3": val, "t5": val},
            })
        for idx, val in enumerate(noisy_neg):
            evaluated_noisy.append({
                "id": f"n{idx}",
                "strategy": "short",
                "status": "active",
                "env": "BAD",
                "isMainTheme": False,
                "dragonStars": 2.0,
                "rightSideConfirm": False,
                "retLatest": val,
                "horizons": {"t1": val, "t3": val, "t5": val},
            })

        attr_noisy = strategy_ledger._build_factor_attribution(evaluated_noisy)
        macro_noisy = {f["id"]: f for f in attr_noisy["factors"]}["macro_timing"]
        self.assertEqual(macro_noisy["status"], "neutral")
        self.assertFalse(macro_noisy["statisticallySignificant"])
        self.assertGreaterEqual(macro_noisy["pValue"], 0.05)
        self.assertIn("统计显著性不足", macro_noisy["verdictText"])
        self.assertLess(macro_noisy["ci95"][0], 0.0)
        self.assertGreater(macro_noisy["ci95"][1], 0.0)

        # Strong low-variance signal: N=25 vs 25 -> statistically significant verified edge
        strong_rows = []
        for idx in range(25):
            strong_rows.append({
                "id": f"sp{idx}",
                "strategy": "short",
                "status": "active",
                "env": "OK",
                "isMainTheme": True,
                "dragonStars": 4.5,
                "rightSideConfirm": True,
                "retLatest": 2.5 + (idx % 3) * 0.2,
                "horizons": {"t1": 2.5, "t3": 2.5, "t5": 2.5},
            })
            strong_rows.append({
                "id": f"sn{idx}",
                "strategy": "short",
                "status": "active",
                "env": "BAD",
                "isMainTheme": False,
                "dragonStars": 2.0,
                "rightSideConfirm": False,
                "retLatest": -1.2 + (idx % 3) * 0.2,
                "horizons": {"t1": -1.2, "t3": -1.2, "t5": -1.2},
            })

        attr_strong = strategy_ledger._build_factor_attribution(strong_rows)
        macro_strong = {f["id"]: f for f in attr_strong["factors"]}["macro_timing"]
        self.assertEqual(macro_strong["status"], "verified")
        self.assertTrue(macro_strong["statisticallySignificant"])
        self.assertLess(macro_strong["pValue"], 0.01)
        self.assertGreater(macro_strong["ci95"][0], 0.0)

    def test_strategy_expectancy_freeze_classification(self):
        small = strategy_ledger._classify_strategy_expectancy({"count": 19, "mean": -2.5})
        self.assertEqual(small["status"], "EXPERIMENTAL_SMALL_N")

        neg = strategy_ledger._classify_strategy_expectancy({"count": 20, "mean": -0.45})
        self.assertEqual(neg["status"], "NEGATIVE_EXPECTANCY_FREEZE")
        self.assertIn("负期望冻结", neg["label"])

        pos = strategy_ledger._classify_strategy_expectancy({"count": 25, "mean": 1.25})
        self.assertEqual(pos["status"], "VERIFIED_EDGE")

        neu = strategy_ledger._classify_strategy_expectancy({"count": 25, "mean": 0.12})
        self.assertEqual(neu["status"], "NEUTRAL_EDGE")

        summaries = strategy_ledger._build_strategy_summaries([], {})
        for k in ("steady", "short", "tail", "board", "ignition", "bottom"):
            self.assertIn("expectancyStatus", summaries[k])
            self.assertIn("expectancyLabel", summaries[k])
            self.assertEqual(summaries[k]["expectancyStatus"], "EXPERIMENTAL_SMALL_N")


if __name__ == "__main__":
    unittest.main()
