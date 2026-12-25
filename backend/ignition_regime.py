from __future__ import annotations

"""
起爆挖掘·天时模式判定与滞回过滤引擎 (backend/ignition_regime.py)

从 backend/ignition.py 抽离独立的纯决策逻辑与天时预取模块，控制主文件体积并提供高杠杆决策空间测试接缝：
1. fetch_macro_context: 并发拉取天时/主线，超时平滑降级同日有效缓存；
2. resolve_market_regime: 统一映射 BEAR_STRICT / RANGE_SELECTIVE / BULL_NORMAL 三档天时模式；
3. apply_regime_hysteresis_filter: 结合实时涨跌校正点火状态、严进宽出滞回留存、严格区分「急拉分流(EXTENDED)」与「弱势/高危过滤(filteredOut)」，并标记 RISK_VETO 杜绝公告雷误标 EXTENDED。
"""

import asyncio
from typing import Any, Dict, List, Set, Tuple

import httpx

from .ignition_session import (
    HYSTERESIS_RULES,
    get_macro_fallback,
    update_macro_fallback,
)


async def fetch_macro_context(
    http_client: httpx.AsyncClient,
    trade_date: str,
    timeout_sec: float = 3.5,
) -> Tuple[Dict[str, Any], str, Dict[str, dict], Dict[str, dict], str]:
    """拉取第一步「天时」与第二步「热点主线」，超时/失败时复用同日最近一次有效缓存。"""
    theme_by_code: Dict[str, dict] = {}
    theme_by_name: Dict[str, dict] = {}
    macro_timing: Dict[str, Any] = {}
    risk_valve = "GREEN"
    try:
        from .limitup import get_limitup_pool
        lu_res = await asyncio.wait_for(get_limitup_pool(http_client=http_client), timeout=timeout_sec)
        sent_obj = (lu_res or {}).get("sentiment") or {}
        risk_valve = str(sent_obj.get("riskValve") or "GREEN")
        macro_timing = (lu_res or {}).get("macroTiming") or sent_obj.get("macroTiming") or {}
        for th in (((lu_res or {}).get("mainThemes") or {}).get("themes") or []):
            t_info = {
                "name": th.get("name", ""),
                "cycleStage": th.get("cycleStage", "MAIN_RISE"),
                "cycleStageLabel": th.get("cycleStageLabel", "🔥 主线共振"),
            }
            if t_info["name"]:
                theme_by_name[t_info["name"]] = t_info
            for m in (th.get("stocks") or []):
                mc = str(m.get("code") or "").zfill(6)
                if mc and mc not in theme_by_code:
                    theme_by_code[mc] = t_info
        if macro_timing.get("structure"):
            await update_macro_fallback(trade_date, macro_timing, risk_valve, theme_by_code, theme_by_name)
            return macro_timing, risk_valve, theme_by_code, theme_by_name, "live"
    except Exception:
        pass

    fb = await get_macro_fallback(trade_date)
    if fb is not None:
        return (
            fb["macroTiming"],
            fb["riskValve"],
            fb["themeByCode"],
            fb["themeByName"],
            "cached_fallback",
        )
    return {}, "GREEN", {}, {}, "default_empty"


