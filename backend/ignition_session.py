from __future__ import annotations

"""
起爆挖掘·日内基准池锁定与稳定性引擎 (backend/ignition_session.py)

职责边界（精简高内聚）：
1. A 股 U 型盘中成交量/成交额进度折算（消除 13:00 vs 14:00 假缩量与门槛漂移）；
2. 同交易日天时/主线缓存兜底（复用 BoundedTTLCache，防止 limitup 超时归零）；
3. 当日基准池持久化存储（复用 storage.resolve_data_dir，mtime 感知、asyncio.to_thread 异步读写、容错绝不静默清库）；
4. 单调 reset epoch 并发代际控制（杜绝 reset 与普通 singleflight 相互覆盖）；
5. 活跃池与流转区（EXTENDED / INVALIDATED）对账与严格闭环计数。
"""

import asyncio
import datetime
import json
import logging
import os
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from .market_data import BoundedTTLCache
from .storage import atomic_write_json, get_async_file_lock, resolve_data_dir
from .trade_calendar import cn_now, cn_now_str, is_trade_day, latest_or_current_trade_day

logger = logging.getLogger(__name__)

SESSION_BASELINE_FILENAME = "ignition_session_baseline.json"
MAX_BASELINE_DAYS = 5
MACRO_FALLBACK_TTL_SEC = 3600.0

# 盘中滞回缓冲参数（严进宽出：已入今日底池标的容差适度放宽，空头见顶 K 线与公告红雷永不放宽）
HYSTERESIS_RULES: Dict[str, float] = {
    "vol_shrink_max_baseline": 0.96,      # 日线缩量留存上限（新入池为 0.88）
    "bear_vol_shrink_baseline": 0.74,     # 退潮模式缩量留存上限（新入池为 0.65）
    "support_floor_tol_baseline": 0.955,  # 试盘底座容差（新入池为 0.965）
    "bear_floor_tol_baseline": 0.990,     # 退潮模式底座容差（新入池为 1.000）
    "ma20_tol_baseline": 0.985,           # MA20 站稳留存容差（新入池为 0.995）
    "bear_rs5d_min_baseline": 1.0,        # 退潮模式 5 日超额留存下限（新入池为 2.0）
    "range_rs5d_min_baseline": -1.2,      # 震荡模式破 MA20 时 5 日超额留存下限（新入池为 0.0）
    "extended_chg_pct": 8.5,              # 当日涨幅 >= 8.5% 视为已拉升起爆偏离潜伏区
}

_SESSION_MEM: Dict[str, dict] = {}
_SESSION_LOADED_SIG: Optional[Tuple[str, int, int]] = None  # (norm_path, mtime_ns, size)
_SESSION_MEM_LOCK = asyncio.Lock()
_SESSION_EPOCHS: Dict[str, int] = {}

_MACRO_FALLBACK_CACHE: BoundedTTLCache[str, dict] = BoundedTTLCache(
    maxsize=6, default_ttl=MACRO_FALLBACK_TTL_SEC
)


def clear_session_runtime_caches() -> None:
    """清空进程内基准池、epoch 与天时兜底缓存（主要供单元测试隔离使用）。"""
    global _SESSION_LOADED_SIG
    _SESSION_MEM.clear()
    _SESSION_LOADED_SIG = None
    _SESSION_EPOCHS.clear()
    _MACRO_FALLBACK_CACHE._store.clear()


def get_session_epoch(session_key: str) -> int:
    return _SESSION_EPOCHS.get(session_key, 0)


def bump_session_epoch(session_key: str) -> int:
    nxt = _SESSION_EPOCHS.get(session_key, 0) + 1
    _SESSION_EPOCHS[session_key] = nxt
    return nxt


