from __future__ import annotations

"""
跨年度全市场五态宽度与环境标定引擎 (backend/market_breadth.py)

职责：
1. 本地增量历史日 K 缓存池 (data/hist_kline_cache/)：拉取并持久化四大宽基指数
   (sh000001 / sh000300 / sh000852 / sz399006) 与分层行业代表样本池近 2.5~3 年 (500~800+ 交易日) 前复权日 K；
2. 融合全量收盘快照：当选股引擎/ledger/close-YYYY-MM-DD.json 存在时自动优先采用 5200+ 只全量快照，
   更早历史区间无缝采用跨行业分层历史日 K 矩阵计算每日上涨家数占比、中位数涨幅、涨跌停家数；
3. 无前视偏差 (Point-in-Time) 计算每日指数均线结构、欧奈尔 25 日派发日、FTD 跟进日状态与天时仓位上限；
4. 客观划分每个交易日的「五态市场环境」：
   - BROAD_RALLY         普涨共振期
   - STRUCTURAL_ROTATION 结构分化/主线抱团期
   - CLIMAX_TRANSITION   高潮派发/强转弱拐点
   - BROAD_SELLOFF       普跌下行/退潮杀跌期
   - WASHOUT_BOUNCE      冰点止跌/超跌修复期
"""

import asyncio
from collections import defaultdict
import json
import math
import re
import statistics
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import httpx

from .market_data import fetch_em_klines, parse_em_klines, safe_float, to_em_secid, to_tcode
from .market_regime import analyze_distribution_days, analyze_ftd_state
from .storage import atomic_write_json, get_async_file_lock, resolve_data_dir
from .trade_calendar import cn_now_str, daily_bar_freshness

BASE_DIR = Path(__file__).resolve().parent.parent
ENGINE_DIR = BASE_DIR / "选股引擎"
ENGINE_LEDGER_DIR = ENGINE_DIR / "ledger"
ENGINE_POOL_JSON = ENGINE_DIR / "out" / "pool.json"
ENGINE_STEADY_JSON = ENGINE_DIR / "steady-pool.json"
UNIVERSE_JSON = BASE_DIR / "data" / "ashare_universe.json"

BENCHMARK_INDICES: Tuple[Tuple[str, str, str], ...] = (
    ("sh000001", "1.000001", "上证指数"),
    ("sh000300", "1.000300", "沪深300"),
    ("sh000852", "1.000852", "中证1000"),
    ("sz399006", "0.399006", "创业板指"),
)

FIVE_STATE_META: Dict[str, Dict[str, str]] = {
    "BROAD_RALLY": {
        "key": "BROAD_RALLY",
        "label": "普涨共振期",
        "shortLabel": "普涨共振",
        "icon": "🔥",
        "tone": "up",
        "desc": "全市场赚钱效应扩散（上涨占比≥65%且中位数≥+0.8%），重点考核策略相对全A中位数的超额 Alpha。",
    },
    "STRUCTURAL_ROTATION": {
        "key": "STRUCTURAL_ROTATION",
        "label": "结构分化·主线抱团",
        "shortLabel": "结构分化",
        "icon": "🎯",
        "tone": "info",
        "desc": "指数震荡、涨跌互现（上涨占比28%~65%），检验选股模型抓主线与做T降本真本事的核心试金石。",
    },
    "CLIMAX_TRANSITION": {
        "key": "CLIMAX_TRANSITION",
        "label": "高潮派发·强转弱拐点",
        "shortLabel": "高潮拐点",
        "icon": "⚠️",
        "tone": "warn",
        "desc": "25日派发偏密或普涨次日宽度骤降超25个百分点，追高极易吃隔夜大面，宜兑现锁盈、严控新开追涨仓。",
    },
    "BROAD_SELLOFF": {
        "key": "BROAD_SELLOFF",
        "label": "普跌下行·退潮杀跌",
        "shortLabel": "普跌下行",
        "icon": "🌧️",
        "tone": "risk",
        "desc": "泥沙俱下或指数空头退潮（上涨占比≤28%或中位数≤-1.1%），优先考核天时红灯闸门的减亏保护力。",
    },
    "WASHOUT_BOUNCE": {
        "key": "WASHOUT_BOUNCE",
        "label": "冰点止跌·超跌修复",
        "shortLabel": "冰点修复",
        "icon": "🛟",
        "tone": "teal",
        "desc": "连续杀跌释放恐慌后的首日反抽或指数底背离确认，重点考核深跌抗跌抄底与尾盘突击的赔率弹性。",
    },
}

FIVE_STATE_ORDER: Tuple[str, ...] = (
    "BROAD_RALLY",
    "STRUCTURAL_ROTATION",
    "CLIMAX_TRANSITION",
    "BROAD_SELLOFF",
    "WASHOUT_BOUNCE",
)


def _breadth_ledger_path(data_dir: Optional[str] = None) -> Path:
    return Path(resolve_data_dir(data_dir)) / "market_breadth_ledger.json"


_VALID_TCODE_RE = re.compile(r"^(sh|sz|bj)\d{6}$")
_SYMBOL_CACHE_LOCKS: Dict[str, threading.RLock] = {}
_SYMBOL_LOCKS_GUARD = threading.Lock()


def _get_symbol_cache_lock(tc: str) -> threading.RLock:
    with _SYMBOL_LOCKS_GUARD:
        lk = _SYMBOL_CACHE_LOCKS.get(tc)
        if lk is None:
            lk = threading.RLock()
            _SYMBOL_CACHE_LOCKS[tc] = lk
        return lk


def _validate_tcode(tcode: str) -> Optional[str]:
    tc = to_tcode(tcode)
    return tc if _VALID_TCODE_RE.match(tc) else None


def _kline_cache_dir(data_dir: Optional[str] = None) -> Path:
    return Path(resolve_data_dir(data_dir)) / "hist_kline_cache"


def _has_qfq_seam_mismatch(existing: Sequence[dict], incoming: Sequence[dict], tol: float = 0.002) -> bool:
    """检测旧缓存与新拉取前复权(qfq) K 线重叠区间是否发生除权因子跳变。"""
    if not existing or not incoming:
        return False
    old_map = {b["date"]: b["close"] for b in existing if b.get("date") and b.get("close", 0) > 0}
    common = [b for b in incoming if b.get("date") in old_map and b.get("close", 0) > 0]
    if not common:
        return False
    # 取最早重叠的至多 5 个交易日比对，排除最新交易日盘中跳动误报
    check_bars = common[:-1][:5] if len(common) > 1 else common[:1]
    for b in check_bars:
        old_c = old_map[b["date"]]
        new_c = b["close"]
        if old_c > 0 and abs(new_c - old_c) / old_c > tol:
            return True
    return False


