import asyncio
from concurrent.futures import ThreadPoolExecutor
import ctypes
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi.testclient import TestClient

from backend import app as app_mod
from backend import diagnosis as diag_mod
from backend import internal_auth
from backend import subprocess_utils


def _is_os_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
        if not handle:
            return False
        try:
            exit_code = ctypes.c_ulong()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return False
            return exit_code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _spawn_tree_helper_script(pid_file: Path) -> str:
    return (
        "import pathlib, subprocess, sys, time\n"
        f"pfile = pathlib.Path({repr(str(pid_file))})\n"
        "grand = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])\n"
        "pfile.write_text(f'{__import__(\"os\").getpid()},{grand.pid}', encoding='utf-8')\n"
        "time.sleep(30)\n"
    )


class TestRuntimeResilience(unittest.TestCase):
    def setUp(self) -> None:
        app_mod._proxy_rate_hits.clear()

    def test_run_tail_scan_real_popen_fallback_busy_lock_and_isolated_data_dir(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            data_dir = Path(tmpdir)
            (data_dir / "latest.json").write_text(
                json.dumps({"tail": [{"code": "600519", "name": "隔离样本"}], "tailMeta": {"source": "tmp"}}),
                encoding="utf-8",
            )
            env = {
                "TSTOCK_DATA_DIR": str(data_dir),
                "TSTOCK_DISABLE_WARMUP": "1",
            }
            orig_popen = subprocess.Popen

            def _swap_to_fast_python(cmd, **kwargs):
                if cmd and cmd[0] == "node":
                    return orig_popen([sys.executable, "-c", "print('ok line 1'); print('ok line 2')"], **kwargs)
                return orig_popen(cmd, **kwargs)

            with patch.dict(os.environ, env, clear=False):
                with TestClient(app_mod.app) as client:
                    r_setup = client.post(
                        "/api/auth/setup_owner",
                        json={"username": "boss01", "password": "StrongPassword!2026"},
                    )
                    self.assertEqual(r_setup.status_code, 200)
                    token = r_setup.json()["token"]

                    with patch.object(asyncio, "create_subprocess_exec", side_effect=NotImplementedError()), \
                         patch.object(subprocess, "Popen", side_effect=_swap_to_fast_python), \
                         patch.object(app_mod, "snapshot_strategies", new=AsyncMock(return_value={"ok": True})):
                        resp = client.post(
                            "/api/stock/run_tail_scan?force=true",
                            headers={"Authorization": f"Bearer {token}"},
                        )

                    self.assertEqual(resp.status_code, 200, resp.text)
                    body = resp.json()
                    self.assertTrue(body["ok"])
                    self.assertEqual(body["count"], 1)
                    self.assertEqual(body["tail"][0]["name"], "隔离样本")
                    self.assertEqual(body["logs"], ["ok line 1", "ok line 2"])

                    def _swap_to_failing_python(cmd, **kwargs):
                        if cmd and cmd[0] == "node":
                            return orig_popen([sys.executable, "-c", "import sys; sys.stderr.write('boom\\n'); sys.exit(3)"], **kwargs)
                        return orig_popen(cmd, **kwargs)

                    with patch.object(asyncio, "create_subprocess_exec", side_effect=NotImplementedError()), \
                         patch.object(subprocess, "Popen", side_effect=_swap_to_failing_python):
                        r_fail = client.post(
                            "/api/stock/run_tail_scan?force=true",
                            headers={"Authorization": f"Bearer {token}"},
                        )
                    self.assertEqual(r_fail.status_code, 500)
                    self.assertIn("code 3", r_fail.json()["detail"])

                    async def _busy_check() -> dict[str, object]:
                        async with app_mod._tail_scan_lock:
                            req = MagicMock()
                            with patch.object(app_mod, "_require_user", new=AsyncMock(return_value={"username": "boss01"})):
                                return await app_mod.run_tail_scan_api(req, force=True)

                    busy_res = asyncio.run(_busy_check())
                    self.assertFalse(busy_res["ok"])
                    self.assertTrue(busy_res["busy"])

    def test_subprocess_cancel_and_timeout_kill_entire_tree_before_releasing_lock(self):
        async def _verify_cancel_tree(use_fallback: bool) -> None:
            with tempfile.TemporaryDirectory() as tmpdir:
                pid_file = Path(tmpdir) / "pids.txt"
                script = _spawn_tree_helper_script(pid_file)
                cmd = [sys.executable, "-c", script]
                lock = asyncio.Lock()
                lock_held_until_cleanup = True

                async def _runner() -> None:
                    nonlocal lock_held_until_cleanup
                    async with lock:
                        try:
                            if use_fallback:
                                with patch.object(asyncio, "create_subprocess_exec", side_effect=NotImplementedError()):
                                    await subprocess_utils.run_subprocess_capture(cmd, cwd=tmpdir, timeout=30.0)
                            else:
                                await subprocess_utils.run_subprocess_capture(cmd, cwd=tmpdir, timeout=30.0)
                        except BaseException:
                            lock_held_until_cleanup = lock.locked()
                            raise

                task = asyncio.create_task(_runner())
                try:
                    for _ in range(80):
                        if pid_file.exists():
                            break
                        await asyncio.sleep(0.05)
                    self.assertTrue(pid_file.exists(), "Child and grandchild PID file should be created")
                    child_pid, grand_pid = [int(x) for x in pid_file.read_text(encoding="utf-8").split(",")]
                    self.assertTrue(_is_os_pid_alive(child_pid))
                    self.assertTrue(_is_os_pid_alive(grand_pid))

                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await task

                    self.assertTrue(lock_held_until_cleanup)
                    self.assertFalse(lock.locked())
                    await asyncio.sleep(0.1)
                    self.assertFalse(_is_os_pid_alive(child_pid), "Child process must be dead after cancel")
                    self.assertFalse(_is_os_pid_alive(grand_pid), "Grandchild process must be dead before lock release")
                finally:
                    if pid_file.exists():
                        for x in pid_file.read_text(encoding="utf-8").split(","):
                            if x.strip().isdigit():
                                subprocess_utils.kill_process_tree_sync(int(x.strip()))

        asyncio.run(_verify_cancel_tree(use_fallback=False))
        asyncio.run(_verify_cancel_tree(use_fallback=True))

    def test_run_tail_scan_timeout_in_fallback_kills_tree_and_returns_504(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            pid_file = Path(tmpdir) / "timeout_pids.txt"
            script = _spawn_tree_helper_script(pid_file)
            orig_popen = subprocess.Popen

            def _swap_to_sleeping_tree(cmd, **kwargs):
                if cmd and cmd[0] == "node":
                    return orig_popen([sys.executable, "-c", script], **kwargs)
                return orig_popen(cmd, **kwargs)

            async def _run_timeout() -> None:
                with patch.object(asyncio, "create_subprocess_exec", side_effect=NotImplementedError()), \
                     patch.object(subprocess, "Popen", side_effect=_swap_to_sleeping_tree):
                    with self.assertRaises(asyncio.TimeoutError):
                        await subprocess_utils.run_subprocess_capture(["node", "fake.js"], cwd=tmpdir, timeout=0.8)

            try:
                asyncio.run(_run_timeout())
                self.assertTrue(pid_file.exists())
                child_pid, grand_pid = [int(x) for x in pid_file.read_text(encoding="utf-8").split(",")]
                time.sleep(0.1)
                self.assertFalse(_is_os_pid_alive(child_pid))
                self.assertFalse(_is_os_pid_alive(grand_pid))
            finally:
                if pid_file.exists():
                    for x in pid_file.read_text(encoding="utf-8").split(","):
                        if x.strip().isdigit():
                            subprocess_utils.kill_process_tree_sync(int(x.strip()))

            # HTTP 层 TimeoutError -> 504 映射
            env = {"TSTOCK_DATA_DIR": tmpdir, "TSTOCK_DISABLE_WARMUP": "1"}
            with patch.dict(os.environ, env, clear=False):
                with TestClient(app_mod.app) as client:
                    r_setup = client.post(
                        "/api/auth/setup_owner",
                        json={"username": "boss01", "password": "StrongPassword!2026"},
                    )
                    token = r_setup.json()["token"]
                    with patch.object(app_mod, "run_subprocess_capture", new=AsyncMock(side_effect=asyncio.TimeoutError())):
                        resp = client.post(
                            "/api/stock/run_tail_scan?force=true",
                            headers={"Authorization": f"Bearer {token}"},
                        )
                    self.assertEqual(resp.status_code, 504)

    def test_env_precedence_empty_file_healing_and_scoped_proxy_auth(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / ".env").write_text("TSTOCK_INTERNAL_CRON_TOKEN=from-dotenv\nSHARED_KEY=env-base\n", encoding="utf-8")
            (root / ".env.local").write_text("SHARED_KEY=env-local-wins\n", encoding="utf-8")
            with patch.dict(os.environ, {}, clear=True):
                internal_auth.load_project_env_files(root)
                self.assertEqual(os.environ.get("SHARED_KEY"), "env-local-wins")
                self.assertEqual(os.environ.get("TSTOCK_INTERNAL_CRON_TOKEN"), "from-dotenv")

            (root / ".env.local").write_text("TSTOCK_INTERNAL_CRON_TOKEN=from-env-local\n", encoding="utf-8")
            with patch.dict(os.environ, {}, clear=True):
                internal_auth.load_project_env_files(root)
                self.assertEqual(os.environ.get("TSTOCK_INTERNAL_CRON_TOKEN"), "from-env-local")

            # 空文件自愈 + 并发初始化一致性 + 只读校验不创建文件
            data_dir = root / "data"
            data_dir.mkdir()
            tok_file = data_dir / "internal_cron_token"
            tok_file.write_text("", encoding="utf-8")

            clean_env = dict(os.environ)
            clean_env.pop("TSTOCK_INTERNAL_CRON_TOKEN", None)
            clean_env.update({"TSTOCK_DATA_DIR": str(data_dir), "TSTOCK_DISABLE_WARMUP": "1"})
            with patch.dict(os.environ, clean_env, clear=True):
                self.assertEqual(internal_auth.resolve_internal_cron_token(create_if_missing=False), "")
                with ThreadPoolExecutor(max_workers=4) as pool:
                    results = list(pool.map(lambda _: internal_auth.resolve_internal_cron_token(create_if_missing=True), range(4)))
                self.assertEqual(len(set(results)), 1)
                master_tok = results[0]
                self.assertGreaterEqual(len(master_tok), 32)
                self.assertEqual(tok_file.read_text(encoding="utf-8").strip(), master_tok)

                proxy_tok = internal_auth.derive_internal_proxy_token(master_tok)
                self.assertNotEqual(proxy_tok, master_tok)

                with TestClient(app_mod.app) as client:
                    r_setup = client.post(
                        "/api/auth/setup_owner",
                        json={"username": "boss01", "password": "StrongPassword!2026"},
                    )
                    self.assertEqual(r_setup.status_code, 200)
                    client.cookies.clear()

                    # proxy token 无权调用 strategy_snapshot；cron token 无权免登绕过 /api/proxy
                    self.assertEqual(
                        client.post("/api/stock/strategy_snapshot", headers={"X-Internal-Proxy-Token": proxy_tok}).status_code,
                        401,
                    )
                    self.assertEqual(
                        client.get(
                            "/api/proxy",
                            params={"url": "https://qt.gtimg.cn/q=sh600519"},
                            headers={"X-Internal-Cron-Token": master_tok},
                        ).status_code,
                        401,
                    )
                    # 非回环转发来源即便携带 X-Internal-Proxy-Token 也拒绝绕过
                    self.assertEqual(
                        client.get(
                            "/api/proxy",
                            params={"url": "https://qt.gtimg.cn/q=sh600519"},
                            headers={"X-Internal-Proxy-Token": proxy_tok, "X-Forwarded-For": "203.0.113.10"},
                        ).status_code,
                        401,
                    )
                    # 无内部头请求不应读取密钥文件，直接要求用户登录
                    with patch.object(internal_auth, "resolve_internal_cron_token") as spy_resolve:
                        r_no_hdr = client.get("/api/proxy", params={"url": "https://qt.gtimg.cn/q=sh600519"})
                        self.assertEqual(r_no_hdr.status_code, 401)
                        self.assertFalse(spy_resolve.called)

                    # 携带有效 X-Internal-Cron-Token 可触发 strategy_snapshot
                    with patch.object(app_mod, "snapshot_strategies", new=AsyncMock(return_value={"ok": True, "totalSignals": 1})):
                        r_snap = client.post("/api/stock/strategy_snapshot", headers={"X-Internal-Cron-Token": master_tok})
                    self.assertEqual(r_snap.status_code, 200)

                    # 回环携带作用域派生 X-Internal-Proxy-Token 可通过 /api/proxy，且受有限内部配额约束
                    fake_up = MagicMock()
                    fake_up.status_code = 200
                    fake_up.content = b'v_sh600519="ok";'
                    fake_up.text = 'v_sh600519="ok";'
                    fake_up.headers = {"content-type": "text/plain"}
                    with patch.object(app_mod.app.state.http, "get", new=AsyncMock(return_value=fake_up)):
                        r_proxy = client.get(
                            "/api/proxy",
                            params={"url": "https://qt.gtimg.cn/q=sh600519"},
                            headers={"X-Internal-Proxy-Token": proxy_tok},
                        )
                    self.assertEqual(r_proxy.status_code, 200)

                    with patch.object(app_mod, "_INTERNAL_PROXY_RATE_LIMIT_MAX", 1):
                        app_mod._proxy_rate_hits.clear()
                        with patch.object(app_mod.app.state.http, "get", new=AsyncMock(return_value=fake_up)):
                            r1 = client.get(
                                "/api/proxy",
                                params={"url": "https://qt.gtimg.cn/q=sh000001"},
                                headers={"X-Internal-Proxy-Token": proxy_tok},
                            )
                            r2 = client.get(
                                "/api/proxy",
                                params={"url": "https://qt.gtimg.cn/q=sz000001"},
                                headers={"X-Internal-Proxy-Token": proxy_tok},
                            )
                        self.assertEqual(r1.status_code, 200)
                        self.assertEqual(r2.status_code, 429)

    def test_diagnosis_marks_notice_unchecked_when_eastmoney_circuit_broken(self):
        fake_qt = MagicMock()
        fake_qt.status_code = 200
        fake_qt.text = 'v_sh600519="1~贵州茅台~600519~1500.00~1490.00~1495.00~1000~500~500~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~20261207145000~10.00~0.67~1510.00~1485.00~1500/1000/15000~1000~15000~0.50~25.0~~1510.00~1485.00~1.68~18000~18000~5.0~1639.00~1341.00~1.10";'

        fake_min = MagicMock()
        fake_min.status_code = 200
        fake_min.text = json.dumps({"code": 0, "data": {"sh600519": {"data": {"date": "20261207", "data": ["0930 1495.00 100 14950000", "1450 1500.00 200 30000000"]}}}})

        fake_client = MagicMock()
        async def _fake_get(url, **kwargs):
            if "qt.gtimg.cn" in url:
                return fake_qt
            if "minute/query" in url:
                return fake_min
            raise AssertionError(f"Direct client.get should not hit EastMoney URL when circuit-broken: {url}")

        fake_client.get = AsyncMock(side_effect=_fake_get)
        sample_bars = [
            {"date": f"2026-11-{i+1:02d}", "open": 1480.0, "close": 1490.0 + i * 0.5, "high": 1500.0, "low": 1475.0, "vol": 10000.0, "amount": 150000000.0, "pctChg": 0.4, "turnover": 0.5}
            for i in range(30)
        ]

        async def _run_unchecked():
            await diag_mod._DIAGNOSIS_CACHE.clear()
            with patch.object(diag_mod, "em_safe_get", new=AsyncMock(return_value=None)), \
                 patch.object(diag_mod, "_fetch_diag_kline_days", new=AsyncMock(return_value=sample_bars)), \
                 patch.object(diag_mod, "get_limitup_pool", new=AsyncMock(return_value={"ok": True, "items": [], "hotThemes": [], "sentiment": {}})):
                return await diag_mod.get_stock_diagnosis("600519", http_client=fake_client)

        res = asyncio.run(_run_unchecked())
        self.assertTrue(res["ok"])
        self.assertEqual(res["quote"]["name"], "贵州茅台")
        self.assertTrue(res["noticeUnchecked"])
        self.assertEqual(res["riskLevel"], "未核验")
        self.assertEqual(res["riskColor"], "yellow")
        self.assertNotEqual(res["decision"]["riskColor"], "green")
        self.assertIn("未核验", res["wechatSummary"])
        self.assertNotIn("无重大立案", res["wechatSummary"])

        # 对照验证：仅当公告接口真实返回 200 + data.list 才判定「安全」
        ok_ann = MagicMock()
        ok_ann.status_code = 200
        ok_ann.json.return_value = {"data": {"list": []}}
        empty_json = MagicMock()
        empty_json.status_code = 200
        empty_json.json.return_value = {}

        async def _fake_em(client, url, **kwargs):
            return ok_ann if "np-anotice-stock" in url else empty_json

        async def _run_verified():
            await diag_mod._DIAGNOSIS_CACHE.clear()
            with patch.object(diag_mod, "em_safe_get", side_effect=_fake_em), \
                 patch.object(diag_mod, "_fetch_diag_kline_days", new=AsyncMock(return_value=sample_bars)), \
                 patch.object(diag_mod, "get_limitup_pool", new=AsyncMock(return_value={"ok": True, "items": [], "hotThemes": [], "sentiment": {}})):
                return await diag_mod.get_stock_diagnosis("600519", http_client=fake_client)

        res_ok = asyncio.run(_run_verified())
        self.assertFalse(res_ok["noticeUnchecked"])
        self.assertEqual(res_ok["riskLevel"], "安全")
        self.assertEqual(res_ok["riskColor"], "green")


if __name__ == "__main__":
    unittest.main()
