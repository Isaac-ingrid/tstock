"""backend/internal_auth.py

内部定时任务与本地网关共享密钥、环境变量统一加载及作用域派生认证：
1. 统一按 `.env.local` > `.env` > `backend/.env` 加载环境变量（与 Node/Next 优先级一致）；
2. 使用跨进程锁 + `0o600` 临时文件 + 原子 `os.replace` 初始化及自愈空 `internal_cron_token` 文件；
3. 请求校验路径严格只读且按 `(path, mtime_ns, size)` 内存缓存；`/api/proxy` 使用独立 HMAC 派生凭据并校验回环来源。
"""

from __future__ import annotations

import hashlib
import hmac
import os
from pathlib import Path
import secrets
import threading
import time
from typing import Any, Optional, Union

from fastapi import Request

from backend.storage import resolve_data_dir

_TOKEN_CACHE_GUARD = threading.Lock()
_TOKEN_FILE_CACHE: dict[str, tuple[int, int, str]] = {}
_PROXY_TOKEN_DOMAIN = b"tstock-internal-proxy-v1"
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"})


def load_project_env_files(root_dir: Optional[Union[str, Path]] = None) -> None:
    """按 `.env.local` -> `.env` -> `backend/.env` 优先级将未设置的环境键写入 `os.environ`。"""
    root = Path(root_dir).resolve() if root_dir is not None else Path(__file__).resolve().parent.parent
    env_paths = [
        root / ".env.local",
        root / ".env",
        root / "backend" / ".env",
    ]
    for env_path in env_paths:
        if not env_path.is_file():
            continue
        try:
            with env_path.open("r", encoding="utf-8") as f:
                for raw_line in f:
                    line = raw_line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    k, v = line.split("=", 1)
                    k = k.strip()
                    v = v.strip().strip("'").strip('"')
                    if not k or k in os.environ:
                        continue
                    if k == "TSTOCK_INTERNAL_CRON_TOKEN" and not v:
                        continue
                    os.environ[k] = v
        except OSError:
            pass


# 启动加载对齐：仅模块导入时加载一次，避免在单测 patch.dict(clear=True) 期间意外重新注入
load_project_env_files()


def _read_token_file_cached(token_path: Path) -> str:
    norm_key = os.path.normcase(os.path.abspath(str(token_path)))
    try:
        st = token_path.stat()
    except OSError:
        with _TOKEN_CACHE_GUARD:
            _TOKEN_FILE_CACHE.pop(norm_key, None)
        return ""

    if st.st_size <= 0:
        with _TOKEN_CACHE_GUARD:
            _TOKEN_FILE_CACHE.pop(norm_key, None)
        return ""

    with _TOKEN_CACHE_GUARD:
        cached = _TOKEN_FILE_CACHE.get(norm_key)
        if cached is not None and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
            return cached[2]

    try:
        tok = token_path.read_text(encoding="utf-8").strip()
    except OSError:
        return ""

    if not tok:
        with _TOKEN_CACHE_GUARD:
            _TOKEN_FILE_CACHE.pop(norm_key, None)
        return ""

    with _TOKEN_CACHE_GUARD:
        _TOKEN_FILE_CACHE[norm_key] = (st.st_mtime_ns, st.st_size, tok)
    return tok