def _clean_bars(raw_bars: Sequence[dict]) -> List[dict]:
    by_date: Dict[str, dict] = {}
    for b in raw_bars or []:
        if not isinstance(b, dict):
            continue
        ds = str(b.get("date") or "")[:10]
        o = safe_float(b.get("open"))
        c = safe_float(b.get("close"))
        h = safe_float(b.get("high"))
        lo = safe_float(b.get("low"))
        vol = safe_float(b.get("vol") if b.get("vol") is not None else b.get("volume"))
        amt = safe_float(b.get("amount"))
        raw_to = b.get("turnover")
        to_val = safe_float(raw_to, float("nan")) if raw_to is not None else None
        if to_val is not None and not math.isfinite(to_val):
            to_val = None
        if (
            len(ds) != 10
            or not (math.isfinite(o) and math.isfinite(c) and math.isfinite(h) and math.isfinite(lo) and math.isfinite(vol) and math.isfinite(amt))
            or c <= 0
            or h <= 0
            or lo <= 0
            or lo > h
        ):
            continue
        eff_o = o if o > 0 else c
        if eff_o < lo or eff_o > h or c < lo or c > h:
            h = max(h, eff_o, c)
            lo = min(lo, eff_o, c)
        by_date[ds] = {
            "date": ds,
            "open": round(eff_o, 3),
            "close": round(c, 3),
            "high": round(h, 3),
            "low": round(lo, 3),
            "vol": round(max(0.0, vol), 2),
            "amount": round(max(0.0, amt), 2),
            "turnover": round(to_val, 4) if to_val is not None else None,
        }
    return [by_date[k] for k in sorted(by_date.keys())]


def load_cached_symbol_bars(tcode: str, data_dir: Optional[str] = None) -> List[dict]:
    tc = _validate_tcode(tcode)
    if not tc:
        return []
    fp = _kline_cache_dir(data_dir) / f"{tc}.json"
    with _get_symbol_cache_lock(tc):
        if not fp.exists():
            return []
        try:
            payload = json.loads(fp.read_text(encoding="utf-8"))
            if isinstance(payload, dict) and isinstance(payload.get("bars"), list):
                return _clean_bars(payload["bars"])
        except Exception:
            pass
    return []


def _merge_symbol_bars(existing, cleaned):
    merged_map = {b["date"]: b for b in existing}
    for b in cleaned:
        prev_b = merged_map.get(b["date"])
        if prev_b:
            if b.get("amount", 0.0) <= 0.0 and prev_b.get("amount", 0.0) > 0.0:
                b["amount"] = prev_b["amount"]
            if b.get("turnover") is None and prev_b.get("turnover") is not None:
                b["turnover"] = prev_b["turnover"]
        merged_map[b["date"]] = b
    return [merged_map[k] for k in sorted(merged_map.keys())]


