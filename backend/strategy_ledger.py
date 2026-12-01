from __future__ import annotations

import asyncio
import datetime
import json
import math
import os
import statistics
import time
from typing import Any, Dict, List, Optional, Tuple

import httpx

from .ignition import get_ignition_pool, load_saved_ignition
from .limitup import get_limitup_pool
from .market_data import BoundedTTLCache, fetch_em_klines
from .storage import atomic_write_json, get_async_file_lock
from .trade_calendar import cn_now_str, cn_today_iso, get_market_calendar_snapshot, is_trade_day

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENGINE_OUT_DIR = os.path.join(BASE_DIR, "选股引擎", "out")
DATA_DIR = os.path.join(BASE_DIR, "data")
STRATEGY_LEDGER_FILE = os.path.join(DATA_DIR, "strategy_ledger.json")

STRATEGY_BASELINE_DATE = "2026-11-10"
ROUND_TRIP_FEE = 0.00102  # 买入佣万2.5+过户万0.1 + 卖出佣万2.5+印花税千0.5+过户万0.1 ≈ 0.102%

_LEDGER_LOCK = get_async_file_lock(STRATEGY_LEDGER_FILE)
_PERF_CACHE: Dict[str, Tuple[float, dict]] = {}
_KLINE_MEM_CACHE: BoundedTTLCache[str, List[dict]] = BoundedTTLCache(maxsize=1024, default_ttl=120.0)
PERF_CACHE_TTL = 45.0
KLINE_CACHE_TTL = 120.0


def _sf(v: Any, default: float = 0.0) -> float:
    try:
        if v in (None, "", "-", "--", "—"):
            return default
        return float(v)
    except (TypeError, ValueError):
        return default


def _to_six(code_raw: Any) -> str:
    s = str(code_raw or "").strip()
    if "." in s:
        s = s.split(".", 1)[0]
    for pfx in ("sh", "sz", "bj", "SH", "SZ", "BJ"):
        if s.startswith(pfx):
            s = s[2:]
            break
    return s.zfill(6)


def _to_tcode(code6: str) -> str:
    c = _to_six(code6)
    if c.startswith(("6", "9")):
        return f"sh{c}"
    if c.startswith(("4", "8")) or c.startswith("92"):
        return f"bj{c}"
    return f"sz{c}"


def _to_em_secid(code6: str) -> str:
    c = _to_six(code6)
    return f"1.{c}" if c.startswith(("6", "9")) else f"0.{c}"


def _norm_iso_date(raw: Any) -> str:
    s = str(raw or "").strip()
    if len(s) == 8 and s.isdigit():
        return f"{s[0:4]}-{s[4:6]}-{s[6:8]}"
    return s[:10]