def _compute_intraday_slot(now: Optional[datetime.datetime] = None) -> Tuple[bool, float, float]:
    """
    统一计算当前时刻所处的盘中时段：
    返回 (is_live_session, vol_fraction, elapsed_trading_minutes)。
    分段 U 型经验累计量能占比：
    - 09:15~09:30（竞价）：0.06
    - 09:30~10:00（前 30 分钟）：0.06 -> 0.22 线性平滑递增
    - 10:00~11:30（午休前）：0.22 -> 0.55
    - 11:30~13:00（午休）：恒为 0.55
    - 13:00~14:30：0.55 -> 0.82（14:00 约 0.73）
    - 14:30~14:57：0.82 -> 0.982
    - 非交易日、<09:15 或 >=14:57：返回 (False, 1.0, 240.0)
    """
    dt = cn_now(now)
    if not is_trade_day(dt.date()):
        return False, 1.0, 240.0
    hhmm = dt.hour * 100 + dt.minute
    if hhmm < 915 or hhmm >= 1457:
        return False, 1.0, 240.0
    if hhmm < 930:
        return True, 0.06, 0.0
    if hhmm <= 1130:
        elapsed = (dt.hour - 9) * 60.0 + (dt.minute - 30.0) + dt.second / 60.0
    elif hhmm < 1300:
        elapsed = 120.0
    else:
        elapsed = 120.0 + (dt.hour - 13) * 60.0 + dt.minute + dt.second / 60.0

    elapsed = max(0.0, min(240.0, elapsed))
    if elapsed <= 30.0:
        frac = 0.06 + 0.16 * (elapsed / 30.0)
    elif elapsed <= 120.0:
        frac = 0.22 + 0.33 * ((elapsed - 30.0) / 90.0)
    elif elapsed <= 210.0:
        frac = 0.55 + 0.27 * ((elapsed - 120.0) / 90.0)
    else:
        frac = 0.82 + 0.18 * ((elapsed - 210.0) / 30.0)
    return True, round(min(1.0, max(0.06, frac)), 4), round(elapsed, 2)


def get_intraday_vol_fraction(now: Optional[datetime.datetime] = None) -> float:
    _, frac, _ = _compute_intraday_slot(now)
    return frac


def inspect_intraday_bar(
    bar_date: str,
    now: Optional[datetime.datetime] = None,
) -> Tuple[bool, float, float]:
    """
    判断末端日 K 是否为“当前仍在交易中的未收盘日 K”。
    返回 (is_live_incomplete_bar, vol_fraction, elapsed_minutes)。
    历史日期或已收盘时段严格返回 (False, 1.0, 240.0)。
    """
    dt = cn_now(now)
    if str(bar_date or "")[:10] != dt.date().isoformat():
        return False, 1.0, 240.0
    return _compute_intraday_slot(dt)


def is_liquid_for_breakout_scan(
    quote: Optional[dict],
    vol_fraction: float,
    min_full_day_amount: float = 4e7,
    in_baseline: bool = False,
) -> bool:
    """
    判断候选股是否通过扫描流动性门槛：
    - 已在当日基准池中的标的永远放行；
    - 盘中未收盘时按交易进度折算预估全天成交额，避免 13:00 与 14:00 门槛松紧不一。
    """
    if not isinstance(quote, dict):
        return False
    if float(quote.get("price") or 0.0) <= 0:
        return False
    if in_baseline:
        return True
    raw_amt = float(quote.get("amount") or 0.0)
    if vol_fraction < 0.99:
        if raw_amt < 3e6:
            return False
        return (raw_amt / max(0.06, float(vol_fraction))) >= min_full_day_amount
    return raw_amt >= min_full_day_amount


async def update_macro_fallback(
    trade_date: str,
    macro_timing: dict,
    risk_valve: str,
    theme_by_code: Dict[str, dict],
    theme_by_name: Dict[str, dict],
) -> None:
    if not trade_date or not isinstance(macro_timing, dict) or not macro_timing.get("structure"):
        return
    await _MACRO_FALLBACK_CACHE.set(
        trade_date,
        {
            "macroTiming": dict(macro_timing),
            "riskValve": str(risk_valve or "GREEN"),
            "themeByCode": dict(theme_by_code or {}),
            "themeByName": dict(theme_by_name or {}),
        },
        ttl=MACRO_FALLBACK_TTL_SEC,
    )