def save_cached_symbol_bars(
    tcode: str,
    bars: Sequence[dict],
    data_dir: Optional[str] = None,
    *,
    replace: bool = False,
) -> List[dict]:
    tc = _validate_tcode(tcode)
    if not tc:
        return []
    cleaned = _clean_bars(bars)
    if not cleaned:
        return []
    cache_dir = _kline_cache_dir(data_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    fp = cache_dir / f"{tc}.json"
    with _get_symbol_cache_lock(tc):
        if not replace:
            existing = load_cached_symbol_bars(tc, data_dir=data_dir)
            if existing and not _has_qfq_seam_mismatch(existing, cleaned):
                cleaned = _merge_symbol_bars(existing, cleaned)
        atomic_write_json(
            fp,
            {
                "symbol": tc,
                "updatedAt": cn_now_str(),
                "count": len(cleaned),
                "firstDate": cleaned[0]["date"],
                "lastDate": cleaned[-1]["date"],
                "bars": cleaned,
            },
            indent=None,
            separators=(",", ":"),
        )
    return cleaned


async def fetch_or_cache_symbol_bars(
    client: httpx.AsyncClient,
    tcode: str,
    *,
    min_bars: int = 750,
    persist: bool = True,
    secid_override: Optional[str] = None,
    sem: Optional[asyncio.Semaphore] = None,
    force_refresh: bool = False,
    latest_expected_date: Optional[str] = None,
    data_dir: Optional[str] = None,
) -> List[dict]:
    """优先命中本地多年度日K缓存；不足 min_bars 或落后最新交易日时自动拉取并做除权接缝校验后原子合并。"""
    tc = _validate_tcode(tcode)
    now = cn_now_str()
    closed_through, _ = daily_bar_freshness(now)
    if not tc or not closed_through:
        return []

    # 广度与历史回放只接收已定盘日 K。取数前锁定截止日，避免请求跨过 15:05。
    def closed_only(bars):
        return [b for b in bars or [] if b["date"] <= closed_through]

    cached = closed_only(await asyncio.to_thread(load_cached_symbol_bars, tc, data_dir))
    if (
        not force_refresh
        and cached and len(cached) >= int(min_bars * 0.85)
        and (not latest_expected_date or cached[-1]["date"] >= latest_expected_date)
    ):
        return cached

    secid = secid_override or to_em_secid(tc)
    is_incremental = not force_refresh and bool(cached) and len(cached) >= int(min_bars * 0.85)
    fetch_lmt = 80 if is_incremental else max(min_bars, 780)
    fetched = await fetch_em_klines(
        client,
        secid,
        klt=101,
        lmt=fetch_lmt,
        sem=sem,
        tcode_fallback=tc,
        ttl=0.0 if closed_through == now[:10] or (
            latest_expected_date and (not cached or cached[-1]["date"] < latest_expected_date)
        ) else 600.0,
    )
    fetched = closed_only(fetched)
    if fetched:
        cleaned_inc = _clean_bars(fetched)
        if is_incremental:
            cached_dates = {b["date"] for b in cached if b.get("date")}
            has_overlap = any(b.get("date") in cached_dates for b in cleaned_inc)
            if (not has_overlap) or _has_qfq_seam_mismatch(cached, cleaned_inc):
                # 间隔超 80 交易日无重叠或发生除权除息前复权跳变：丢弃旧缓存并全量重拉，杜绝缺口与接缝假跳空
                full_fetched = await fetch_em_klines(
                    client,
                    secid,
                    klt=101,
                    lmt=max(min_bars, 780),
                    sem=sem,
                    tcode_fallback=tc,
                    ttl=0.0,
                )
                full_fetched = closed_only(full_fetched)
                if full_fetched:
                    if not persist:
                        return _clean_bars(full_fetched)
                    return await asyncio.to_thread(save_cached_symbol_bars, tc, full_fetched, data_dir, replace=True)
                if not persist:
                    return cached  # Never splice an unverified adjustment seam into the in-memory series.
        if not persist:
            if not is_incremental:
                return cleaned_inc
            return _merge_symbol_bars(cached, cleaned_inc)
        saved = await asyncio.to_thread(
            save_cached_symbol_bars,
            tc,
            fetched,
            data_dir,
            replace=bool(force_refresh),
        )
        return closed_only(saved)
    return cached


_EM_TURNOVER_FAILS = 0
_EM_TURNOVER_COOLDOWN_UNTIL = 0.0


def _parse_sohu_hishq_turnover(raw_bytes: bytes) -> Dict[str, Tuple[float, Optional[float]]]:
    """
    解析搜狐证券历史日线 hisHq (GBK JSON / JSONP)，仅提取复权无关的当日真实成交额(元)与换手率(%)。
    严禁提取其未复权 OHLC 覆盖本地前复权价格序列。
    行结构: [date, open, close, chg, pct_str, low, high, vol_hand, amount_wan, turnover_pct_str, ...]
    """
    if not raw_bytes:
        return {}
    txt = raw_bytes.decode("gbk", errors="ignore").strip().rstrip(";").strip()
    if not txt:
        return {}
    if not txt.startswith(("[", "{")) and "(" in txt and txt.endswith(")"):
        lp = txt.find("(")
        txt = txt[lp + 1 : -1].strip()
    try:
        payload = json.loads(txt)
    except Exception:
        return {}
    node = payload[0] if isinstance(payload, list) and payload and isinstance(payload[0], dict) else (
        payload if isinstance(payload, dict) else None
    )
    if not node:
        return {}
    hq_rows = node.get("hq") or []
    out: Dict[str, Tuple[float, Optional[float]]] = {}
    for row in hq_rows:
        if not isinstance(row, list) or len(row) < 10:
            continue
        ds = str(row[0] or "").strip()[:10]
        if len(ds) != 10:
            continue
        amt_wan = safe_float(row[8], 0.0)
        amt_yuan = round(max(0.0, amt_wan * 10000.0), 2) if math.isfinite(amt_wan) else 0.0
        to_str = str(row[9] or "").replace("%", "").strip()
        to_val: Optional[float] = None
        if to_str and to_str not in ("-", "--", "null", "None"):
            parsed_to = safe_float(to_str, float("nan"))
            if math.isfinite(parsed_to) and parsed_to > 0.0:
                to_val = round(parsed_to, 4)
        if amt_yuan > 0.0 or to_val is not None:
            out[ds] = (amt_yuan, to_val)
    return out


def _merge_turnover_metadata_readonly(
    existing_bars: Sequence[dict],
    meta_by_date: Dict[str, Tuple[float, Optional[float]]],
) -> Tuple[List[dict], int]:
    """
    价格只读锁增量合并：
    严格锁定本地已缓存前复权 bar 的 date / open / close / high / low / vol 零改动，
    仅当原 bar 的 amount <= 0 或 turnover is None 时，按 date 主键回填真实历史成交额与换手率。
    """
    if not existing_bars:
        return [], 0
    out_bars: List[dict] = []
    filled_bars = 0
    for b in existing_bars:
        nb = {
            "date": b["date"],
            "open": b["open"],
            "close": b["close"],
            "high": b["high"],
            "low": b["low"],
            "vol": b["vol"],
            "amount": b.get("amount", 0.0),
            "turnover": b.get("turnover"),
        }
        meta = meta_by_date.get(nb["date"])
        if meta is not None:
            m_amt, m_to = meta
            changed = False
            if float(nb.get("amount") or 0.0) <= 0.0 and m_amt > 0.0:
                nb["amount"] = round(float(m_amt), 2)
                changed = True
            if nb.get("turnover") is None and m_to is not None and m_to > 0.0:
                nb["turnover"] = round(float(m_to), 4)
                changed = True
            if changed:
                filled_bars += 1
        out_bars.append(nb)
    return out_bars, filled_bars


async def _fetch_historical_turnover_map(
    client: httpx.AsyncClient,
    tcode: str,
    start_date: str,
    end_date: str,
    *,
    allow_eastmoney: bool = True,
    allow_sohu: bool = True,
) -> Tuple[Dict[str, Tuple[float, Optional[float]]], str]:
    """
    双通道获取历史逐日真实 (amount, turnover) 映射（严禁使用未来股本倒推）：
    1. 东财历史 K 线低并发主通道（连续 2 次断连自动冷却 180s，避免阻塞）；
    2. 搜狐证券 hisHq 国内真实历史日线自动兜底通道。
    """
    global _EM_TURNOVER_FAILS, _EM_TURNOVER_COOLDOWN_UNTIL
    tc = _validate_tcode(tcode)
    if not tc or tc in {x[0] for x in BENCHMARK_INDICES} or tc.startswith(("sh000", "sz399")):
        return {}, "skipped_index"

    beg_ymd = str(start_date or "").replace("-", "")[:8] or "20230101"
    end_ymd = str(end_date or "").replace("-", "")[:8] or "20500101"

    if allow_eastmoney and time.monotonic() >= _EM_TURNOVER_COOLDOWN_UNTIL:
        secid = to_em_secid(tc)
        em_url = (
            "https://push2his.eastmoney.com/api/qt/stock/kline/get"
            f"?secid={secid}&fields1=f1,f2,f3,f4,f5,f6"
            f"&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61"
            f"&klt=101&fqt=0&beg={beg_ymd}&end={end_ymd}&lmt=1000"
        )
        try:
            r_em = await client.get(
                em_url,
                headers={"Referer": "https://quote.eastmoney.com/", "User-Agent": "Mozilla/5.0"},
                timeout=2.5,
            )
            if r_em.status_code == 200 and r_em.text.lstrip().startswith("{"):
                raw_kl = ((r_em.json().get("data") or {}).get("klines")) or []
                parsed_em = parse_em_klines(raw_kl)
                em_map: Dict[str, Tuple[float, Optional[float]]] = {}
                for eb in parsed_em:
                    e_amt = float(eb.get("amount") or 0.0)
                    e_to = eb.get("turnover")
                    if e_amt > 0.0 or (e_to is not None and float(e_to) > 0.0):
                        em_map[eb["date"]] = (round(e_amt, 2), round(float(e_to), 4) if e_to is not None else None)
                if em_map:
                    _EM_TURNOVER_FAILS = 0
                    return em_map, "eastmoney"
            _EM_TURNOVER_FAILS += 1
            if _EM_TURNOVER_FAILS >= 2:
                _EM_TURNOVER_COOLDOWN_UNTIL = time.monotonic() + 180.0
        except Exception:
            _EM_TURNOVER_FAILS += 1
            if _EM_TURNOVER_FAILS >= 2:
                _EM_TURNOVER_COOLDOWN_UNTIL = time.monotonic() + 180.0

    if allow_sohu and not tc.startswith("bj"):
        code6 = tc[2:]
        sohu_url = "https://q.stock.sohu.com/hisHq"
        params = {
            "code": f"cn_{code6}",
            "start": beg_ymd,
            "end": end_ymd,
            "stat": "1",
            "order": "D",
            "period": "d",
            "callback": "historySearchHandler",
            "rt": "jsonp",
        }
        for attempt in range(2):
            try:
                r_so = await client.get(
                    sohu_url,
                    params=params,
                    headers={
                        "User-Agent": "Mozilla/5.0",
                        "Referer": "https://q.stock.sohu.com/",
                        "Connection": "close",
                    },
                    timeout=8.0,
                )
                if r_so.status_code == 200 and r_so.content:
                    so_map = _parse_sohu_hishq_turnover(r_so.content)
                    if so_map:
                        return so_map, "sohu"
            except Exception:
                pass
            if attempt == 0:
                await asyncio.sleep(0.15)

    return {}, "none"


async def backfill_cached_turnover_metadata(
    tcodes: Optional[Sequence[str]] = None,
    *,
    http_client: Optional[httpx.AsyncClient] = None,
    concurrency: int = 4,
    min_missing_ratio: float = 0.05,
    allow_eastmoney: bool = True,
    allow_sohu: bool = True,
    data_dir: Optional[str] = None,
) -> Dict[str, Any]:
    """
    批量扫描本地 data/hist_kline_cache 缺失 turnover/amount 的主板标的并执行价格只读锁增量回填。
    严格校验回填前后每一根 K 线的 (date, open, close, high, low, vol) 100% 不变。
    """
    if tcodes is None:
        raw_targets = [u["tcode"] for u in build_stratified_sample_universe(180)]
    else:
        raw_targets = list(tcodes)

    idx_set = {x[0] for x in BENCHMARK_INDICES}
    targets: List[str] = []
    seen_tc: set[str] = set()
    for item in raw_targets:
        tc = _validate_tcode(item)
        if not tc or tc in seen_tc or tc in idx_set or tc.startswith(("sh000", "sz399")):
            continue
        seen_tc.add(tc)
        targets.append(tc)

    sem = asyncio.Semaphore(max(1, min(8, int(concurrency))))
    close_client = http_client is None
    client = http_client or httpx.AsyncClient(
        timeout=httpx.Timeout(10.0),
        trust_env=False,
        headers={"User-Agent": "Mozilla/5.0"},
    )

    already_complete = 0
    missing_cache = 0
    backfilled_symbols = 0
    backfilled_bars = 0
    failed_symbols: List[str] = []
    source_counts: Dict[str, int] = {}

    def _apply_readonly_merge_disk(tc_sym: str, meta_map: Dict[str, Tuple[float, Optional[float]]]) -> int:
        cache_dir = _kline_cache_dir(data_dir)
        cache_dir.mkdir(parents=True, exist_ok=True)
        fp = cache_dir / f"{tc_sym}.json"
        with _get_symbol_cache_lock(tc_sym):
            cur_bars = load_cached_symbol_bars(tc_sym, data_dir=data_dir)
            if not cur_bars:
                return 0
            merged, filled_n = _merge_turnover_metadata_readonly(cur_bars, meta_map)
            orig_ohlcv = [(x["date"], x["open"], x["close"], x["high"], x["low"], x["vol"]) for x in cur_bars]
            new_ohlcv = [(x["date"], x["open"], x["close"], x["high"], x["low"], x["vol"]) for x in merged]
            if orig_ohlcv != new_ohlcv:
                raise RuntimeError(f"OHLCV price invariance violated during turnover backfill for {tc_sym}")
            if filled_n > 0:
                atomic_write_json(
                    fp,
                    {
                        "symbol": tc_sym,
                        "updatedAt": cn_now_str(),
                        "count": len(merged),
                        "firstDate": merged[0]["date"],
                        "lastDate": merged[-1]["date"],
                        "bars": merged,
                    },
                    indent=None,
                    separators=(",", ":"),
                )
            return filled_n

    async def _worker(tc_sym: str) -> Tuple[str, str, int]:
        bars = await asyncio.to_thread(load_cached_symbol_bars, tc_sym, data_dir)
        if not bars:
            return tc_sym, "missing_cache", 0
        miss = [b for b in bars if b.get("turnover") is None or float(b.get("amount") or 0.0) <= 0.0]
        if (len(miss) / len(bars)) < float(min_missing_ratio):
            return tc_sym, "already_complete", 0
        async with sem:
            meta_map, src_name = await _fetch_historical_turnover_map(
                client,
                tc_sym,
                miss[0]["date"],
                miss[-1]["date"],
                allow_eastmoney=allow_eastmoney,
                allow_sohu=allow_sohu,
            )
            if not meta_map:
                return tc_sym, "failed", 0
            filled_n = await asyncio.to_thread(_apply_readonly_merge_disk, tc_sym, meta_map)
            if filled_n > 0:
                return tc_sym, f"ok:{src_name}", filled_n
            return tc_sym, "failed", 0

    try:
        results = await asyncio.gather(*(_worker(tc) for tc in targets), return_exceptions=True)
    finally:
        if close_client:
            await client.aclose()

    for res_item in results:
        if isinstance(res_item, BaseException) or not isinstance(res_item, tuple) or len(res_item) != 3:
            failed_symbols += 1
            continue
        tc_sym, status, filled_n = res_item
        if status == "already_complete":
            already_complete += 1
        elif status == "missing_cache":
            missing_cache += 1
        elif status.startswith("ok:"):
            src = status.split(":", 1)[1]
            backfilled_symbols += 1
            backfilled_bars += filled_n
            source_counts[src] = source_counts.get(src, 0) + 1
        else:
            failed_symbols.append(tc_sym)

    total_bars_after = 0
    bars_with_to_after = 0
    for tc_sym in targets:
        b_after = await asyncio.to_thread(load_cached_symbol_bars, tc_sym, data_dir)
        total_bars_after += len(b_after)
        bars_with_to_after += sum(
            1 for b in b_after if b.get("turnover") is not None and float(b.get("amount") or 0.0) > 0.0
        )

    return {
        "ok": True,
        "requestedSymbols": len(targets),
        "alreadyComplete": already_complete,
        "missingCache": missing_cache,
        "backfilledSymbols": backfilled_symbols,
        "backfilledBars": backfilled_bars,
        "failedCount": len(failed_symbols),
        "failedSymbols": failed_symbols[:20],
        "sources": source_counts,
        "totalBarsAfter": total_bars_after,
        "barsWithTurnoverAfter": bars_with_to_after,
        "turnoverCoveragePctAfter": round((bars_with_to_after / total_bars_after) * 100.0, 2)
        if total_bars_after > 0
        else 0.0,
    }


def build_stratified_sample_universe(target_size: int = 180) -> List[Dict[str, Any]]:
    """
    严格无前视选股偏差的跨行业分层代表样本池：
    - 仅从 ashare_universe.json 按申万二级行业轮询确定性抽样，严禁注入后期筛选的 steady-pool.json / pool.json 赢家名单；
    - 仅保留主板 00/60 标的（与策略主口径一致），行业内按 6 位代码字典序交错抽取沪深标的，消除单一交易所偏倚；
    - 当且仅当 ashare_universe.json 不可用或数量不足时，才降级使用本地池文件兜底。
    """
    cap_n = max(40, min(600, int(target_size)))
    sector_map: Dict[str, str] = {}
    name_map: Dict[str, str] = {}
    by_sector: Dict[str, List[str]] = defaultdict(list)

    if UNIVERSE_JSON.exists():
        try:
            raw_uni = json.loads(UNIVERSE_JSON.read_text(encoding="utf-8"))
            for row in raw_uni or []:
                if isinstance(row, list) and len(row) >= 2:
                    tc = to_tcode(str(row[0]))
                    nm = str(row[1] or "").strip()
                    hy = str(row[2] if len(row) >= 3 else "综合").strip() or "综合"
                    c6 = tc[2:]
                    if tc.startswith("bj") or "ST" in nm.upper() or "退" in nm:
                        continue
                    if not c6.startswith(("00", "60")):
                        continue
                    sector_map[tc] = hy
                    name_map[tc] = nm
                    by_sector[hy].append(tc)
        except Exception:
            pass

    selected: List[Dict[str, Any]] = []
    seen: set[str] = set()

    def _add(tc: str, role: str) -> None:
        if tc in seen or len(selected) >= cap_n:
            return
        seen.add(tc)
        selected.append({
            "tcode": tc,
            "code": tc[2:],
            "name": name_map.get(tc, tc[2:]),
            "hybk": sector_map.get(tc, "综合"),
            "mv": 120.0,
            "role": role,
        })

    # 行业内按 6 位代码交错排序，并按行业序号奇偶交替起始交易所（确保任意抽样规模下 00 深市与 60 沪市约 50/50 均衡）
    sorted_sectors = sorted(by_sector.keys())
    interleaved_by_sector: Dict[str, List[str]] = {}
    for sec_idx, sec in enumerate(sorted_sectors):
        sz_list = sorted(tc for tc in by_sector[sec] if tc[2:].startswith("00"))
        sh_list = sorted(tc for tc in by_sector[sec] if tc[2:].startswith("60"))
        first_list, second_list = (sh_list, sz_list) if (sec_idx % 2 == 0) else (sz_list, sh_list)
        merged: List[str] = []
        max_len = max(len(first_list), len(second_list))
        for idx in range(max_len):
            if idx < len(first_list):
                merged.append(first_list[idx])
            if idx < len(second_list):
                merged.append(second_list[idx])
        interleaved_by_sector[sec] = merged

    round_idx = 0
    while len(selected) < cap_n and sorted_sectors:
        added_in_round = 0
        for sec in sorted_sectors:
            members = interleaved_by_sector[sec]
            if round_idx < len(members):
                _add(members[round_idx], "sector_rep")
                added_in_round += 1
                if len(selected) >= cap_n:
                    break
        if added_in_round == 0:
            break
        round_idx += 1

    # 极端兜底：仅当 ashare_universe.json 缺失或不足时才用历史池补齐
    if len(selected) < cap_n:
        for fallback_path, role_name in ((ENGINE_STEADY_JSON, "fallback_steady"), (ENGINE_POOL_JSON, "fallback_pool")):
            if not fallback_path.exists() or len(selected) >= cap_n:
                continue
            try:
                raw_fb = json.loads(fallback_path.read_text(encoding="utf-8"))
                for item in raw_fb or []:
                    tc = to_tcode(str(item.get("code") or "").split(".")[0])
                    c6 = tc[2:]
                    if not c6.startswith(("00", "60")):
                        continue
                    nm = str(item.get("name") or name_map.get(tc) or c6).strip()
                    if "ST" in nm.upper():
                        continue
                    name_map.setdefault(tc, nm)
                    _add(tc, role_name)
                    if len(selected) >= cap_n:
                        break
            except Exception:
                pass

    return selected


def _load_close_snapshots_breadth() -> Dict[str, Dict[str, Any]]:
    """读取选股引擎/ledger/close-YYYY-MM-DD.json 全市场快照（约 5200 只/日）。"""
    out: Dict[str, Dict[str, Any]] = {}
    if not ENGINE_LEDGER_DIR.exists():
        return out
    for fp in sorted(ENGINE_LEDGER_DIR.glob("close-*.json")):
        try:
            jd = json.loads(fp.read_text(encoding="utf-8"))
            dt = str(jd.get("date") or fp.stem.replace("close-", ""))[:10]
            rows = jd.get("rows") or []
            if len(dt) != 10 or len(rows) < 500:
                continue
            chgs: List[float] = []
            up_cnt = 0
            down_cnt = 0
            zt_cnt = 0
            dt_cnt = 0
            for r in rows:
                if not isinstance(r, list) or len(r) < 4:
                    continue
                tc = str(r[0] or "")
                nm = str(r[1] or "")
                px = safe_float(r[2])
                chg = safe_float(r[3], default=math.nan)
                if px <= 0 or math.isnan(chg):
                    continue
                chgs.append(chg)
                if chg > 0.0:
                    up_cnt += 1
                elif chg < 0.0:
                    down_cnt += 1
                lim = 5.0 if "ST" in nm.upper() else (20.0 if tc[2:].startswith(("30", "688")) else (30.0 if tc.startswith("bj") else 10.0))
                if chg >= lim - 0.35:
                    zt_cnt += 1
                elif chg <= -(lim - 0.35):
                    dt_cnt += 1
            total = len(chgs)
            if total < 500:
                continue
            out[dt] = {
                "source": "full_close_snapshot",
                "sampleCount": total,
                "upCount": up_cnt,
                "downCount": down_cnt,
                "upRatioPct": round((up_cnt / total) * 100.0, 1),
                "medianChgPct": round(statistics.median(chgs), 2),
                "meanChgPct": round(sum(chgs) / total, 2),
                "ztCount": zt_cnt,
                "dtCount": dt_cnt,
            }
        except Exception:
            continue
    return out


def _calc_ema_series(vals: Sequence[float], period: int) -> List[float]:
    if not vals:
        return []
    k = 2.0 / (period + 1.0)
    out = [float(vals[0])]
    for i in range(1, len(vals)):
        out.append(float(vals[i]) * k + out[-1] * (1.0 - k))
    return out


def _evaluate_index_pit_series(sh_bars: List[dict]) -> Dict[str, Dict[str, Any]]:
    """
    无前视偏差逐日计算上证指数均线结构、MACD 底/顶背离、欧奈尔 25 日派发日与 FTD 状态机。
    每一天 i 仅使用 sh_bars[:i+1] 的已收盘数据。
    """
    n = len(sh_bars)
    if n == 0:
        return {}
    closes = [b["close"] for b in sh_bars]
    highs = [b["high"] for b in sh_bars]
    lows = [b["low"] for b in sh_bars]
    ema12 = _calc_ema_series(closes, 12)
    ema26 = _calc_ema_series(closes, 26)
    dif = [ema12[i] - ema26[i] for i in range(n)]
    dea = _calc_ema_series(dif, 9)
    hist = [(dif[i] - dea[i]) * 2.0 for i in range(n)]

    pit_by_date: Dict[str, Dict[str, Any]] = {}
    for i in range(n):
        cur = closes[i]
        prev = closes[i - 1] if i >= 1 else cur
        c5 = closes[i - 5] if i >= 5 else closes[0]
        chg1d = round(((cur - prev) / prev) * 100.0, 2) if prev > 0 else 0.0
        chg5d = round(((cur - c5) / c5) * 100.0, 2) if c5 > 0 else 0.0

        ma5 = sum(closes[max(0, i - 4) : i + 1]) / min(5, i + 1)
        ma10 = sum(closes[max(0, i - 9) : i + 1]) / min(10, i + 1)
        ma20 = sum(closes[max(0, i - 19) : i + 1]) / min(20, i + 1)
        ma20_prev = sum(closes[max(0, i - 20) : i]) / max(1, min(20, i)) if i >= 1 else ma20
        ma60 = sum(closes[max(0, i - 59) : i + 1]) / min(60, i + 1)

        structure = "RANGE"
        if i >= 19:
            if cur >= ma20 and ma5 >= ma10 * 0.997 and ma20 >= ma20_prev * 0.999:
                structure = "UPTREND"
            elif cur < ma20 * 0.997 and (ma5 < ma20 or cur < ma60):
                structure = "DOWNTREND"

        top_div = False
        bot_div = False
        if i >= 34:
            start_sw = max(10, i - 47)
            end_prev = i - 4
            hi_idx = -1
            lo_idx = -1
            for k in range(start_sw, end_prev):
                if highs[k] >= highs[k - 1] and highs[k] >= highs[k + 1]:
                    if hi_idx < 0 or highs[k] > highs[hi_idx]:
                        hi_idx = k
                if lows[k] <= lows[k - 1] and lows[k] <= lows[k + 1]:
                    if lo_idx < 0 or lows[k] < lows[lo_idx]:
                        lo_idx = k
            cur_hi = max(highs[i - 2 : i + 1])
            cur_dif_hi = max(dif[i - 2 : i + 1])
            if hi_idx >= 0 and cur_hi >= highs[hi_idx] * 0.996 and dif[hi_idx] > 0 and cur_dif_hi < dif[hi_idx] * 0.90 and hist[i] <= hist[i - 1]:
                top_div = True
            cur_lo = min(lows[i - 2 : i + 1])
            cur_dif_lo = min(dif[i - 2 : i + 1])
            if lo_idx >= 0 and cur_lo <= lows[lo_idx] * 1.006 and dif[lo_idx] < 0 and cur_dif_lo > dif[lo_idx] * 0.88 and hist[i] >= hist[i - 1]:
                bot_div = True

        window_slice = sh_bars[max(0, i - 70) : i + 1]
        dd_info = analyze_distribution_days(window_slice) if len(window_slice) >= 8 else {"riskLevel": "NORMAL", "activeCount": 0}
        ftd_info = analyze_ftd_state(window_slice) if len(window_slice) >= 24 else {"state": "NONE", "health": "NONE"}

        upper_wick_drop_pct = ((highs[i] - cur) / highs[i]) * 100.0 if highs[i] > 0 else 0.0
        pit_by_date[sh_bars[i]["date"]] = {
            "close": round(cur, 2),
            "chg1d": chg1d,
            "chg5d": chg5d,
            "ma20": round(ma20, 2),
            "ma60": round(ma60, 2),
            "structure": structure,
            "topDivergence": top_div,
            "bottomDivergence": bot_div,
            "ddRisk": str(dd_info.get("riskLevel") or "NORMAL"),
            "ddCount": int(dd_info.get("activeCount") or 0),
            "ftdState": str(ftd_info.get("state") or "NONE"),
            "ftdHealth": str(ftd_info.get("health") or "NONE"),
            "upperWickDropPct": round(upper_wick_drop_pct, 2),
        }
    return pit_by_date


def classify_five_state_day(
    *,
    up_ratio_pct: float,
    median_chg_pct: float,
    idx_pit: Dict[str, Any],
    prev_days: Sequence[Dict[str, Any]],
) -> Dict[str, Any]:
    """
    结合当日全市场宽度与指数无前视偏差状态，客观判定五态市场阶段、情绪风控阀与天时总仓上限。
    """
    structure = str(idx_pit.get("structure") or "RANGE")
    dd_risk = str(idx_pit.get("ddRisk") or "NORMAL")
    top_div = bool(idx_pit.get("topDivergence"))
    bot_div = bool(idx_pit.get("bottomDivergence"))
    sh_chg1d = float(idx_pit.get("chg1d") or 0.0)
    sh_chg5d = float(idx_pit.get("chg5d") or 0.0)
    wick_drop = float(idx_pit.get("upperWickDropPct") or 0.0)

    prev1 = prev_days[-1] if len(prev_days) >= 1 else None
    prev3 = list(prev_days[-3:]) if prev_days else []
    prev3_med_sum = sum(float(d.get("medianChgPct") or 0.0) for d in prev3)
    prev2_selloff = sum(
        1
        for d in prev_days[-2:]
        if d.get("marketState") == "BROAD_SELLOFF"
        or (float(d["upRatioPct"]) if d.get("upRatioPct") is not None else 50.0) <= 28.0
    )

    prev_up_ratio = (
        float(prev1["upRatioPct"]) if (prev1 and prev1.get("upRatioPct") is not None) else 50.0
    )
    prev_was_rally = bool(prev1 and (prev1.get("marketState") == "BROAD_RALLY" or prev_up_ratio >= 65.0))
    breadth_plunge = prev_up_ratio - up_ratio_pct

    # 1. 冰点止跌 / 超跌修复期
    is_washout_bounce = bool(
        (
            prev3_med_sum <= -3.2
            or (
                prev2_selloff >= 1
                and prev1 is not None
                and (float(prev1["upRatioPct"]) if prev1.get("upRatioPct") is not None else 50.0) <= 24.0
            )
        )
        and (up_ratio_pct >= 52.0 or median_chg_pct >= 0.45 or (bot_div and sh_chg1d >= 0.0))
    )

    # 2. 高潮派发 / 强转弱拐点
    is_climax_transition = bool(
        not is_washout_bounce
        and (
            (prev_was_rally and breadth_plunge >= 24.0 and median_chg_pct <= -0.25)
            or (dd_risk in ("HIGH", "SEVERE") and (up_ratio_pct < 46.0 or median_chg_pct < 0.15))
            or (top_div and (up_ratio_pct < 48.0 or sh_chg1d < 0.0))
            or (sh_chg5d >= 2.6 and wick_drop >= 1.25 and up_ratio_pct < 45.0)
        )
    )

    # 3. 普涨共振期
    is_broad_rally = bool(
        not is_washout_bounce
        and not is_climax_transition
        and up_ratio_pct >= 65.0
        and median_chg_pct >= 0.80
    )

    # 4. 普跌下行 / 退潮杀跌期
    is_broad_selloff = bool(
        not is_washout_bounce
        and (
            up_ratio_pct <= 28.0
            or median_chg_pct <= -1.10
            or (structure == "DOWNTREND" and up_ratio_pct < 38.0 and median_chg_pct < -0.25)
        )
    )

    if is_washout_bounce:
        state = "WASHOUT_BOUNCE"
    elif is_broad_selloff:
        state = "BROAD_SELLOFF"
    elif is_climax_transition:
        state = "CLIMAX_TRANSITION"
    elif is_broad_rally:
        state = "BROAD_RALLY"
    else:
        state = "STRUCTURAL_ROTATION"

    # 对齐天时三档门禁与允许总仓上限 (0% / 40% / 80%)
    if state == "BROAD_SELLOFF" or (structure == "DOWNTREND" and not is_washout_bounce):
        risk_valve = "RED"
        regime_mode = "BEAR_STRICT"
        allowed_cap_pct = 0
        env_level = "BAD"
    elif state in ("CLIMAX_TRANSITION", "WASHOUT_BOUNCE") or structure == "RANGE" or dd_risk in ("HIGH", "SEVERE"):
        risk_valve = "YELLOW"
        regime_mode = "RANGE_SELECTIVE"
        allowed_cap_pct = 40
        env_level = "WARN"
    else:
        risk_valve = "GREEN"
        regime_mode = "BULL_NORMAL"
        allowed_cap_pct = 80
        env_level = "OK"

    meta = FIVE_STATE_META[state]
    return {
        "marketState": state,
        "stateLabel": meta["label"],
        "stateShort": meta["shortLabel"],
        "stateIcon": meta["icon"],
        "riskValve": risk_valve,
        "regimeMode": regime_mode,
        "envLevel": env_level,
        "allowedCapPct": allowed_cap_pct,
    }


def build_breadth_series_from_bars(
    index_bars_map: Dict[str, List[dict]],
    sample_bars_map: Dict[str, List[dict]],
    close_snapshots: Optional[Dict[str, Dict[str, Any]]] = None,
    *,
    max_days: int = 750,
) -> Dict[str, Any]:
    """纯函数：根据指数日K矩阵 + 样本股票日K矩阵 + 存量全市场快照，构建跨周期逐日五态宽度账本。"""
    sh_bars = _clean_bars(index_bars_map.get("sh000001") or [])
    if len(sh_bars) < 25:
        return {
            "ok": False,
            "totalDays": 0,
            "startDate": "",
            "endDate": "",
            "stateCounts": {},
            "days": [],
            "byDate": {},
        }

    pit_sh = _evaluate_index_pit_series(sh_bars)

    def _idx_chg_map(bars: Sequence[dict]) -> Dict[str, float]:
        cleaned = _clean_bars(bars)
        m: Dict[str, float] = {}
        for i in range(1, len(cleaned)):
            pc = cleaned[i - 1]["close"]
            if pc > 0:
                m[cleaned[i]["date"]] = round(((cleaned[i]["close"] - pc) / pc) * 100.0, 2)
        return m

    hs300_chg = _idx_chg_map(index_bars_map.get("sh000300") or [])
    csi1000_chg = _idx_chg_map(index_bars_map.get("sh000852") or [])
    cyb_chg = _idx_chg_map(index_bars_map.get("sz399006") or [])

    # 预计算样本池每个日期的截面涨跌幅分布
    cross_chgs: Dict[str, List[float]] = defaultdict(list)
    cross_zt: Dict[str, int] = defaultdict(int)
    cross_dt: Dict[str, int] = defaultdict(int)
    for tc, raw_sb in (sample_bars_map or {}).items():
        sb = _clean_bars(raw_sb)
        lim = 20.0 if tc[2:].startswith(("30", "688")) else 10.0
        for i in range(1, len(sb)):
            pc = sb[i - 1]["close"]
            if pc <= 0:
                continue
            chg = ((sb[i]["close"] - pc) / pc) * 100.0
            ds = sb[i]["date"]
            cross_chgs[ds].append(chg)
            if chg >= lim - 0.35:
                cross_zt[ds] += 1
            elif chg <= -(lim - 0.35):
                cross_dt[ds] += 1

    snaps = close_snapshots if close_snapshots is not None else {}
    target_bars = sh_bars[-max(20, int(max_days)) :]

    days_out: List[Dict[str, Any]] = []
    state_counts: Dict[str, int] = {k: 0 for k in FIVE_STATE_ORDER}
    cum_sh = 1.0
    cum_csi1000 = 1.0
    cum_median = 1.0

    for b in target_bars:
        ds = b["date"]
        idx_pit = pit_sh.get(ds) or {}
        sh_c1 = float(idx_pit.get("chg1d") or 0.0)
        csi_c1 = float(csi1000_chg.get(ds, sh_c1))
        hs_c1 = float(hs300_chg.get(ds, sh_c1))
        cyb_c1 = float(cyb_chg.get(ds, csi_c1))

        if ds in snaps:
            br = snaps[ds]
            source = br["source"]
            sample_cnt = br["sampleCount"]
            up_ratio = br["upRatioPct"]
            med_chg = br["medianChgPct"]
            mean_chg = br["meanChgPct"]
            zt_cnt = br["ztCount"]
            dt_cnt = br["dtCount"]
        elif len(cross_chgs.get(ds) or []) >= 15:
            chgs = cross_chgs[ds]
            sample_cnt = len(chgs)
            up_cnt = sum(1 for x in chgs if x > 0.0)
            source = "stratified_hist_klines"
            up_ratio = round((up_cnt / sample_cnt) * 100.0, 1)
            med_chg = round(statistics.median(chgs), 2)
            mean_chg = round(sum(chgs) / sample_cnt, 2)
            zt_cnt = cross_zt.get(ds, 0)
            dt_cnt = cross_dt.get(ds, 0)
        else:
            # 极端冷启动兜底：用中证1000与上证均幅线性映射（标注 index_proxy）
            source = "index_proxy"
            sample_cnt = 4
            blend = 0.65 * csi_c1 + 0.35 * sh_c1
            med_chg = round(blend, 2)
            mean_chg = round(blend, 2)
            up_ratio = round(max(5.0, min(95.0, 50.0 + blend * 16.0)), 1)
            zt_cnt = 0
            dt_cnt = 0

        cls = classify_five_state_day(
            up_ratio_pct=up_ratio,
            median_chg_pct=med_chg,
            idx_pit=idx_pit,
            prev_days=days_out,
        )
        st_key = cls["marketState"]
        state_counts[st_key] = state_counts.get(st_key, 0) + 1

        cum_sh *= 1.0 + sh_c1 / 100.0
        cum_csi1000 *= 1.0 + csi_c1 / 100.0
        cum_median *= 1.0 + med_chg / 100.0

        day_rec = {
            "date": ds,
            "source": source,
            "sampleCount": sample_cnt,
            "upRatioPct": up_ratio,
            "medianChgPct": med_chg,
            "meanChgPct": mean_chg,
            "ztCount": zt_cnt,
            "dtCount": dt_cnt,
            "shClose": idx_pit.get("close", b["close"]),
            "shChgPct": sh_c1,
            "hs300ChgPct": hs_c1,
            "csi1000ChgPct": csi_c1,
            "cybChgPct": cyb_c1,
            "indexStructure": idx_pit.get("structure", "RANGE"),
            "ddRisk": idx_pit.get("ddRisk", "NORMAL"),
            "ddCount": idx_pit.get("ddCount", 0),
            "ftdState": idx_pit.get("ftdState", "NONE"),
            "bottomDivergence": bool(idx_pit.get("bottomDivergence")),
            "topDivergence": bool(idx_pit.get("topDivergence")),
            "cumShNorm": round(cum_sh, 4),
            "cumCsi1000Norm": round(cum_csi1000, 4),
            "cumAllAMedianNorm": round(cum_median, 4),
            **cls,
        }
        days_out.append(day_rec)

    total_d = len(days_out)
    state_distribution = [
        {
            **FIVE_STATE_META[k],
            "days": state_counts.get(k, 0),
            "sharePct": round((state_counts.get(k, 0) / total_d) * 100.0, 1) if total_d > 0 else 0.0,
        }
        for k in FIVE_STATE_ORDER
    ]

    return {
        "ok": True,
        "updatedAt": cn_now_str(),
        "totalDays": total_d,
        "startDate": days_out[0]["date"] if days_out else "",
        "endDate": days_out[-1]["date"] if days_out else "",
        "latestRegime": days_out[-1] if days_out else None,
        "stateCounts": state_counts,
        "stateDistribution": state_distribution,
        "days": days_out,
        "byDate": {d["date"]: d for d in days_out},
    }


def load_saved_market_breadth(data_dir: Optional[str] = None) -> Optional[Dict[str, Any]]:
    fp = _breadth_ledger_path(data_dir)
    if not fp.exists():
        return None
    try:
        jd = json.loads(fp.read_text(encoding="utf-8"))
        if isinstance(jd, dict) and isinstance(jd.get("days"), list) and jd.get("days"):
            jd["byDate"] = {d["date"]: d for d in jd["days"] if isinstance(d, dict) and d.get("date")}
            return jd
    except Exception:
        pass
    return None


async def ensure_market_breadth_ledger(
    http_client: Optional[httpx.AsyncClient] = None,
    *,
    days: int = 700,
    universe_size: int = 180,
    force_refresh: bool = False,
    sample_bars_override: Optional[Dict[str, List[dict]]] = None,
    data_dir: Optional[str] = None,
    persist: bool = True,
    expected_end_date: Optional[str] = None,
) -> Dict[str, Any]:
    """确保本地存在覆盖近 2.5~3 年的全市场五态宽度账本，并按需安全持久化至 data/market_breadth_ledger.json。"""
    target_fp = _breadth_ledger_path(data_dir)
    lock = get_async_file_lock(target_fp)
    async with lock:
        existing_saved = await asyncio.to_thread(load_saved_market_breadth, data_dir)
        if not force_refresh and sample_bars_override is None:
            saved_end = str((existing_saved or {}).get("endDate") or "")[:10]
            date_fresh = (not expected_end_date) or (saved_end >= str(expected_end_date)[:10])
            if existing_saved and existing_saved.get("totalDays", 0) >= int(days * 0.85) and date_fresh:
                return existing_saved

        need_bars = max(days + 80, 760)
        close_client = http_client is None
        client = http_client or httpx.AsyncClient(
            timeout=httpx.Timeout(12.0),
            trust_env=False,
            headers={"User-Agent": "Mozilla/5.0"},
        )
        try:
            sem = asyncio.Semaphore(14)
            idx_tasks = [
                fetch_or_cache_symbol_bars(
                    client,
                    tc,
                    min_bars=need_bars,
                    persist=persist,
                    secid_override=secid,
                    latest_expected_date=expected_end_date,
                    sem=sem,
                    force_refresh=force_refresh,
                    data_dir=data_dir,
                )
                for tc, secid, _ in BENCHMARK_INDICES
            ]
            idx_results = await asyncio.gather(*idx_tasks, return_exceptions=True)
            index_bars_map: Dict[str, List[dict]] = {}
            for (tc, _, _), res in zip(BENCHMARK_INDICES, idx_results):
                index_bars_map[tc] = res if isinstance(res, list) else []

            close_snaps = await asyncio.to_thread(_load_close_snapshots_breadth)

            if sample_bars_override is not None:
                sample_bars_map = sample_bars_override
            else:
                # 只读补齐时，全市场收盘快照优先于样本统计，已覆盖的尾部日期无需逐股追拉。
                sample_end = next((
                    bar["date"] for bar in reversed(index_bars_map["sh000001"])
                    if persist or bar["date"] not in close_snaps
                ), None)
                sample_uni = await asyncio.to_thread(build_stratified_sample_universe, universe_size)
                s_tasks = [
                    fetch_or_cache_symbol_bars(
                        client,
                        item["tcode"],
                        min_bars=need_bars,
                        persist=persist,
                        sem=sem,
                        force_refresh=bool(force_refresh),
                        latest_expected_date=sample_end,
                        data_dir=data_dir,
                    )
                    for item in sample_uni
                ]
                s_results = await asyncio.gather(*s_tasks, return_exceptions=True)
                sample_bars_map = {
                    item["tcode"]: (res if isinstance(res, list) else [])
                    for item, res in zip(sample_uni, s_results)
                    if isinstance(res, list) and len(res) >= 30
                }
        finally:
            if close_client:
                await client.aclose()

        built = await asyncio.to_thread(
            build_breadth_series_from_bars,
            index_bars_map,
            sample_bars_map,
            close_snaps,
            max_days=days,
        )
        if built.get("ok") and persist and sample_bars_override is None:
            existing_days = int((existing_saved or {}).get("totalDays") or 0)
            # 防止短窗口试算请求（如 days=30）截断覆写全局长周期宽度账本
            if existing_days == 0 or int(built.get("totalDays") or 0) >= existing_days or days >= 500:
                to_save = {k: v for k, v in built.items() if k != "byDate"}
                await asyncio.to_thread(atomic_write_json, target_fp, to_save, indent=2)
        return built
