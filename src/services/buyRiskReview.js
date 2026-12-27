import { computeBackfilledBuyRisk, oneRBudget } from './positionSizing.js';
import { stockRiskSector, resolveRiskSector } from './risk.js';
import { code6, dailyRiskContext, hasBuyRisk, isPureBuy } from './preTradeGuard.js';

export const strategyNames = {
  steady: '稳健', short: '短线', ignition: '起爆', bottom: '抄底', tail: '尾盘', board: '打板',
};

export const needsRiskReview = row => isPureBuy(row) && !hasBuyRisk(row);

export function riskDraft(row, stock, pending = false) {
  return {
    riskStrategy: row.riskStrategy || (row.dir === '尾盘买入' ? 'tail' : stock?.planStrategy) || '',
    riskSector: resolveRiskSector(row.riskSector) || stockRiskSector(stock),
    riskSource: pending ? 'pending' : row.riskSource || 'confirmed_stop',
    stopPrice: row.stopPrice || '',
    manualR: row.riskSource === 'manual_r' ? row.usedRiskR : '',
    riskReason: row.riskReason || '',
  };
}

export function reviewBuyRisk(row, draft, { totalAssets, posRules, pool, tailActives, logs }) {
  const stock = [...pool, ...tailActives].find(s => code6(s.code) === code6(row.code));
  const { riskStrategy, riskSource } = draft;
  const riskSector = resolveRiskSector(draft.riskSector);
  const riskReason = String(draft.riskReason || '').trim();
  const manual = riskSource === 'manual_r';
  if (riskSource === 'pending') return { pending: true, fields: { riskStrategy, riskSector } };
  if (!Object.hasOwn(strategyNames, riskStrategy)) return { error: '请确认本笔买入策略' };
  if (!(Number.isFinite(totalAssets) && totalAssets > 0)) return { error: '请先核实账户总资产' };
  const result = manual
    ? { usedRiskR: Number(draft.manualR), stopPrice: null, ...oneRBudget(totalAssets, posRules) }
    : computeBackfilledBuyRisk({ price: row.buy, qty: row.qty, stopPrice: draft.stopPrice,
        totalAssets, posRules, stock, isTailBuy: row.dir === '尾盘买入' || riskStrategy === 'tail' });
  const { usedRiskR, oneRAmount, stopPrice } = result;
  if (!Number.isFinite(usedRiskR) || usedRiskR <= 0 || !(oneRAmount > 0))
    return { error: manual ? '人工确认占用 R 必须为有限正数' : '止损价须大于零且低于成交价' };
  if (manual && !riskReason) return { error: '请说明无法还原止损的原因及占用 R 的依据' };
  const others = logs.filter(x => row.eventId ? x.eventId !== row.eventId : row.id == null || x.id !== row.id);
  const context = dailyRiskContext(others, row.date, riskStrategy, riskSector, usedRiskR);
  return {
    fields: { riskStrategy, riskSector, riskSource, riskReason, stopPrice, usedRiskR, oneRAmount },
    remaining: 2 - context.usedTotalR - usedRiskR,
    strategyRemaining: 1.5 - context.usedStrategyR - usedRiskR,
    incomplete: context.missingRiskLog,
  };
}

export function applyLogUpdate(logs, updated, riskOnly = false) {
  const matches = row => updated.eventId ? row.eventId === updated.eventId : row.id === updated.id;
  const hits = logs.filter(matches);
  if (hits.length !== 1) return null;
  const original = hits[0];
  if (riskOnly && (!hasBuyRisk(updated) || ['code', 'date', 'buy', 'sell', 'qty'].some(
    field => original[field] !== updated[field]))) return null;
  const fields = riskOnly ? Object.fromEntries(['usedRiskR', 'riskStrategy', 'riskSector', 'stopPrice',
    'oneRAmount', 'riskSource', 'riskConfirmedAt', 'riskReason'].map(k => [k, updated[k]])) : updated;
  return logs.map(row => row === original ? { ...row, ...fields, eventId: row.eventId || updated.eventId } : row);
}