def _load_ledger_sync() -> dict:
    if os.path.exists(STRATEGY_LEDGER_FILE):
        try:
            with open(STRATEGY_LEDGER_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                if isinstance(data, dict) and isinstance(data.get("signals"), dict):
                    return data
        except Exception:
            pass
    return {
        "baselineDate": STRATEGY_BASELINE_DATE,
        "updatedAt": "",
        "signals": {},
    }


def _save_ledger_sync(state: dict) -> None:
    atomic_write_json(STRATEGY_LEDGER_FILE, state, indent=2)


def _read_json_safe(path: str) -> Optional[dict]:
    if not os.path.exists(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def _upsert_signal(signals: Dict[str, dict], record: dict, update_if_same_day: bool = False) -> bool:
    sid = record["id"]
    if sid not in signals:
        signals[sid] = record
        return True
    if update_if_same_day:
        existing = signals[sid]
        merged = {**existing, **record}
        if merged != existing:
            signals[sid] = merged
            return True
    return False


async def _ingest_node_engine_outputs(signals: Dict[str, dict], today_iso: str) -> int:
    """从选股引擎/out 抓取 >= STRATEGY_BASELINE_DATE 的短线 plan、尾盘 tail 与稳健 steady 信号。"""
    added = 0
    if not os.path.exists(ENGINE_OUT_DIR):
        return 0

    files = sorted(os.listdir(ENGINE_OUT_DIR))

    # 1. 短线做T候选 (plan-YYYY-MM-DD.json)
    for fname in files:
        if not (fname.startswith("plan-") and fname.endswith(".json")):
            continue
        p_data = _read_json_safe(os.path.join(ENGINE_OUT_DIR, fname))
        if not p_data or not p_data.get("rows"):
            continue
        sig_date = _norm_iso_date(p_data.get("date") or fname[5:15])
        if sig_date < STRATEGY_BASELINE_DATE:
            continue
        p_env_obj = p_data.get("env") or {}
        env_level = str(p_env_obj.get("level") or "OK").upper()
        p_reg_mode = str(p_env_obj.get("regimeMode") or ("BEAR_STRICT" if env_level == "BAD" else ("RANGE_SELECTIVE" if env_level == "WARN" else "BULL_NORMAL")))
        for row in p_data["rows"]:
            code6 = _to_six(row.get("code"))
            if not code6.isdigit() or code6.startswith("30"):
                continue
            pc = _sf(row.get("pc"))
            buy_px = round(_sf(row.get("expOpen"), pc), 2)
            if buy_px <= 0:
                continue
            buy_lo = round(buy_px * 0.995, 2)
            buy_hi = round(buy_px * 1.005, 2)
            rec = {
                "id": f"short:{sig_date}:{code6}",
                "strategy": "short",
                "subType": str(row.get("verdict") or "短线"),
                "signalDate": sig_date,
                "code": code6,
                "tcode": _to_tcode(code6),
                "name": str(row.get("name") or code6).replace(" ", ""),
                "hybk": str(row.get("sector") or ""),
                "sectorTier": str(row.get("sectorTier") or ""),
                "isMainTheme": bool(row.get("isMainTheme") or str(row.get("sectorTier") or "").upper() in ("HOT", "ACTIVE", "A", "B")),
                "rs5d": round(_sf(row.get("rs5d")), 2) if row.get("rs5d") is not None else None,
                "isResilient": row.get("isResilient"),
                "rightSideConfirm": row.get("rightSideConfirm"),
                "regimeMode": str(row.get("regimeMode") or p_reg_mode),
                "score": _sf(row.get("score")),
                "verdict": str(row.get("verdict") or ""),
                "action": str(row.get("action") or ""),
                "env": env_level,
                "refPrice": round(pc, 2),
                "buy": buy_px,
                "buyLo": buy_lo,
                "buyHi": buy_hi,
                "sell1": round(_sf(row.get("sell1"), buy_px * 1.015), 2),
                "sell2": round(_sf(row.get("sell2"), buy_px * 1.028), 2),
                "stop": round(_sf(row.get("stop"), buy_px * 0.985), 2),
                "amp": round(_sf(row.get("amp"), 3.0), 2),
            }
            if _upsert_signal(signals, rec, update_if_same_day=(sig_date == today_iso)):
                added += 1

    # 2. 尾盘黑马 (tail-YYYY-MM-DD.json)
    for fname in files:
        if not (fname.startswith("tail-") and fname.endswith(".json") and "snapshot" not in fname):
            continue
        t_data = _read_json_safe(os.path.join(ENGINE_OUT_DIR, fname))
        if not t_data or not t_data.get("picks"):
            continue
        sig_date = _norm_iso_date(t_data.get("date") or fname[5:15])
        if sig_date < STRATEGY_BASELINE_DATE:
            continue
        t_env_obj = t_data.get("env") or {}
        env_level = str(t_env_obj.get("level") or "OK").upper()
        if env_level == "UNKNOWN":
            env_level = "OK"
        t_reg_mode = str(t_env_obj.get("regimeMode") or ("BEAR_STRICT" if env_level == "BAD" else ("RANGE_SELECTIVE" if env_level == "WARN" else "BULL_NORMAL")))
        for row in t_data["picks"]:
            code6 = _to_six(row.get("code"))
            if not code6.isdigit() or code6.startswith("30"):
                continue
            px = round(_sf(row.get("price")), 2)
            if px <= 0:
                continue
            rec = {
                "id": f"tail:{sig_date}:{code6}",
                "strategy": "tail",
                "subType": str(row.get("verdict") or "尾盘黑马"),
                "signalDate": sig_date,
                "scanTime": str(t_data.get("scanTime") or "14:30"),
                "code": code6,
                "tcode": _to_tcode(code6),
                "name": str(row.get("name") or code6).replace(" ", ""),
                "hybk": str(row.get("sector") or row.get("mainThemeName") or ""),
                "isMainTheme": bool(row.get("isMainTheme")),
                "mainThemeName": str(row.get("mainThemeName") or ""),
                "rs5d": round(_sf(row.get("rs5d")), 2) if row.get("rs5d") is not None else None,
                "isResilient": row.get("isResilient"),
                "rightSideConfirm": row.get("rightSideConfirm"),
                "regimeMode": str(row.get("regimeMode") or t_reg_mode),
                "score": _sf(row.get("score")),
                "verdict": str(row.get("verdict") or "可挂"),
                "env": env_level,
                "refPrice": px,
                "buy": px,
                "sell1": round(px * 1.025, 2),
                "sell2": round(px * 1.045, 2),
                "stop": round(px * 0.985, 2),
                "chgPctAtScan": round(_sf(row.get("chgPct")), 2),
                "limitRoom": round(_sf(row.get("limitRoom")), 2),
            }
            if _upsert_signal(signals, rec, update_if_same_day=(sig_date == today_iso)):
                added += 1

    # 3. 稳健底仓长线 (steady.json / steady-YYYY-MM-DD.json)
    steady_sources: List[Tuple[str, dict]] = []
    for fname in files:
        if fname.startswith("steady-") and fname.endswith(".json") and fname != "steady-pool.json":
            sd = _read_json_safe(os.path.join(ENGINE_OUT_DIR, fname))
            if sd:
                steady_sources.append((fname, sd))
    main_steady = _read_json_safe(os.path.join(ENGINE_OUT_DIR, "steady.json"))
    if main_steady:
        steady_sources.append(("steady.json", main_steady))

    has_steady_already = any(v.get("strategy") == "steady" for v in signals.values())
    for fname, sd in steady_sources:
        raw_date = _norm_iso_date(sd.get("date"))
        # 从今天起建档：如果仅有上周五(11-06)稳健清单且尚未建基线，则以 STRATEGY_BASELINE_DATE 作为起点建基线
        if raw_date >= STRATEGY_BASELINE_DATE:
            sig_date = raw_date
        elif fname == "steady.json" and not has_steady_already:
            sig_date = STRATEGY_BASELINE_DATE
        else:
            continue

        pick_rows = sd.get("top") or (sd.get("rows") or [])[:15]
        for row in pick_rows:
            code6 = _to_six(row.get("code"))
            if not code6.isdigit() or code6.startswith("30"):
                continue
            close_px = round(_sf(row.get("close")), 2)
            if close_px <= 0:
                continue
            rec = {
                "id": f"steady:{sig_date}:{code6}",
                "strategy": "steady",
                "subType": "稳健底仓",
                "signalDate": sig_date,
                "sourceDate": raw_date,
                "code": code6,
                "tcode": _to_tcode(code6),
                "name": str(row.get("name") or code6).replace(" ", ""),
                "score": _sf(row.get("score")),
                "verdict": "稳健底仓",
                "env": "OK",
                "refPrice": close_px,
                "buy": close_px,
                "amp20": round(_sf(row.get("amp20"), 2.5), 2),
                "atrPct": round(_sf(row.get("atrPct"), 2.5), 2),
                "div": round(_sf(row.get("div"), 0.0), 2),
                "roe": round(_sf(row.get("roe"), 0.0), 2),
                "trend": str(row.get("trend") or ""),
            }
            if _upsert_signal(signals, rec, update_if_same_day=(sig_date == today_iso)):
                added += 1
                has_steady_already = True

    return added


async def _ingest_board_signals(signals: Dict[str, dict], today_iso: str, http_client: Optional[httpx.AsyncClient] = None) -> dict:
    """
    从连板打板池建档当日打板信号：
    - 严格遵循规则：自动剔除 `LOCKED` (09:25 一字封死) 与 `LATE` (14:30+ 尾盘偷袭)！
    - 记录可买打板窗口 (AUCTION / RUSH / RESEAL / NORMAL<14:30) 与当天风控总阀 (GREEN / YELLOW / RED) 作对照。
    """
    lp = await get_limitup_pool(date_str=None, http_client=http_client)
    if not isinstance(lp, dict) or not lp.get("ok"):
        return {"added": 0, "excludedLocked": 0, "excludedLate": 0}

    sig_date = _norm_iso_date(lp.get("date"))
    if not sig_date or sig_date < STRATEGY_BASELINE_DATE:
        return {"added": 0, "excludedLocked": 0, "excludedLate": 0}

    sentiment = lp.get("sentiment") or {}
    valve = str(sentiment.get("riskValve") or "GREEN").upper()
    sp_by_code = {str(x.get("code", "")).zfill(6): x for x in (lp.get("strongPool") or [])}

    added = 0
    added_broken = 0
    excluded_locked = 0
    excluded_late = 0

    for item in lp.get("items") or []:
        code6 = _to_six(item.get("code"))
        if not code6.startswith(("00", "60")):
            continue
        bw = str(item.get("buyWindow") or "").upper()
        if bw == "LOCKED":
            excluded_locked += 1
            continue
        if bw == "LATE":
            excluded_late += 1
            continue

        px = round(_sf(item.get("price")), 2)
        if px <= 0:
            continue
        sp = sp_by_code.get(code6) or {}
        rec = {
            "id": f"board:{sig_date}:{code6}",
            "strategy": "board",
            "subType": bw or "NORMAL",
            "signalDate": sig_date,
            "code": code6,
            "tcode": _to_tcode(code6),
            "name": str(item.get("name") or code6),
            "hybk": str(item.get("hybk") or "其他板块"),
            "lbc": int(item.get("lbc") or 1),
            "statTag": str(item.get("statTag") or ""),
            "fbt": str(item.get("fbt") or "—"),
            "sealRatio": round(_sf(item.get("sealRatio")), 2),
            "zbc": int(item.get("zbc") or 0),
            "buyWindow": bw,
            "buyTag": str(item.get("buyTag") or ""),
            "score": _sf(item.get("score")),
            "identityScore": sp.get("identityScore"),
            "relayScore": sp.get("relayScore"),
            "isMysticResonant": bool(sp.get("isMysticResonant")),
            "mysticCluster": str(sp.get("mysticCluster") or ""),
            "verdict": str(item.get("verdict") or ""),
            "env": valve,
            "refPrice": px,
            "buy": px,
        }
        if _upsert_signal(signals, rec, update_if_same_day=(sig_date == today_iso)):
            added += 1

    # 同步纳入盘中炸板池 (zbPool) 消除打板池幸存者偏差（真实记录打板失败样本）
    for zb in lp.get("zbPool") or []:
        code6 = _to_six(zb.get("code"))
        if not code6.startswith(("00", "60")):
            continue
        zb_key = f"board:{sig_date}:{code6}"
        if zb_key in signals:
            continue
        px = round(_sf(zb.get("price") or zb.get("ztPrice")), 2)
        if px <= 0:
            continue
        sp = sp_by_code.get(code6) or {}
        rec = {
            "id": zb_key,
            "strategy": "board",
            "subType": "BROKEN_BOARD",
            "signalDate": sig_date,
            "code": code6,
            "tcode": _to_tcode(code6),
            "name": str(zb.get("name") or code6),
            "hybk": str(zb.get("hybk") or "其他板块"),
            "lbc": int(zb.get("lbc") or 1),
            "statTag": str(zb.get("statTag") or "炸板"),
            "fbt": str(zb.get("fbt") or "—"),
            "sealRatio": 0.0,
            "zbc": max(1, int(zb.get("zbc") or 1)),
            "buyWindow": "BROKEN",
            "buyTag": "💥 盘中炸板（失败对照）",
            "isBrokenBoard": True,
            "score": _sf(zb.get("score")),
            "identityScore": sp.get("identityScore"),
            "relayScore": sp.get("relayScore"),
            "isMysticResonant": bool(sp.get("isMysticResonant")),
            "mysticCluster": str(sp.get("mysticCluster") or ""),
            "verdict": "炸板失败",
            "env": valve,
            "refPrice": px,
            "buy": px,
        }
        if _upsert_signal(signals, rec, update_if_same_day=(sig_date == today_iso)):
            added += 1
            added_broken += 1

    return {"added": added, "addedBroken": added_broken, "excludedLocked": excluded_locked, "excludedLate": excluded_late, "signalDate": sig_date}


async def _ingest_ignition_signals(signals: Dict[str, dict], today_iso: str, http_client: Optional[httpx.AsyncClient] = None) -> dict:
    """从起爆点挖掘双方向结果建档「横盘起爆潜伏(ignition)」与「深跌抗跌抄底(bottom)」。"""
    ig = load_saved_ignition()
    is_open_trade_day = is_trade_day(today_iso)
    if not ig or (is_open_trade_day and _norm_iso_date(ig.get("date")) < today_iso):
        try:
            ig = await get_ignition_pool(http_client=http_client)
        except Exception:
            pass
    if not isinstance(ig, dict) or not ig.get("ok"):
        return {"ignitionAdded": 0, "bottomAdded": 0}

    sig_date = _norm_iso_date(ig.get("date"))
    if not sig_date or sig_date < STRATEGY_BASELINE_DATE:
        return {"ignitionAdded": 0, "bottomAdded": 0}

    b_stats = ((ig.get("breakout") or {}).get("stats") or {})
    mkt_reg = b_stats.get("marketRegime") or {}
    ig_reg_mode = str(mkt_reg.get("mode") or "BULL_NORMAL")
    ig_env = "BAD" if ig_reg_mode == "BEAR_STRICT" else ("WARN" if ig_reg_mode == "RANGE_SELECTIVE" else "OK")

    ig_added = 0
    for item in ((ig.get("breakout") or {}).get("items") or [])[:25]:
        if item.get("stage") not in ("SHAKEOUT_READY", "CONVERGED_WAIT"):
            continue
        code6 = _to_six(item.get("code"))
        px = round(_sf(item.get("price")), 2)
        if not code6.isdigit() or px <= 0:
            continue
        rec = {
            "id": f"ignition:{sig_date}:{code6}",
            "strategy": "ignition",
            "subType": str(item.get("stage") or "CONVERGED_WAIT"),
            "signalDate": sig_date,
            "code": code6,
            "tcode": _to_tcode(code6),
            "name": str(item.get("name") or code6).replace(" ", ""),
            "hybk": str(item.get("hybk") or "其他"),
            "score": _sf(item.get("ignitionScore")),
            "verdict": str(item.get("stageLabel") or "起爆潜伏"),
            "ztDate": str(item.get("ztDate") or ""),
            "volShrinkPct": round(_sf(item.get("volShrinkPct")), 1),
            "monthVolRatio": round(_sf(item.get("monthVolRatio")), 2),
            "dragonStars": round(_sf(item.get("dragonStars")), 1) if item.get("dragonStars") is not None else None,
            "dragonLabel": str(item.get("dragonLabel") or ""),
            "isMainTheme": bool(item.get("isMainTheme")),
            "mainThemeName": str(item.get("mainThemeName") or ""),
            "rs5d": round(_sf(item.get("rs5d")), 2) if item.get("rs5d") is not None else None,
            "isResilient": bool(item.get("isResilient")),
            "rightSideConfirm": bool(item.get("rightSideConfirm")),
            "entryMode": str(item.get("entryMode") or ""),
            "regimeMode": ig_reg_mode,
            "env": ig_env,
            "refPrice": px,
            "buy": px,
        }
        if _upsert_signal(signals, rec, update_if_same_day=(sig_date == today_iso)):
            ig_added += 1

    bot_added = 0
    for item in ((ig.get("dipLeaders") or {}).get("items") or [])[:18]:
        if item.get("dipSignal") != "ANTI_DROP_BOTTOM":
            continue
        code6 = _to_six(item.get("code"))
        px = round(_sf(item.get("price")), 2)
        if not code6.isdigit() or px <= 0:
            continue
        rec = {
            "id": f"bottom:{sig_date}:{code6}",
            "strategy": "bottom",
            "subType": str(item.get("dipSignal") or "ANTI_DROP_BOTTOM"),
            "signalDate": sig_date,
            "code": code6,
            "tcode": _to_tcode(code6),
            "name": str(item.get("name") or code6).replace(" ", ""),
            "hybk": str(item.get("primaryBoardName") or "深跌板块"),
            "score": _sf(item.get("dipScore")),
            "verdict": str(item.get("dipLabel") or "抗跌抄底"),
            "stockDrawdownPct": round(_sf(item.get("stockDrawdownPct")), 1),
            "worstBoardDd": round(_sf(item.get("worstBoardDd")), 1),
            "isResilient": True,
            "regimeMode": ig_reg_mode,
            "env": ig_env,
            "refPrice": px,
            "buy": px,
        }
        if _upsert_signal(signals, rec, update_if_same_day=(sig_date == today_iso)):
            bot_added += 1

    return {"ignitionAdded": ig_added, "bottomAdded": bot_added}


async def snapshot_strategies(http_client: Optional[httpx.AsyncClient] = None) -> dict:
    """触发一次全策略建档快照并原子落盘至 data/strategy_ledger.json。"""
    today_iso = cn_today_iso()
    async with _LEDGER_LOCK:
        state = _load_ledger_sync()
        signals: Dict[str, dict] = state.get("signals", {})
        # 清理任何早于基准日的旧杂项（保证严格自 2026-11-10 起建档）
        for sid in list(signals.keys()):
            if str(signals[sid].get("signalDate") or "") < STRATEGY_BASELINE_DATE:
                signals.pop(sid, None)

        eng_added = await _ingest_node_engine_outputs(signals, today_iso)
        board_info = await _ingest_board_signals(signals, today_iso, http_client=http_client)
        ig_info = await _ingest_ignition_signals(signals, today_iso, http_client=http_client)

        state["baselineDate"] = STRATEGY_BASELINE_DATE
        state["updatedAt"] = cn_now_str()
        state["lastBoardExclude"] = {
            "date": board_info.get("signalDate", today_iso),
            "excludedLocked": board_info["excludedLocked"],
            "excludedLate": board_info["excludedLate"],
        }
        state["signals"] = signals
        _save_ledger_sync(state)
        _PERF_CACHE.clear()
        return {
            "ok": True,
            "totalSignals": len(signals),
            "engineAdded": eng_added,
            "boardAdded": board_info["added"],
            "ignitionAdded": ig_info["ignitionAdded"],
            "bottomAdded": ig_info["bottomAdded"],
            "excludedLocked": board_info["excludedLocked"],
            "excludedLate": board_info["excludedLate"],
            "updatedAt": state["updatedAt"],
        }


async def _fetch_daily_bars(client: httpx.AsyncClient, code6: str, sem: asyncio.Semaphore) -> List[dict]:
    cached = await _KLINE_MEM_CACHE.get(code6)
    if cached:
        return cached

    tcode = _to_tcode(code6)
    em_secid = _to_em_secid(code6)
    bars: List[dict] = []
    async with sem:
        try:
            raw_bars = await fetch_em_klines(
                client,
                em_secid,
                klt=101,
                lmt=120,
                tcode_fallback=tcode,
            )
            for row in raw_bars or []:
                if isinstance(row, dict):
                    bars.append({
                        "date": str(row.get("date") or "")[:10],
                        "open": float(row.get("open") or 0),
                        "close": float(row.get("close") or 0),
                        "high": float(row.get("high") or 0),
                        "low": float(row.get("low") or 0),
                        "vol": float(row.get("vol") or 0),
                    })
                elif isinstance(row, (list, tuple)) and len(row) >= 6:
                    bars.append({
                        "date": str(row[0])[:10],
                        "open": float(row[1]),
                        "close": float(row[2]),
                        "high": float(row[3]),
                        "low": float(row[4]),
                        "vol": float(row[5]),
                    })
        except Exception:
            bars = []

    if bars:
        await _KLINE_MEM_CACHE.set(code6, bars, ttl=KLINE_CACHE_TTL)
    return bars


def _pct(px_end: float, px_start: float, fee: float = ROUND_TRIP_FEE) -> Optional[float]:
    if px_start <= 0 or px_end <= 0:
        return None
    return round(((px_end / px_start - 1.0) - fee) * 100.0, 2)


def _find_anchor_idx(bars: List[dict], sig_date: str) -> Tuple[int, str]:
    """在日K序列中找到信号基准日（或此前最近交易日，针对周末基线如 11-06 -> 11-10）。"""
    for i, b in enumerate(bars):
        if b["date"] == sig_date:
            return i, "exact"
    # 若信号日在周末或尚未找到精确日，回落到 <= sig_date 的最后一根收盘K线
    idx = -1
    for i, b in enumerate(bars):
        if b["date"] <= sig_date:
            idx = i
    if idx >= 0:
        return idx, "prev_bar"
    return -1, "missing"


T_BUCKET_WEIGHT = 0.30  # A股机动做T仓位占单票底仓权重（杜绝满仓线性叠加造成2倍杠杆虚高）


def _sim_daily_t_short(sig: dict, hold_bars: List[dict], prev_close_init: float) -> dict:
    """日K保守双口径正T模拟：严格遵守 A 股 T+1（建仓当日 hold_bars[0] 不可做T，自 hold_bars[1:6] 起算，且按 30% 机动仓折算增厚）。"""
    if len(hold_bars) < 2:
        return {"tTriggeredDays": 0, "tWinDays": 0, "tAlphaPct": 0.0, "tBucketWeight": T_BUCKET_WEIGHT}

    buy_anchor = _sf(sig.get("buy"), prev_close_init)
    sell1 = _sf(sig.get("sell1"), buy_anchor * 1.015)
    stop_px = _sf(sig.get("stop"), buy_anchor * 0.985)
    tp_ratio = max(0.008, min(0.035, (sell1 / buy_anchor - 1.0) if buy_anchor > 0 else 0.015))
    sl_ratio = max(-0.030, min(-0.010, (stop_px / buy_anchor - 1.0) if buy_anchor > 0 else -0.015))

    cum_t = 0.0
    trig_cnt = 0
    win_cnt = 0
    pc = hold_bars[0]["close"]

    for bar in hold_bars[1:6]:
        o, h, l, c = bar["open"], bar["high"], bar["low"], bar["close"]
        if pc <= 0 or o <= 0:
            pc = c
            continue
        dip_target = pc * 0.996
        if l <= dip_target:
            trig_cnt += 1
            buy_t = min(o, dip_target)
            tp_px = buy_t * (1.0 + tp_ratio)
            sl_px = buy_t * (1.0 + sl_ratio)
            # 保守路径判定：阴线优先检查止损，阳线/探底回升才记止盈
            if c < o and l <= sl_px:
                day_ret = (sl_px / buy_t - 1.0 - ROUND_TRIP_FEE) * 100.0
            elif (c >= pc * 0.998 or (min(o, c) - l) > (h - max(o, c))) and h >= tp_px:
                day_ret = (tp_px / buy_t - 1.0 - ROUND_TRIP_FEE) * 100.0
                win_cnt += 1
            else:
                day_ret = (c / buy_t - 1.0 - ROUND_TRIP_FEE) * 100.0
                if day_ret > 0:
                    win_cnt += 1
            cum_t += day_ret * T_BUCKET_WEIGHT
        pc = c

    return {
        "tTriggeredDays": trig_cnt,
        "tWinDays": win_cnt,
        "tAlphaPct": round(cum_t, 2),
        "tBucketWeight": T_BUCKET_WEIGHT,
    }


def _sim_daily_t_steady(sig: dict, hold_bars: List[dict], prev_close_init: float) -> dict:
    """稳健底仓逐日倒T保守模拟：遵守 T+1 自 hold_bars[1:21] 起算，并按 30% 机动仓权重折算收益增厚。"""
    if len(hold_bars) < 2:
        return {"tTriggeredDays": 0, "tWinDays": 0, "tAlphaPct": 0.0, "tBucketWeight": T_BUCKET_WEIGHT}

    vol_pct = max(1.8, min(6.0, _sf(sig.get("atrPct"), _sf(sig.get("amp20"), 2.5))))
    step = max(0.011, min(0.028, (vol_pct / 100.0) * 0.48))

    cum_t = 0.0
    trig_cnt = 0
    win_cnt = 0
    pc = hold_bars[0]["close"]

    for bar in hold_bars[1:21]:
        o, h, l, c = bar["open"], bar["high"], bar["low"], bar["close"]
        if pc <= 0 or h <= 0:
            pc = c
            continue
        sell_px = pc * (1.0 + step)
        if h >= sell_px:
            trig_cnt += 1
            sell_fill = max(o, sell_px)
            # 若收盘贴近最高点（>= 卖价 99.6%），视为单边强势挤空飞T，收盘追回计略微负磨损
            if c >= sell_fill * 0.996:
                day_ret = (sell_fill / c - 1.0 - ROUND_TRIP_FEE) * 100.0
            elif l <= pc * (1.0 + step * 0.35):
                buy_back = max(l, min(c, pc * (1.0 + step * 0.35)))
                day_ret = (sell_fill / buy_back - 1.0 - ROUND_TRIP_FEE) * 100.0
                if day_ret > 0:
                    win_cnt += 1
            else:
                day_ret = (sell_fill / c - 1.0 - ROUND_TRIP_FEE) * 100.0
                if day_ret > 0:
                    win_cnt += 1
            cum_t += day_ret * T_BUCKET_WEIGHT
        pc = c

    return {
        "tTriggeredDays": trig_cnt,
        "tWinDays": win_cnt,
        "tAlphaPct": round(cum_t, 2),
        "tBucketWeight": T_BUCKET_WEIGHT,
    }


def _evaluate_signal_record(sig: dict, bars: List[dict]) -> dict:
    """对单条策略信号按日K序列逐日计算可实现买入口径、T+1..T+20 节点收益、极值回撤与做T增厚。"""
    strategy = sig["strategy"]
    sig_date = sig["signalDate"]
    anchor_idx, anchor_kind = _find_anchor_idx(bars, sig_date)

    out = {
        **sig,
        "status": "pending",  # pending (T+0等待次日) | active (已成交追踪中) | missed (短线回踩未踩到踏空)
        "entryDate": None,
        "entryPrice": None,
        "latestPrice": _sf(sig.get("refPrice")),
        "latestDate": sig_date,
        "holdDays": 0,
        "retLatest": None,
        "retAltLatest": None,  # 对短线：列B(回踩买入)最新收益
        "pullbackFilled": None,
        "pullbackEntryPrice": None,
        "horizons": {},        # {t1, t2, t3, t5, t10, t20, t1Open, t1High, t1RuleExit, promotedT1}
        "horizonsAlt": {},     # 对短线回踩口径的节点收益
        "maxGainPct": None,
        "maxDrawdownPct": None,
        "tTriggeredDays": 0,
        "tWinDays": 0,
        "tAlphaPct": 0.0,
        "totalReturnWithT": None,
    }

    if anchor_idx < 0 or not bars:
        return out

    # 对历史存量建档记录无前视偏差补算信号当日技术确认特征（仅读取 <= anchor_idx 的收盘K线）
    anchor_bar = bars[anchor_idx]
    w5 = bars[max(0, anchor_idx - 4) : anchor_idx + 1]
    w20 = bars[max(0, anchor_idx - 19) : anchor_idx + 1]
    ma5_anc = sum(b["close"] for b in w5) / max(1, len(w5))
    ma20_anc = sum(b["close"] for b in w20) / max(1, len(w20))
    anc_chg = (
        ((anchor_bar["close"] - bars[anchor_idx - 1]["close"]) / bars[anchor_idx - 1]["close"]) * 100.0
        if anchor_idx >= 1 and bars[anchor_idx - 1]["close"] > 0
        else 0.0
    )
    inferred_right = bool(
        anchor_bar["close"] >= anchor_bar["open"]
        and anchor_bar["close"] >= ma5_anc * 0.998
        and anc_chg >= 0.6
    )
    inferred_resilient = bool(anchor_bar["close"] >= ma20_anc * 0.995 and anc_chg >= 0.8)
    if out.get("rightSideConfirm") is None:
        out["rightSideConfirm"] = inferred_right
    if out.get("isResilient") is None:
        out["isResilient"] = inferred_resilient
    if out.get("isMainTheme") is None:
        out["isMainTheme"] = bool(
            str(out.get("sectorTier") or "").upper() in ("HOT", "ACTIVE", "A", "B")
            or (strategy == "board" and int(out.get("lbc") or 0) >= 2)
        )

    future_bars = bars[anchor_idx + 1 :]
    last_bar = bars[-1]
    out["latestPrice"] = round(last_bar["close"], 2)
    out["latestDate"] = last_bar["date"]
    out["holdDays"] = len(future_bars)

    if strategy == "short":
        if not future_bars:
            return out
        b1 = future_bars[0]
        entry_open = round(b1["open"], 2)
        out["entryDate"] = b1["date"]
        out["entryPrice"] = entry_open
        out["status"] = "active"
        out["retLatest"] = _pct(last_bar["close"], entry_open)

        # 并列口径B：T+1 低点是否回踩进入建议 buyHi
        buy_hi = _sf(sig.get("buyHi"), _sf(sig.get("buy"), entry_open) * 1.005)
        if b1["low"] <= buy_hi and buy_hi > 0:
            pb_entry = round(min(b1["open"], buy_hi), 2)
            out["pullbackFilled"] = True
            out["pullbackEntryPrice"] = pb_entry
            out["retAltLatest"] = _pct(last_bar["close"], pb_entry)
        else:
            out["pullbackFilled"] = False
            out["pullbackEntryPrice"] = None
            out["retAltLatest"] = None

        horizons: Dict[str, Any] = {}
        horizons_alt: Dict[str, Any] = {}
        for h in (1, 2, 3, 5, 10, 20):
            if len(future_bars) >= h:
                hb = future_bars[h - 1]
                horizons[f"t{h}"] = _pct(hb["close"], entry_open)
                if out["pullbackFilled"] and out["pullbackEntryPrice"]:
                    horizons_alt[f"t{h}"] = _pct(hb["close"], out["pullbackEntryPrice"])
        horizons["t1High"] = _pct(b1["high"], entry_open)
        if out["pullbackFilled"] and out["pullbackEntryPrice"]:
            horizons_alt["t1High"] = _pct(b1["high"], out["pullbackEntryPrice"])
        out["horizons"] = horizons
        out["horizonsAlt"] = horizons_alt

        hi_max = max(b["high"] for b in future_bars)
        lo_min = min(b["low"] for b in future_bars)
        out["maxGainPct"] = _pct(hi_max, entry_open)
        out["maxDrawdownPct"] = _pct(lo_min, entry_open)

        t_res = _sim_daily_t_short(sig, future_bars, bars[anchor_idx]["close"])
        out.update(t_res)
        if out["retLatest"] is not None:
            out["totalReturnWithT"] = round(out["retLatest"] + out["tAlphaPct"], 2)
        return out

    if strategy == "steady":
        # 稳健长线：若已有 T+1 则用 T+1 开盘，T+0 展示当前收盘基准待次日开盘
        if not future_bars:
            return out
        b1 = future_bars[0]
        entry_px = round(b1["open"], 2)
        out["entryDate"] = b1["date"]
        out["entryPrice"] = entry_px
        out["status"] = "active"
        out["retLatest"] = _pct(last_bar["close"], entry_px)

        horizons = {}
        for h in (1, 3, 5, 10, 20):
            if len(future_bars) >= h:
                horizons[f"t{h}"] = _pct(future_bars[h - 1]["close"], entry_px)
        out["horizons"] = horizons
        hi_max = max(b["high"] for b in future_bars)
        lo_min = min(b["low"] for b in future_bars)
        out["maxGainPct"] = _pct(hi_max, entry_px)
        out["maxDrawdownPct"] = _pct(lo_min, entry_px)

        t_res = _sim_daily_t_steady(sig, future_bars, bars[anchor_idx]["close"])
        out.update(t_res)
        if out["retLatest"] is not None:
            out["totalReturnWithT"] = round(out["retLatest"] + out["tAlphaPct"], 2)
        return out

    if strategy == "tail":
        # 尾盘黑马：当日 14:30 扫出并在尾盘接入，买入锚 = 扫描价（或同日收盘确认）
        entry_px = round(_sf(sig.get("refPrice"), bars[anchor_idx]["close"]), 2)
        out["entryDate"] = bars[anchor_idx]["date"]
        out["entryPrice"] = entry_px
        out["status"] = "active" if future_bars else "pending"
        out["retLatest"] = _pct(last_bar["close"], entry_px) if future_bars else None
        horizons = {
            "t0Close": _pct(bars[anchor_idx]["close"], entry_px),
        }
        if future_bars:
            b1 = future_bars[0]
            horizons["t1Open"] = _pct(b1["open"], entry_px)
            horizons["t1High"] = _pct(b1["high"], entry_px)
            horizons["t1"] = _pct(b1["close"], entry_px)
            # 次日按规则 (+2.5%止盈 / -1.5%止损 / 否则收盘平) 出场净收益
            tp_px = entry_px * 1.025
            sl_px = entry_px * 0.985
            if b1["open"] >= tp_px:
                rule_px = b1["open"]
            elif b1["open"] <= sl_px:
                rule_px = b1["open"]
            elif b1["close"] < b1["open"] and b1["low"] <= sl_px:
                rule_px = sl_px
            elif b1["high"] >= tp_px:
                rule_px = tp_px
            else:
                rule_px = b1["close"]
            horizons["t1RuleExit"] = _pct(rule_px, entry_px)
            horizons["hitTp1"] = bool(b1["high"] >= tp_px)
            horizons["hitSl"] = bool(b1["open"] <= sl_px or (b1["close"] < b1["open"] and b1["low"] <= sl_px))
        if len(future_bars) >= 2:
            horizons["t2"] = _pct(future_bars[1]["close"], entry_px)
        if len(future_bars) >= 3:
            horizons["t3"] = _pct(future_bars[2]["close"], entry_px)
        out["horizons"] = horizons
        if future_bars:
            out["maxGainPct"] = _pct(max(b["high"] for b in future_bars), entry_px)
            out["maxDrawdownPct"] = _pct(min(b["low"] for b in future_bars), entry_px)
        return out

    if strategy == "board":
        # 连板打板（已剔除 LOCKED 与 LATE）：当日(T+0)涨停价打板接入
        entry_px = round(_sf(sig.get("refPrice"), bars[anchor_idx]["close"]), 2)
        out["entryDate"] = bars[anchor_idx]["date"]
        out["entryPrice"] = entry_px
        out["status"] = "active" if future_bars else "pending"
        out["retLatest"] = _pct(last_bar["close"], entry_px) if future_bars else None
        horizons = {}
        if future_bars:
            b1 = future_bars[0]
            horizons["t1Open"] = _pct(b1["open"], entry_px)
            horizons["t1High"] = _pct(b1["high"], entry_px)
            horizons["t1"] = _pct(b1["close"], entry_px)
            horizons["promotedT1"] = bool(b1["close"] >= entry_px * 1.095)
        if len(future_bars) >= 2:
            horizons["t2"] = _pct(future_bars[1]["close"], entry_px)
        if len(future_bars) >= 3:
            horizons["t3"] = _pct(future_bars[2]["close"], entry_px)
        if len(future_bars) >= 5:
            horizons["t5"] = _pct(future_bars[4]["close"], entry_px)
        out["horizons"] = horizons
        if future_bars:
            out["maxGainPct"] = _pct(max(b["high"] for b in future_bars), entry_px)
            out["maxDrawdownPct"] = _pct(min(b["low"] for b in future_bars), entry_px)
        return out

    if strategy in ("ignition", "bottom"):
        # 起爆潜伏 / 深跌抗跌抄底：收盘/信号后 T+1 开盘介入追踪波段 T+1~T+20
        if not future_bars:
            return out
        b1 = future_bars[0]
        entry_px = round(b1["open"], 2)
        out["entryDate"] = b1["date"]
        out["entryPrice"] = entry_px
        out["status"] = "active"
        out["retLatest"] = _pct(last_bar["close"], entry_px)
        horizons = {}
        for h in (1, 3, 5, 10, 20):
            if len(future_bars) >= h:
                horizons[f"t{h}"] = _pct(future_bars[h - 1]["close"], entry_px)
        out["horizons"] = horizons
        out["maxGainPct"] = _pct(max(b["high"] for b in future_bars), entry_px)
        out["maxDrawdownPct"] = _pct(min(b["low"] for b in future_bars), entry_px)
        return out

    return out


def _agg_numeric(vals: List[float], big_loss_thresh: float = -6.0) -> dict:
    if not vals:
        return {
            "count": 0,
            "winRate": None,
            "mean": None,
            "median": None,
            "profitFactor": None,
            "bigLossRate": None,
        }
    wins = [v for v in vals if v > 0]
    losses = [v for v in vals if v <= 0]
    pos_sum = sum(wins)
    neg_sum = abs(sum(losses))
    pf = round(pos_sum / neg_sum, 2) if neg_sum > 0 else (99.0 if pos_sum > 0 else 0.0)
    big_losses = sum(1 for v in vals if v <= big_loss_thresh)
    return {
        "count": len(vals),
        "winRate": round((len(wins) / len(vals)) * 100.0, 1),
        "mean": round(sum(vals) / len(vals), 2),
        "median": round(statistics.median(vals), 2),
        "profitFactor": pf,
        "bigLossRate": round((big_losses / len(vals)) * 100.0, 1),
    }


def _build_strategy_summaries(evaluated: List[dict], last_exclude: dict) -> dict:
    by_strat: Dict[str, List[dict]] = {"steady": [], "short": [], "tail": [], "board": [], "ignition": [], "bottom": []}
    for r in evaluated:
        if r["strategy"] in by_strat:
            by_strat[r["strategy"]].append(r)

    # 1. 稳健长线总结
    steady_all = by_strat["steady"]
    steady_active = [r for r in steady_all if r["retLatest"] is not None]
    steady_summary = {
        "totalSignals": len(steady_all),
        "activeCount": len(steady_active),
        "pendingCount": len(steady_all) - len(steady_active),
        "holdStats": _agg_numeric([r["retLatest"] for r in steady_active], -5.0),
        "withTStats": _agg_numeric([r["totalReturnWithT"] for r in steady_active if r["totalReturnWithT"] is not None], -5.0),
        "avgTAlpha": round(sum(r["tAlphaPct"] for r in steady_active) / len(steady_active), 2) if steady_active else None,
        "byHorizon": {
            k: _agg_numeric([r["horizons"][k] for r in steady_active if r["horizons"].get(k) is not None])
            for k in ("t1", "t3", "t5", "t10", "t20")
        },
    }

    # 2. 短线做T总结（两列并列：次日开盘基准 vs 回踩区间成交 + 环境闸门对照）
    short_all = by_strat["short"]
    short_exec = [r for r in short_all if r["env"] != "BAD" and r["verdict"] in ("可做", "小做")]
    short_bad_ctrl = [r for r in short_all if r["env"] == "BAD"]
    short_open_active = [r for r in short_exec if r["retLatest"] is not None]
    short_pb_pool = [r for r in short_exec if r["status"] == "active"]
    short_pb_filled = [r for r in short_pb_pool if r["pullbackFilled"] is True and r["retAltLatest"] is not None]
    short_bad_active = [r for r in short_bad_ctrl if r["retLatest"] is not None]

    t_trig_list = [r for r in short_open_active if r["tTriggeredDays"] > 0]
    short_summary = {
        "totalSignals": len(short_all),
        "execSignals": len(short_exec),
        "badBlockedSignals": len(short_bad_ctrl),
        "openCol": {
            "label": "次日开盘买入(全成交)",
            "stats": _agg_numeric([r["retLatest"] for r in short_open_active]),
            "withTStats": _agg_numeric([r["totalReturnWithT"] for r in short_open_active if r["totalReturnWithT"] is not None]),
            "byHorizon": {
                k: _agg_numeric([r["horizons"][k] for r in short_open_active if r["horizons"].get(k) is not None])
                for k in ("t1High", "t1", "t3", "t5")
            },
        },
        "pullbackCol": {
            "label": "回踩建议区间(buyHi)买入",
            "fillRate": round((len(short_pb_filled) / len(short_pb_pool)) * 100.0, 1) if short_pb_pool else None,
            "filledCount": len(short_pb_filled),
            "missedCount": len(short_pb_pool) - len(short_pb_filled),
            "stats": _agg_numeric([r["retAltLatest"] for r in short_pb_filled]),
            "byHorizon": {
                k: _agg_numeric([r["horizonsAlt"][k] for r in short_pb_filled if r["horizonsAlt"].get(k) is not None])
                for k in ("t1High", "t1", "t3", "t5")
            },
        },
        "tAlpha": {
            "triggeredCount": len(t_trig_list),
            "avgTAlpha": round(sum(r["tAlphaPct"] for r in short_open_active) / len(short_open_active), 2) if short_open_active else None,
            "tDayWinRate": round(
                (sum(r["tWinDays"] for r in short_open_active) / max(1, sum(r["tTriggeredDays"] for r in short_open_active))) * 100.0, 1
            ) if sum(r["tTriggeredDays"] for r in short_open_active) > 0 else None,
        },
        "badControlStats": _agg_numeric([r["retLatest"] for r in short_bad_active]),
    }

    # 3. 尾盘黑马总结
    tail_all = by_strat["tail"]
    tail_active = [r for r in tail_all if r["status"] == "active"]
    tail_rule_vals = [r["horizons"]["t1RuleExit"] for r in tail_active if r["horizons"].get("t1RuleExit") is not None]
    tail_tp_hits = sum(1 for r in tail_active if r["horizons"].get("hitTp1"))
    tail_summary = {
        "totalSignals": len(tail_all),
        "activeCount": len(tail_active),
        "pendingCount": len(tail_all) - len(tail_active),
        "t0DriftStats": _agg_numeric([r["horizons"]["t0Close"] for r in tail_all if r["horizons"].get("t0Close") is not None], -3.0),
        "t1OpenStats": _agg_numeric([r["horizons"]["t1Open"] for r in tail_active if r["horizons"].get("t1Open") is not None], -3.0),
        "t1HighStats": _agg_numeric([r["horizons"]["t1High"] for r in tail_active if r["horizons"].get("t1High") is not None], -3.0),
        "t1RuleStats": _agg_numeric(tail_rule_vals, -3.0),
        "tpHitRate": round((tail_tp_hits / len(tail_active)) * 100.0, 1) if tail_active else None,
        "byHorizon": {
            k: _agg_numeric([r["horizons"][k] for r in tail_active if r["horizons"].get(k) is not None], -5.0)
            for k in ("t1", "t2", "t3")
        },
    }

    # 4. 连板打板总结（已剔除 LOCKED 与 LATE，带总阀红/黄/绿灯对照）
    board_all = by_strat["board"]
    board_active = [r for r in board_all if r["status"] == "active"]
    board_ok = [r for r in board_active if r["env"] != "RED"]
    board_red = [r for r in board_active if r["env"] == "RED"]
    board_promo = [r for r in board_active if r["horizons"].get("promotedT1") is not None]
    promo_cnt = sum(1 for r in board_promo if r["horizons"].get("promotedT1"))
    board_summary = {
        "totalSignals": len(board_all),
        "activeCount": len(board_active),
        "pendingCount": len(board_all) - len(board_active),
        "lastExclude": last_exclude,
        "t1OpenStats": _agg_numeric([r["horizons"]["t1Open"] for r in board_active if r["horizons"].get("t1Open") is not None], -6.0),
        "t1CloseStats": _agg_numeric([r["horizons"]["t1"] for r in board_active if r["horizons"].get("t1") is not None], -6.0),
        "latestStats": _agg_numeric([r["retLatest"] for r in board_active if r["retLatest"] is not None], -6.0),
        "promoRateT1": round((promo_cnt / len(board_promo)) * 100.0, 1) if board_promo else None,
        "greenYellowStats": _agg_numeric([r["horizons"]["t1"] for r in board_ok if r["horizons"].get("t1") is not None], -6.0),
        "redControlStats": _agg_numeric([r["horizons"]["t1"] for r in board_red if r["horizons"].get("t1") is not None], -6.0),
        "byWindow": {
            bw: _agg_numeric([r["horizons"]["t1"] for r in board_active if r.get("buyWindow") == bw and r["horizons"].get("t1") is not None], -6.0)
            for bw in ("AUCTION", "RUSH", "RESEAL", "NORMAL")
        },
        "byHorizon": {
            k: _agg_numeric([r["horizons"][k] for r in board_active if r["horizons"].get(k) is not None], -6.0)
            for k in ("t1", "t2", "t3", "t5")
        },
    }

    # 5. 横盘起爆潜伏总结（支持震仓启动 vs 均线粘合胜率对照）
    ig_all = by_strat["ignition"]
    ig_active = [r for r in ig_all if r["status"] == "active"]
    ig_shakeout = [r for r in ig_active if r.get("subType") == "SHAKEOUT_READY"]
    ig_converged = [r for r in ig_active if r.get("subType") == "CONVERGED_WAIT"]
    ignition_summary = {
        "totalSignals": len(ig_all),
        "activeCount": len(ig_active),
        "pendingCount": len(ig_all) - len(ig_active),
        "latestStats": _agg_numeric([r["retLatest"] for r in ig_active if r["retLatest"] is not None], -6.0),
        "shakeoutStats": _agg_numeric([r["retLatest"] for r in ig_shakeout if r["retLatest"] is not None], -6.0),
        "convergedStats": _agg_numeric([r["retLatest"] for r in ig_converged if r["retLatest"] is not None], -6.0),
        "byHorizon": {
            k: _agg_numeric([r["horizons"][k] for r in ig_active if r["horizons"].get(k) is not None], -6.0)
            for k in ("t1", "t3", "t5", "t10", "t20")
        },
    }

    # 6. 深跌龙头抗跌抄底总结
    bot_all = by_strat["bottom"]
    bot_active = [r for r in bot_all if r["status"] == "active"]
    bottom_summary = {
        "totalSignals": len(bot_all),
        "activeCount": len(bot_active),
        "pendingCount": len(bot_all) - len(bot_active),
        "latestStats": _agg_numeric([r["retLatest"] for r in bot_active if r["retLatest"] is not None], -6.0),
        "byHorizon": {
            k: _agg_numeric([r["horizons"][k] for r in bot_active if r["horizons"].get(k) is not None], -6.0)
            for k in ("t1", "t3", "t5", "t10", "t20")
        },
    }

    for summary_obj, primary_stats in (
        (steady_summary, steady_summary["withTStats"] if (steady_summary["withTStats"] or {}).get("count", 0) > 0 else steady_summary["holdStats"]),
        (short_summary, short_summary["openCol"]["stats"]),
        (tail_summary, tail_summary["t1RuleStats"]),
        (board_summary, board_summary["t1CloseStats"]),
        (ignition_summary, ignition_summary["latestStats"]),
        (bottom_summary, bottom_summary["latestStats"]),
    ):
        exp_meta = _classify_strategy_expectancy(primary_stats)
        summary_obj["expectancyStatus"] = exp_meta["status"]
        summary_obj["expectancyLabel"] = exp_meta["label"]

    return {
        "steady": steady_summary,
        "short": short_summary,
        "tail": tail_summary,
        "board": board_summary,
        "ignition": ignition_summary,
        "bottom": bottom_summary,
    }


def _classify_strategy_expectancy(stats_obj: Optional[dict], min_samples: int = 20) -> dict:
    """按样本量与扣费后净均值判定策略实盘期望状态（N>=20 且净期望<0 自动挂负期望冻结警示）。"""
    cnt = int((stats_obj or {}).get("count") or 0)
    mean = (stats_obj or {}).get("mean")
    if cnt < min_samples or mean is None:
        return {
            "status": "EXPERIMENTAL_SMALL_N",
            "label": f"实验期小样本 (N={cnt}/{min_samples})",
        }
    mean_val = float(mean)
    if mean_val < 0.0:
        return {
            "status": "NEGATIVE_EXPECTANCY_FREEZE",
            "label": f"⛔ 负期望冻结警示 (N={cnt}, 均值 {mean_val:+.2f}%)",
        }
    if mean_val >= 0.3:
        return {
            "status": "VERIFIED_EDGE",
            "label": f"✅ 正期望有效 (N={cnt}, 均值 {mean_val:+.2f}%)",
        }
    return {
        "status": "NEUTRAL_EDGE",
        "label": f"⚖️ 微弱边际/中性 (N={cnt}, 均值 {mean_val:+.2f}%)",
    }


def _betacf(a: float, b: float, x: float) -> float:
    """Modified Lentz's continued fraction for regularized incomplete beta I_x(a, b)."""
    max_iter = 200
    eps = 3.0e-12
    fpmin = 1.0e-300
    qab = a + b
    qap = a + 1.0
    qam = a - 1.0
    c = 1.0
    d = 1.0 - qab * x / qap
    if abs(d) < fpmin:
        d = fpmin
    d = 1.0 / d
    h = d
    for m in range(1, max_iter + 1):
        m2 = 2 * m
        aa = m * (b - m) * x / ((qam + m2) * (a + m2))
        d = 1.0 + aa * d
        if abs(d) < fpmin:
            d = fpmin
        c = 1.0 + aa / c
        if abs(c) < fpmin:
            c = fpmin
        d = 1.0 / d
        h *= d * c
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))
        d = 1.0 + aa * d
        if abs(d) < fpmin:
            d = fpmin
        c = 1.0 + aa / c
        if abs(c) < fpmin:
            c = fpmin
        d = 1.0 / d
        delta = d * c
        h *= delta
        if abs(delta - 1.0) < eps:
            break
    return h


