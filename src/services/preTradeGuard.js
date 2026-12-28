import { resolveIgnitionSubtype } from './positionPolicy.js';
import { isValidAShareLot } from './utils.js';
import { getAllowedPosCap, evaluatePilotEligibility, PILOT_POS_RULES, DEFAULT_POS_RULES, resolveRiskSector, stockRiskSector } from './risk.js';
import { resolvePositionRMultiplier, computeOneRSizing, resolveStockTradePlan } from './positionSizing.js';

export const FEED_TTL = 5 * 60 * 1000;
export function feedMeta(meta, now) {
  const age = now - meta?.lastUpdatedAt;
  const isStale = !meta?.loaded || meta.isStale === true || !!meta.error || !Number.isFinite(meta.lastUpdatedAt)
    || !Number.isFinite(now) || age < 0 || age >= FEED_TTL;
  return { ...meta, isStale, degradationLevel: isStale ? 'BLOCKED' : meta.degradationLevel || 'NORMAL' };
}

export function checkDailyRisk({ usedStrategyR = 0, usedTotalR = 0, requestedR,
  strategyMaxR = 1.5, totalMaxR = 2, sectorOccupied = false, missingRiskLog = false }) {
  if (missingRiskLog) return { ok: false, reason: '今日存在未记录风险额度的买入/导入流水，请先核对当日风险预算' };
  if (sectorOccupied) return { ok: false, reason: '同行业已有持仓或今日已开仓' };
  if (![usedStrategyR, usedTotalR, requestedR, strategyMaxR, totalMaxR].every(x => Number.isFinite(x) && x >= 0)
      || requestedR <= 0) return { ok: false, reason: '当日风险预算数据无效' };
  const remainingR = Math.max(0, Math.min(strategyMaxR - usedStrategyR, totalMaxR - usedTotalR));
  return requestedR > remainingR + 1e-10
    ? { ok: false, remainingR, reason: '超出同日共享风险预算，剩余 ' + remainingR.toFixed(3) + 'R，请缩量' }
    : { ok: true, remainingR };
}

export const code6 = code => String(code ?? '').trim().replace(/^(sh|sz|bj)|\.(sh|sz|bj)$/gi, '').padStart(6, '0');
export const isOpenHolding = h => h?.status !== 'closed' && +h?.shares > 0;
export const isPureBuy = log => +log?.buy > 0 && !(+log?.sell > 0);
export const hasBuyRisk = log => ['number', 'string'].includes(typeof log?.usedRiskR) &&
  Number.isFinite(+log.usedRiskR) && +log.usedRiskR > 0;

export function orderAccount(cash, pool, tails, code, price) {
  const openHoldings = [...pool.filter(isOpenHolding),
    ...tails.filter(isOpenHolding).map(t => ({ ...t, isTailActive: true }))];
  const same = openHoldings.filter(h => code6(h.code) === code6(code));
  const value = rows => rows.reduce((n, h) => n + h.shares * (+h.price || +h.cost || price || 0), 0);
  const marketValue = Math.round(value(openHoldings) * 100) / 100;
  const existingShares = same.reduce((n, h) => n + Number(h.shares), 0);
  const cost = same.reduce((n, h) => n + h.shares * (+h.cost || 0), 0);
  const stops = same.map(h => Math.max(+h.effectiveStop || 0, resolveStockTradePlan(h).stopPrice));
  return { openHoldings, marketValue, cash, totalAssets: Math.round((cash + marketValue) * 100) / 100,
    existingShares, existingCost: existingShares ? cost / existingShares : 0,
    existingStockValue: value(same), prevStopPrice: Math.max(0, ...stops) };
}

export function entryCapPct(sentiment, posRules, sentimentMeta) {
  const { capPct } = getAllowedPosCap(sentiment, { ...DEFAULT_POS_RULES, ...posRules });
  return sentimentMeta?.degradationLevel === 'LIMITED_SENTIMENT'
    ? Math.min(capPct, posRules?.yellowMaxPct ?? 50) : capPct;
}

