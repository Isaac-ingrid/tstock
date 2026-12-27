/* ============================================================
   双引擎持仓生命周期、分时 SOP 与实盘 R 倍数成绩单 (tradingLifecycle.js)
   引擎 A：横盘起爆潜伏 + 持仓日内做T降本（时间止损 + 零风险安全垫）
   引擎 B：尾盘隔夜突击 + T+1早盘冲高兑现（截止时刻锁 + 禁水下正T）
   ============================================================ */

import { inventoryStatus } from './inventory.js';
import { resolveStockCategory } from './utils.js';
import { getCNClock, isAShareTradeDay } from './calendar.js';
import { DEFAULT_POS_RULES, SYSTEM_VIOLATION_TAGS } from './risk.js';
import { resolveStockTradePlan } from './positionSizing.js';

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function resolveFiniteNum(val, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function stepIsoDay(dateStr, delta) {
  const dt = new Date(`${dateStr}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

function formatMinsHHMM(mins) {
  const m = Math.max(0, Math.min(1439, Math.round(Number(mins) || 630)));
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function logChronoKey(lg) {
  const d = String(lg?.date || '0000-00-00').slice(0, 10);
  const t = String(lg?.time || '00:00').slice(0, 5);
  const id = String(lg?.id ?? 0).padStart(16, '0');
  return `${d} ${t} ${id}`;
}

function sortLogsDesc(logs = []) {
  return [...(logs || [])].filter(Boolean).sort((a, b) => (logChronoKey(a) < logChronoKey(b) ? 1 : -1));
}

/**
 * 计算从建仓交易日到目标日期之间经历的 A 股真实交易日天数（剔除周末与法定节假日）
 * 建仓当日 = 0（T+0 锁仓）；次一交易日 = 1（T+1 解锁）；满 5 个交易日 = 5
 */
export function countHeldTradeDays(entryDateStr, todayDateStr) {
  const start = String(entryDateStr || '').trim().slice(0, 10);
  const end = String(todayDateStr || '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return 0;
  if (end <= start) return 0;
  let cur = start;
  let days = 0;
  for (let i = 0; i < 180; i += 1) {
    cur = stepIsoDay(cur, 1);
    if (isAShareTradeDay(cur)) days += 1;
    if (cur >= end) break;
  }
  return days;
}

function inferEntryFromLogs(code6, tradeLogs = []) {
  const sorted = sortLogsDesc(tradeLogs);
  for (const lg of sorted) {
    const c = String(lg.code || lg.stock?.match(/\d{6}/)?.[0] || '').padStart(6, '0');
    if (c !== code6) continue;
    if (lg.dir === '清仓卖出' || lg.dir === '尾盘平仓' || lg.dir === '尾盘出清') break;
    if (lg.dir === '买入建仓' || lg.dir === '尾盘买入' || lg.dir === '底仓建仓') {
      return { entryDate: String(lg.date || '').slice(0, 10), initialCost: +lg.buy || 0 };
    }
  }
  return { entryDate: '', initialCost: 0 };
}

/**
 * 评估持仓生命周期纪律锁：
 * - 尾盘隔夜仓：T+0锁仓 / T+1 兑现窗 / 超 cutoff 滞留红牌 + 禁水下正T
 * - 起爆潜伏仓：潜伏第 D/N 日时间止损 + 做T降本安全垫（需真实做T覆盖初始风险且现价高于止损）+ 交易日未平正T联动 inventoryStatus
 */
export function evaluateHoldingLifecycle(stock, { tradeLogs = [], now = new Date(), calcSnap = null, posRules = null } = {}) {
  const shares = Math.max(0, Number(stock?.shares) || 0);
  if (!stock || shares <= 0) return null;

  const rules = { ...DEFAULT_POS_RULES, ...(posRules || {}) };
  const ck = getCNClock(now);
  const isTradeDayNow = isAShareTradeDay(ck.dateStr);
  const code6 = String(stock.code || '').padStart(6, '0');
  const plan = resolveStockTradePlan(stock, calcSnap, rules);
  const inferred = inferEntryFromLogs(code6, tradeLogs);
  const entryDate = String(stock.buyDate || stock.entryDate || stock.date || inferred.entryDate || '').slice(0, 10);
  const heldTradeDays = entryDate ? countHeldTradeDays(entryDate, ck.dateStr) : 0;

  const px = Math.max(0, Number(stock.price) || Number(stock.cost) || 0);
  const cost = Math.max(0, Number(stock.cost) || px);
  const initialCost = Math.max(cost, Number(stock.initialCost) || inferred.initialCost || cost);
  const floatPct = cost > 0 && px > 0 ? round2(((px - cost) / cost) * 100) : 0;

  if (plan.engine === 'tail') {
    const cutoffMins = Math.min(895, Math.max(580, Math.round(resolveFiniteNum(rules.tailExitCutoffMins, 630))));
    const cutoffTxt = formatMinsHHMM(cutoffMins);
    let phase = 'T1_CASH_OUT';
    let tone = 'warn';
    let badge = '⚡ 隔夜T+1兑现窗';
    let text = `建议 ${cutoffTxt} 前冲高 ¥${plan.tp1.toFixed(2)} 分批止盈，破 ¥${plan.stopPrice.toFixed(2)} 果断了结回笼现金`;

    if (entryDate && heldTradeDays === 0) {
      phase = 'T0_LOCKED';
      tone = 'info';
      badge = '🌙 尾盘新仓·明日兑现';
      text = `今日尾盘建仓 T+1 锁仓中，次一交易日 09:30~${cutoffTxt} 盯紧 ¥${plan.tp1.toFixed(2)} 冲高兑现`;
    } else if (heldTradeDays > 1 || (heldTradeDays === 1 && isTradeDayNow && ck.mins >= cutoffMins)) {
      phase = 'TAIL_OVERDUE';
      tone = 'risk';
      badge = heldTradeDays > 1 ? `🚨 隔夜超期滞留(${heldTradeDays}日)` : `🚨 已过${cutoffTxt}兑现窗`;
      text = '尾盘隔夜快刀严禁被动熬成波段股东，严禁水下补仓做正T，请择机平仓释放机动现金';
    }

    return {
      engine: 'tail',
      phase,
      tone,
      badge,
      text,
      entryDate,
      heldTradeDays,
      maxHoldDays: 1,
      forbidPositiveT: true,
      timeStopDue: phase === 'TAIL_OVERDUE',
      zeroRiskAchieved: false,
      tCushionPerShare: 0,
      unclosedShares: 0,
      plan,
    };
  }

  // 起爆潜伏 / 波段做T持仓
  const tCushionPerShare = round2(Math.max(0, initialCost - cost));
  const initialRiskPerShare = Math.max(0.01, initialCost - plan.stopPrice);
  // 零风险安全垫必须同时满足：现价仍在硬止损上方 + 当前成本 <= 硬止损 + 纯做T累计降本覆盖初始止损宽度（防止破位补仓拉低均价误判）
  const zeroRiskAchieved = Boolean(
    plan.stopPrice > 0 &&
      px > plan.stopPrice &&
      cost > 0 &&
      cost <= plan.stopPrice &&
      tCushionPerShare >= Math.max(0.02, round2(initialRiskPerShare - 0.005))
  );

  // 统一复用 inventoryStatus 计算当日真实未平正T敞口（非交易日不报警）
  const tStatus = isTradeDayNow ? inventoryStatus(stock, tradeLogs, ck.dateStr) : null;
  const unclosedShares = isTradeDayNow ? Math.max(0, Number(tStatus?.unclosedShares) || 0) : 0;
  const unclosedWarn = isTradeDayNow && unclosedShares > 0 && ck.mins >= 865;

  const timeStopGainGate = Math.max(0, resolveFiniteNum(rules.ignitionTimeStopGainPct, 5.0));
  const timeStopDue = plan.engine === 'ignition' && heldTradeDays >= plan.maxHoldDays && floatPct < timeStopGainGate;
  const tp1Reached = plan.tp1 > 0 && px >= plan.tp1;

  // 稳健底仓 (plan.engine === 'long') 因果 MA60 中长线趋势防守（替代15日机械时间止损）
  // 严格对齐 K 线日期：当 _ks 末根尚不含当日实时 K 线时，prevClose/prevMa60 取 T-1 末根而非 T-2 倒数第二根
  let ma60 = 0;
  let ma60Label = 'MA60';
  let ma60TrendBroken = false;
  if (plan.engine === 'long') {
    const ks = Array.isArray(stock._ks) ? stock._ks.filter((b) => Number(b?.close) > 0) : [];
    const lastBarDate = String(ks[ks.length - 1]?.date || '').slice(0, 10);
    const hasTodayBar = Boolean(lastBarDate && lastBarDate === ck.dateStr);
    if (ks.length >= 60) {
      const curClose = px > 0 ? px : Number(ks[ks.length - 1].close);
      if (hasTodayBar) {
        const w60 = ks.slice(-60);
        ma60 = round2(w60.reduce((sum, b) => sum + Number(b.close), 0) / w60.length);
        const prev60Slice = ks.slice(Math.max(0, ks.length - 61), ks.length - 1);
        const prevMa60 =
          prev60Slice.length >= 20
            ? prev60Slice.reduce((sum, b) => sum + Number(b.close), 0) / prev60Slice.length
            : ma60;
        const prevClose = ks.length >= 2 ? Number(ks[ks.length - 2].close) : curClose;
        const twoDayBreak = curClose < ma60 * 0.99 && prevClose < prevMa60 * 0.99;
        const deepSingleBreak = curClose < ma60 * 0.975;
        ma60TrendBroken = Boolean(ma60 > 0 && (twoDayBreak || deepSingleBreak));
      } else {
        // 末根是 T-1（昨日收盘），把今日实时价拼为当日收盘与 T-1 构成连续两日判定
        const prev60Slice = ks.slice(-60);
        const prevMa60 = prev60Slice.reduce((sum, b) => sum + Number(b.close), 0) / prev60Slice.length;
        const prevClose = Number(ks[ks.length - 1].close);
        const cur59Sum = ks.slice(-59).reduce((sum, b) => sum + Number(b.close), 0);
        ma60 = round2((cur59Sum + curClose) / 60);
        const twoDayBreak = curClose < ma60 * 0.99 && prevClose < prevMa60 * 0.99;
        const deepSingleBreak = curClose < ma60 * 0.975;
        ma60TrendBroken = Boolean(ma60 > 0 && (twoDayBreak || deepSingleBreak));
      }
    } else if (Number(stock.ma60) > 0) {
      ma60 = round2(Number(stock.ma60));
      ma60TrendBroken = Boolean(px > 0 && px < ma60 * 0.975);
    } else if (ks.length >= 20) {
      const winLen = ks.length;
      ma60Label = `MA${winLen}`;
      const curClose = px > 0 ? px : Number(ks[ks.length - 1].close);
      ma60 = round2(ks.reduce((sum, b) => sum + Number(b.close), 0) / winLen);
      const prevClose = hasTodayBar ? Number(ks[ks.length - 2].close) : Number(ks[ks.length - 1].close);
      const twoDayBreak = curClose < ma60 * 0.99 && prevClose < ma60 * 0.99;
      const deepSingleBreak = curClose < ma60 * 0.975;
      ma60TrendBroken = Boolean(ma60 > 0 && (twoDayBreak || deepSingleBreak));
    }
  }

  let phase = 'HOLD_LURK';
  let tone = 'info';
  let badge =
    plan.engine === 'ignition'
      ? `⏱ 潜伏 ${heldTradeDays}/${plan.maxHoldDays} 日`
      : ma60 > 0
      ? `📐 沿${ma60Label}(¥${ma60.toFixed(2)})趋势持有`
      : '🔄 底仓做T中';
  let text =
    tCushionPerShare > 0
      ? `做T累计降本 ¥${tCushionPerShare.toFixed(2)}/股（初始 ¥${initialCost.toFixed(2)} → 现均价 ¥${cost.toFixed(2)}）`
      : plan.engine === 'long' && ma60 > 0
      ? `触及 T1(¥${plan.tp1.toFixed(2)}) 先锁半仓推保本，余仓沿 MA60(¥${ma60.toFixed(2)}) 趋势防守（硬止损 ¥${plan.stopPrice.toFixed(2)}）`
      : `围绕分时均线高抛低吸磨低成本，硬防守线 ¥${plan.stopPrice.toFixed(2)}`;

  if (stock.tp1Triggered && +stock.effectiveStop > 0) {
    const effectiveStop = Math.max(+stock.effectiveStop, plan.stopPrice || 0);
    const breached = px > 0 && px <= effectiveStop;
    phase = breached ? 'TP1_STOP_ALERT' : 'TP1_FILLED';
    tone = breached ? 'risk' : 'safe';
    badge = breached ? '⚠️ 跌至保本防守线' : 'TP1 已兑现 · 保本止损';
    text = `TP1 已兑现 ${stock.tp1FilledQty} 股，保本止损 ¥${effectiveStop.toFixed(2)}${breached ? '，请立即核对可卖数量并执行防守' : '，余仓继续跟踪'}`;
    if (unclosedWarn) text += `，另有 ${unclosedShares} 股未平T`;
  } else if (unclosedWarn) {
    phase = 'UNCLOSED_T_WARN';
    tone = 'risk';
    badge = `⚠️ 未平T敞口 ${unclosedShares}股`;
    text = '14:55 前须平出当日正T多买筹码，严防做T做反变成隔夜重仓';
  } else if (ma60TrendBroken) {
    phase = 'MA60_TREND_BROKEN';
    tone = 'risk';
    badge = `📐 跌破MA60(¥${ma60.toFixed(2)})趋势线`;
    text = `稳健底仓现价(¥${px.toFixed(2)})已有效跌破 MA60 中期生命线，建议按趋势纪律减仓/换股防守`;
  } else if (timeStopDue) {
    phase = 'TIME_STOP_DUE';
    tone = 'warn';
    badge = `⏰ 潜伏满 ${heldTradeDays}/${plan.maxHoldDays} 日未爆`;
    text = `已达最长潜伏观察期（当前浮盈 ${floatPct >= 0 ? '+' : ''}${floatPct}% < ${timeStopGainGate}%），建议逢高换股避免僵尸锁仓`;
  } else if (tp1Reached) {
    phase = 'TP1_REACHED';
    tone = 'safe';
    badge = `🏹 已达 T1(¥${plan.tp1.toFixed(2)})`;
    text =
      plan.engine === 'long' && ma60 > 0
        ? `建议兑现半仓锁利并将防守线上移至保本价 ¥${cost.toFixed(2)}，余仓沿 MA60(¥${ma60.toFixed(2)}) 格局趋势`
        : `建议兑现半仓锁利，剩余底仓防守线上移至保本价 ¥${cost.toFixed(2)} 博弈主升`;
  } else if (zeroRiskAchieved) {
    phase = 'ZERO_RISK_CUSHION';
    tone = 'safe';
    badge = '🛡️ 零风险安全垫达成';
    text = `做T已将成本(¥${cost.toFixed(2)})磨至硬止损线(¥${plan.stopPrice.toFixed(2)})下方，可从容格局主升浪`;
  }

  return {
    engine: plan.engine,
    phase,
    tone,
    badge,
    text,
    entryDate,
    heldTradeDays,
    maxHoldDays: plan.maxHoldDays,
    forbidPositiveT: false,
    timeStopDue,
    ma60,
    effectiveStop: stock.tp1Triggered ? Math.max(+stock.effectiveStop || 0, plan.stopPrice) : plan.stopPrice,
    ma60TrendBroken,
    unclosedWarn,
    unclosedShares,
    zeroRiskAchieved,
    tCushionPerShare,
    initialCost,
    plan,
  };
}

/**
 * 全天 4 时段作战 SOP 导航与待办统计（严格识别休市日，统一未平T口径）
 */
export function resolveDailyExecutionPhase({
  now = new Date(),
  pool = [],
  tailActives = [],
  tradeLogs = [],
  totalAssets = 100000,
  cash = 0,
  posRules = null,
  tailReservePct = null,
} = {}) {
  const rules = { ...DEFAULT_POS_RULES, ...(posRules || {}) };
  const ck = getCNClock(now);
  const isTradeDayNow = isAShareTradeDay(ck.dateStr);
  const assets = Math.max(1, Number(totalAssets) || 100000);
  const effReservePct = Math.max(0, Math.min(40, resolveFiniteNum(tailReservePct, resolveFiniteNum(rules.tailReservePct, 15))));
  const targetTailAmmo = round2((assets * effReservePct) / 100);

  let pendingTailExitCount = 0;
  let overdueTailCount = 0;
  let timeStopCount = 0;
  let unclosedTCount = 0;
  let zeroRiskCount = 0;

  const activeTails = (tailActives || []).filter((t) => t && t.status !== 'closed' && (+t.shares || 0) > 0);
  const activeTailCodes = new Set();
  activeTails.forEach((t) => {
    const c6 = String(t.code || '').padStart(6, '0');
    activeTailCodes.add(c6);
    const lc = evaluateHoldingLifecycle({ ...t, isTailActive: true, entryDate: t.buyDate || t.entryDate || t.date }, { tradeLogs, now, posRules: rules });
    if (lc && lc.phase !== 'T0_LOCKED') pendingTailExitCount += 1;
    if (lc && lc.phase === 'TAIL_OVERDUE') overdueTailCount += 1;
  });

  (pool || []).forEach((s) => {
    if (!s || !(+s.shares > 0)) return;
    const lc = evaluateHoldingLifecycle(s, { tradeLogs, now, posRules: rules });
    if (!lc) return;
    const c6 = String(s.code || '').padStart(6, '0');
    if (lc.engine === 'tail' && !activeTailCodes.has(c6)) {
      if (lc.phase !== 'T0_LOCKED') pendingTailExitCount += 1;
      if (lc.phase === 'TAIL_OVERDUE') overdueTailCount += 1;
    }
    if (lc.timeStopDue && lc.engine !== 'tail') timeStopCount += 1;
    if (lc.unclosedShares > 0) unclosedTCount += 1;
    if (lc.zeroRiskAchieved) zeroRiskCount += 1;
  });

  let phaseKey = 'POST_REVIEW';
  let phaseLabel = '盘后复盘与契约整理';
  let sopHint = '核对今日双引擎 R 倍数账单，检查潜伏池去弱留强与明日硬止损线';

  if (!isTradeDayNow) {
    phaseKey = 'MARKET_CLOSED';
    phaseLabel = '休市复盘与下日计划';
    sopHint = '当前为周末/法定休市日：复盘双引擎 R 账单与违纪标签，整理下个交易日的起爆观察池与硬止损线';
  } else if (ck.mins >= 555 && ck.mins < 615) {
    phaseKey = 'MORNING_CASH_OUT';
    phaseLabel = '09:15-10:15 早盘兑现与竞价确认窗';
    sopHint = '先清昨日尾盘隔夜仓回笼现金；起爆观察股仅在 09:25 竞价 0%~+2.5% 红开达标时等回踩低吸（绿开直接放弃），持仓急拉先打倒T';
  } else if (ck.mins >= 615 && ck.mins < 865) {
    phaseKey = 'MIDDAY_T_AND_CONFIRM';
    phaseLabel = '10:15-14:25 做T降本与点火确认窗';
    sopHint = '起爆持仓等缩量回踩接回倒T/轻仓正T磨低成本；观察池仅在放量点火或回踩买区企稳时按 1R 定仓入场';
  } else if (ck.mins >= 865 && ck.mins <= 902) {
    phaseKey = 'TAIL_DECISION';
    phaseLabel = '14:25-15:00 尾盘清敞口与隔夜突击窗';
    sopHint = '先平清日内未结正T敞口与到期僵尸潜伏仓，再用预留机动现金精选 ≤1 只尾盘黑马隔夜';
  } else if (ck.mins < 555) {
    phaseKey = 'PRE_MARKET';
    phaseLabel = '盘前 3 分钟作战定策';
    sopHint = '确认今日天时总仓上限、隔夜尾盘待兑现名单与起爆潜伏硬止损线，盘中只按触发器执行';
  }

  return {
    phaseKey,
    phaseLabel,
    sopHint,
    isTradeDayNow,
    pendingTailExitCount,
    overdueTailCount,
    timeStopCount,
    unclosedTCount,
    zeroRiskCount,
    tailReservePct: effReservePct,
    ignitionMaxHoldDays: Math.min(15, Math.max(2, Math.round(resolveFiniteNum(rules.ignitionMaxHoldDays, 5)))),
    targetTailAmmo,
    cashAvailable: Math.max(0, Number(cash) || 0),
    tailAmmoReady: Math.max(0, Number(cash) || 0) >= targetTailAmmo * 0.8,
  };
}

/**
 * 双引擎实盘成绩单（按时间倒序归类，剥离长线底仓卖出，支持单笔固化 1R 与可调缩量预警阈值）
 */
export function computeDualEngineScorecard(tradeLogs = [], { pool = [], totalAssets = 100000, posRules = null } = {}) {
  const rules = { ...DEFAULT_POS_RULES, ...(posRules || {}) };
  const assets = Math.max(1, Number(totalAssets) || 100000);
  const riskPct = Math.max(0.3, Math.min(5, resolveFiniteNum(rules.riskPerTradePct, 1.5)));
  const currentOneR = Math.max(1, round2((assets * riskPct) / 100));
  const freezeWindow = Math.min(15, Math.max(3, Math.round(resolveFiniteNum(rules.scorecardFreezeWindow, 5))));
  const freezeAvgR = Math.min(0, Math.max(-1.0, resolveFiniteNum(rules.scorecardFreezeAvgR, -0.2)));

  const tailCodeSet = new Set();
  const shortCodeSet = new Set();
  const longCodeSet = new Set();
  (pool || []).forEach((s) => {
    if (!s) return;
    const c6 = String(s.code || '').padStart(6, '0');
    const cat = resolveStockCategory(s);
    if (cat === 'tail') tailCodeSet.add(c6);
    else if (cat === 'long') longCodeSet.add(c6);
    else shortCodeSet.add(c6);
  });

  const buckets = {
    ignitionSwing: [],
    intradayT: [],
    tailOvernight: [],
    longSwing: [],
  };
  let cleanNet = 0;
  let cleanCount = 0;
  let violatedNet = 0;
  let violatedCount = 0;
  let hasHistoricalFallbackR = false;

  const sorted = sortLogsDesc(tradeLogs);
  for (const lg of sorted) {
    const dir = String(lg.dir || '').trim();
    const isOpeningOnly =
      dir === '买入建仓' || dir === '买入加仓' || dir === '直接买入' || dir === '底仓建仓' || dir === '尾盘买入';
    if (isOpeningOnly) continue;
    const net = Number(lg.net);
    if (!Number.isFinite(net)) continue;

    const tags = Array.isArray(lg.mistakeTags)
      ? lg.mistakeTags
      : Array.isArray(lg.mistakes)
      ? lg.mistakes
      : [];
    const hasViolation = tags.some((t) => SYSTEM_VIOLATION_TAGS.has(t));
    if (hasViolation) {
      violatedCount += 1;
      violatedNet += net;
    } else {
      cleanCount += 1;
      cleanNet += net;
    }

    const logOneR = Number(lg.oneRAmount) > 0 ? Number(lg.oneRAmount) : currentOneR;
    if (!(Number(lg.oneRAmount) > 0)) hasHistoricalFallbackR = true;
    const entry = { net, r: net / logOneR };

    const code6 = String(lg.code || lg.stock?.match(/\d{6}/)?.[0] || '').padStart(6, '0');
    const bmSrc = String(lg.systemBenchmark?.source || lg.basis || '');
    const isTailClose =
      dir === '尾盘平仓' || dir === '尾盘出清' || bmSrc.includes('尾盘') || tailCodeSet.has(code6);
    const isIgnitionClose =
      bmSrc.includes('起爆') ||
      bmSrc.includes('抄底') ||
      bmSrc.includes('短线') ||
      lg.track === 'short_swing' ||
      shortCodeSet.has(code6);

    if (dir === '正T' || dir === '倒T') {
      buckets.intradayT.push(entry);
    } else if (isTailClose) {
      buckets.tailOvernight.push(entry);
    } else if (isIgnitionClose && lg.track !== 'long_t') {
      buckets.ignitionSwing.push(entry);
    } else if (lg.track === 'long_t' || bmSrc.includes('稳健') || bmSrc.includes('底仓') || longCodeSet.has(code6)) {
      buckets.longSwing.push(entry);
    } else {
      // 历史未标注轨道的短线卖出默认归入短线波段而非丢弃
      buckets.ignitionSwing.push(entry);
    }
  }

  const summarize = (arr) => {
    const count = arr.length;
    if (count === 0) {
      return { count: 0, wins: 0, winRate: null, netSum: 0, totalR: 0, avgR: null, recentAvgR: null, freezeWarn: false };
    }
    const wins = arr.filter((x) => x.net > 0).length;
    const netSum = round2(arr.reduce((a, x) => a + x.net, 0));
    const totalR = round2(arr.reduce((a, x) => a + x.r, 0));
    const avgR = round2(totalR / count);
    const recent = arr.slice(0, freezeWindow);
    const recentAvgR = recent.length >= freezeWindow ? round2(recent.reduce((a, x) => a + x.r, 0) / recent.length) : null;
    return {
      count,
      wins,
      winRate: round2((wins / count) * 100),
      netSum,
      totalR,
      avgR,
      recentAvgR,
      freezeWarn: recentAvgR !== null && recentAvgR < freezeAvgR,
    };
  };

  const ignitionSwing = summarize(buckets.ignitionSwing);
  const intradayT = summarize(buckets.intradayT);
  const tailOvernight = summarize(buckets.tailOvernight);
  const longSwing = summarize(buckets.longSwing);

  return {
    riskPct,
    oneRAmount: currentOneR,
    freezeWindow,
    freezeAvgR,
    hasHistoricalFallbackR,
    ignitionSwing,
    intradayT,
    engineATotalNet: round2(ignitionSwing.netSum + intradayT.netSum),
    engineATotalR: round2(ignitionSwing.totalR + intradayT.totalR),
    tailOvernight,
    longSwing,
    discipline: {
      cleanCount,
      cleanNet: round2(cleanNet),
      violatedCount,
      violatedNet: round2(violatedNet),
    },
  };
}