def _regularized_betainc(a: float, b: float, x: float) -> float:
    if x <= 0.0:
        return 0.0
    if x >= 1.0:
        return 1.0
    ln_bt = (
        math.lgamma(a + b)
        - math.lgamma(a)
        - math.lgamma(b)
        + a * math.log(x)
        + b * math.log(1.0 - x)
    )
    bt = math.exp(ln_bt)
    if x < (a + 1.0) / (a + b + 2.0):
        return min(1.0, max(0.0, bt * _betacf(a, b, x) / a))
    return min(1.0, max(0.0, 1.0 - bt * _betacf(b, a, 1.0 - x) / b))


def _student_t_two_sided_p(t_stat: float, df: float) -> float:
    if df <= 0.0 or not math.isfinite(t_stat):
        return 1.0
    x = df / (df + t_stat * t_stat)
    return min(1.0, max(0.0, _regularized_betainc(df / 2.0, 0.5, x)))


def _student_t_crit_95(df: float) -> float:
    """求双侧 alpha=0.05 临界值 t_{0.975, df}（精确二分反解，零外部依赖）。"""
    if df <= 0.0:
        return 1.96
    lo, hi = 0.0, 2.0
    while _student_t_two_sided_p(hi, df) > 0.05 and hi < 1000.0:
        hi *= 2.0
    for _ in range(48):
        mid = (lo + hi) * 0.5
        if _student_t_two_sided_p(mid, df) > 0.05:
            lo = mid
        else:
            hi = mid
    return (lo + hi) * 0.5


