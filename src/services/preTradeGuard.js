import { isValidAShareLot } from './utils.js';
import { getAllowedPosCap } from './risk.js';
import { resolvePositionRMultiplier } from './positionPolicy.js';

export const FEED_TTL = 5 * 60 * 1000;
export function feedMeta(meta, now) {
  const age = now - meta?.lastUpdatedAt;
  const isStale = !meta?.loaded || !!meta.error || !Number.isFinite(meta.lastUpdatedAt)
    || !Number.isFinite(now) || age < 0 || age >= FEED_TTL;
  return { ...meta, isStale };
}

// A pure decision. Recording an external broker correction is a separate audited flow.
export function checkPreTrade({ kind, qty, price, cash, outflow, inventory, conflict, quoteStale,
  sentiment, trustGates, stock, wbLatest, trustGateMeta, sentimentMeta, now,
  totalAssets, marketValue, posRules }) {
  const deny = reason => ({ ok: false, reason });
  const sell = kind === 'sell';
  const paired = kind === '正T' || kind === '倒T';
  if (!sell && !paired && kind !== 'buy') return deny('未知交易类型');
  if (!(Number.isFinite(price) && price > 0)) return deny('请填写有效成交价');
  const available = inventory?.sellableShares || 0;
  if ((sell || paired) && (!(qty > 0) || qty > available))
    return deny(`T+1 锁仓，当前可卖 ${available} 股，请核对交割单`);
  if (!isValidAShareLot(qty, { allowOddSell: sell, sellableShares: available }))
    return deny('股数不符合整手或余股一次卖出规则');
  if (sell) return { ok: true };
  if (quoteStale) return deny('行情已过期，请刷新后再开仓');
  if (conflict) return deny('云金库未就绪或存在冲突，请先对账，仅允许减仓');
  if (!Number.isFinite(cash) || !Number.isFinite(outflow) || outflow < 0 || cash < outflow)
    return deny('可用现金不足或未确认');
  if (feedMeta(trustGateMeta, now).isStale || feedMeta(sentimentMeta, now).isStale)
    return deny('策略信任门控或天时数据未就绪、过期，暂停新增风险');
  const cap = getAllowedPosCap(sentiment, posRules);
  if (cap.isDegraded) return deny(cap.label);
  if (!(cap.capPct > 0)) return deny('天时仓位上限未就绪或禁止新开仓');
  const policy = resolvePositionRMultiplier({ stock, sentiment, wbLatest, trustGates, now: new Date(now) });
  if (!(policy.effectiveR > 0)) return deny(policy.reason || '策略禁止新增风险');
  if (kind !== '倒T' && !(marketValue + price * qty <= totalAssets * cap.capPct / 100 + 1e-6))
    return deny('本次买入超过天时总仓上限');
  return { ok: true };
}
