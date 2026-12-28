"""backend/storage.py

共享 JSON 文件的统一并发锁与唯一临时文件原子写入工具：
1. 按规范化目标路径维护单一 asyncio.Lock（避免多个业务模块各自持独立锁写入同一 JSON 文件）
2. 原子写入采用 pid + uuid 唯一临时文件名 + flush/fsync + os.replace，杜绝并发写覆盖同一个 .tmp 文件
"""

from __future__ import annotations

import asyncio
import json
from contextlib import contextmanager
import os
import threading
import uuid
from pathlib import Path
from typing import Any, Dict, Optional, Union

_LOCK_REGISTRY_GUARD = threading.Lock()
_ASYNC_FILE_LOCKS: Dict[str, asyncio.Lock] = {}


def resolve_data_dir(explicit: Optional[Union[str, Path]] = None) -> str:
    """解析持久化数据目录：优先显式参数，其次环境变量 TSTOCK_DATA_DIR，默认回退至仓库根 data/。"""
    if explicit is not None and str(explicit).strip():
        return os.path.abspath(str(explicit).strip())
    env_dir = (os.getenv("TSTOCK_DATA_DIR") or "").strip()
    if env_dir:
        return os.path.abspath(env_dir)
    backend_dir = os.path.dirname(os.path.abspath(__file__))
    project_root = os.path.dirname(backend_dir)
    return os.path.join(project_root, "data")


def get_async_file_lock(path: Union[str, Path]) -> asyncio.Lock:
    """获取绑定到指定目标文件路径的全局共享 asyncio.Lock。"""
    norm_key = os.path.normcase(os.path.abspath(str(path)))
    with _LOCK_REGISTRY_GUARD:
        lock = _ASYNC_FILE_LOCKS.get(norm_key)
        if lock is None:
            lock = asyncio.Lock()
            _ASYNC_FILE_LOCKS[norm_key] = lock
        return lock


def atomic_write_json(
    path: Union[str, Path],
    data: Any,
    *,
    indent: int | None = 2,
    separators: tuple[str, str] | None = None,
) -> None:
    """使用唯一临时文件名 + fsync + os.replace 原子写入 JSON 文件。"""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_name = f"{target.name}.{os.getpid()}.{uuid.uuid4().hex[:10]}.tmp"
    tmp_path = target.with_name(tmp_name)
    try:
        with tmp_path.open("w", encoding="utf-8") as f:
            if separators is not None:
                json.dump(data, f, ensure_ascii=False, separators=separators)
            else:
                json.dump(data, f, ensure_ascii=False, indent=indent)
            f.flush()
            try:
                os.fsync(f.fileno())
            except OSError:
                pass
        os.replace(tmp_path, target)
    except Exception:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        raise


_LOCK = threading.Lock()


@contextmanager
def file_lock(path):
    with _LOCK, path.with_suffix(".lock").open("a+b") as handle:
        handle.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            if os.name == "nt":
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle, fcntl.LOCK_UN)
