import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePositionRMultiplier } from '../src/services/positionPolicy.js';
import { checkDailyRisk, checkPreTrade, dailyRiskContext } from '../src/services/preTradeGuard.js';

const green = {riskValve: 'GREEN', rotationGate: {fiveState: 'BROAD_RALLY'}};
test('ignition subtype can only reduce the parent risk, including explicit multipliers', () => {
  const resolve = (parent, child, explicitRMultiplier) => resolvePositionRMultiplier({
    stock: {stage: 'CONVERGED_WAIT', planStrategy: 'ignition'}, auctionOpenPct: 1, explicitRMultiplier,
    sentiment: green, trustGates: {ignition: {recR: parent, subTypeGates: child == null ? undefined
      : { CONVERGED_WAIT: { recR: child } }}} });
  assert.equal(resolve(1, null).trustR, 1);
  assert.equal(resolve(1, .5, 1).effectiveR, .5);
  assert.equal(resolve(.5, 1).trustR, .5);
  assert.equal(resolve(0, 1).effectiveR, 0);
  assert.equal(resolve(1, 0).effectiveR, 0);
});

test('daily risk persists after sells and refuses duplicate industry or incomplete imported buys', () => {
  const day = '2026-12-24';
  const buys = [{date: day, buy: 10, riskSector: 'bank', riskStrategy: 'steady', usedRiskR: 1},
    {date: day, sell: 10}, {date:'2026-12-23', buy:10}];
  const risk = dailyRiskContext(buys, day, 'steady', 'tech', .5);
  assert.ok(checkDailyRisk(risk).ok);
  assert.equal(checkDailyRisk({...risk, requestedR:.501}).ok, false);
  assert.equal(checkDailyRisk({...risk, usedTotalR:1.6}).ok, false);
  assert.equal(checkDailyRisk(dailyRiskContext(buys, day, 'ignition', 'bank', .5)).ok, false);
  assert.equal(checkDailyRisk(dailyRiskContext([{date:day,buy:2}], day, 'steady', '', .5)).ok, false);
  const now = Date.now();
  const meta = {lastUpdatedAt: now, loaded: true};
  const req = {kind:'buy', price:10, qty:100, outflow:1005, cash:10000, totalAssets:10000,
    marketValue:0, stock:{planStrategy:'steady'}, sentiment: {...green, allowedCapPct:80},
    trustGates:{steady:{recR:1}}, trustGateMeta:meta, sentimentMeta:meta, now};
  assert.ok(checkPreTrade(req).ok);
  assert.match(checkPreTrade({...req, dailyRisk:{...risk, requestedR:1}}).reason, /共享风险/);
});

test('sector guard includes different active holdings but permits same-code additions', () => {
  const check = (holdings, sector = '银行') => checkDailyRisk(
    dailyRiskContext([], '2026-12-24', 'steady', sector, .5, holdings, '000001'));
  const held = {code:'600002', shares:'100', hybk:'银行'};
  assert.match(check([held]).reason, /同行业/);
  assert.equal(check([{code:'600003', shares:100, industry:'银行'}]).ok, false);
  assert.equal(check([{...held, code:1}]).ok, true);
  assert.equal(check([{...held, code:'sz000001'}]).ok, true);
  assert.equal(check([{...held, shares:0}]).ok, true);
  for (const hybk of ['其他', '综合', '其他板块', '']) assert.ok(check([{...held, hybk}], hybk).ok);
});

test('imported buys without risk get a distinct reconciliation warning', () => {
  const date = '2026-12-24';
  const ctx = dailyRiskContext([{date, buy:10}, {date, buy:9, usedRiskR:.5}], date, 'steady', '', .5);
  assert.equal(ctx.missingRiskLog, true);
  assert.equal(ctx.usedTotalR, .5);
  assert.match(checkDailyRisk(ctx).reason, /未记录风险额度的买入.*导入流水/);
  assert.match(checkDailyRisk({requestedR: NaN}).reason, /数据无效/);
});