async def get_macro_fallback(trade_date: str) -> Optional[dict]:
    payload = await _MACRO_FALLBACK_CACHE.get(trade_date)
    if not isinstance(payload, dict):
        return None
    return {
        "macroTiming": dict(payload["macroTiming"]),
        "riskValve": payload["riskValve"],
        "themeByCode": dict(payload["themeByCode"]),
        "themeByName": dict(payload["themeByName"]),
    }


def build_session_key(trade_date: str, include_cyb: bool, lookback_days: int) -> str:
    return f"{trade_date}:{int(bool(include_cyb))}:{int(lookback_days)}"


def _resolve_baseline_file(data_dir: Optional[Path] = None) -> Path:
    base = Path(resolve_data_dir(data_dir))
    return base / SESSION_BASELINE_FILENAME


def _norm_path_str(p: Path) -> str:
    return os.path.normcase(os.path.abspath(str(p)))


def _should_persist_to_disk(trade_date: str, data_dir: Optional[Path]) -> bool:
    """
    若显式指定非默认数据目录（如 TSTOCK_DATA_DIR 或测试临时目录）或 trade_date 为近 7 天交易日则落盘；
    避免历史离线日期单测写入默认生产目录。
    """
    default_dir = Path(resolve_data_dir(None))
    if data_dir is not None and _norm_path_str(Path(data_dir)) != _norm_path_str(default_dir):
        return True
    try:
        ref_d = datetime.date.fromisoformat(str(latest_or_current_trade_day())[:10])
        tgt_d = datetime.date.fromisoformat(str(trade_date)[:10])
        return abs((ref_d - tgt_d).days) <= 7
    except Exception:
        return False


def _stat_sig_sync(baseline_file: Path) -> Tuple[str, int, int]:
    norm = _norm_path_str(baseline_file)
    try:
        st = baseline_file.stat()
        return (norm, st.st_mtime_ns, st.st_size)
    except FileNotFoundError:
        return (norm, -1, -1)


def _read_store_file_sync(baseline_file: Path) -> Tuple[Optional[Dict[str, dict]], Tuple[str, int, int], bool]:
    """
    同步读取磁盘文件（通过 asyncio.to_thread 调用）。
    返回 (parsed_dict_or_none, file_sig, read_ok)：
    - 文件不存在 -> ({}, (norm, -1, -1), True)
    - 文件存在且解析成功 -> (parsed, sig, True)
    - 文件存在但读/解析失败 -> (None, sig, False)，调用方严禁借此清库覆写！
    """
    sig = _stat_sig_sync(baseline_file)
    if sig[1] == -1:
        return {}, sig, True
    try:
        raw = json.loads(baseline_file.read_text(encoding="utf-8"))
        parsed: Dict[str, dict] = {}
        if isinstance(raw, dict):
            sessions = raw.get("sessions") if isinstance(raw.get("sessions"), dict) else raw
            if isinstance(sessions, dict):
                for k, v in sessions.items():
                    if isinstance(k, str) and isinstance(v, dict) and isinstance(v.get("entries"), dict):
                        parsed[k] = v
        return parsed, sig, True
    except Exception as exc:
        logger.warning("读取起爆基准池快照失败（跳过覆写保护磁盘数据）%s: %s", baseline_file, exc)
        return None, sig, False


def _prune_old_sessions(store: Dict[str, dict]) -> None:
    dates = sorted({str(v.get("tradeDate") or k.split(":", 1)[0]) for k, v in store.items()})
    if len(dates) <= MAX_BASELINE_DAYS:
        return
    keep_dates = set(dates[-MAX_BASELINE_DAYS:])
    for k in list(store.keys()):
        td = str((store.get(k) or {}).get("tradeDate") or k.split(":", 1)[0])
        if td not in keep_dates:
            store.pop(k, None)


