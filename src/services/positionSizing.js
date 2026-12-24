/* ============================================================
   建仓契约解析与 1R 以损定仓引擎 (positionSizing.js)
   统一服务于：QuickTModal 建仓弹窗、BattleCardGrid 算手数、TailSection 尾盘建仓、ledger.js 对账基准
   ============================================================ */

import { calculateAShareFees, resolveStockCategory } from './utils.js';
import { getCNClock, isAShareTradeDay } from './calendar.js';
import { DEFAULT_POS_RULES } from './risk.js';

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function resolveFiniteNum(val, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 统一解析任意股票身上的建仓契约（起爆潜伏 / 深跌抄底 / 尾盘隔夜 / 底仓做T）
 */
export function resolveStockTradePlan(stock = {}, calcSnap = null, posRules = null) {
  const rules = { ...DEFAULT_POS_RULES, ...(posRules || {}) };
  const cat = resolveStockCategory(stock);
  const ign = stock?.ignitionMeta || {};
  const strat = String(stock?.planStrategy || ign?.strategy || '').trim();
  const tag = String(stock?.strategyTag || '').trim();

  const isTail = cat === 'tail' || Boolean(stock?.isTailActive);
  const isDip = strat === 'bottom' || tag.includes('抄底');
  const isIgnition =
    !isTail &&
    (strat === 'ignition' ||
      isDip ||
      tag.includes('起爆') ||
      tag.includes('游龙') ||
      cat === 'short');

  const engine = isTail ? 'tail' : isIgnition ? 'ignition' : 'long';
  const refPrice = round2(
    +(ign?.refPrice || stock?.initialCost || stock?.cost || stock?.price || calcSnap?.inA || 0)
  );
  const rawStop =
    +(stock?.stopPrice || 0) ||
    +(stock?.manual?.stop || 0) ||
    +(ign?.stopPrice || 0) ||
    +(stock?.stop || 0) ||
    +(calcSnap?.slA || 0);
  const fallbackStopRatio = isTail ? 0.98 : isDip ? 0.94 : 0.955;
  const stopPrice = round2(rawStop > 0 ? rawStop : refPrice > 0 ? refPrice * fallbackStopRatio : 0);

  const rawTp1 = +(stock?.tp1 || 0) || +(ign?.targetPrice || 0) || +(calcSnap?.tp1 || 0);
  const rawTp2 = +(stock?.tp2 || 0) || +(ign?.targetPrice2 || 0) || +(calcSnap?.tp2 || 0);
  const tp1 = round2(rawTp1 > 0 ? rawTp1 : refPrice > 0 ? refPrice * (isTail ? 1.025 : 1.05) : 0);
  const tp2 = round2(rawTp2 > 0 ? rawTp2 : refPrice > 0 ? refPrice * (isTail ? 1.045 : 1.1) : 0);

  const defaultIgnDays = Math.max(2, Math.round(resolveFiniteNum(rules.ignitionMaxHoldDays, 5)));
  const maxHoldDays = isTail ? 1 : Math.max(1, parseInt(ign?.maxDays, 10) || defaultIgnDays);

  const sourceLabel = isTail
    ? '尾盘隔夜契约'
    : isDip
    ? '深跌抄底契约'
    : strat === 'ignition' || tag.includes('起爆') || tag.includes('游龙') || +(ign?.stopPrice || 0) > 0
    ? '横盘起爆契约'
    : cat === 'long'
    ? '稳健底仓契约'
    : '短线作战契约';

  return {
    engine,
    category: cat,
    sourceLabel,
    verdict: ign?.stageLabel || ign?.dipLabel || tag || sourceLabel,
    refPrice,
    stopPrice,
    tp1,
    tp2,
    maxHoldDays,
    hasExplicitContract: Boolean(
      isTail ||
        isDip ||
        strat === 'ignition' ||
        tag.includes('起爆') ||
        tag.includes('游龙') ||
        +(stock?.stopPrice || 0) > 0 ||
        +(ign?.stopPrice || 0) > 0
    ),
  };
}

function estimateAtr14Pct(stock) {
  const ks = Array.isArray(stock?._ks) ? stock._ks : [];
  if (ks.length < 6) return 0;
  const sl = ks.slice(-15);
  let sum = 0;
  let cnt = 0;
  for (let i = 1; i < sl.length; i += 1) {
    const pc = +sl[i - 1]?.close || +sl[i]?.open || 0;
    const hi = +sl[i]?.high || 0;
    const lo = +sl[i]?.low || 0;
    if (pc > 0 && hi > 0 && lo > 0) {
      sum += (Math.max(hi - lo, Math.abs(hi - pc), Math.abs(lo - pc)) / pc) * 100;
      cnt += 1;
    }
  }
  return cnt > 0 ? sum / cnt : 0;
}

export function maxAffordableLotsByCash(entryPx, cashLimit) {
  if (!(entryPx > 0) || !(cashLimit > 0)) return 0;
  let lots = Math.floor(cashLimit / (entryPx * 100));
  while (lots > 0) {
    const shares = lots * 100;
    const buyAmt = shares * entryPx;
    const fee = calculateAShareFees({ side: 'buy', buyAmt }).buyFee;
    if (buyAmt + fee <= cashLimit + 0.01) return shares;
    lots -= 1;
  }
  return 0;
}

/**
 * 1R 以损定仓 + 单票上限 + 天时总仓(严格尊重 0% 红灯空仓) + 可用现金(含A股手续费) + 交易日 14:30 前尾盘弹药预留
 */
export function computeOneRSizing({
  stock = null,
  calcSnap = null,
  entryPrice = 0,
  stopPrice = 0,
  totalAssets = 100000,
  availableCash = null,
  currentMktVal = 0,
  allowedCapPct = 80,
  posRules = null,
  riskPctOverride = null,
  tailReservePct = null,
  isTailBuy = false,
  now = null,
  nowMins = null,
} = {}) {
  const rules = { ...DEFAULT_POS_RULES, ...(posRules || {}) };
  const assets = Math.max(1, Number(totalAssets) || 100000);
  const plan = resolveStockTradePlan(stock || {}, calcSnap, rules);
  const ePx = Math.max(0.01, Number(entryPrice) || Number(stock?.price) || plan.refPrice || 1);

  const explicitStopNum = resolveFiniteNum(stopPrice, 0);
  const explicitStopInvalid = explicitStopNum > 0 && explicitStopNum >= ePx;
  const resolvedStop =
    explicitStopNum > 0 && explicitStopNum < ePx
      ? explicitStopNum
      : plan.stopPrice > 0 && plan.stopPrice < ePx
      ? plan.stopPrice
      : round2(ePx * (isTailBuy || plan.engine === 'tail' ? 0.98 : 0.955));

  const riskPct = Math.max(
    0.3,
    Math.min(5, resolveFiniteNum(riskPctOverride, resolveFiniteNum(rules.riskPerTradePct, 1.5)))
  );
  const oneRAmount = round2((assets * riskPct) / 100);

  const rawStopDistPct = Math.max(0, ((ePx - resolvedStop) / ePx) * 100);
  const atrPct = estimateAtr14Pct(stock);
  const minGapFloorPct = isTailBuy || plan.engine === 'tail' ? 2.0 : 3.0;
  const effRiskDistPct = Math.max(rawStopDistPct, atrPct * 0.5, minGapFloorPct);
  const effRiskPerShare = Math.max(0.01, ePx * (effRiskDistPct / 100));

  const oneRShares = Math.max(0, Math.floor(oneRAmount / effRiskPerShare / 100) * 100);
  const halfRShares = Math.max(0, Math.floor((oneRAmount * 0.5) / effRiskPerShare / 100) * 100);

  const existingStockVal = Math.max(
    0,
    (Number(stock?.shares) || 0) * (Number(stock?.price) || Number(stock?.cost) || ePx)
  );
  const singleMaxPct = Math.max(5, Math.min(100, resolveFiniteNum(rules.singleMaxPct, 30)));
  // 严格保留 0%（红灯空仓/天时观望上限），绝不因 falsy 回退到 80%
  const capPct = Math.max(0, Math.min(100, resolveFiniteNum(allowedCapPct, rules.greenMaxPct)));

  const singleCapAmt = Math.max(0, (assets * singleMaxPct) / 100 - existingStockVal);
  const totalCapAmt = Math.max(0, (assets * capPct) / 100 - Math.max(0, Number(currentMktVal) || 0));

  const singleCapShares = Math.floor(singleCapAmt / (ePx * 100)) * 100;
  const totalCapShares = Math.floor(totalCapAmt / (ePx * 100)) * 100;
  const hasCashLimit = availableCash !== null && availableCash !== undefined && Number.isFinite(Number(availableCash));
  const cashNum = hasCashLimit ? Math.max(0, Number(availableCash)) : Infinity;
  const cashCapShares = hasCashLimit ? maxAffordableLotsByCash(ePx, cashNum) : Infinity;

  const candidates = [
    { key: '1r', label: `1R以损定仓(${riskPct}%)`, shares: oneRShares },
    { key: 'single', label: `单票上限(${singleMaxPct}%)`, shares: singleCapShares },
    { key: 'total', label: `天时总仓(${capPct}%)`, shares: totalCapShares },
    ...(hasCashLimit ? [{ key: 'cash', label: '可用现金上限', shares: cashCapShares }] : []),
  ];
  candidates.sort((a, b) => a.shares - b.shares);
  const winner = candidates[0] || { key: '1r', label: '1R以损定仓', shares: 0 };
  const recommendedShares = Math.max(0, winner.shares);
  const maxAllowedShares = Math.max(
    0,
    Math.min(singleCapShares, totalCapShares, hasCashLimit ? cashCapShares : Infinity)
  );

  // 仅在交易日 14:30 前（或测试显式指定 nowMins 且未传入休市日期）提示尾盘隔夜预留弹药
  const ck = getCNClock(now || new Date());
  const tradeDayActive = now ? isAShareTradeDay(ck.dateStr) : (nowMins !== null ? true : isAShareTradeDay(ck.dateStr));
  const ckMins = nowMins !== null && Number.isFinite(Number(nowMins)) ? Number(nowMins) : ck.mins;
  const isBeforeTailWindow = tradeDayActive && ckMins < 870; // < 14:30
  const effTailReservePct = Math.max(
    0,
    Math.min(40, resolveFiniteNum(tailReservePct, resolveFiniteNum(rules.tailReservePct, 15)))
  );
  const tailReserveAmt = round2((assets * effTailReservePct) / 100);
  const tailAmmoGateActive = !isTailBuy && plan.engine !== 'tail' && isBeforeTailWindow && hasCashLimit && tailReserveAmt > 0;
  const safePreTailCash = hasCashLimit ? Math.max(0, cashNum - tailReserveAmt) : Infinity;
  const safePreTailShares = tailAmmoGateActive
    ? maxAffordableLotsByCash(ePx, safePreTailCash)
    : maxAllowedShares;
  const dipsIntoTailAmmo = tailAmmoGateActive && recommendedShares > safePreTailShares;

  const evalForQty = (qty) => {
    const q = Math.max(0, parseInt(qty, 10) || 0);
    const amt = q * ePx;
    const roundFee = q > 0 ? calculateAShareFees({ side: 'round', buyAmt: amt, sellAmt: q * resolvedStop }).totalFee : 0;
    const actualRiskAmt = q > 0 ? round2(q * Math.max(0, ePx - resolvedStop) + roundFee) : 0;
    const actualRiskR = oneRAmount > 0 ? round2(actualRiskAmt / oneRAmount) : 0;
    const tp1 = plan.tp1 > ePx ? plan.tp1 : round2(ePx * 1.05);
    const rrRatio = ePx > resolvedStop ? round2((tp1 - ePx) / (ePx - resolvedStop)) : 0;
    const qtyDipsIntoTailAmmo = tailAmmoGateActive && q > safePreTailShares;
    return { actualRiskAmt, actualRiskR, rrRatio, tp1, qtyDipsIntoTailAmmo };
  };

  return {
    plan,
    entryPrice: ePx,
    stopPrice: resolvedStop,
    explicitStopInvalid,
    stopDistPct: round2(rawStopDistPct),
    effRiskDistPct: round2(effRiskDistPct),
    riskPct,
    oneRAmount,
    oneRShares,
    halfRShares: Math.min(halfRShares, maxAllowedShares),
    recommendedShares,
    maxAllowedShares,
    limitingKey: winner.key,
    limitingLabel: winner.label,
    tailReservePct: effTailReservePct,
    tailReserveAmt,
    tailAmmoGateActive,
    safePreTailShares,
    dipsIntoTailAmmo,
    evalForQty,
  };
}
