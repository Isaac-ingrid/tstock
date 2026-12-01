"""backend/data_contract.py

通用交易数据契约（参考 tradermonty/claude-trading-skills 的 evaluation_coverage + data_provenance 标准）：
1. evaluation_coverage：严格区分「有效筛除（evaluated）」与「缺数据/限流无法评估（not_evaluated + 原因分类）」，
   杜绝把上游限流导致的 0 只候选误判为「今日全市场无机会」。
2. data_provenance：显式声明数据来源、截止日期、复权口径、是否 point-in-time、是否含退市股（幸存者偏差透明度）与降级状态。
"""

from __future__ import annotations

import datetime
from typing import Any, Dict, Optional

from .trade_calendar import CN_TZ

COVERAGE_SCHEMA_VERSION = "1.0"
PROVENANCE_SCHEMA_VERSION = "1.0"

REASON_LABELS_ZH: Dict[str, str] = {
    "kline_fetch_failed": "日K拉取失败",
    "insufficient_bars": "历史K线不足",
    "quote_fetch_failed": "行情快照缺失",
    "notice_fetch_failed": "公告排雷超时",
    "upstream_degraded": "主数据源降级兜底",
    "fallback_snapshot_used": "回退历史缓存快照",
    "universe_empty": "上游种子池为空",
    "missing_ohlcv_field": "关键OHLCV字段缺失",
    "capped_by_budget": "受扫描预算截断",
    "unclassified_skipped": "其他原因未评估",
}


def build_evaluation_coverage(
    universe_size: int,
    evaluated: int,
    not_evaluated_reasons: Optional[Dict[str, int]] = None,
    *,
    label: str = "",
) -> Dict[str, Any]:
    """
    构造严格满足不变量 `evaluated + not_evaluated == universe_size` 的覆盖率契约。
    verdict 规则：
      - not_evaluable: universe_size == 0 或 evaluated == 0
      - complete:      universe_size > 0 且 not_evaluated == 0
      - partial:       universe_size > 0 且 0 < evaluated < universe_size
    """
    ev = max(0, int(evaluated))
    clean_reasons: Dict[str, int] = {}
    for k, v in (not_evaluated_reasons or {}).items():
        cnt = int(v or 0)
        if cnt > 0:
            clean_reasons[str(k)] = cnt

    not_ev = sum(clean_reasons.values())
    uni = max(0, int(universe_size))

    if uni > ev + not_ev:
        rem = uni - (ev + not_ev)
        clean_reasons["unclassified_skipped"] = clean_reasons.get("unclassified_skipped", 0) + rem
        not_ev += rem
    elif uni < ev + not_ev:
        uni = ev + not_ev

    if uni == 0 or ev == 0:
        verdict = "not_evaluable"
    elif not_ev == 0:
        verdict = "complete"
    else:
        verdict = "partial"

    coverage_pct = round((ev / uni) * 100.0, 1) if uni > 0 else 0.0

    reason_parts = [
        f"{REASON_LABELS_ZH.get(k, k)} {v}"
        for k, v in sorted(clean_reasons.items(), key=lambda kv: -kv[1])
    ]
    prefix = f"{label}：" if label else ""
    if verdict == "complete":
        summary_text = f"{prefix}完整评估 {ev}/{uni}（100%）"
    elif verdict == "partial":
        r_txt = "、".join(reason_parts[:3]) if reason_parts else "部分未评估"
        summary_text = f"{prefix}部分评估 {ev}/{uni}（{coverage_pct:.1f}%，未评估 {not_ev}：{r_txt}）"
    else:
        r_txt = "、".join(reason_parts[:3]) if reason_parts else "无有效样本"
        summary_text = f"{prefix}不可评估（0/{uni}，{r_txt}）"

    return {
        "schema_version": COVERAGE_SCHEMA_VERSION,
        "universe_size": uni,
        "evaluated": ev,
        "not_evaluated": not_ev,
        "not_evaluated_reasons": clean_reasons,
        "verdict": verdict,
        "coveragePct": coverage_pct,
        "summaryText": summary_text,
    }


def build_data_provenance(
    *,
    provider: str,
    endpoint: str,
    as_of: str,
    adjusted: bool = True,
    point_in_time: bool = False,
    survivorship_bias_free: bool = False,
    degraded: bool = False,
    notes: str = "",
    timezone: str = "Asia/Shanghai",
) -> Dict[str, Any]:
    """构造显式数据溯源契约，标明来源、时点、复权与幸存者偏差边界。"""
    retrieved_at = datetime.datetime.now(CN_TZ).isoformat(timespec="seconds")
    return {
        "schema_version": PROVENANCE_SCHEMA_VERSION,
        "provider": str(provider or "unknown"),
        "endpoint": str(endpoint or ""),
        "retrieved_at": retrieved_at,
        "as_of": str(as_of or ""),
        "timezone": timezone,
        "adjusted": bool(adjusted),
        "point_in_time": bool(point_in_time),
        "survivorship_bias_free": bool(survivorship_bias_free),
        "degraded": bool(degraded),
        "notes": str(notes or ""),
    }