def _welch_t_test_and_ci(pos_vals: List[float], neg_vals: List[float]) -> Optional[dict]:
    """纯 Python Welch 双样本 t 检验与 95% 置信区间（无需 scipy）。"""
    n1, n2 = len(pos_vals), len(neg_vals)
    if n1 < 2 or n2 < 2:
        return None
    m1 = sum(pos_vals) / n1
    m2 = sum(neg_vals) / n2
    diff = m1 - m2
    v1 = sum((x - m1) ** 2 for x in pos_vals) / (n1 - 1)
    v2 = sum((x - m2) ** 2 for x in neg_vals) / (n2 - 1)
    se2 = (v1 / n1) + (v2 / n2)
    if se2 <= 1e-18:
        if abs(diff) <= 1e-12:
            return {
                "meanDiff": 0.0,
                "se": 0.0,
                "tStat": 0.0,
                "df": float(n1 + n2 - 2),
                "pValue": 1.0,
                "ci95": [0.0, 0.0],
                "significant": False,
            }
        return {
            "meanDiff": round(diff, 2),
            "se": 0.0,
            "tStat": 999.0 if diff > 0 else -999.0,
            "df": float(n1 + n2 - 2),
            "pValue": 0.0,
            "ci95": [round(diff, 2), round(diff, 2)],
            "significant": True,
        }
    se = math.sqrt(se2)
    t_stat = diff / se
    denom = ((v1 / n1) ** 2) / (n1 - 1) + ((v2 / n2) ** 2) / (n2 - 1)
    df = (se2 * se2) / denom if denom > 0 else float(n1 + n2 - 2)
    df = max(1.0, df)
    p_val = _student_t_two_sided_p(t_stat, df)
    t_crit = _student_t_crit_95(df)
    ci_lo = diff - t_crit * se
    ci_hi = diff + t_crit * se
    return {
        "meanDiff": round(diff, 2),
        "se": round(se, 3),
        "tStat": round(t_stat, 3),
        "df": round(df, 1),
        "pValue": round(p_val, 4),
        "ci95": [round(ci_lo, 2), round(ci_hi, 2)],
        "significant": bool(p_val < 0.05),
    }


