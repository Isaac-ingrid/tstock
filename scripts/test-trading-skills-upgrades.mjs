import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  computeAccountDrawdownCircuitBreaker,
  evaluatePreTradeDisciplineGuard,
  computeRuleAdherenceStats,
} from '../src/services/risk.js';
import {
  computeTradeRMaeMfe,
  computeWeeklyPerformanceDigest,
  buildWeeklyDigestMarkdown,
} from '../src/services/ledger.js';

const require = createRequire(import.meta.url);
const macroGate = require('../选股引擎/macro_gate.js');

function makeBar(i, close, vol = 1000, high = null, low = null) {
  return {
    date: `2026-10-${String((i % 28) + 1).padStart(2, '0')}`,
    open: close,
    close,
    high: high ?? +(close * 1.008).toFixed(2),
    low: low ?? +(close * 0.992).toFixed(2),
    vol,
  };
}

test('macro_gate.js O\'Neil 25日派发日与 FTD 状态机与 Python 后端口径严格一致', () => {
  // Missing low -> strict UNAVAILABLE
  const bad = Array.from({ length: 10 }, (_, i) => makeBar(i, 3000));
  bad[4].low = 0;
  assert.equal(macroGate.analyzeDistributionDays(bad).available, false);

  // Build pullback + Day 1 rally + Day 4 FTD + warning + fail
  const bars = Array.from({ length: 15 }, (_, i) => makeBar(i, 3400, 1000, 3410, 3380));
  [3340, 3280, 3220, 3160, 3120].forEach((c, idx) => bars.push(makeBar(15 + idx, c, 1100, c + 20, c - 10)));
  bars.push(makeBar(20, 3145, 1000, 3155, 3115)); // Day 1 (rallyLow = 3110)
  bars.push(makeBar(21, 3155, 950, 3170, 3130));
  bars.push(makeBar(22, 3160, 920, 3175, 3140));
  bars.push(makeBar(23, 3224, 1500, 3230, 3165)); // Day 4 FTD

  const ftdOk = macroGate.analyzeFtdState(bars);
  assert.equal(ftdOk.state, 'FTD_CONFIRMED');
  assert.equal(ftdOk.health, 'HEALTHY');
  assert.equal(ftdOk.rallyLow, 3110);

  const ftdWarn = macroGate.analyzeFtdState([...bars, makeBar(24, 3150, 1200, 3180, 3135)]);
  assert.equal(ftdWarn.state, 'FTD_CONFIRMED');
  assert.equal(ftdWarn.health, 'WARNING_BELOW_FTD_LOW');

  const ftdFail = macroGate.analyzeFtdState([...bars, makeBar(24, 3150, 1200, 3180, 3135), makeBar(25, 3105, 1600, 3140, 3100)]);
  assert.equal(ftdFail.state, 'FTD_FAILED');
  assert.equal(ftdFail.health, 'FAILED_BELOW_RALLY_LOW');
});

test('computeAccountDrawdownCircuitBreaker 按日/周/月回撤准确分级并接入盘前门禁', () => {
  const refDate = '2026-12-03'; // Thursday, week starts 2026-11-30
  const logsNormal = [
    { date: '2026-12-01', buy: 10, sell: 10.2, qty: 1000, net: 185 },
  ];
  const bNormal = computeAccountDrawdownCircuitBreaker({ logs: logsNormal, totalAssets: 100000, refDate });
  assert.equal(bNormal.level, 'NORMAL');
  assert.equal(bNormal.sizeMultiplier, 1.0);
  assert.equal(bNormal.allowNewLong, true);

  // Weekly drawdown -4.5% (>= 4% weeklyLossLimitPct -> RESTRICTED)
  const logsWeekly = [
    { date: '2026-12-01', buy: 10, sell: 9.5, qty: 5000, net: -2550 },
    { date: '2026-12-02', buy: 10, sell: 9.6, qty: 5000, net: -2050 },
  ];
  const bRestricted = computeAccountDrawdownCircuitBreaker({ logs: logsWeekly, totalAssets: 100000, refDate });
  assert.equal(bRestricted.level, 'RESTRICTED');
  assert.equal(bRestricted.allowNewLong, false);
  assert.equal(bRestricted.weeklyDrawdownPct, 4.6);

  const guard = evaluatePreTradeDisciplineGuard({
    stock: { name: '测试股', code: '600519', shares: 0, price: 20 },
    buyAmt: 10000,
    totalAssets: 100000,
    currentMktVal: 0,
    allowedCapPct: 80,
    stopPrice: 19,
    circuitBreaker: bRestricted,
  });
  assert.equal(guard.needsConfirm, true);
  assert.ok(guard.violationTags.includes('drawdown_breaker'));

  // Monthly drawdown -8.5% (>= 8% monthlyLossLimitPct -> HALTED)
  const logsMonthly = [
    { date: '2026-12-01', buy: 10, sell: 9.0, qty: 8500, net: -8500 },
  ];
  const bHalted = computeAccountDrawdownCircuitBreaker({ logs: logsMonthly, totalAssets: 100000, refDate });
  assert.equal(bHalted.level, 'HALTED');
  assert.equal(bHalted.sizeMultiplier, 0);
});

