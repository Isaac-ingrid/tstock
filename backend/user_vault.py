"""backend/user_vault.py

多账号物理隔离金库与历史备份引擎 (Multi-Account Isolated User Vault)
- 当指定 username 时：持仓池 (pool)、成交流水 (logs)、尾盘持仓 (tailActives)、
  每日净值快照 (snapshots)、盘后归档 (eodArchives)、风控铁律 (posRules) 与现金总账
  独立原子落盘至 data/vaults/<username>.json，并按账号隔离留存近 15 天历史备份
  (data/vault_backups/<username>/vault_YYYY-MM-DD.json)。
- 支持将单机时代的原有 data/user_vault.json 及历史备份无缝迁移至首任主理人账号。
- 当未传 username 时保持与旧版单测完全向后兼容。
"""

from __future__ import annotations

import datetime
import json
import os
import re
import shutil
import threading
import time
from .storage import atomic_write_json as _storage_atomic_write_json, resolve_data_dir
from typing import Any, Dict, List, Optional

_VAULT_LOCK = threading.Lock()
MAX_DAILY_BACKUPS = 15
_SAFE_USER_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,23}$")

# 默认示例自选池代码集合（用于识别全新未初始化的浏览器默认状态，防误覆盖真实磁盘记录）
DEFAULT_DEMO_CODES = {"605128", "002050", "002384", "300308"}


def _default_data_dir() -> str:
    return resolve_data_dir()


def _normalize_username(username: Optional[str]) -> Optional[str]:
    if username is None:
        return None
    u = str(username).strip().lower()
    if not u:
        return None
    if not _SAFE_USER_RE.match(u):
        raise ValueError("非法的用户名格式")
    return u


def _vault_paths(data_dir: Optional[str] = None, username: Optional[str] = None) -> tuple[str, str]:
    base = data_dir or _default_data_dir()
    u = _normalize_username(username)
    if u:
        vault_file = os.path.join(base, "vaults", f"{u}.json")
        backup_dir = os.path.join(base, "vault_backups", u)
    else:
        vault_file = os.path.join(base, "user_vault.json")
        backup_dir = os.path.join(base, "vault_backups")
    return vault_file, backup_dir


