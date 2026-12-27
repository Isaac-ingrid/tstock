/* ============================================================
   1R 以损定仓引擎 (positionSizing.js)
   契约解析与三因子策略已拆分至 positionPlan.js / positionPolicy.js，本文件保持 100% 向后兼容再导出
   ============================================================ */

import { calculateAShareFees } from './utils.js';
import { getCNClock, isAShareTradeDay } from './calendar.js';
import { DEFAULT_POS_RULES } from './risk.js';
import { resolveFiniteNum, resolveStockTradePlan, round2 } from './positionPlan.js';
import {
  deriveRotationGateFromSentiment,
  evaluateIgnitionAuctionGate,
  resolvePositionRMultiplier,
} from './positionPolicy.js';

export {
  resolveStockTradePlan,
  deriveRotationGateFromSentiment,
  evaluateIgnitionAuctionGate,
  resolvePositionRMultiplier,
};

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

export function oneRBudget(totalAssets, posRules, riskPctOverride = null) {
  const riskPct = Math.max(0.25, Math.min(5, resolveFiniteNum(riskPctOverride,
    resolveFiniteNum(posRules?.riskPerTradePct, DEFAULT_POS_RULES.riskPerTradePct))));
  return { riskPct, oneRAmount: round2(totalAssets * riskPct / 100) };
}

export function computeBackfilledBuyRisk({ price, qty, stopPrice, totalAssets, posRules, stock, isTailBuy } = {}) {
  const [entry, quantity, stop, assets] = [price, qty, stopPrice, totalAssets].map(Number);
  if (![entry, quantity, stop, assets].every(n => Number.isFinite(n) && n > 0) ||
      !Number.isInteger(quantity) || stop >= entry) return { ok: false };
  const sizing = computeOneRSizing({ stock, entryPrice: entry, stopPrice: stop, totalAssets: assets, posRules, isTailBuy });
  const usedRiskR = quantity * sizing.effRiskPerShare / sizing.oneRAmount;
  if (!Number.isFinite(usedRiskR) || usedRiskR <= 0) return { ok: false };
  return { ok: true, usedRiskR, stopPrice: stop, oneRAmount: sizing.oneRAmount };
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
 * 1R 以损定仓 + 五态门禁/L0~L3可信度/起爆竞价系数折算 + 单票上限 + 天时总仓(严格尊重 0% 红灯空仓) + 可用现金(含A股手续费) + 交易日 14:30 前尾盘弹药预留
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
  sentiment = null,
  wbLatest = null,
  trustGates = null,
  rMultiplier = null,
  auctionOpenPct = null,
  now = null,
  nowMins = null,
} = {}) {
  const rules = { ...DEFAULT_POS_RULES, ...(posRules || {}) };
  const assets = Math.max(1, Number(totalAssets) || 100000);
  const plan = resolveStockTradePlan(stock || {}, calcSnap, rules);
  const rawEntry = resolveFiniteNum(entryPrice, 0);
  const rawStockPx = resolveFiniteNum(stock?.price, 0);
  const ePx = Math.max(0.01, rawEntry > 0 ? rawEntry : rawStockPx > 0 ? rawStockPx : plan.refPrice > 0 ? plan.refPrice : 1);

  const hasExplicitStop = stopPrice !== null && stopPrice !== undefined && stopPrice !== '' && stopPrice !== 0;
  const explicitStopNum = resolveFiniteNum(stopPrice, NaN);
  const explicitStopInvalid =
    hasExplicitStop && (!Number.isFinite(explicitStopNum) || explicitStopNum < 0 || explicitStopNum >= ePx);
  const fallbackRatio = isTailBuy || plan.engine === 'tail' ? 0.98 : plan.strategyKey === 'steady' ? 0.93 : 0.955;
  const resolvedStop =
    Number.isFinite(explicitStopNum) && explicitStopNum > 0 && explicitStopNum < ePx
      ? explicitStopNum
      : plan.stopPrice > 0 && plan.stopPrice < ePx
      ? plan.stopPrice
      : round2(ePx * fallbackRatio);

  const { riskPct, oneRAmount } = oneRBudget(assets, rules, riskPctOverride);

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
  const hasCashLimit =
    availableCash !== null &&
    availableCash !== undefined &&
    availableCash !== '' &&
    Number.isFinite(Number(availableCash));
  const cashNum = hasCashLimit ? Math.max(0, Number(availableCash)) : Infinity;
  const cashCapShares = hasCashLimit ? maxAffordableLotsByCash(ePx, cashNum) : Infinity;

  const rPolicy = resolvePositionRMultiplier({
    stock,
    plan,
    calcSnap,
    sentiment,
    wbLatest,
    trustGates,
    explicitRMultiplier: rMultiplier,
    auctionOpenPct,
    now,
    nowMins,
  });
  const policyTargetShares =
    rPolicy.effectiveR <= 0
      ? 0
      : Math.max(0, Math.floor((oneRAmount * rPolicy.effectiveR) / effRiskPerShare / 100) * 100);

  const useExplicitBoost = rPolicy.hasContext && rPolicy.effectiveR > 1.0;
  const candidates = [
    useExplicitBoost
      ? { key: 'r_gate', label: `准入系数(${rPolicy.shortTag})`, shares: policyTargetShares }
      : { key: '1r', label: `1R以损定仓(${riskPct}%)`, shares: oneRShares },
    { key: 'single', label: `单票上限(${singleMaxPct}%)`, shares: singleCapShares },
    { key: 'total', label: `天时总仓(${capPct}%)`, shares: totalCapShares },
    ...(rPolicy.hasContext && rPolicy.effectiveR < 1.0
      ? [{ key: 'r_gate', label: `准入系数(${rPolicy.shortTag})`, shares: policyTargetShares }]
      : []),
    ...(hasCashLimit ? [{ key: 'cash', label: '可用现金上限', shares: cashCapShares }] : []),
  ];
  candidates.sort((a, b) => a.shares - b.shares);
  const winner = candidates[0] || { key: '1r', label: '1R以损定仓', shares: 0 };
  const recommendedShares = Math.max(0, winner.shares);
  const maxAllowedShares = Math.max(
    0,
    Math.min(singleCapShares, totalCapShares, hasCashLimit ? cashCapShares : Infinity)
  );

  const ck = getCNClock(now || new Date());
  const hasExplicitNowMins =
    nowMins !== null && nowMins !== undefined && nowMins !== '' && Number.isFinite(Number(nowMins));
  const tradeDayActive = now ? isAShareTradeDay(ck.dateStr) : hasExplicitNowMins ? true : isAShareTradeDay(ck.dateStr);
  const ckMins = hasExplicitNowMins ? Number(nowMins) : ck.mins;
  const isBeforeTailWindow = tradeDayActive && Number.isFinite(ckMins) && ckMins < 870; // < 14:30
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
    const exceedsEffectiveR =
      rPolicy.hasContext &&
      rPolicy.effectiveR < 1.0 &&
      q > 0 &&
      (rPolicy.effectiveR <= 0 ? true : actualRiskR > rPolicy.effectiveR + 0.15);
    return { actualRiskAmt, actualRiskR, rrRatio, tp1, qtyDipsIntoTailAmmo, exceedsEffectiveR };
  };

  return {
    plan,
    rPolicy,
    effectiveR: rPolicy.effectiveR,
    policyTargetShares: Math.min(policyTargetShares, maxAllowedShares),
    entryPrice: ePx,
    stopPrice: resolvedStop,
    explicitStopInvalid,
    stopDistPct: round2(rawStopDistPct),
    effRiskPerShare,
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