test('computeTradeRMaeMfe 与 computeWeeklyPerformanceDigest 严格排除无效止损 R 并识别早卖回吐', () => {
  // Valid R trade: buy=10, stop=9.5 (risk=0.5), sell=10.5 (net=+480 on 1000 shares -> +0.96R), mfe=11.0 (+10%) -> capture 50%
  const t1 = computeTradeRMaeMfe({
    buy: 10, sell: 10.5, qty: 1000, net: 480, stopPrice: 9.5, maePrice: 9.8, mfePrice: 11.0,
  });
  assert.equal(t1.rMultiple, 0.96);
  assert.equal(t1.maePct, -2);
  assert.equal(t1.mfePct, 10);
  assert.equal(t1.captureRatioPct, 50);

  // Invalid/raised stop (stopPrice >= buy) MUST return rMultiple = null so avgR is never corrupted
  const tInvalidStop = computeTradeRMaeMfe({
    buy: 10, sell: 10.3, qty: 1000, net: 285, stopPrice: 10.1,
  });
  assert.equal(tInvalidStop.rMultiple, null);

  const logs = [
    { date: '2026-12-01', dir: '正T', sourceStrategy: '短线做T', exitReason: '情绪提前下车', buy: 10, sell: 10.15, qty: 1000, net: 135, stopPrice: 9.8, maePrice: 9.9, mfePrice: 10.6 },
    { date: '2026-12-02', dir: '正T', sourceStrategy: '短线做T', exitReason: '情绪提前下车', buy: 10, sell: 10.10, qty: 1000, net: 85, stopPrice: 9.8, maePrice: 9.95, mfePrice: 10.5 },
    { date: '2026-12-02', dir: '尾盘平仓', sourceStrategy: '尾盘黑马', exitReason: '纪律止损', buy: 10, sell: 9.85, qty: 1000, net: -165, stopPrice: 10.2 }, // raised/invalid stop excluded from R
  ];
  const digest = computeWeeklyPerformanceDigest(logs, { totalAssets: 100000, refDate: '2026-12-03', range: 'week' });
  assert.equal(digest.closedCount, 3);
  assert.equal(digest.winCount, 2);
  assert.equal(digest.lossCount, 1);
  assert.equal(digest.rSampleCount, 2); // 3rd trade excluded from R average
  assert.ok(digest.avgMfePct >= 5.0);
  assert.ok(digest.avgCaptureRatioPct < 30);
  assert.ok(digest.diagnostics.some((d) => d.includes('买点不差但卖点偏早')));

  const adherence = computeRuleAdherenceStats([
    { date: '2026-12-01', action: 'cancelled' },
    { date: '2026-12-02', action: 'cancelled' },
    { date: '2026-12-03', action: 'overridden' },
  ], { month: '2026-12' });
  assert.equal(adherence.totalGates, 3);
  assert.equal(adherence.adherenceRatePct, 67);

  const md = buildWeeklyDigestMarkdown(digest, null, adherence);
  assert.ok(md.includes('交易绩效体检简报') && md.includes('盘前规则依从度'));
});

test('data/latest.json 已包含 evaluationCoverage 与 dataProvenance 标准契约', () => {
  const parsed = JSON.parse(fs.readFileSync(path.resolve('data/latest.json'), 'utf8'));
  assert.equal(parsed.evaluationCoverage?.schema_version, '1.0');
  assert.equal(
    parsed.evaluationCoverage.evaluated + parsed.evaluationCoverage.not_evaluated,
    parsed.evaluationCoverage.universe_size
  );
  assert.equal(parsed.dataProvenance?.schema_version, '1.0');
  assert.equal(parsed.dataProvenance?.timezone, 'Asia/Shanghai');
});