def resolve_market_regime(macro_timing: Dict[str, Any], risk_valve: str) -> Dict[str, Any]:
    """根据大盘结构、情绪风控阀与欧奈尔派发密度，判定天时过滤模式。"""
    macro_struct = str(macro_timing.get("structure") or "RANGE")
    macro_struct_lbl = str(macro_timing.get("structureLabel") or "震荡结构")
    sh_chg_1d = float(macro_timing.get("anchorChg") or 0.0)
    sh_chg_5d = float(macro_timing.get("anchorChg5d") or 0.0)
    sh_bot_div = bool(macro_timing.get("bottomDivergence"))
    sh_top_div = bool(macro_timing.get("topDivergence"))
    oneil_regime = macro_timing.get("oneilRegime")
    worst_dd_risk = str((oneil_regime or {}).get("worstDistributionRisk") or "UNAVAILABLE")

    if macro_struct == "DOWNTREND" or risk_valve == "RED":
        mode = "BEAR_STRICT"
        label = "🎯 指数底背离·逆势严选窗口" if sh_bot_div else "🛡️ 大盘下行·逆势严选模式"
        advice = (
            "上证处于下跌结构但已现底背离止跌信号：已开启逆势严选过滤跟跌杂毛，仅保留跑赢指数且站稳MA20的活口，等放量阳线右侧试错"
            if sh_bot_div
            else "上证处于下跌结构/退潮期：大势不对操作白费！系统已自动开启硬过滤剔除普通缩量跟跌股，禁左侧早潜伏，仅留逆势抗跌活口等右侧放量确认（或切看方向二深跌龙头）"
        )
    elif macro_struct == "RANGE" or risk_valve == "YELLOW" or sh_top_div or worst_dd_risk in ("HIGH", "SEVERE"):
        mode = "RANGE_SELECTIVE"
        label = "🟠 派发预警·去弱留强模式" if worst_dd_risk in ("HIGH", "SEVERE") else "⚖️ 大盘震荡·去弱留强模式"
        advice = (
            f"宽基指数近25日放量派发偏密（{(oneil_regime or {}).get('summary', '')}）：自动收紧为去弱留强模式，严控追高，仅留主线抗跌活口"
            if worst_dd_risk in ("HIGH", "SEVERE")
            else "指数处于箱体震荡或分歧期：已自动剔除破位弱势股，优先聚焦热点主线内超额抗跌且站稳MA20的四星以上标的"
        )
    else:
        mode = "BULL_NORMAL"
        label = "🔥 大盘顺势·常态起爆模式"
        advice = "上证上升结构与情绪共振：可围绕前排主线震仓/粘合标的回踩均线积极布局"

    rotation_rule_hint = (
        "680日回溯验证严选：聚焦热点主线或 RS5d≥+1.5%、起爆分≥80 且处于震仓点火或 RS5d≥+0.8% 的抗跌前排，规避5日时间止损磨损"
        if mode != "BULL_NORMAL"
        else "680日回溯顺风窗口：主线前排震仓与均线粘合标的均可按 1R 标准契约回踩布局"
    )

    return {
        "mode": mode,
        "label": label,
        "advice": advice,
        "rotationRuleHint": rotation_rule_hint,
        "indexStructure": macro_struct,
        "indexStructureLabel": macro_struct_lbl,
        "riskValve": risk_valve,
        "shChg1d": sh_chg_1d,
        "shChg5d": sh_chg_5d,
        "bottomDivergence": sh_bot_div,
        "oneilRegime": oneil_regime,
    }


