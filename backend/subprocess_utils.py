"""backend/subprocess_utils.py

跨平台子进程异步执行与整棵进程树安全回收工具：
1. 优先使用 asyncio.create_subprocess_exec；
2. 若在 Windows SelectorEventLoop 抛出 NotImplementedError，使用可中断 Popen 轮询替代不可取消的 subprocess.run；
3. 超时或协程被 CancelledError 取消时，确保同步击杀整棵子孙进程树（Windows taskkill /F /T、POSIX killpg）后再向上抛出并释放锁。
"""

from __future__ import annotations

import asyncio
import os
import signal
import subprocess
import threading
import time
from typing import Any, Optional


def _drain_stream(stream: Any, chunks: list[bytes]) -> None:
    if stream is None:
        return
    try:
        while True:
            data = stream.read(8192)
            if not data:
                break
            chunks.append(data)
    except Exception:
        pass
    finally:
        try:
            stream.close()
        except Exception:
            pass


def kill_process_tree_sync(pid: Optional[int], proc: Any = None) -> None:
    """同步终止给定 PID 及其派生的整棵子孙进程树。"""
    if pid and pid > 0:
        if os.name == "nt":
            try:
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(pid)],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    timeout=10.0,
                )
            except Exception:
                pass
        else:
            try:
                os.killpg(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except Exception:
                try:
                    os.kill(pid, signal.SIGKILL)
                except Exception:
                    pass

    if proc is not None and getattr(proc, "returncode", None) is None:
        try:
            proc.kill()
        except Exception:
            pass


async def run_subprocess_capture(cmd: list[str], cwd: str, timeout: float = 60.0) -> tuple[int, str, str]:
    """异步执行子进程并捕获输出；取消或超时先完整回收进程树再退出。"""
    async_kwargs: dict[str, Any] = {
        "stdout": asyncio.subprocess.PIPE,
        "stderr": asyncio.subprocess.PIPE,
        "cwd": cwd,
    }
    sync_kwargs: dict[str, Any] = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "cwd": cwd,
    }
    if os.name == "nt":
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        async_kwargs["creationflags"] = flags
        sync_kwargs["creationflags"] = flags
    else:
        async_kwargs["start_new_session"] = True
        sync_kwargs["start_new_session"] = True

    proc: Optional[asyncio.subprocess.Process] = None
    try:
        proc = await asyncio.create_subprocess_exec(*cmd, **async_kwargs)
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        return (
            int(proc.returncode or 0),
            stdout.decode("utf-8", errors="replace"),
            stderr.decode("utf-8", errors="replace"),
        )
    except NotImplementedError:
        popen = subprocess.Popen(cmd, **sync_kwargs)
        out_chunks: list[bytes] = []
        err_chunks: list[bytes] = []
        t_out = threading.Thread(target=_drain_stream, args=(popen.stdout, out_chunks), daemon=True)
        t_err = threading.Thread(target=_drain_stream, args=(popen.stderr, err_chunks), daemon=True)
        t_out.start()
        t_err.start()
        deadline = time.monotonic() + float(timeout)
        try:
            while True:
                rc = popen.poll()
                if rc is not None:
                    t_out.join(timeout=1.0)
                    t_err.join(timeout=1.0)
                    return (
                        int(rc),
                        b"".join(out_chunks).decode("utf-8", errors="replace"),
                        b"".join(err_chunks).decode("utf-8", errors="replace"),
                    )
                if time.monotonic() >= deadline:
                    kill_process_tree_sync(popen.pid, popen)
                    try:
                        popen.wait(timeout=2.0)
                    except Exception:
                        pass
                    t_out.join(timeout=1.0)
                    t_err.join(timeout=1.0)
                    raise asyncio.TimeoutError()
                await asyncio.sleep(0.05)
        except BaseException:
            if popen.poll() is None:
                kill_process_tree_sync(popen.pid, popen)
                try:
                    popen.wait(timeout=2.0)
                except Exception:
                    pass
            t_out.join(timeout=0.5)
            t_err.join(timeout=0.5)
            raise
    except (asyncio.TimeoutError, asyncio.CancelledError):
        if proc is not None and proc.returncode is None:
            kill_process_tree_sync(getattr(proc, "pid", None), proc)
            try:
                await asyncio.wait_for(asyncio.shield(proc.wait()), timeout=2.0)
            except Exception:
                pass
        raise