def _build_factor_group_stats(rows: List[dict]) -> dict:
    latest_vals = [float(r["retLatest"]) for r in rows if r.get("retLatest") is not None]
    t1_vals = [float(r["horizons"]["t1"]) for r in rows if (r.get("horizons") or {}).get("t1") is not None]
    t3_vals = [float(r["horizons"]["t3"]) for r in rows if (r.get("horizons") or {}).get("t3") is not None]
    t5_vals = [float(r["horizons"]["t5"]) for r in rows if (r.get("horizons") or {}).get("t5") is not None]
    return {
        "totalSignals": len(rows),
        "latest": _agg_numeric(latest_vals, -6.0),
        "t1": _agg_numeric(t1_vals, -5.0),
        "t3": _agg_numeric(t3_vals, -6.0),
        "t5": _agg_numeric(t5_vals, -6.0),
    }


def _build_factor_attribution(evaluated: List[dict], min_group_samples: int = 20) -> dict:
    """
    五步交易系统核心因子分层胜率与收益率证伪台：
    对短线做T / 尾盘黑马 / 连板打板 / 横盘起爆 / 深跌抄底五条进攻赛道，
    横向对比「顺天时 vs 逆天时」「主线共振 vs 非主线」「四星+游龙 vs 普通标的」「右侧/抗跌确认 vs 常规潜伏」。
    """
    tactical = [
        r for r in evaluated
        if r.get("strategy") in ("short", "tail", "board", "ignition", "bottom")
    ]
    active_tactical = [r for r in tactical if r.get("status") == "active" and r.get("retLatest") is not None]

    def make_pair(
        fid: str,
        step_badge: str,
        title: str,
        question: str,
        pool_rows: List[dict],
        pred,
        pos_label: str,
        neg_label: str,
    ) -> dict:
        pos_rows = [r for r in pool_rows if pred(r)]
        neg_rows = [r for r in pool_rows if not pred(r)]
        pos_st = _build_factor_group_stats(pos_rows)
        neg_st = _build_factor_group_stats(neg_rows)
        p_lat = pos_st["latest"]
        n_lat = neg_st["latest"]
        wr_spread = (
            round(float(p_lat["winRate"]) - float(n_lat["winRate"]), 1)
            if p_lat["winRate"] is not None and n_lat["winRate"] is not None
            else None
        )
        mean_spread = (
            round(float(p_lat["mean"]) - float(n_lat["mean"]), 2)
            if p_lat["mean"] is not None and n_lat["mean"] is not None
            else None
        )
        pos_vals = [float(r["retLatest"]) for r in pos_rows if r.get("retLatest") is not None]
        neg_vals = [float(r["retLatest"]) for r in neg_rows if r.get("retLatest") is not None]
        welch = _welch_t_test_and_ci(pos_vals, neg_vals)

        req_n = max(1, int(min_group_samples))
        if p_lat["count"] >= req_n and n_lat["count"] >= req_n and mean_spread is not None and wr_spread is not None:
            if welch and welch["significant"]:
                if mean_spread >= 0.3 or (mean_spread > 0 and wr_spread >= 4.0):
                    status = "verified"
                    verdict_text = (
                        f"统计显著正超额：均值高 {mean_spread:+.2f}% "
                        f"(p={welch['pValue']:.3f}, 95%CI [{welch['ci95'][0]:+.2f}%, {welch['ci95'][1]:+.2f}%])"
                    )
                elif mean_spread <= -0.3:
                    status = "falsified"
                    verdict_text = (
                        f"统计显著跑输：反向差 {mean_spread:+.2f}% "
                        f"(p={welch['pValue']:.3f}，需收紧或停用该因子)"
                    )
                else:
                    status = "neutral"
                    verdict_text = f"区分度温和：均值差 {mean_spread:+.2f}% (p={welch['pValue']:.3f})"
            else:
                status = "neutral"
                p_hint = f"p={welch['pValue']:.3f}" if welch else "方差不足"
                verdict_text = f"统计显著性不足 ({p_hint})，均值差 {mean_spread:+.2f}% 尚不能认定稳定超额"
        else:
            status = "accumulating"
            verdict_text = f"样本积累中（已结算 {p_lat['count']} vs {n_lat['count']}，需正负组各≥{req_n}笔方可验证）"

        return {
            "id": fid,
            "step": step_badge,
            "title": title,
            "question": question,
            "posGroup": {"label": pos_label, **pos_st},
            "negGroup": {"label": neg_label, **neg_st},
            "winRateSpread": wr_spread,
            "meanSpread": mean_spread,
            "pValue": welch["pValue"] if welch else None,
            "ci95": welch["ci95"] if welch else None,
            "tStat": welch["tStat"] if welch else None,
            "statisticallySignificant": bool(welch["significant"]) if welch else False,
            "welch": welch,
            "status": status,
            "verdictText": verdict_text,
        }

    ig_and_tail = [r for r in tactical if r.get("strategy") in ("ignition", "tail", "short")]

    factors = [
        make_pair(
            "macro_timing",
            "第一步 · 顺天时",
            "大盘顺势/常态 vs 下行/红灯退潮",
            "指数下跌结构或情绪红灯时强行出手，胜率是否显著滑坡？",
            tactical,
            lambda r: str(r.get("env") or "OK").upper() not in ("BAD", "RED") and str(r.get("regimeMode") or "") != "BEAR_STRICT",
            "🌤️ 天时顺势/绿黄灯",
            "🌧️ 大盘下行/红灯期",
        ),
        make_pair(
            "main_theme",
            "第二步 · 抓主线",
            "热点主线前排共振 vs 非主线独立票",
            "围绕主线资金抱团选股，相比杂毛独立票是否有更高溢价？",
            tactical,
            lambda r: bool(r.get("isMainTheme")),
            "🎯 热点主线共振",
            "⚪ 非主线普通股",
        ),
        make_pair(
            "dragon_quality",
            "第三步 · 选游龙",
            "四星/五星游龙高分 vs 普通观察标的",
            "五星游龙（≥4.0★ 或综合分≥82）是否具备更高胜率与抗回撤力？",
            ig_and_tail if len(ig_and_tail) >= 2 else tactical,
            lambda r: bool(
                (r.get("dragonStars") is not None and _sf(r.get("dragonStars")) >= 4.0)
                or (r.get("dragonStars") is None and _sf(r.get("score")) >= 82.0)
            ),
            "🐉 四星/五星游龙",
            "📊 普通达标形态",
        ),
        make_pair(
            "right_confirm",
            "第四步 · 严执行",
            "右侧阳线/RS抗跌确认 vs 常规左侧早潜伏",
            "等站上5日线放量收阳或逆势跑赢大盘再出手，能否减少阴跌钝刀割肉？",
            ig_and_tail if len(ig_and_tail) >= 2 else tactical,
            lambda r: bool(r.get("rightSideConfirm") or r.get("isResilient")),
            "✅ 右侧阳线/抗跌确认",
            "⏳ 常规左侧潜伏",
        ),
    ]

    return {
        "totalTacticalSignals": len(tactical),
        "settledTacticalSignals": len(active_tactical),
        "minGroupSamples": max(1, int(min_group_samples)),
        "factors": factors,
    }