def _slim_stock_item(raw: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    out: Dict[str, Any] = {}
    for k, v in raw.items():
        if isinstance(k, str) and not k.startswith("_"):
            out[k] = v
    return out


def _compute_vault_summary(vault: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    if not isinstance(vault, dict):
        return {
            "poolCount": 0,
            "holdingCount": 0,
            "logCount": 0,
            "tailCount": 0,
            "snapshotCount": 0,
            "availableCash": 0.0,
            "initialCapital": 0.0,
            "updatedAt": "",
            "updatedTs": 0,
            "isDefaultLike": True,
        }

    pool = vault.get("pool") if isinstance(vault.get("pool"), list) else []
    logs = vault.get("logs") if isinstance(vault.get("logs"), list) else []
    tail = vault.get("tailActives") if isinstance(vault.get("tailActives"), list) else []
    snaps = vault.get("snapshots") if isinstance(vault.get("snapshots"), list) else []

    holding_count = sum(1 for s in pool if isinstance(s, dict) and float(s.get("shares") or 0) > 0)
    pool_codes = {str(s.get("code") or "").zfill(6) for s in pool if isinstance(s, dict) and s.get("code")}
    is_default_like = (
        len(logs) == 0
        and len(tail) == 0
        and len(snaps) == 0
        and (len(pool_codes) == 0 or pool_codes.issubset(DEFAULT_DEMO_CODES))
    )

    return {
        "poolCount": len(pool),
        "holdingCount": holding_count,
        "logCount": len(logs),
        "tailCount": len(tail),
        "snapshotCount": len(snaps),
        "availableCash": round(float(vault.get("availableCash") or 0), 2),
        "initialCapital": round(float(vault.get("initialCapital") or 100000), 2),
        "updatedAt": str(vault.get("updatedAt") or ""),
        "updatedTs": int(vault.get("updatedTs") or 0),
        "isDefaultLike": is_default_like,
    }


def _atomic_write_json(path: str, payload: Dict[str, Any]) -> None:
    _storage_atomic_write_json(path, payload, indent=2)


def _prune_old_backups(backup_dir: str, keep: int = MAX_DAILY_BACKUPS) -> List[str]:
    if not os.path.isdir(backup_dir):
        return []
    files = sorted(
        f for f in os.listdir(backup_dir) if f.startswith("vault_") and f.endswith(".json")
    )
    while len(files) > keep:
        oldest = files.pop(0)
        try:
            os.remove(os.path.join(backup_dir, oldest))
        except OSError:
            pass
    return list(reversed(files))


def get_legacy_vault_info(data_dir: Optional[str] = None) -> Dict[str, Any]:
    """只读检查旧版单机金库 data/user_vault.json 是否存在（仅暴露脱敏数量摘要，不泄露具体股票或金额）"""
    legacy_file, _ = _vault_paths(data_dir=data_dir, username=None)
    with _VAULT_LOCK:
        if not os.path.isfile(legacy_file):
            return {"exists": False, "summary": None}
        try:
            with open(legacy_file, "r", encoding="utf-8") as f:
                vault = json.load(f)
            s = _compute_vault_summary(vault)
            return {
                "exists": True,
                "summary": {
                    "poolCount": s["poolCount"],
                    "holdingCount": s["holdingCount"],
                    "logCount": s["logCount"],
                    "snapshotCount": s["snapshotCount"],
                    "updatedAt": s["updatedAt"],
                },
            }
        except Exception:
            return {"exists": True, "summary": None}


def migrate_legacy_vault_to_user(username: str, data_dir: Optional[str] = None) -> Dict[str, Any]:
    """将旧版 data/user_vault.json 及其按日历史备份无缝迁移绑定至首任主理人账号"""
    u = _normalize_username(username)
    if not u:
        raise ValueError("主账号用户名不能为空")

    base = data_dir or _default_data_dir()
    legacy_file = os.path.join(base, "user_vault.json")
    legacy_backup_dir = os.path.join(base, "vault_backups")
    user_file, user_backup_dir = _vault_paths(data_dir=base, username=u)

    with _VAULT_LOCK:
        if os.path.isfile(user_file):
            with open(user_file, "r", encoding="utf-8") as f:
                existing = json.load(f)
            return {
                "migrated": False,
                "alreadyExisted": True,
                "summary": _compute_vault_summary(existing),
            }

        if not os.path.isfile(legacy_file):
            return {"migrated": False, "alreadyExisted": False, "summary": None}

        with open(legacy_file, "r", encoding="utf-8") as f:
            legacy_vault = json.load(f)

        if isinstance(legacy_vault, dict):
            legacy_vault["owner"] = u
            legacy_vault["migratedAt"] = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        _atomic_write_json(user_file, legacy_vault)

        # 迁移根目录下的历史 vault_YYYY-MM-DD.json 快照至主账号专属备份目录
        if os.path.isdir(legacy_backup_dir):
            os.makedirs(user_backup_dir, exist_ok=True)
            for fname in os.listdir(legacy_backup_dir):
                src_b = os.path.join(legacy_backup_dir, fname)
                if os.path.isfile(src_b) and fname.startswith("vault_") and fname.endswith(".json"):
                    dst_b = os.path.join(user_backup_dir, fname)
                    if not os.path.exists(dst_b):
                        shutil.copy2(src_b, dst_b)

        # 将旧版根目录 user_vault.json 归档为只读备份 .migrated.bak，防止后续误读且保留安全底稿
        bak_file = f"{legacy_file}.migrated.bak"
        shutil.copy2(legacy_file, bak_file)
        try:
            os.remove(legacy_file)
        except OSError:
            pass

        return {
            "migrated": True,
            "alreadyExisted": False,
            "backupArchive": os.path.basename(bak_file),
            "summary": _compute_vault_summary(legacy_vault),
        }


def initialize_fresh_user_vault(
    username: str,
    initial_capital: float = 100000.0,
    data_dir: Optional[str] = None,
) -> Dict[str, Any]:
    """为新注册的受邀账号初始化干净独立的初始金库（零持仓、¥100,000 初始本金）"""
    u = _normalize_username(username)
    if not u:
        raise ValueError("用户名不能为空")
    user_file, user_backup_dir = _vault_paths(data_dir=data_dir, username=u)
    now_dt = datetime.datetime.now()
    now_str = now_dt.strftime("%Y-%m-%d %H:%M:%S")
    cap = max(0.0, round(float(initial_capital or 100000.0), 2))

    fresh_vault: Dict[str, Any] = {
        "version": 2,
        "owner": u,
        "updatedAt": now_str,
        "updatedTs": int(time.time() * 1000),
        "pool": [],
        "logs": [],
        "tailActives": [],
        "snapshots": [],
        "eodArchives": [],
        "posRules": {},
        "initialCapital": cap,
        "availableCash": cap,
    }
    with _VAULT_LOCK:
        if not os.path.isfile(user_file):
            _atomic_write_json(user_file, fresh_vault)
            os.makedirs(user_backup_dir, exist_ok=True)
    return _compute_vault_summary(fresh_vault)


def archive_deleted_user_vault(username: str, data_dir: Optional[str] = None) -> None:
    """当主理人移除某个子账号时，将其金库重命名为 .deleted.bak 归档留底而非硬删除"""
    u = _normalize_username(username)
    if not u:
        return
    user_file, _ = _vault_paths(data_dir=data_dir, username=u)
    with _VAULT_LOCK:
        if os.path.isfile(user_file):
            ts = int(time.time())
            os.replace(user_file, f"{user_file}.{ts}.deleted.bak")


def load_user_vault(
    data_dir: Optional[str] = None,
    username: Optional[str] = None,
) -> Dict[str, Any]:
    """读取指定账号（或单机默认）的磁盘金库数据与历史备份清单"""
    vault_file, backup_dir = _vault_paths(data_dir=data_dir, username=username)
    with _VAULT_LOCK:
        backups: List[str] = []
        if os.path.isdir(backup_dir):
            backups = sorted(
                (f for f in os.listdir(backup_dir) if f.startswith("vault_") and f.endswith(".json")),
                reverse=True,
            )[:MAX_DAILY_BACKUPS]

        if not os.path.isfile(vault_file):
            return {
                "ok": True,
                "exists": False,
                "username": _normalize_username(username),
                "summary": _compute_vault_summary(None),
                "vault": None,
                "backups": backups,
            }

        try:
            with open(vault_file, "r", encoding="utf-8") as f:
                vault = json.load(f)
        except Exception as exc:
            return {
                "ok": False,
                "exists": True,
                "username": _normalize_username(username),
                "error": f"读取本地金库文件失败: {exc}",
                "summary": _compute_vault_summary(None),
                "vault": None,
                "backups": backups,
            }

        return {
            "ok": True,
            "exists": True,
            "username": _normalize_username(username),
            "summary": _compute_vault_summary(vault),
            "vault": vault,
            "backups": backups,
        }


MAX_VAULT_POOL = 300
MAX_VAULT_LOGS = 5000
MAX_VAULT_SNAPSHOTS = 1500
MAX_VAULT_BYTES = 2 * 1024 * 1024  # 2MB 单次金库保存体积上限


def save_user_vault(
    payload: Dict[str, Any],
    force: bool = False,
    data_dir: Optional[str] = None,
    username: Optional[str] = None,
    expected_revision: Optional[int] = None,
) -> Dict[str, Any]:
    """原子双写指定账号（或单机默认）的用户金库至磁盘，支持 revision 乐观锁与当日首份不可覆写备份"""
    u = _normalize_username(username)
    vault_file, backup_dir = _vault_paths(data_dir=data_dir, username=u)

    raw_pool = payload.get("pool") if isinstance(payload.get("pool"), list) else []
    if len(raw_pool) > MAX_VAULT_POOL:
        raise ValueError(f"自选/持仓标的数超过上限 ({MAX_VAULT_POOL})")
    slim_pool = [item for item in (_slim_stock_item(x) for x in raw_pool) if item is not None]
    logs = payload.get("logs") if isinstance(payload.get("logs"), list) else []
    # Snapshots already contain the final cash balance. Never replay log deltas.
    by_event: Dict[str, dict] = {}
    unique_logs = []
    for log in logs:
        event = log.get("eventId") if isinstance(log, dict) else None
        if isinstance(event, str) and event:
            if event in by_event:
                if by_event[event] != log:
                    raise ValueError("同一成交编号内容冲突，请核对交割单")
                continue
            by_event[event] = log
        unique_logs.append(log)
    logs = unique_logs
    if len(logs) > MAX_VAULT_LOGS:
        raise ValueError(f"交易台账条数超过上限 ({MAX_VAULT_LOGS})")
    tail_actives = payload.get("tailActives") if isinstance(payload.get("tailActives"), list) else []
    snapshots = payload.get("snapshots") if isinstance(payload.get("snapshots"), list) else []
    if len(snapshots) > MAX_VAULT_SNAPSHOTS:
        raise ValueError(f"净值快照条数超过上限 ({MAX_VAULT_SNAPSHOTS})")
    eod_archives = payload.get("eodArchives") if isinstance(payload.get("eodArchives"), list) else []
    pos_rules = payload.get("posRules") if isinstance(payload.get("posRules"), dict) else {}
    if expected_revision is None and payload.get("expectedRevision") is not None:
        try:
            expected_revision = int(payload.get("expectedRevision"))
        except (TypeError, ValueError):
            expected_revision = None

    initial_capital = max(0.0, round(float(payload.get("initialCapital") or 100000.0), 2))
    available_cash = max(0.0, round(float(payload.get("availableCash") or 0.0), 2))

    now_dt = datetime.datetime.now()
    now_str = now_dt.strftime("%Y-%m-%d %H:%M:%S")
    now_ts = int(time.time() * 1000)

    next_vault: Dict[str, Any] = {
        "version": 2,
        **({"owner": u} if u else {}),
        "updatedAt": now_str,
        "updatedTs": now_ts,
        "pool": slim_pool,
        "logs": logs,
        "tailActives": tail_actives,
        "snapshots": snapshots,
        "eodArchives": eod_archives[:30],
        "posRules": pos_rules,
        "initialCapital": initial_capital,
        "availableCash": available_cash,
    }
    next_summary = _compute_vault_summary(next_vault)

    serialized_size = len(json.dumps(next_vault, ensure_ascii=False).encode("utf-8"))
    if serialized_size > MAX_VAULT_BYTES:
        raise ValueError("金库数据体积超过 2MB 上限，请清理冗余历史归档后重试")

    with _VAULT_LOCK:
        existing_rev = 0
        existing: Optional[Dict[str, Any]] = None
        if os.path.isfile(vault_file):
            try:
                with open(vault_file, "r", encoding="utf-8") as f:
                    existing = json.load(f)
                if isinstance(existing, dict):
                    existing_rev = int(existing.get("revision") or 1)
            except Exception:
                existing = None

        if expected_revision is not None and expected_revision != existing_rev:
            return {
                "ok": False,
                "guarded": True,
                "conflict": True,
                "username": u,
                "revision": existing_rev,
                "reason": f"检测到另一设备已更新云金库（云端版本 v{existing_rev} ≠ 本地 v{expected_revision}），已拦截覆盖写入",
                "existingSummary": _compute_vault_summary(existing),
                "vault": existing,
            }
        if existing is not None and not force:
            existing_summary = _compute_vault_summary(existing)
            if (
                existing_summary["logCount"] > 0 or existing_summary["snapshotCount"] > 0
            ) and next_summary["isDefaultLike"]:
                return {
                    "ok": False,
                    "guarded": True,
                    "username": u,
                    "revision": existing_rev,
                    "reason": "检测到云端独立金库含有历史实盘台账/快照，已自动拦截空白浏览器状态的覆盖写入",
                    "existingSummary": existing_summary,
                    "vault": existing,
                }

        next_rev = existing_rev + 1
        next_vault["revision"] = next_rev
        _atomic_write_json(vault_file, next_vault)

        today_tag = now_dt.strftime("%Y-%m-%d")
        open_backup = os.path.join(backup_dir, f"vault_{today_tag}_open.json")
        if not os.path.isfile(open_backup):
            _atomic_write_json(open_backup, existing if isinstance(existing, dict) else next_vault)
        daily_backup = os.path.join(backup_dir, f"vault_{today_tag}.json")
        _atomic_write_json(daily_backup, next_vault)
        backups = _prune_old_backups(backup_dir, keep=MAX_DAILY_BACKUPS)

    return {
        "ok": True,
        "guarded": False,
        "conflict": False,
        "username": u,
        "revision": next_rev,
        "updatedAt": now_str,
        "updatedTs": now_ts,
        "summary": next_summary,
        "backups": backups,
    }