def apply_regime_hysteresis_filter(
    qualified: List[dict],
    *,
    baseline_codes: Set[str],
    hysteresis_codes: Set[str],
    failure_reasons: Dict[str, Tuple[str, str]],
    regime_mode: str,
    regime_label: str,
    sh_chg_1d: float,
    sh_chg_5d: float,
) -> Tuple[List[dict], List[dict], int, int]:
    """
    执行天时自适应过滤、严进宽出滞回与急拉分流（纯函数）：
    返回 (filtered_qual, extended_candidates, weak_filtered_out_cnt, extended_diverted_cnt)。
    - 高风险公告雷记 RISK_VETO，绝不误标 EXTENDED；
    - 急拉偏离（chg >= 8.5% 或三模式下 PULLBACK_RISK）统一分流至 extended_candidates，不计入“跟跌杂毛淘汰数”；
    - 使用实时价格与涨跌幅校正 isIntradayIgniting，消除 120s 缓存 K 线与 4s 实时价背离。
    """
    filtered_qual: List[dict] = []
    extended_candidates: List[dict] = []
    weak_filtered_out_cnt = 0
    extended_diverted_cnt = 0

    for item in qualified:
        c_code = item["code"]
        in_base = c_code in baseline_codes
        used_hyst = c_code in hysteresis_codes

        rs_5d = round(float(item.get("chg5d") or 0.0) - sh_chg_5d, 2)
        rs_1d = round(float(item.get("chg") or 0.0) - sh_chg_1d, 2)
        hl_3d = bool(item.get("higherLow3d", True))
        ma5_val = float(item.get("ma5") or 0.0)
        ma20_val = float(item.get("ma20") or 0.0)
        px_val = float(item.get("price") or 0.0)
        chg_val = float(item.get("chg") or 0.0)
        abv_20 = (px_val >= ma20_val * 0.995) if ma20_val > 0 else bool(item.get("aboveMa20", True))
        abv_20_hyst = (px_val >= ma20_val * HYSTERESIS_RULES["ma20_tol_baseline"]) if ma20_val > 0 else abv_20

        # 用实时报价二次校正点火与右侧确认状态：若实时已转跌或跌破 5 日线，撤销旧 K 线缓存上的点火标记
        live_bullish = bool(chg_val >= 0.8 and (ma5_val <= 0 or px_val >= ma5_val * 0.995))
        if item.get("isIntradayIgniting") and not live_bullish:
            item["isIntradayIgniting"] = False

        rt_conf = bool(
            (chg_val >= 0.8 and px_val >= ma5_val * 0.998 and item.get("rightSideConfirm"))
            or (chg_val >= 1.2 and px_val >= ma5_val * 0.998)
        )
        is_resilient = bool((rs_5d >= 2.5 and hl_3d and abv_20) or (rs_5d >= 4.0 and abv_20))

        item["rs5d"] = rs_5d
        item["rs1d"] = rs_1d
        item["isResilient"] = is_resilient
        item["rightSideConfirm"] = rt_conf

        # 公告高风险硬否决优先于急拉分流（避免公告雷暴拉被标成“已拉升勿追”）
        if regime_mode == "BEAR_STRICT" and item.get("riskLevel") == "高风险":
            weak_filtered_out_cnt += 1
            if in_base:
                failure_reasons[c_code] = ("RISK_VETO", "触发近35日高风险公告雷，强制移出")
            continue

        # 当日暴拉接近涨停（>= 8.5%）或已进入急拉防回调（PULLBACK_RISK）统一分流至“已拉升偏离·勿追”
        if chg_val >= HYSTERESIS_RULES["extended_chg_pct"]:
            extended_diverted_cnt += 1
            extended_candidates.append({
                **item,
                "sessionStatusReason": f"今日急拉 {chg_val:+.2f}%（偏离5日线 {float(item.get('biasMa5') or 0.0):+.1f}%），已脱离横盘潜伏买点，切勿追高",
            })
            continue

        if item["stage"] == "PULLBACK_RISK":
            extended_diverted_cnt += 1
            extended_candidates.append({
                **item,
                "sessionStatusReason": f"试盘后偏离5日线 {float(item.get('biasMa5') or 0.0):+.1f}%（累计距板 {float(item.get('gainSinceZt') or 0.0):+.1f}%），已拉升偏离潜伏买点，切勿追高",
            })
            continue

        if regime_mode == "BEAR_STRICT":
            if item["stage"] == "DIGESTING" and not (is_resilient and rt_conf):
                weak_filtered_out_cnt += 1
                if in_base:
                    failure_reasons[c_code] = ("INVALIDATED", f"大盘切入「{regime_label}」，非震仓/粘合且缺右侧确认，暂移出活跃区")
                continue
            vol_r = float(item.get("volShrinkRatio") or 1.0)
            if vol_r > 0.65 and not item.get("isIntradayIgniting"):
                if in_base and vol_r <= HYSTERESIS_RULES["bear_vol_shrink_baseline"]:
                    used_hyst = True
                else:
                    weak_filtered_out_cnt += 1
                    if in_base:
                        failure_reasons[c_code] = ("INVALIDATED", f"退潮严选要求缩量 <=65%（当前 {vol_r * 100:.0f}%），移出活跃区")
                    continue
            floor_v = float(item.get("supportFloor") or 0.0)
            floor_ok = px_val >= floor_v * 1.00
            floor_hyst_ok = px_val >= floor_v * HYSTERESIS_RULES["bear_floor_tol_baseline"]
            if not abv_20 or not floor_ok:
                if in_base and abv_20_hyst and floor_hyst_ok:
                    used_hyst = True
                else:
                    weak_filtered_out_cnt += 1
                    if in_base:
                        failure_reasons[c_code] = ("INVALIDATED", f"跌破MA20或试盘防守线 ¥{floor_v:.2f}，退潮严选移出")
                    continue
            if rs_5d < 2.0 or (not hl_3d and rs_1d < 1.5):
                if in_base and rs_5d >= HYSTERESIS_RULES["bear_rs5d_min_baseline"] and (hl_3d or rs_1d >= 0.5):
                    used_hyst = True
                else:
                    weak_filtered_out_cnt += 1
                    if in_base:
                        failure_reasons[c_code] = ("INVALIDATED", f"5日相对大盘超额回落至 {rs_5d:+.1f}%，未达退潮逆势活口门槛")
                    continue
            if rt_conf:
                item["entryMode"] = "RIGHT_CONFIRMED"
                item["entryModeLabel"] = "✅ 右侧阳线确认"
                item["stageTip"] = (
                    f"【逆势抗跌·5日跑赢指数 {rs_5d:+.1f}%】已站稳MA20且今日放量收阳站上5日线右侧确认，"
                    f"弱势市仅宜轻仓试错，跌破 ¥{item['supportFloor']} 无条件离场"
                )
                item["ignitionScore"] = min(100, int(item["ignitionScore"]) + 5)
            else:
                item["entryMode"] = "WAIT_RIGHT_SIGNAL"
                item["entryModeLabel"] = "⏳ 禁早潜伏·等右侧阳线"
                item["stageTip"] = (
                    f"【大盘下行禁左侧早潜伏·5日超额 {rs_5d:+.1f}%】虽逆势护盘未破位，"
                    f"但须等日内放量站上5日线(¥{item['ma5']})拐头再右侧介入"
                )
        elif regime_mode == "RANGE_SELECTIVE":
            if not abv_20 and rs_5d < 0.0:
                if in_base and (abv_20_hyst or rs_5d >= HYSTERESIS_RULES["range_rs5d_min_baseline"]):
                    used_hyst = True
                else:
                    weak_filtered_out_cnt += 1
                    if in_base:
                        failure_reasons[c_code] = ("INVALIDATED", f"跌破20日线且5日跑输指数 ({rs_5d:+.1f}%)，震荡去弱留强移出")
                    continue
            item["entryMode"] = "RIGHT_CONFIRMED" if rt_conf else "PULLBACK_OR_RIGHT"
            item["entryModeLabel"] = "✅ 右侧转强" if rt_conf else "👀 回踩均线等拐头"
            if is_resilient:
                item["ignitionScore"] = min(100, int(item["ignitionScore"]) + 4)
        else:
            item["entryMode"] = "RIGHT_CONFIRMED" if rt_conf else "NORMAL_AMBUSH"
            item["entryModeLabel"] = "✅ 右侧点火" if rt_conf else "🎯 缩量潜伏窗口"

        # 挂载 680 日回溯验证的「结构分化期/拐点期真主线强RS严选准入」标记（不破坏既有基准池滞回留存）
        is_main_th = bool(item.get("isMainTheme"))
        ig_sc = float(item.get("ignitionScore") or 0.0)
        is_shk_ready = str(item.get("stage") or "") == "SHAKEOUT_READY" or bool(item.get("isIntradayIgniting"))
        is_climax_or_def = bool(
            str(item.get("marketState") or "") in ("CLIMAX_TRANSITION", "WASHOUT_BOUNCE")
            or regime_mode == "BEAR_STRICT"
        )
        if is_climax_or_def:
            rot_qualified = bool(
                (is_main_th and rs_5d >= 1.2 and ig_sc >= 82.0)
                or (is_shk_ready and rs_5d >= 1.5 and ig_sc >= 82.0)
            )
        else:
            rot_qualified = bool((is_main_th or rs_5d >= 1.5) and ig_sc >= 80.0 and (is_shk_ready or rs_5d >= 0.8))
        item["rotationStrictQualified"] = rot_qualified
        if rot_qualified:
            item["rotationGateTag"] = "🎯 分化严选达标"
            item["rotationGateReason"] = (
                f"命中 680 日验证分化期正期望准入：{'主线共振' if is_main_th else f'强抗跌 RS5d {rs_5d:+.1f}%'} + "
                f"评分 {ig_sc:.0f}≥80 + {'震仓点火' if is_shk_ready else '跑赢大盘拒绝跟跌'}"
            )
        else:
            item["rotationGateTag"] = "⚠️ 分化慎入·防时间止损" if regime_mode != "BULL_NORMAL" else "顺势观察"
            item["rotationGateReason"] = (
                f"未达分化期严选门槛（需主线或RS5d≥+1.5% [当前{rs_5d:+.1f}%]、评分≥80 [当前{ig_sc:.0f}] 且RS5d≥+0.8%/震仓），"
                "震荡分化市易陷入5日时间止损磨损，建议等放量点火右侧确认"
            )

        item["retainedByHysteresis"] = used_hyst
        filtered_qual.append(item)

    return filtered_qual, extended_candidates, weak_filtered_out_cnt, extended_diverted_cnt