def _build_signal_postmortem(evaluated: List[dict]) -> dict:
    """
    信号事后四象限归因（参考 claude-trading-skills/signal-postmortem）：
    将已结算进攻策略信号拆分为：
      - truePositive:      大盘顺势/正常且实现正收益（模型与天时共振有效）
      - falsePositive:     大盘正常但信号仍亏损（选股/入场模型假阳性，需优化策略因子）
      - regimeMismatch:    大盘红灯/下行错配导致亏损（天时错配，应严守门禁而非盲改个股因子）
      - missedOpportunity: 被坏环境拦截或回踩未成交但实际大涨 >= +2% 的踏空样本
    """
    tactical = [
        r for r in evaluated
        if r.get("strategy") in ("short", "tail", "board", "ignition", "bottom")
        and r.get("status") == "active"
        and r.get("retLatest") is not None
    ]

    tp_vals: List[float] = []
    fp_vals: List[float] = []
    rm_vals: List[float] = []
    mo_vals: List[float] = []

    for r in tactical:
        ret = float(r["retLatest"])
        env_up = str(r.get("env") or "OK").upper()
        reg_mode = str(r.get("regimeMode") or "")
        is_bad_env = env_up in ("BAD", "RED") or reg_mode == "BEAR_STRICT"
        pullback_missed = r.get("strategy") == "short" and r.get("pullbackFilled") is False

        if (is_bad_env or pullback_missed) and ret >= 2.0:
            mo_vals.append(ret)
        elif is_bad_env and ret <= 0.0:
            rm_vals.append(ret)
        elif ret > 0.0:
            tp_vals.append(ret)
        else:
            fp_vals.append(ret)

    total = len(tp_vals) + len(fp_vals) + len(rm_vals) + len(mo_vals)

    def _pack(vals: List[float], label: str, desc: str) -> dict:
        cnt = len(vals)
        return {
            "label": label,
            "desc": desc,
            "count": cnt,
            "sharePct": round((cnt / total) * 100.0, 1) if total > 0 else 0.0,
            "meanRet": round(sum(vals) / cnt, 2) if cnt > 0 else None,
        }

    loss_total = len(fp_vals) + len(rm_vals)
    if total == 0:
        hint = "已结算进攻信号尚为空，待 T+1 收盘后自动生成四象限归因。"
    elif loss_total > 0 and len(rm_vals) >= len(fp_vals):
        hint = f"亏损主因为「大盘环境错配」({len(rm_vals)} 笔 ≥ 假阳性 {len(fp_vals)} 笔)：优先严守天时/派发日红灯门禁，勿急于改动选股模型参数。"
    elif len(fp_vals) > len(tp_vals):
        hint = f"顺势环境下「假阳性信号」偏多 ({len(fp_vals)} 笔 > 命中 {len(tp_vals)} 笔)：需收紧该策略选股阈值或暂停负期望赛道。"
    elif len(mo_vals) >= max(3, int(total * 0.2)):
        hint = f"存在较多踏空样本 ({len(mo_vals)} 笔，均值 +{round(sum(mo_vals)/len(mo_vals), 2)}%)：可复核回踩区间是否过深或底部抗跌活口放行条件。"
    else:
        hint = f"信号质量结构健康：顺势命中 {len(tp_vals)} 笔 vs 假阳性 {len(fp_vals)} 笔，环境错配 {len(rm_vals)} 笔。"

    return {
        "totalSettled": total,
        "truePositive": _pack(tp_vals, "✅ 顺势命中 (True Positive)", "大盘环境正常且录得扣费后正收益"),
        "falsePositive": _pack(fp_vals, "❌ 模型假阳性 (False Positive)", "大盘正常但信号亏损，需反思选股/买点因子"),
        "regimeMismatch": _pack(rm_vals, "🌧️ 天时错配 (Regime Mismatch)", "大盘下行/红灯期出手亏损，应靠闸门过滤"),
        "missedOpportunity": _pack(mo_vals, "🕊️ 门禁/回踩踏空 (Missed)", "被坏环境拦截或未打到回踩价却大涨≥2%"),
        "actionHint": hint,
    }