def _acquire_file_lock(lock_path: Path, timeout_sec: float = 2.0) -> Optional[int]:
    deadline = time.monotonic() + timeout_sec
    while True:
        try:
            fd = os.open(str(lock_path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                os.write(fd, f"{os.getpid()}\n".encode("ascii"))
            except OSError:
                pass
            return fd
        except FileExistsError:
            try:
                st = lock_path.stat()
                if time.time() - st.st_mtime > 5.0:
                    lock_path.unlink(missing_ok=True)
                    continue
            except OSError:
                pass
            if time.monotonic() >= deadline:
                return None
            time.sleep(0.02)
        except OSError:
            return None


def _write_token_atomically(token_path: Path, token_value: str) -> None:
    tmp_path = token_path.with_name(f"{token_path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp")
    fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.write(fd, (token_value + "\n").encode("utf-8"))
        try:
            os.fsync(fd)
        except OSError:
            pass
    finally:
        os.close(fd)
    try:
        os.replace(str(tmp_path), str(token_path))
        try:
            os.chmod(str(token_path), 0o600)
        except OSError:
            pass
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def resolve_internal_cron_token(
    *,
    create_if_missing: bool = False,
    data_dir: Optional[Union[str, Path]] = None,
) -> str:
    """解析内部共享主密钥；请求校验传 create_if_missing=False 保持纯只读，启动期可原子初始化或自愈空文件。"""
    env_tok = (os.getenv("TSTOCK_INTERNAL_CRON_TOKEN") or "").strip()
    if env_tok:
        return env_tok

    token_path = Path(resolve_data_dir(data_dir)) / "internal_cron_token"
    existing = _read_token_file_cached(token_path)
    if existing or not create_if_missing:
        return existing

    try:
        token_path.parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        return ""

    lock_path = token_path.with_name("internal_cron_token.lock")
    lock_fd = _acquire_file_lock(lock_path)
    try:
        # 持锁后直接读盘复核，避免并发先行初始化完成后被覆盖
        try:
            if token_path.exists():
                rechecked = token_path.read_text(encoding="utf-8").strip()
                if rechecked:
                    _read_token_file_cached(token_path)
                    return rechecked
        except OSError:
            pass

        generated = secrets.token_hex(32)
        _write_token_atomically(token_path, generated)
        _read_token_file_cached(token_path)
        return generated
    except OSError:
        return _read_token_file_cached(token_path)
    finally:
        if lock_fd is not None:
            try:
                os.close(lock_fd)
            except OSError:
                pass
            try:
                lock_path.unlink(missing_ok=True)
            except OSError:
                pass


def derive_internal_proxy_token(master_token: str) -> str:
    """基于主密钥 HMAC-SHA256 派生仅用于本地回环 /api/proxy 的作用域子凭据。"""
    tok = (master_token or "").strip()
    if not tok:
        return ""
    return hmac.new(tok.encode("utf-8"), _PROXY_TOKEN_DOMAIN, hashlib.sha256).hexdigest()


def is_loopback_request(request: Request) -> bool:
    """确认请求直接来自本机回环且未被反代转发头标注为外部客户端。"""
    peer = (request.client.host if request.client else "").strip().lower()
    if peer not in _LOOPBACK_HOSTS and peer != "testclient":
        return False
    x_real = (request.headers.get("x-real-ip") or "").strip().lower()
    if x_real and x_real not in _LOOPBACK_HOSTS:
        return False
    xff = (request.headers.get("x-forwarded-for") or "").strip()
    if xff:
        first_hop = xff.split(",")[0].strip().lower()
        if first_hop and first_hop not in _LOOPBACK_HOSTS:
            return False
    return True


def is_valid_internal_cron_request(request: Request) -> bool:
    """只读校验 `X-Internal-Cron-Token`（无头直接返回 False，不触发磁盘 IO）。"""
    provided = (request.headers.get("X-Internal-Cron-Token") or "").strip()
    if not provided:
        return False
    internal_secret = resolve_internal_cron_token(create_if_missing=False)
    return bool(internal_secret) and hmac.compare_digest(internal_secret, provided)


def is_valid_internal_proxy_request(request: Request) -> bool:
    """只读校验 `/api/proxy` 作用域子凭据（仅限本机回环请求且须匹配 `X-Internal-Proxy-Token`）。"""
    provided = (request.headers.get("X-Internal-Proxy-Token") or "").strip()
    if not provided or not is_loopback_request(request):
        return False
    master = resolve_internal_cron_token(create_if_missing=False)
    expected = derive_internal_proxy_token(master)
    return bool(expected) and hmac.compare_digest(expected, provided)