test('macro_gate.js STRUCTURAL_ROTATION 分化期双门禁与短线个股严选核验与 Python 后端口径一致', () => {
  const gateOpen = macroGate.evaluateRotationStrictGate({
    upRatioPct: 51.5,
    shDdRisk: 'NORMAL',
    envLevel: 'OK',
    shStructure: 'RANGE',
  });
  assert.equal(gateOpen.fiveState, 'STRUCTURAL_ROTATION');
  assert.equal(gateOpen.shortGateOpen, true);

  const gateLowBreadth = macroGate.evaluateRotationStrictGate({
    upRatioPct: 44.2,
    shDdRisk: 'NORMAL',
    envLevel: 'OK',
  });
  assert.equal(gateLowBreadth.shortGateOpen, false);

  const gateCautionDd = macroGate.evaluateRotationStrictGate({
    upRatioPct: 56.0,
    shDdRisk: 'CAUTION',
    envLevel: 'OK',
  });
  assert.equal(gateCautionDd.shortGateOpen, false);

  const candPass = macroGate.evaluateShortCandidateRotation(
    { score: 83, bull: true, amp: 4.5, isMainTheme: false, rs5d: 2.6 },
    gateOpen
  );
  assert.equal(candPass.qualified, true);

  const candWeakRs = macroGate.evaluateShortCandidateRotation(
    { score: 83, bull: true, amp: 4.5, isMainTheme: false, rs5d: 0.9 },
    gateOpen
  );
  assert.equal(candWeakRs.qualified, false);

  // 五态边界对齐：冰点修复 WASHOUT_BOUNCE、DOWNTREND/BEAR_STRICT 禁放行、空串不转 0、顶背离优先进 CLIMAX_TRANSITION
  const gateWash = macroGate.evaluateRotationStrictGate({
    upRatioPct: 55.0,
    shDdRisk: 'NORMAL',
    envLevel: 'BAD',
    shStructure: 'DOWNTREND',
    bottomDivergence: true,
  });
  assert.equal(gateWash.fiveState, 'WASHOUT_BOUNCE');
  assert.equal(gateWash.shortGateOpen, false);

  const gateBearWarn = macroGate.evaluateRotationStrictGate({
    upRatioPct: 55.0,
    shDdRisk: 'NORMAL',
    envLevel: 'WARN',
    shStructure: 'DOWNTREND',
    regimeMode: 'BEAR_STRICT',
  });
  assert.equal(gateBearWarn.fiveState, 'BROAD_SELLOFF');
  assert.equal(gateBearWarn.shortGateOpen, false);

  const gateEmptyStr = macroGate.evaluateRotationStrictGate({
    upRatioPct: '',
    shDdRisk: 'NORMAL',
    envLevel: 'OK',
    shStructure: 'RANGE',
  });
  assert.equal(gateEmptyStr.fiveState, 'STRUCTURAL_ROTATION');
  assert.equal(gateEmptyStr.upRatioPct, null);
  assert.equal(gateEmptyStr.shortGateOpen, false);

  // Must-Fix Fail-Closed：即使 envLevel=OK 且 shStructure=UPTREND，缺少市场广度时亦绝不放行分化短线门禁
  const gateNullUpTrend = macroGate.evaluateRotationStrictGate({
    upRatioPct: null,
    shDdRisk: 'NORMAL',
    envLevel: 'OK',
    shStructure: 'UPTREND',
  });
  assert.equal(gateNullUpTrend.fiveState, 'STRUCTURAL_ROTATION');
  assert.equal(gateNullUpTrend.breadthGe48, false);
  assert.equal(gateNullUpTrend.shortGateOpen, false);

  const gateTopDivRally = macroGate.evaluateRotationStrictGate({
    upRatioPct: 70.0,
    shDdRisk: 'NORMAL',
    envLevel: 'OK',
    topDivergence: true,
  });
  assert.equal(gateTopDivRally.fiveState, 'CLIMAX_TRANSITION');
  assert.equal(gateTopDivRally.shortGateOpen, false);
});