def _persist_store_sync(baseline_file: Path, store_copy: Dict[str, dict]) -> Optional[Tuple[str, int, int]]:
    try:
        _prune_old_sessions(store_copy)
        baseline_file.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_json(
            baseline_file,
            {"version": 1, "updatedAt": cn_now_str(), "sessions": store_copy},
            indent=2,
        )
        return _stat_sig_sync(baseline_file)
    except Exception as exc:
        logger.warning("持久化起爆基准池快照失败 %s: %s", baseline_file, exc)
        return None


async def _ensure_store_fresh_unlocked(baseline_file: Path) -> Tuple[Dict[str, dict], bool]:
    """
    基于 (norm_path, mtime_ns, size) 检测磁盘变更，并在独立线程中读取文件。
    返回 (store_ref, disk_safe_to_write)：
    - 若磁盘读取失败，不清空内存且返回 disk_safe_to_write=False，防止随后用空对象覆写好文件。
    """
    global _SESSION_LOADED_SIG
    cur_sig = await asyncio.to_thread(_stat_sig_sync, baseline_file)
    if _SESSION_LOADED_SIG == cur_sig:
        return _SESSION_MEM, True

    parsed, read_sig, ok = await asyncio.to_thread(_read_store_file_sync, baseline_file)
    if not ok or parsed is None:
        return _SESSION_MEM, False

    _SESSION_MEM.clear()
    _SESSION_MEM.update(parsed)
    _SESSION_LOADED_SIG = read_sig
    return _SESSION_MEM, True


async def load_session_baseline(
    session_key: str,
    data_dir: Optional[Path] = None,
) -> Optional[dict]:
    baseline_file = _resolve_baseline_file(data_dir)
    async with _SESSION_MEM_LOCK:
        store, _ = await _ensure_store_fresh_unlocked(baseline_file)
        sess = store.get(session_key)
        if not isinstance(sess, dict):
            return None
        return json.loads(json.dumps(sess, ensure_ascii=False))


async def reset_session_baseline(
    session_key: str,
    trade_date: str,
    data_dir: Optional[Path] = None,
) -> int:
    """清空指定 session_key 基准池并递增 epoch，返回新 epoch。"""
    global _SESSION_LOADED_SIG
    baseline_file = _resolve_baseline_file(data_dir)
    file_lock = get_async_file_lock(baseline_file)
    async with _SESSION_MEM_LOCK:
        new_epoch = bump_session_epoch(session_key)
        store, disk_ok = await _ensure_store_fresh_unlocked(baseline_file)
        store.pop(session_key, None)
        if disk_ok and _should_persist_to_disk(trade_date, data_dir):
            snapshot = json.loads(json.dumps(store, ensure_ascii=False))
            async with file_lock:
                new_sig = await asyncio.to_thread(_persist_store_sync, baseline_file, snapshot)
                if new_sig is not None:
                    _SESSION_LOADED_SIG = new_sig
    return new_epoch


_COMPACT_KEEP_KEYS = (
    "code", "tcode", "name", "hybk", "latestDate", "price", "chg", "turnover",
    "amountYi", "mcapYi", "ztCountRecent", "hasZt", "ztDate", "daysSinceZt",
    "ztClose", "supportFloor", "distToStartPct", "gainSinceZt", "preBoxAmp",
    "preRunup", "volShrinkRatio", "volShrinkPct", "histVolShrinkPct",
    "intradayVolRatio", "isIntradayIgniting", "isGradualShrink", "shrinkStreak",
    "ma5", "ma10", "ma20", "maSpreadPct", "biasMa5", "boxPosPct", "chg5d",
    "higherLow3d", "aboveMa20", "rightSideConfirm", "shakeoutSignals",
    "monthVolRatio", "monthPricePosPct", "monthHighWarn", "weeklyUp",
    "weeklyTrendDesc", "stage", "stageLabel", "stageTip", "ignitionScore",
    "dragonStars", "dragonLabel", "dragonDims", "conc90", "profitRatio",
    "cyqPeakPrice", "isMainTheme", "mainThemeName", "mainThemeStage",
    "mainThemeStageLabel", "riskLevel", "redFlags", "yellowAlerts",
    "noticeUnchecked", "rs5d", "rs1d", "isResilient", "entryMode", "entryModeLabel",
)