export function dailyRiskContext(logs, date, strategy, sector, requestedR, openHoldings = [], code = '') {
  const buys = logs.filter(x => x?.date === date && isPureBuy(x));
  const known = buys.filter(hasBuyRisk);
  const risk = list => list.reduce((sum, x) => sum + Number(x.usedRiskR), 0);
  const industry = resolveRiskSector(sector);
  const same = x => Boolean(code) && code6(x.code || x.stock?.match?.(/[0-9]{6}/)?.[0]) === code6(code);
  const occupied = industry && (
    buys.some(x => !same(x) && stockRiskSector(x) === industry) ||
    openHoldings.some(h => isOpenHolding(h) && !same(h) && stockRiskSector(h) === industry)
  );
  return { requestedR, usedTotalR: risk(known), usedSymbolR: risk(known.filter(same)),
    missingRiskLog: known.length !== buys.length,
    usedStrategyR: risk(known.filter(x => !x.riskStrategy || x.riskStrategy === strategy)),
    sectorOccupied: Boolean(occupied) };
}

// A pure decision. Recording an external broker correction is a separate audited flow.
export function checkPreTrade({ kind, qty, price, cash, outflow, inventory, conflict, quoteStale,
  sentiment, trustGates, stock, wbLatest, trustGateMeta, sentimentMeta, now,
  totalAssets, marketValue, posRules, dailyRisk, sizedShares, openHoldings, existingStockValue,
  existingShares = 0, existingCost = 0, prevStopPrice, stopPrice,
  enforceSingleCap = false, pilotMode = false, readinessAudit, readinessMeta, strategy }) {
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
  if (feedMeta(trustGateMeta, now).degradationLevel !== 'NORMAL' ||
      !['NORMAL', 'LIMITED_SENTIMENT'].includes(feedMeta(sentimentMeta, now).degradationLevel))
    return deny('策略信任门控或天时数据未就绪、过期，暂停新增风险');
  if (pilotMode) {
    if (!Array.isArray(openHoldings)) return deny('试运行持仓清单未就绪');
    const eligibility = evaluatePilotEligibility({ totalAssets, posRules });
    if (!eligibility.ok) return deny(eligibility.reason);
    posRules = { ...PILOT_POS_RULES, ...posRules };
  }
  posRules = { ...DEFAULT_POS_RULES, ...posRules };
  const limited = sentimentMeta.degradationLevel === 'LIMITED_SENTIMENT';
  if (dailyRisk?.missingRiskLog) return checkDailyRisk(dailyRisk);
  if (limited && paired) {
    const maxT = Math.floor(available * 0.5 / 100) * 100;
    if (qty > maxT) return deny('情绪降级，做 T 最多可用 ' + maxT + ' 股');
  }
  const cap = getAllowedPosCap(sentiment, posRules);
  if (limited && !paired) cap.capPct = entryCapPct(sentiment, posRules, sentimentMeta);
  if (cap.isDegraded) return deny(cap.label);
  if (!(cap.capPct > 0)) return deny('天时仓位上限未就绪或禁止新开仓');
  const policy = resolvePositionRMultiplier({ stock, sentiment, wbLatest, trustGates, now: new Date(now) });
  if (limited && !paired && (policy.strategyKey !== 'steady' ||
      [strategy, stock?.strategy, stock?.planStrategy].some(k => ['board','short','ignition','tail','bottom'].includes(k))))
    return deny('情绪降级，仅允许稳健策略在黄灯总仓内按最多 0.5R 买入');
  if (pilotMode && (stock?.isTailActive || [strategy, stock?.strategy, stock?.planStrategy, policy.strategyKey]
    .some(key => PILOT_POS_RULES.paperOnlyStrategies.includes(key))))
    return deny('tail / board 仅限 Paper');
  if (pilotMode) {
    const audit = readinessAudit;
    const age = now - Date.parse(audit?.evaluatedAt);
    if (!audit || feedMeta(readinessMeta, now).degradationLevel !== 'NORMAL' ||
        audit.ttlSeconds !== 300 || !(age >= 0 && age < FEED_TTL))
      return deny('试运行准入审计缺失或已过期，暂停新增风险');
    const gate = audit.forwardSampleGate;
    if (audit.overallVerdict !== 'READY_FOR_LIMITED_PILOT')
      return deny('试运行未获准入 · ' + (audit.overallVerdict || '无结论'));
    if (gate?.checks?.slippageFloor !== true) return deny('单边 0.25% 滑点压测未过线');
    const key = policy.strategyKey;
    const declared = [strategy, stock?.strategy, stock?.planStrategy, stock?.ignitionMeta?.strategy].filter(Boolean);
    if (!declared.length || declared.some(k => k !== key)) return deny('试运行策略缺失或不一致');
    const subtype = resolveIgnitionSubtype(stock);
    if (key === 'ignition' && !['CONVERGED_WAIT', 'SHAKEOUT_READY'].includes(subtype))
      return deny('点火子类型缺失或不符合准入要求');
    const candidate = key === 'ignition' ? key + '.' + subtype : key;
    const version = stock?.strategyVersion ?? stock?.ignitionMeta?.strategyVersion;
    if (typeof version !== 'string' || !version.trim()) return deny('试运行缺少策略版本');
    if (!Array.isArray(gate.todayAllowedCandidates) || !gate.todayAllowedCandidates.includes(candidate) ||
        !Array.isArray(audit.authorizedCandidates) ||
        !audit.authorizedCandidates.some(x => x?.candidate === candidate && x.strategyVersion === version))
      return deny('今日未授权该策略或版本 · ' + candidate);
  }
  if (!(policy.effectiveR > 0)) return deny(policy.reason || '策略禁止新增风险');
  if (sizedShares != null && !(Number.isFinite(sizedShares) && sizedShares >= 100))
    return deny('计算合理股数不足 1 手(100 股)，按纪律跳过，禁止强买 1 手');
  if (sizedShares != null && qty > sizedShares) return deny('成交股数超过风险定仓上限 ' + sizedShares + ' 股');
  if (limited && !paired && !dailyRisk) {
    const sizing = computeOneRSizing({ stock, entryPrice: price, stopPrice, totalAssets, posRules,
      sentiment, trustGates, wbLatest, now: new Date(now) });
    if (qty > Math.min(sizing.halfRShares, sizing.recommendedShares)) return deny('情绪降级，买入不得超过 0.5R');
  }
  if (!paired && existingShares > 0) {
    if (prevStopPrice > 0 && stopPrice != null &&
        !(stopPrice > 0 && stopPrice < price && Number(stopPrice) + 1e-6 >= prevStopPrice))
      return deny('加仓止损须低于买入价，且不得下调原有效止损');
    if (pilotMode && existingCost > 0 && price < existingCost - 1e-6) return deny('试运行禁止水下加仓');
  }
  const holdings = Array.isArray(openHoldings) ? openHoldings.filter(isOpenHolding) : [];
  const symbol = code6(stock?.code);
  if (posRules?.maxOpenPositions > 0 && Array.isArray(openHoldings)) {
    const codes = new Set(holdings.map(h => code6(h.code)).filter(c => /^[0-9]{6}$/.test(c) && c !== '000000'));
    if (!codes.has(symbol) && codes.size >= posRules.maxOpenPositions) return deny('超过同时持仓家数上限');
  }
  if (pilotMode || enforceSingleCap || (posRules?.singleMaxPct > 0 && existingStockValue !== undefined)) {
    const held = holdings.filter(h => code6(h.code) === symbol);
    const value = existingStockValue ?? (held.length
      ? held.reduce((v, h) => v + h.shares * (+h.price || price), 0)
      : (+stock?.shares || 0) * price);
    if (!Number.isFinite(value) || value < 0 || !(value + price * qty <= totalAssets * posRules?.singleMaxPct / 100 + 1e-6))
      return deny('本次买入超过单票市值上限');
  }
  if (kind === 'buy' && dailyRisk) {
    const budget = checkDailyRisk(dailyRisk);
    if (!budget.ok) return budget;
    const used = dailyRisk.usedSymbolR ?? 0;
    const maxR = limited ? Math.min(policy.effectiveR, 0.5) : policy.effectiveR;
    if (!Number.isFinite(used) || used < 0 || used + dailyRisk.requestedR > maxR + 1e-6)
      return deny('同票当日累计风险不得超过 ' + maxR + 'R');
  }
  if ((pilotMode || kind !== '倒T') && !(marketValue + price * qty <= totalAssets * cap.capPct / 100 + 1e-6))
    return deny('本次买入超过天时总仓上限');
  return { ok: true };
}