async def get_strategy_performance(
    http_client: Optional[httpx.AsyncClient] = None,
    force_snapshot: bool = False,
) -> dict:
    """获取四维策略推荐胜率、收益节点矩阵与逐只信号明细（自动自 2026-11-10 起建档）。"""
    now_ts = time.monotonic()
    if force_snapshot or not os.path.exists(STRATEGY_LEDGER_FILE):
        await snapshot_strategies(http_client=http_client)
    else:
        cached = _PERF_CACHE.get("perf")
        if cached and cached[0] > now_ts:
            return cached[1]
        # 每日懒触发一次当日新产出检查，保证盘中/盘后自动把当天新出来的 plan / tail / board 纳入档案
        await snapshot_strategies(http_client=http_client)

    state = _load_ledger_sync()
    signals_map: Dict[str, dict] = state.get("signals", {})
    all_signals = list(signals_map.values())
    unique_codes = sorted({s["code"] for s in all_signals})

    bars_by_code: Dict[str, List[dict]] = {}
    if unique_codes:
        sem = asyncio.Semaphore(10)
        if http_client is not None:
            results = await asyncio.gather(
                *[_fetch_daily_bars(http_client, c, sem) for c in unique_codes],
                return_exceptions=True,
            )
        else:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(10.0),
                trust_env=False,
                headers={"User-Agent": "Mozilla/5.0"},
            ) as client:
                results = await asyncio.gather(
                    *[_fetch_daily_bars(client, c, sem) for c in unique_codes],
                    return_exceptions=True,
                )
        for c, res in zip(unique_codes, results):
            bars_by_code[c] = res if isinstance(res, list) else []

    evaluated = [
        _evaluate_signal_record(sig, bars_by_code.get(sig["code"], []))
        for sig in all_signals
    ]
    evaluated.sort(key=lambda x: (x["signalDate"], -(x.get("score") or 0), x["code"]), reverse=True)

    summaries = _build_strategy_summaries(evaluated, state.get("lastBoardExclude") or {})
    factor_attribution = _build_factor_attribution(evaluated)
    signal_postmortem = _build_signal_postmortem(evaluated)
    out = {
        "ok": True,
        "baselineDate": STRATEGY_BASELINE_DATE,
        "tradeCalendar": get_market_calendar_snapshot(),
        "updatedAt": state.get("updatedAt", ""),
        "evaluatedAt": cn_now_str(),
        "feeRatePct": round(ROUND_TRIP_FEE * 100.0, 3),
        "totalSignals": len(evaluated),
        "summaries": summaries,
        "factorAttribution": factor_attribution,
        "signalPostmortem": signal_postmortem,
        "records": evaluated,
    }
    _PERF_CACHE["perf"] = (time.monotonic() + PERF_CACHE_TTL, out)
    return out