def _compact_snapshot(item: dict) -> dict:
    snap = {k: item[k] for k in _COMPACT_KEEP_KEYS if k in item}
    kp = item.get("klinePatterns")
    if isinstance(kp, dict):
        snap["klinePatterns"] = {
            "patterns": kp.get("patterns") or [],
            "vetoSignals": kp.get("vetoSignals") or [],
            "bullSignals": kp.get("bullSignals") or [],
            "summary": kp.get("summary") or "",
        }
    return snap


def classify_active_session_status(item: dict) -> Tuple[str, str]:
    is_igniting = bool(
        item.get("isIntradayIgniting")
        or (item.get("rightSideConfirm") and float(item.get("chg") or 0.0) >= 1.2)
    )
    if is_igniting:
        return "ACTIVE_IGNITING", "🔥 盘中点火·右侧确认"
    return "ACTIVE_WATCH", "🎯 缩量潜伏中"


def _fmt_hhmm(ts_str: str) -> str:
    s = str(ts_str or "").strip()
    return s[11:16] if (len(s) >= 16 and " " in s) else s[:5]


def _parse_hhmm_minutes(ts_str: str) -> Optional[int]:
    hhmm = _fmt_hhmm(ts_str)
    if len(hhmm) == 5 and hhmm[2] == ":":
        try:
            return int(hhmm[:2]) * 60 + int(hhmm[3:5])
        except ValueError:
            return None
    return None


def _calc_intraday_delta(cur_price: float, first_price: float) -> float:
    if first_price <= 0 or cur_price <= 0:
        return 0.0
    return round(((cur_price / first_price) - 1.0) * 100.0, 2)


def notice_neutral_rank_stars(item: dict) -> float:
    """
    展示给用户的 dragonStars 严格保留“未核验最多 0.5★”的诚实口径；
    仅在排序键中对网络超时导致的 noticeUnchecked 补回 0.5★，避免超时乱序。
    """
    base = float(item.get("dragonStars") or 0.0)
    if item.get("noticeUnchecked") and item.get("riskLevel") == "未核验":
        return round(min(5.0, base + 0.5), 1)
    return base


