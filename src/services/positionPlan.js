/* ============================================================
   建仓契约解析基础模块 (positionPlan.js)
   无环依赖基石：供 positionPolicy.js、positionSizing.js 共用
   ============================================================ */

import { protectedStop } from './inventory.js';
import { resolveStockCategory } from './utils.js';
import { DEFAULT_POS_RULES } from './risk.js';

export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function resolveFiniteNum(val, fallback) {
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
  // 若用户已显式切为长线底仓 (cat === 'long')，不因残留 planStrategy / ignitionMeta.stopPrice 误归回短线/起爆/抄底/打板
  const isDip = cat !== 'long' && (strat === 'bottom' || tag.includes('抄底'));
  const isBoard =
    cat !== 'long' && !isTail && !isDip && (strat === 'board' || tag.includes('打板') || tag.includes('连板'));
  const isExplicitShort = strat === 'short';
  const isExplicitIgn =
    cat !== 'long' &&
    !isExplicitShort &&
    !isDip &&
    !isBoard &&
    (strat === 'ignition' || tag.includes('起爆') || tag.includes('游龙') || +(ign?.stopPrice || 0) > 0);
  const isIgnition =
    !isTail &&
    (isExplicitIgn || isDip || isBoard || cat === 'short');

  const strategyKey = isTail
    ? 'tail'
    : isDip
    ? 'bottom'
    : isBoard
    ? 'board'
    : isExplicitIgn
    ? 'ignition'
    : cat === 'long' || strat === 'steady'
    ? 'steady'
    : 'short';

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
  const fallbackStopRatio = isTail
    ? 0.98
    : strategyKey === 'steady'
    ? 0.93
    : isDip
    ? 0.94
    : 0.955;
  const stopPrice = round2(protectedStop(stock, rawStop > 0 ? rawStop : refPrice > 0 ? refPrice * fallbackStopRatio : 0));

  const rawTp1 = +(stock?.tp1 || 0) || +(ign?.targetPrice || 0) || +(calcSnap?.tp1 || 0);
  const rawTp2 = +(stock?.tp2 || 0) || +(ign?.targetPrice2 || 0) || +(calcSnap?.tp2 || 0);
  const tp1 = round2(
    rawTp1 > 0 ? rawTp1 : refPrice > 0 ? refPrice * (isTail ? 1.025 : strategyKey === 'steady' ? 1.048 : 1.05) : 0
  );
  const tp2 = round2(
    rawTp2 > 0 ? rawTp2 : refPrice > 0 ? refPrice * (isTail ? 1.045 : strategyKey === 'steady' ? 1.15 : 1.1) : 0
  );

  const defaultIgnDays = Math.max(2, Math.round(resolveFiniteNum(rules.ignitionMaxHoldDays, 5)));
  const maxHoldDays = isTail
    ? 1
    : strategyKey === 'steady'
    ? 60
    : Math.max(1, parseInt(ign?.maxDays, 10) || defaultIgnDays);

  const sourceLabel = isTail
    ? '尾盘隔夜契约'
    : isDip
    ? '深跌抄底契约'
    : isBoard
    ? '连板打板契约'
    : isExplicitIgn
    ? '横盘起爆契约'
    : cat === 'long' || strategyKey === 'steady'
    ? '稳健底仓契约'
    : '短线作战契约';

  return {
    engine,
    strategyKey,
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
        isBoard ||
        isExplicitIgn ||
        +(stock?.stopPrice || 0) > 0 ||
        +(ign?.stopPrice || 0) > 0
    ),
  };
}