async def reconcile_session_baseline(
    *,
    trade_date: str,
    include_cyb: bool,
    lookback_days: int,
    active_items: List[dict],
    extended_candidates: List[dict],
    failure_reasons: Dict[str, Tuple[str, str]],
    live_quotes: Dict[str, dict],
    regime_label: str,
    vol_fraction: float,
    macro_source: str,
    now_str: Optional[str] = None,
    data_dir: Optional[Path] = None,
    reset_first: bool = False,
    expected_epoch: Optional[int] = None,
) -> Tuple[List[dict], List[dict], dict]:
    """
    将本次扫描产出的活跃池与当日已锁定基准池做对账：
    - 若期间发生过更新代际的 reset（expected_epoch != current_epoch），跳过写盘仅返回只读视图，防止旧扫覆盖新重置；
    - 严守基准池数量闭合不变量：watchCount + ignitingCount + baselineExtendedCount + invalidatedCount == baselineCount；
    - BEARISH_VETO 与 RISK_VETO 永不升级为 EXTENDED，强制归入 INVALIDATED。
    """
    global _SESSION_LOADED_SIG
    ts_now = now_str or cn_now_str()
    hhmm_now = _fmt_hhmm(ts_now)
    session_key = build_session_key(trade_date, include_cyb, lookback_days)
    baseline_file = _resolve_baseline_file(data_dir)
    file_lock = get_async_file_lock(baseline_file)

    async with _SESSION_MEM_LOCK:
        store, disk_ok = await _ensure_store_fresh_unlocked(baseline_file)
        superseded = expected_epoch is not None and get_session_epoch(session_key) != expected_epoch

        if reset_first and not superseded:
            store.pop(session_key, None)

        working_sess = store.get(session_key)
        is_fresh_session = not isinstance(working_sess, dict) or not isinstance(working_sess.get("entries"), dict)
        if superseded:
            # 已被更新的重置抢占：仅在本地临时副本构建返回，绝不污染 store/磁盘
            sess = {
                "tradeDate": trade_date,
                "includeCyb": bool(include_cyb),
                "lookbackDays": int(lookback_days),
                "anchoredAt": ts_now,
                "updatedAt": ts_now,
                "entries": {},
            }
            is_fresh_session = True
        elif is_fresh_session:
            sess = {
                "tradeDate": trade_date,
                "includeCyb": bool(include_cyb),
                "lookbackDays": int(lookback_days),
                "anchoredAt": ts_now,
                "updatedAt": ts_now,
                "entries": {},
            }
            store[session_key] = sess
        else:
            sess = working_sess

        entries: Dict[str, dict] = sess["entries"]
        anchored_at = str(sess.get("anchoredAt") or ts_now)
        anchor_mins = _parse_hhmm_minutes(anchored_at)
        now_mins = _parse_hhmm_minutes(ts_now)

        active_codes: Set[str] = set()
        annotated_active: List[dict] = []
        new_added_count = 0

        for item in active_items:
            code = str(item.get("code") or "").zfill(6)
            if not code:
                continue
            active_codes.add(code)
            cur_px = round(float(item.get("price") or 0.0), 2)
            existed = code in entries
            if not existed:
                is_later_new = bool(
                    not is_fresh_session
                    and anchor_mins is not None
                    and now_mins is not None
                    and (now_mins - anchor_mins) >= 2
                )
                entries[code] = {
                    "code": code,
                    "name": str(item.get("name") or code),
                    "hybk": str(item.get("hybk") or "其他"),
                    "firstSeenAt": hhmm_now,
                    "firstSeenTs": ts_now,
                    "firstSeenPrice": cur_px,
                    "firstSeenStage": str(item.get("stage") or "DIGESTING"),
                    "firstSeenStageLabel": str(item.get("stageLabel") or ""),
                    "firstSeenScore": int(item.get("ignitionScore") or 0),
                    "firstSeenStars": float(item.get("dragonStars") or 0.0),
                    "ztDate": str(item.get("ztDate") or ""),
                    "supportFloor": round(float(item.get("supportFloor") or 0.0), 2),
                    "isNewInSession": is_later_new,
                    "lastSnapshot": _compact_snapshot(item),
                }
                if is_later_new:
                    new_added_count += 1
            else:
                entries[code]["lastSnapshot"] = _compact_snapshot(item)
                if entries[code].get("isNewInSession"):
                    new_added_count += 1

            anchor = entries[code]
            first_px = float(anchor.get("firstSeenPrice") or cur_px)
            delta_pct = _calc_intraday_delta(cur_px, first_px)
            s_status, s_label = classify_active_session_status(item)
            retained = bool(item.get("retainedByHysteresis"))
            if s_status == "ACTIVE_IGNITING":
                s_reason = f"{anchor['firstSeenAt']} 入榜（¥{first_px:.2f}）· 盘中放量转强右侧确认"
            elif retained:
                s_reason = f"{anchor['firstSeenAt']} 入榜（¥{first_px:.2f}）· 临界滞回缓冲保留观察"
            elif anchor.get("isNewInSession"):
                s_reason = f"{anchor['firstSeenAt']} 盘中新晋达标入榜（初见 ¥{first_px:.2f}）"
            else:
                s_reason = f"{anchor['firstSeenAt']} 基准锁定（¥{first_px:.2f}）· 缩量结构保持完整"

            annotated_active.append({
                **item,
                "sessionStatus": s_status,
                "sessionStatusLabel": s_label,
                "sessionStatusReason": s_reason,
                "firstSeenAt": anchor["firstSeenAt"],
                "firstSeenPrice": round(first_px, 2),
                "intradayDeltaPct": delta_pct,
                "wasInBaseline": existed or is_fresh_session,
                "isNewInSession": bool(anchor.get("isNewInSession")),
                "retainedByHysteresis": retained,
            })

        retired_by_code: Dict[str, dict] = {}
        for ext_item in extended_candidates:
            code = str(ext_item.get("code") or "").zfill(6)
            if not code or code in active_codes:
                continue
            anchor = entries.get(code)
            cur_px = round(float(ext_item.get("price") or 0.0), 2)
            first_px = round(float(anchor["firstSeenPrice"]), 2) if anchor else 0.0
            first_at = str(anchor["firstSeenAt"]) if anchor else ""
            delta_pct = _calc_intraday_delta(cur_px, first_px) if anchor else 0.0
            chg_v = float(ext_item.get("chg") or 0.0)
            bias_v = float(ext_item.get("biasMa5") or 0.0)
            reason = ext_item.get("sessionStatusReason") or (
                f"{hhmm_now} 涨幅 {chg_v:+.2f}% / 偏离5日线 {bias_v:+.1f}%"
                + (f"（较 {first_at} 初见 ¥{first_px:.2f} 变动 {delta_pct:+.1f}%）" if anchor else "")
                + "，已拉升偏离潜伏买点，切勿追高"
            )
            if anchor is not None:
                anchor["lastSnapshot"] = _compact_snapshot(ext_item)
            retired_by_code[code] = {
                **ext_item,
                "sessionStatus": "EXTENDED",
                "sessionStatusLabel": "🚀 已拉升偏离·勿追",
                "sessionStatusReason": reason,
                "firstSeenAt": first_at,
                "firstSeenPrice": first_px,
                "intradayDeltaPct": delta_pct,
                "wasInBaseline": anchor is not None,
                "isNewInSession": False,
                "retainedByHysteresis": False,
            }

        for code, anchor in entries.items():
            if code in active_codes or code in retired_by_code:
                continue
            snap = dict(anchor.get("lastSnapshot") or {})
            q = live_quotes.get(code) or {}
            cur_px = round(float(q.get("price") or snap.get("price") or anchor.get("firstSeenPrice") or 0.0), 2)
            cur_chg = round(float(q.get("chg") if q.get("chg") is not None else (snap.get("chg") or 0.0)), 2)
            first_px = round(float(anchor.get("firstSeenPrice") or cur_px), 2)
            first_at = str(anchor.get("firstSeenAt") or hhmm_now)
            delta_pct = _calc_intraday_delta(cur_px, first_px)

            fail_kind, fail_detail = failure_reasons.get(code, ("", ""))
            is_hard_veto = fail_kind in ("BEARISH_VETO", "RISK_VETO")
            is_ext = (not is_hard_veto) and (
                fail_kind == "EXTENDED"
                or cur_chg >= HYSTERESIS_RULES["extended_chg_pct"]
                or delta_pct >= 5.5
            )
            if is_ext:
                s_status = "EXTENDED"
                s_label = "🚀 已拉升偏离·勿追"
                s_reason = fail_detail or (
                    f"{hhmm_now} 涨幅 {cur_chg:+.2f}%（较 {first_at} 初见 ¥{first_px:.2f} {delta_pct:+.1f}%），"
                    "已启动拉升脱离潜伏区间，切勿盲目追高"
                )
            else:
                s_status = "INVALIDATED"
                s_label = "⚠️ 盘中失效·已移出"
                s_reason = fail_detail or (
                    f"{hhmm_now} 未满足当前「{regime_label}」留存门槛，已从活跃潜伏区移出"
                )

            snap.update({
                "code": code,
                "name": str(q.get("name") or snap.get("name") or anchor.get("name") or code).replace(" ", ""),
                "hybk": snap.get("hybk") or anchor.get("hybk") or "其他",
                "price": cur_px,
                "chg": cur_chg,
                "turnover": round(float(q.get("turnover") if q.get("turnover") is not None else (snap.get("turnover") or 0.0)), 2),
                "amountYi": round(float(q.get("amount") or 0.0) / 1e8, 2) if q.get("amount") else snap.get("amountYi", 0.0),
                "sessionStatus": s_status,
                "sessionStatusLabel": s_label,
                "sessionStatusReason": s_reason,
                "firstSeenAt": first_at,
                "firstSeenPrice": first_px,
                "intradayDeltaPct": delta_pct,
                "wasInBaseline": True,
                "isNewInSession": False,
                "retainedByHysteresis": False,
            })
            snap.setdefault("stage", anchor.get("firstSeenStage") or "DIGESTING")
            snap.setdefault("stageLabel", anchor.get("firstSeenStageLabel") or "👀 试盘缩量消化")
            snap.setdefault("stageTip", s_reason)
            snap.setdefault("ignitionScore", anchor.get("firstSeenScore") or 0)
            snap.setdefault("dragonStars", anchor.get("firstSeenStars") or 0.0)
            snap.setdefault("riskLevel", "未核验")
            snap.setdefault("ztDate", anchor.get("ztDate") or "")
            snap.setdefault("daysSinceZt", None)
            snap.setdefault("distToStartPct", None)
            snap.setdefault("preBoxAmp", None)
            snap.setdefault("monthVolRatio", None)
            snap.setdefault("monthPricePosPct", None)
            snap.setdefault("weeklyTrendDesc", "—")
            snap.setdefault("volShrinkPct", None)
            snap.setdefault("shrinkStreak", 0)
            snap.setdefault("maSpreadPct", None)
            snap.setdefault("biasMa5", None)
            snap.setdefault("shakeoutSignals", [])
            retired_by_code[code] = snap

        retired_items = sorted(
            retired_by_code.values(),
            key=lambda x: (
                0 if x.get("sessionStatus") == "EXTENDED" else 1,
                0 if x.get("wasInBaseline") else 1,
                -float(x.get("chg") or 0.0),
                -int(x.get("ignitionScore") or 0),
                str(x.get("code") or ""),
            ),
        )

        if not superseded:
            sess["updatedAt"] = ts_now
            if disk_ok and _should_persist_to_disk(trade_date, data_dir):
                snapshot = json.loads(json.dumps(store, ensure_ascii=False))
                async with file_lock:
                    new_sig = await asyncio.to_thread(_persist_store_sync, baseline_file, snapshot)
                    if new_sig is not None:
                        _SESSION_LOADED_SIG = new_sig

    igniting_cnt = sum(1 for x in annotated_active if x.get("sessionStatus") == "ACTIVE_IGNITING")
    watch_cnt = sum(1 for x in annotated_active if x.get("sessionStatus") == "ACTIVE_WATCH")
    extended_cnt = sum(1 for x in retired_items if x.get("sessionStatus") == "EXTENDED")
    baseline_ext_cnt = sum(
        1 for x in retired_items if x.get("sessionStatus") == "EXTENDED" and x.get("wasInBaseline")
    )
    external_ext_cnt = max(0, extended_cnt - baseline_ext_cnt)
    invalidated_cnt = sum(1 for x in retired_items if x.get("sessionStatus") == "INVALIDATED")

    summary = {
        "tradeDate": trade_date,
        "sessionKey": session_key,
        "anchoredAt": anchored_at,
        "anchoredTime": _fmt_hhmm(anchored_at),
        "updatedAt": ts_now,
        "baselineCount": len(entries),
        "activeCount": len(annotated_active),
        "ignitingCount": igniting_cnt,
        "watchCount": watch_cnt,
        "extendedCount": extended_cnt,
        "baselineExtendedCount": baseline_ext_cnt,
        "externalExtendedCount": external_ext_cnt,
        "invalidatedCount": invalidated_cnt,
        "retiredCount": len(retired_items),
        "newAddedCount": new_added_count,
        "intradayProgress": round(float(vol_fraction), 3),
        "intradayProgressPct": int(round(float(vol_fraction) * 100.0)),
        "volumeNormalized": bool(vol_fraction < 0.99),
        "macroSource": macro_source,
        "supersededByReset": superseded,
    }
    return annotated_active, retired_items, summary
