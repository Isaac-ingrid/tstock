import test from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveStockTradePlan,
  resolvePositionRMultiplier,
  computeOneRSizing,
  countHeldTradeDays,
  evaluateHoldingLifecycle,
  resolveDailyExecutionPhase,
  computeDualEngineScorecard,
} from '../src/services/tradingSystem.js';
import { resolveSystemBenchmark, auditTradeExecution } from '../src/services/ledger.js';
import { DEFAULT_POS_RULES, loadPosRules, SYSTEM_VIOLATION_TAGS } from '../src/services/risk.js';
import { isAShareTradeDay } from '../src/services/calendar.js';

test('DEFAULT_POS_RULES 保留双引擎推荐默认值且 SYSTEM_VIOLATION_TAGS 单一真源完整', () => {
  assert.equal(DEFAULT_POS_RULES.riskPerTradePct, 1.5);
  assert.equal(DEFAULT_POS_RULES.tailReservePct, 15);
  assert.equal(DEFAULT_POS_RULES.ignitionMaxHoldDays, 5);
  assert.equal(DEFAULT_POS_RULES.ignitionTimeStopGainPct, 5.0);
  assert.equal(DEFAULT_POS_RULES.tailExitCutoffMins, 630);
  assert.equal(DEFAULT_POS_RULES.scorecardFreezeWindow, 5);
  assert.equal(DEFAULT_POS_RULES.scorecardFreezeAvgR, -0.2);

  const loaded = loadPosRules();
  assert.equal(loaded.tailReservePct, 15);
  assert.equal(loaded.ignitionMaxHoldDays, 5);
  assert.equal(loaded.tailExitCutoffMins, 630);

  for (const tag of ['pre_holiday_overcap', 't_to_add', 't1_illusion_hold', 'falling_knife_buy', 'no_stoploss']) {
    assert.ok(SYSTEM_VIOLATION_TAGS.has(tag), `SYSTEM_VIOLATION_TAGS 应包含 ${tag}`);
  }
});

test('resolveStockTradePlan 承接起爆契约、尾盘契约与可调潜伏最大交易日', () => {
  const ignStock = {
    open: 10, prevClose: 10,
    code: '601908',
    name: '京运通',
    tier: 'short',
    strategyTag: '起爆',
    planStrategy: 'ignition',
    price: 10.0,
    stopPrice: 9.55,
    ignitionMeta: {
      strategy: 'ignition',
      refPrice: 10.0,
      stopPrice: 9.55,
      targetPrice: 10.5,
      targetPrice2: 11.0,
      stageLabel: '震仓完成·待起爆',
    },
  };
  const defaultPlan = resolveStockTradePlan(ignStock);
  assert.equal(defaultPlan.engine, 'ignition');
  assert.equal(defaultPlan.stopPrice, 9.55);
  assert.equal(defaultPlan.tp1, 10.5);
  assert.equal(defaultPlan.tp2, 11.0);
  assert.equal(defaultPlan.maxHoldDays, 5);
  assert.equal(defaultPlan.sourceLabel, '横盘起爆契约');

  const customPlan = resolveStockTradePlan(ignStock, null, { ignitionMaxHoldDays: 8 });
  assert.equal(customPlan.maxHoldDays, 8);

  const tailStock = {
    code: '002100',
    name: '测试尾盘',
    isTailActive: true,
    cost: 12.0,
    price: 12.3,
    tp1: 12.3,
    tp2: 12.54,
    stop: 11.82,
  };
  const tailPlan = resolveStockTradePlan(tailStock);
  assert.equal(tailPlan.engine, 'tail');
  assert.equal(tailPlan.stopPrice, 11.82);
  assert.equal(tailPlan.maxHoldDays, 1);
  assert.equal(tailPlan.sourceLabel, '尾盘隔夜契约');
});

const readyGates = Object.fromEntries(['ignition', 'short', 'tail', 'steady'].map(k => [k, { tier: 'L2', recR: 1 }]));
const readyContext = { trustGates: readyGates, sentiment: { riskValve: 'GREEN', rotationGate: { fiveState: 'BROAD_RALLY' } } };

test('computeOneRSizing 四重约束、M5(0%总仓红线)、M4(尾盘新票不扣recShares)、M8(止损>=买价校验)与可调尾盘预留金', () => {
  const tradeDayMorning = new Date('2026-12-22T10:30:00+08:00');
  const weekendMorning = new Date('2026-12-26T10:30:00+08:00');

  // 1) 标准 1R 定仓
  const res = computeOneRSizing({
    ...readyContext,
    stock: { code: '600100', name: '同方股份', shares: 0, stopPrice: 9.4 },
    entryPrice: 10.0,
    totalAssets: 200000,
    availableCash: 90000,
    currentMktVal: 60000,
    allowedCapPct: 80,
    posRules: { riskPerTradePct: 1.5, singleMaxPct: 30, tailReservePct: 15 },
    isTailBuy: false,
    now: tradeDayMorning,
  });
  assert.equal(res.oneRAmount, 3000);
  assert.equal(res.oneRShares, 5000);
  assert.equal(res.halfRShares, 2500);
  assert.equal(res.recommendedShares, 5000);
  assert.equal(res.dipsIntoTailAmmo, false);
  assert.equal(res.explicitStopInvalid, false);

  // S2: 手动把股数调大超过安全预留线（60000可用安全现金=6000股）时，evalForQty 必须触发 qtyDipsIntoTailAmmo
  assert.equal(res.evalForQty(5000).qtyDipsIntoTailAmmo, false);
  assert.equal(res.evalForQty(7000).qtyDipsIntoTailAmmo, true);

  // 可调 tailReservePct = 25%（预留 5万，非尾盘安全现金 4万 -> 3900股安全，5000股触发提醒）
  const higherReserve = computeOneRSizing({
    ...readyContext,
    stock: { code: '600100', name: '同方股份', shares: 0, stopPrice: 9.4 },
    entryPrice: 10.0,
    totalAssets: 200000,
    availableCash: 90000,
    currentMktVal: 60000,
    allowedCapPct: 80,
    posRules: { riskPerTradePct: 1.5, singleMaxPct: 30, tailReservePct: 25 },
    isTailBuy: false,
    now: tradeDayMorning,
  });
  assert.equal(higherReserve.tailReservePct, 25);
  assert.equal(higherReserve.tailReserveAmt, 50000);
  assert.equal(higherReserve.dipsIntoTailAmmo, true);

  // S2: 周末/休市日不应触发盘中 14:30 前尾盘弹药占用告警
  const weekendRes = computeOneRSizing({
    ...readyContext,
    stock: { code: '600100', name: '同方股份', shares: 0, stopPrice: 9.4 },
    entryPrice: 10.0,
    totalAssets: 200000,
    availableCash: 38000,
    currentMktVal: 60000,
    allowedCapPct: 80,
    posRules: { riskPerTradePct: 1.5, singleMaxPct: 30, tailReservePct: 15 },
    isTailBuy: false,
    now: weekendMorning,
  });
  assert.equal(weekendRes.dipsIntoTailAmmo, false);
  assert.equal(weekendRes.evalForQty(3700).qtyDipsIntoTailAmmo, false);

  // M5 回归：红灯总仓上限 0% 必须严格返回 0 股（绝不能回落到 80%）
  const redCapZero = computeOneRSizing({
    ...readyContext,
    stock: { code: '600100', name: '同方股份', shares: 0, stopPrice: 9.4 },
    entryPrice: 10.0,
    totalAssets: 200000,
    availableCash: 150000,
    currentMktVal: 0,
    allowedCapPct: 0,
    posRules: { riskPerTradePct: 1.5, singleMaxPct: 30 },
    now: tradeDayMorning,
  });
  assert.equal(redCapZero.recommendedShares, 0);
  assert.equal(redCapZero.limitingKey, 'total');

  // M4 回归：尾盘候选未持仓（shares: 0）且单票上限 10% 时，1R 建议股数必须正常算出（不得被 cand.shares=recShares 抵消成 0）
  const tailSingle10 = computeOneRSizing({
    ...readyContext,
    stock: { code: '002200', name: '尾盘候选', shares: 0, isTailActive: true, stop: 9.7 },
    entryPrice: 10.0,
    stopPrice: 9.7,
    totalAssets: 100000,
    availableCash: 50000,
    currentMktVal: 20000,
    allowedCapPct: 80,
    posRules: { riskPerTradePct: 1.5, singleMaxPct: 10 },
    isTailBuy: true,
    now: new Date('2026-12-22T14:40:00+08:00'),
  });
  assert.equal(tailSingle10.recommendedShares, 1000);

  // M8 回归：显式传入止损价 >= 买入价时标记 explicitStopInvalid
  const invalidStop = computeOneRSizing({
    ...readyContext,
    stock: { code: '600100', name: '同方股份', shares: 0 },
    entryPrice: 10.0,
    stopPrice: 10.2,
    totalAssets: 100000,
    availableCash: 50000,
    currentMktVal: 0,
    allowedCapPct: 80,
    now: tradeDayMorning,
  });
  assert.equal(invalidStop.explicitStopInvalid, true);
});

test('evaluateHoldingLifecycle 与 resolveDailyExecutionPhase：M7(真实未平T)、S2(水下补仓防误判+休市态)与可调阈值', () => {
  assert.equal(countHeldTradeDays('2026-12-21', '2026-12-21'), 0);
  assert.equal(countHeldTradeDays('2026-12-21', '2026-12-22'), 1);
  assert.equal(countHeldTradeDays('2026-12-21', '2026-12-28'), 5);

  // 1) 尾盘隔夜仓：可调兑现截止时间 tailExitCutoffMins
  const tailHold = {
    code: '002200',
    name: '尾盘先锋',
    isTailActive: true,
    shares: 2000,
    cost: 10.0,
    price: 10.28,
    tp1: 10.25,
    stop: 9.85,
    entryDate: '2026-12-21',
  };
  const at1015Default = evaluateHoldingLifecycle(tailHold, {
    now: new Date('2026-12-22T10:15:00+08:00'),
    posRules: { tailExitCutoffMins: 630 }, // 10:30
  });
  assert.equal(at1015Default.phase, 'T1_CASH_OUT');
  assert.equal(at1015Default.forbidPositiveT, true);

  const at1015Strict = evaluateHoldingLifecycle(tailHold, {
    now: new Date('2026-12-22T10:15:00+08:00'),
    posRules: { tailExitCutoffMins: 600 }, // 提前到 10:00
  });
  assert.equal(at1015Strict.phase, 'TAIL_OVERDUE');

  // 2) 真·零风险安全垫（现价在止损上方 + 成本降到止损下方 + 做T降本覆盖初始风险）
  const ignZeroRisk = {
    code: '601908',
    name: '京运通',
    tier: 'short',
    strategyTag: '起爆',
    shares: 2000,
    initialCost: 10.0,
    cost: 9.50,
    price: 10.12,
    stopPrice: 9.55,
    entryDate: '2026-12-21',
    ignitionMeta: { strategy: 'ignition', stopPrice: 9.55, targetPrice: 10.5 },
  };
  const lcZero = evaluateHoldingLifecycle(ignZeroRisk, {
    now: new Date('2026-12-23T13:30:00+08:00'),
  });
  assert.equal(lcZero.zeroRiskAchieved, true);
  assert.equal(lcZero.phase, 'ZERO_RISK_CUSHION');

  // S2 回归：破位水下补仓把成本拉到止损线下方（现价 9.20 <= 止损 9.55），绝不能误报零风险安全垫！
  const underwaterAvgDown = {
    ...ignZeroRisk,
    initialCost: 9.45,
    cost: 9.45,
    price: 9.20,
  };
  const lcUnderwater = evaluateHoldingLifecycle(underwaterAvgDown, {
    now: new Date('2026-12-23T13:30:00+08:00'),
  });
  assert.equal(lcUnderwater.zeroRiskAchieved, false);
  assert.notEqual(lcUnderwater.phase, 'ZERO_RISK_CUSHION');

  // 3) 可调起爆最大潜伏日 & 达标浮盈线
  const ignHold3Days = {
    ...ignZeroRisk,
    cost: 9.95,
    price: 10.30, // +3.52%
  };
  const lcDefault5d = evaluateHoldingLifecycle(ignHold3Days, {
    now: new Date('2026-12-24T14:00:00+08:00'), // heldTradeDays = 3
    posRules: { ignitionMaxHoldDays: 5, ignitionTimeStopGainPct: 5.0 },
  });
  assert.equal(lcDefault5d.timeStopDue, false);

  const lcTight3d = evaluateHoldingLifecycle(ignHold3Days, {
    now: new Date('2026-12-24T14:00:00+08:00'),
    posRules: { ignitionMaxHoldDays: 3, ignitionTimeStopGainPct: 5.0 },
  });
  assert.equal(lcTight3d.timeStopDue, true);
  assert.equal(lcTight3d.phase, 'TIME_STOP_DUE');

  // 4) M7 回归：未平T敞口统一走 getTodayTStatus（受 T+1 可卖约束，且自动捕获今日买入加仓流水）
  const todayStrNow = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  // 首日建仓 T+1 锁仓（全部 2000 股均为今日买入建仓 -> sellableShares=0）时，即便有残留 unclosedTQty=500 也必须归零不误报
  const t1LockedStock = { ...ignZeroRisk, shares: 2000, unclosedTQty: 500 };
  const lcLocked = evaluateHoldingLifecycle(t1LockedStock, {
    tradeLogs: [
      { id: 98, date: todayStrNow, time: '09:40', code: '601908', stock: '京运通 (601908)', dir: '买入建仓', buy: 9.8, sell: 0, qty: 2000, net: -5 },
    ],
    now: new Date(`${todayStrNow}T14:40:00+08:00`),
  });
  assert.equal(lcLocked.unclosedShares, 0);
  assert.equal(lcLocked.unclosedWarn, false);

  // 若当日为交易日且老底仓存在未平买入加仓流水（即使 unclosedTQty=0），则准确识别 unclosedShares 并在 14:25 后触发 UNCLOSED_T_WARN
  if (isAShareTradeDay(todayStrNow)) {
    const lcRealUnclosed = evaluateHoldingLifecycle(
      { ...ignZeroRisk, shares: 2000, unclosedTQty: 0 },
      {
        tradeLogs: [
          { id: 99, date: todayStrNow, time: '10:20', code: '601908', stock: '京运通 (601908)', dir: '买入加仓', buy: 9.8, sell: 0, qty: 500, net: -5 },
        ],
        now: new Date(`${todayStrNow}T14:40:00+08:00`),
      }
    );
    assert.equal(lcRealUnclosed.unclosedShares, 500);
    assert.equal(lcRealUnclosed.unclosedWarn, true);
    assert.equal(lcRealUnclosed.phase, 'UNCLOSED_T_WARN');
  }

  const weekendPhase = resolveDailyExecutionPhase({
    now: new Date('2026-12-26T10:00:00+08:00'),
    pool: [t1LockedStock],
    tailActives: [{ id: 9, code: '002200', name: '尾盘先锋', shares: 1000, cost: 10, price: 10.2, date: '2026-12-25', status: 'active' }],
    totalAssets: 100000,
    cash: 20000,
    posRules: { tailReservePct: 20, ignitionMaxHoldDays: 4 },
  });
  assert.equal(weekendPhase.phaseKey, 'MARKET_CLOSED');
  assert.equal(weekendPhase.isTradeDayNow, false);
  assert.equal(weekendPhase.unclosedTCount, 0);
  assert.equal(weekendPhase.tailReservePct, 20);
  assert.equal(weekendPhase.ignitionMaxHoldDays, 4);
  assert.equal(weekendPhase.targetTailAmmo, 20000);
});

test('M3(正T越权标签落盘)、S1(时间倒序/长线隔离/固化1R/尾盘出清/可调缩量红线)与 S3(基准复用)', () => {
  const ignPoolStock = {
    code: '601908',
    name: '京运通',
    tier: 'short',
    strategyTag: '起爆',
    planStrategy: 'ignition',
    price: 10.1,
    prevClose: 10.0,
    stopPrice: 9.55,
    ignitionMeta: {
      strategy: 'ignition',
      refPrice: 10.0,
      stopPrice: 9.55,
      targetPrice: 10.5,
      targetPrice2: 11.0,
      stageLabel: '震仓完成·待起爆',
    },
  };
  const longSteadyStock = {
    code: '600519',
    name: '稳健底仓',
    tier: 'long',
    poolTag: '稳健',
    price: 100,
    cost: 95,
    shares: 100,
  };

  // S3: resolveSystemBenchmark 统一复用 resolveStockTradePlan
  const bmRes = resolveSystemBenchmark({
    stock: ignPoolStock,
    code: '601908',
    dir: '直接卖出',
    qty: 1000,
    poolList: [ignPoolStock],
  });
  assert.equal(bmRes.benchmark?.source, '横盘起爆契约');
  assert.equal(bmRes.benchmark?.sysStop, 9.55);

  // M3: 正T强行执行附带 overrideTags 必须完整落入 audit.mistakeTags 并标记计划外
  const forcedT = auditTradeExecution({
    stock: ignPoolStock,
    code: '601908',
    dir: '正T',
    buy: 9.8,
    sell: 10.0,
    qty: 500,
    net: 85,
    extraMistakeTags: ['falling_knife_buy', 't_to_add'],
    poolList: [ignPoolStock],
    totalAssets: 100000,
  });
  assert.ok(forcedT.mistakeTags.includes('falling_knife_buy'));
  assert.ok(forcedT.mistakeTags.includes('t_to_add'));
  assert.equal(forcedT.plan, '计划外');

  // S1: 故意按升序(旧->新)传入日志：早期3笔大赚，最近3笔连亏 -> 必须先按时间倒序再判最近 N 笔缩量警告！
  // 同时混入一笔 long_t 稳健底仓卖出（不得污染 ignitionSwing）+ 一笔历史「尾盘出清」+ 固化 oneRAmount
  const scrambledLogs = [
    // 早期大赚
    { id: 1, date: '2026-12-01', time: '10:00', code: '002200', dir: '尾盘出清', buy: 10, sell: 11, qty: 1000, net: 1500, oneRAmount: 1500, mistakeTags: [] },
    { id: 2, date: '2026-12-02', time: '10:00', code: '002200', dir: '尾盘平仓', buy: 10, sell: 11, qty: 1000, net: 1500, oneRAmount: 1500, mistakeTags: [] },
    // 最近 3 笔连亏（每笔 -600，固化 1R=1000 -> -0.6R）
    { id: 3, date: '2026-12-20', time: '10:05', code: '002201', dir: '尾盘平仓', buy: 10, sell: 9.4, qty: 1000, net: -600, oneRAmount: 1000, mistakeTags: ['no_stoploss'] },
    { id: 4, date: '2026-12-21', time: '10:05', code: '002202', dir: '尾盘平仓', buy: 10, sell: 9.4, qty: 1000, net: -600, oneRAmount: 1000, mistakeTags: [] },
    { id: 5, date: '2026-12-22', time: '10:05', code: '002203', dir: '尾盘平仓', buy: 10, sell: 9.4, qty: 1000, net: -600, oneRAmount: 1000, mistakeTags: [] },
    // 长线底仓卖出（无固化 1R -> 触发 hasHistoricalFallbackR，且归入 longSwing 而非 ignitionSwing）
    { id: 6, date: '2026-12-22', time: '14:00', code: '600519', track: 'long_t', dir: '直接卖出', buy: 95, sell: 105, qty: 100, net: 980, mistakeTags: [] },
    // 起爆波段 + 做T
    { id: 7, date: '2026-12-23', time: '13:30', code: '601908', dir: '正T', buy: 9.9, sell: 10.15, qty: 1000, net: 240, oneRAmount: 1500, mistakeTags: [] },
    { id: 8, date: '2026-12-24', time: '14:20', code: '601908', dir: '清仓卖出', buy: 10.0, sell: 10.8, qty: 2000, net: 1500, oneRAmount: 1500, systemBenchmark: { source: '横盘起爆契约' }, mistakeTags: [] },
  ];

  const card = computeDualEngineScorecard(scrambledLogs, {
    pool: [ignPoolStock, longSteadyStock],
    totalAssets: 200000, // 当前 1R = 3000，与历史固化 1000/1500 不同，用来检验单笔固化 1R
    posRules: { riskPerTradePct: 1.5, scorecardFreezeWindow: 3, scorecardFreezeAvgR: -0.2 },
  });

  assert.equal(card.oneRAmount, 3000);
  assert.equal(card.hasHistoricalFallbackR, true);
  assert.equal(card.freezeWindow, 3);
  // 尾盘共 5 笔（含历史「尾盘出清」），最近 3 笔均值 -0.6R <= -0.2R -> 必须触发缩量警告！
  assert.equal(card.tailOvernight.count, 5);
  assert.equal(card.tailOvernight.recentAvgR, -0.6);
  assert.equal(card.tailOvernight.freezeWarn, true);
  // 尾盘总 R = +1 +1 -0.6 -0.6 -0.6 = +0.2R（严格使用每笔固化 oneRAmount！）
  assert.equal(card.tailOvernight.totalR, 0.2);
  // 稳健长线卖出被剥离进 longSwing，不污染起爆波段
  assert.equal(card.longSwing.count, 1);
  assert.equal(card.longSwing.netSum, 980);
  assert.equal(card.ignitionSwing.count, 1);
  assert.equal(card.ignitionSwing.netSum, 1500);
  assert.equal(card.ignitionSwing.totalR, 1.0);
  assert.equal(card.intradayT.count, 1);
  assert.equal(card.discipline.violatedCount, 1);

  // 把阈值放宽到 -0.8R 后，-0.6R 不再触发缩量警告
  const relaxedCard = computeDualEngineScorecard(scrambledLogs, {
    pool: [ignPoolStock, longSteadyStock],
    totalAssets: 200000,
    posRules: { riskPerTradePct: 1.5, scorecardFreezeWindow: 3, scorecardFreezeAvgR: -0.8 },
  });
  assert.equal(relaxedCard.tailOvernight.freezeWarn, false);
});

test('resolvePositionRMultiplier 与 computeOneRSizing 联动五态分化门禁及 L0~L3 策略可信度系数', () => {
  const tradeMorning = new Date('2026-12-22T10:15:00+08:00');
  const ignStock = {
    open: 10, prevClose: 10,
    code: '601908',
    name: '京运通',
    tier: 'short',
    strategyTag: '起爆',
    planStrategy: 'ignition',
    shares: 0,
    price: 10.0,
    stopPrice: 9.4,
    ignitionMeta: {
      strategy: 'ignition',
      refPrice: 10.0,
      stopPrice: 9.4,
      targetPrice: 10.6,
      ignitionScore: 85,
      isMainTheme: true,
      rs5d: 3.2,
    },
  };

  // 1) 未加载策略门控时不推荐新开仓
  const plain = computeOneRSizing({
    stock: ignStock,
    entryPrice: 10.0,
    totalAssets: 200000,
    availableCash: 120000,
    currentMktVal: 0,
    allowedCapPct: 80,
    now: tradeMorning,
  });
  assert.equal(plain.rPolicy.hasContext, true);
  assert.equal(plain.effectiveR, 0);
  assert.equal(plain.recommendedShares, 0);

  // 2) L2 (1.0R) + 结构分化期严选达标 -> 维持 1.0R (5000股)
  const l2RotPass = computeOneRSizing({
    stock: ignStock,
    entryPrice: 10.0,
    totalAssets: 200000,
    availableCash: 120000,
    currentMktVal: 0,
    allowedCapPct: 80,
    sentiment: {
      riskValve: 'GREEN',
      rotationGate: {
        fiveState: 'STRUCTURAL_ROTATION',
        fiveStateLabel: '🎯 结构分化期',
        shortGateOpen: true,
      },
    },
    trustGates: {
      ignition: { tier: 'L2', recR: 1.0, badge: '✅ L2 跨周期可信 (1.0R)' },
    },
    now: tradeMorning,
  });
  assert.equal(l2RotPass.effectiveR, 1.0);
  assert.equal(l2RotPass.recommendedShares, 5000);

  // 3) 非普涨环境中起爆严选明确失败，禁止买入。
  const weakIgnStock = {
    ...ignStock,
    ignitionMeta: {
      ...ignStock.ignitionMeta,
      isMainTheme: false,
      rs5d: 0.3,
      ignitionScore: 77,
      rotationStrictQualified: false,
    },
  };
  const blockedByRotation = computeOneRSizing({
    stock: weakIgnStock,
    entryPrice: 10.0,
    totalAssets: 200000,
    availableCash: 120000,
    currentMktVal: 0,
    allowedCapPct: 80,
    sentiment: {
      riskValve: 'GREEN',
      rotationGate: {
        fiveState: 'STRUCTURAL_ROTATION',
        fiveStateLabel: '🎯 结构分化期',
        shortGateOpen: true,
      },
    },
    trustGates: {
      ignition: { tier: 'L2', recR: 1.0, badge: '✅ L2 跨周期可信 (1.0R)' },
    },
    now: tradeMorning,
  });
  assert.equal(blockedByRotation.effectiveR, 0);
  assert.equal(blockedByRotation.limitingKey, 'r_gate');
  assert.equal(blockedByRotation.recommendedShares, 0);
  assert.equal(blockedByRotation.evalForQty(2500).exceedsEffectiveR, true);
  assert.equal(blockedByRotation.evalForQty(5000).exceedsEffectiveR, true);

  // 4) 短线做T在分化期未满足双门禁（派发日 CAUTION 或上涨占比 <48% -> shortGateOpen=false） -> 0R (0股)
  const shortStock = {
    code: '002255',
    name: '海陆重工',
    tier: 'short',
    poolTag: '短线',
    shares: 0,
    price: 10.0,
    stopPrice: 9.5,
  };
  const shortBlocked = computeOneRSizing({
    stock: shortStock,
    entryPrice: 10.0,
    totalAssets: 200000,
    availableCash: 120000,
    currentMktVal: 0,
    allowedCapPct: 80,
    sentiment: {
      riskValve: 'GREEN',
      rotationGate: {
        fiveState: 'STRUCTURAL_ROTATION',
        fiveStateLabel: '🎯 结构分化期',
        shortGateOpen: false,
        shortGateReason: '上证派发日为 CAUTION 且上涨占比 43% < 48%',
      },
    },
    trustGates: {
      short: { tier: 'L1', recR: 0.5, badge: '⚖️ L1 顺风试错 (0.5R)' },
    },
    now: tradeMorning,
  });
  assert.equal(shortBlocked.plan.strategyKey, 'short');
  assert.equal(shortBlocked.effectiveR, 0);
  assert.equal(shortBlocked.recommendedShares, 0);

  // L0 不允许以日线代理为由上调仓位。
  const tailCand = { code: '002100', name: '尾盘测试', isTailActive: true, shares: 0, price: 10.0, stop: 9.7 };
  const tailProxyFallback = resolvePositionRMultiplier({
    stock: tailCand,
    trustGates: { tail: { tier: 'L0', recR: 0.0, liveClosedCount: 6 } },
  });
  assert.equal(tailProxyFallback.isDailyProxyFallback, false);
  assert.equal(tailProxyFallback.effectiveR, 0);

  const tailLiveFrozen = resolvePositionRMultiplier({
    stock: tailCand,
    trustGates: { tail: { tier: 'L0', recR: 0.0, liveClosedCount: 25 } },
  });
  assert.equal(tailLiveFrozen.isDailyProxyFallback, false);
  assert.equal(tailLiveFrozen.effectiveR, 0);

  // 6) TailSection 尾盘建仓 computeOneRSizing 双因子联动（isTailBuy=true + 五态环境 + 可信度折算）
  const tailDay1440 = new Date('2026-12-22T14:40:00+08:00');
  // (a) 结构分化期 + 后端明确授权 L1 -> effectiveR=0.5 (10万资产, 1R=1500, 0.5R=750, 止损距0.3 -> 2500股, 再与10%单票顶格1000股取严=1000股; 若资产30万, 0.5R=2250 -> 7500股 vs 单票3万=3000股; 若止损距0.5即9.5, 10万资产 1R=3000股, 0.5R=1500股, 设 singleMaxPct=30 则 r_gate=1500 胜出)
  const tailHalfSizing = computeOneRSizing({
    stock: { code: '002100', name: '尾盘黑马A', shares: 0, isTailActive: true, stop: 9.5, tp1: 10.25 },
    entryPrice: 10.0,
    stopPrice: 9.5,
    totalAssets: 100000,
    availableCash: 50000,
    currentMktVal: 10000,
    allowedCapPct: 80,
    posRules: { riskPerTradePct: 1.5, singleMaxPct: 30 },
    isTailBuy: true,
    sentiment: {
      riskValve: 'GREEN',
      rotationGate: { fiveState: 'STRUCTURAL_ROTATION', fiveStateLabel: '🎯 结构分化期', shortGateOpen: true },
    },
    trustGates: { tail: { tier: 'L1', recR: 0.5, liveClosedCount: 5 } },
    now: tailDay1440,
  });
  assert.equal(tailHalfSizing.plan.strategyKey, 'tail');
  assert.equal(tailHalfSizing.effectiveR, 0.5);
  assert.equal(tailHalfSizing.limitingKey, 'r_gate');
  assert.equal(tailHalfSizing.recommendedShares, 1500);
  assert.equal(tailHalfSizing.evalForQty(2500).exceedsEffectiveR, true);

  // (b) 普跌下行/退潮期 (wbLatest BAD / BROAD_SELLOFF) -> 尾盘建仓严格折算为 0R (0股)
  const tailSelloffZero = computeOneRSizing({
    stock: { code: '002100', name: '尾盘黑马A', shares: 0, isTailActive: true, stop: 9.8, tp1: 10.25 },
    entryPrice: 10.0,
    stopPrice: 9.8,
    totalAssets: 100000,
    availableCash: 50000,
    currentMktVal: 0,
    allowedCapPct: 40,
    isTailBuy: true,
    wbLatest: {
      env: {
        level: 'BAD',
        rotationGate: { fiveState: 'BROAD_SELLOFF', fiveStateLabel: '🌧️ 普跌下行·退潮期', shortGateOpen: false },
      },
    },
    trustGates: { tail: { tier: 'L1', recR: 0.5, liveClosedCount: 22 } },
    now: tailDay1440,
  });
  assert.equal(tailSelloffZero.effectiveR, 0);
  assert.equal(tailSelloffZero.recommendedShares, 0);
});

test('Code Review Must-Fix 回归护栏：L0代理不豁免、空串现金、0R越权、长线转轨与跨策略隔离', () => {
  // 后端冻结不可绕过
  const tailProxyRes = resolvePositionRMultiplier({
    stock: { code: '600001', category: 'tail', isTailActive: true, price: 10 },
    sentiment: {
      riskValve: 'GREEN',
      rotationGate: { fiveState: 'STRUCTURAL_ROTATION', fiveStateLabel: '结构分化', shortGateOpen: true },
    },
    trustGates: {
      tail: {
        tier: 'L0',
        recR: 0,
        liveClosedCount: 3,
        todayMarketState: 'STRUCTURAL_ROTATION',
        todayRecR: 0,
        todayEnvStats: { count: 12, avgR: -0.2 },
      },
    },
  });
  assert.equal(tailProxyRes.isDailyProxyFallback, false);
  assert.equal(tailProxyRes.effectiveR, 0);

  // 2) availableCash="" 不得隐式转为 0 锁死股数
  const emptyCashSizing = computeOneRSizing({
    ...readyContext,
    stock: { code: '600001', price: 10, cost: 10 },
    totalAssets: 100000,
    availableCash: '',
    allowedCapPct: 80,
  });
  assert.ok(emptyCashSizing.recommendedShares >= 100);
  assert.notEqual(emptyCashSizing.limitingKey, 'cash');

  // 3) 0R 暂停期只要买任意股数 (>0) 即判 exceedsEffectiveR=true（不留 +0.15R 宽容度）
  const zeroRSizing = computeOneRSizing({
    ...readyContext,
    stock: { code: '600002', price: 10, stop: 9.5 },
    entryPrice: 10,
    stopPrice: 9.5,
    totalAssets: 200000,
    allowedCapPct: 80,
    sentiment: {
      riskValve: 'RED',
      rotationGate: { fiveState: 'BROAD_SELLOFF', fiveStateLabel: '普跌退潮', shortGateOpen: false },
    },
  });
  assert.equal(zeroRSizing.effectiveR, 0);
  assert.equal(zeroRSizing.evalForQty(100).exceedsEffectiveR, true);
  assert.equal(zeroRSizing.evalForQty(0).exceedsEffectiveR, false);

  // 4) 显式指定 1.5R 仍受策略信任额度封顶。
  const boostSizing = computeOneRSizing({
    ...readyContext,
    stock: { code: '600003', price: 10, stop: 9.5 },
    entryPrice: 10,
    stopPrice: 9.5,
    totalAssets: 200000,
    allowedCapPct: 80,
    posRules: { riskPerTradePct: 1.5, singleMaxPct: 60 },
    rMultiplier: 1.5,
  });
  assert.equal(boostSizing.effectiveR, 1);
  assert.equal(boostSizing.recommendedShares, boostSizing.oneRShares);

  // 5) 起爆转长线底仓 (category='long' 且残留 ignitionMeta.stopPrice) 保持 steady/long 分类
  const convertedLongPlan = resolveStockTradePlan({
    code: '600004',
    category: 'long',
    tier: 'long',
    price: 20,
    ignitionMeta: { stopPrice: 18.8, strategy: 'ignition' },
  });
  assert.equal(convertedLongPlan.engine, 'long');
  assert.equal(convertedLongPlan.strategyKey, 'steady');

  // 6) 起爆标的不受短线 wbLatest.candidates.rotationStrictPass=false 跨策略污染，且需满足第 3 项条件
  const ignNotPolluted = resolvePositionRMultiplier({
    trustGates: readyGates,
    auctionOpenPct: 1, // 固定合格竞价，隔离运行时段对跨策略断言的影响
    stock: {
      code: '600005',
      planStrategy: 'ignition',
      price: 10,
      isMainTheme: true,
      rs5d: 1.8,
      score: 84,
      stage: 'SHAKEOUT_READY',
    },
    sentiment: {
      riskValve: 'GREEN',
      rotationGate: { fiveState: 'STRUCTURAL_ROTATION', fiveStateLabel: '结构分化', shortGateOpen: false },
    },
    wbLatest: {
      candidates: [{ code: '600005', rotationStrictPass: false }],
    },
  });
  assert.equal(ignNotPolluted.effectiveR, 1.0);

  const ignMissingStage3 = resolvePositionRMultiplier({
    trustGates: readyGates,
    auctionOpenPct: 1,
    stock: {
      code: '600006',
      planStrategy: 'ignition',
      price: 10,
      isMainTheme: true,
      rs5d: 0.2,
      score: 84,
      stage: 'CONVERGED_WAIT',
    },
    sentiment: {
      riskValve: 'GREEN',
      rotationGate: { fiveState: 'STRUCTURAL_ROTATION', fiveStateLabel: '结构分化', shortGateOpen: true },
    },
  });
  assert.equal(ignMissingStage3.effectiveR, 0.5);

  // 7) 离线 wbLatest WARN->YELLOW(0.5R), UNKNOWN->0R，以及大盘 DOWNTREND 兜底 0R
  const warnWb = resolvePositionRMultiplier({
    trustGates: readyGates,
    stock: { code: '600007', category: 'short', price: 10, rotationStrictPass: true },
    wbLatest: {
      env: {
        level: 'WARN',
        rotationGate: { fiveState: 'STRUCTURAL_ROTATION', fiveStateLabel: '结构分化', shortGateOpen: true },
      },
    },
  });
  assert.equal(warnWb.effectiveR, 0.5);

  const unknownWb = resolvePositionRMultiplier({
    trustGates: readyGates,
    stock: { code: '600008', category: 'short', price: 10 },
    wbLatest: { env: { level: 'UNKNOWN', text: '缺少 plan' } },
  });
  assert.equal(unknownWb.effectiveR, 0);

  const downGuard = resolvePositionRMultiplier({
    trustGates: readyGates,
    stock: { code: '600009', category: 'short', price: 10, rotationStrictPass: true },
    sentiment: {
      riskValve: 'GREEN',
      macroTiming: { structure: 'DOWNTREND', posture: 'HOLD_FIRE' },
      rotationGate: { fiveState: 'STRUCTURAL_ROTATION', fiveStateLabel: '结构分化', shortGateOpen: true },
    },
  });
  assert.equal(downGuard.fiveState, 'BROAD_SELLOFF');
  assert.equal(downGuard.effectiveR, 0);

  // 8) 尾盘/打板代理保护严堵早期失血漏洞：实盘满 8 笔但未满 20 笔时若已明显失血 (liveAvgR <= -0.25R) 立即锁死 0R
  const tailEarlyBleed = resolvePositionRMultiplier({
    stock: { code: '002100', name: '尾盘失血样本', isTailActive: true, shares: 0, price: 10.0, stop: 9.8 },
    sentiment: {
      riskValve: 'GREEN',
      rotationGate: { fiveState: 'STRUCTURAL_ROTATION', fiveStateLabel: '结构分化', shortGateOpen: true },
    },
    trustGates: {
      tail: {
        tier: 'L0',
        recR: 0.0,
        liveClosedCount: 10,
        liveStats: { count: 10, avgR: -0.42 },
        recentAvgR: -0.45,
      },
    },
  });
  assert.equal(tailEarlyBleed.isDailyProxyFallback, false);
  assert.equal(tailEarlyBleed.effectiveR, 0);

  // 9) 680日长周期已证伪负期望 (allowProxyTrial=false 或 closedCount>=20 且 histStats.avgR<=0) 时，哪怕实盘 <20 笔也必须严格锁死 0R
  const tailHistFalsified = resolvePositionRMultiplier({
    stock: { code: '002100', name: '尾盘长周期负期望', isTailActive: true, shares: 0, price: 10.0, stop: 9.8 },
    sentiment: {
      riskValve: 'GREEN',
      rotationGate: { fiveState: 'STRUCTURAL_ROTATION', fiveStateLabel: '结构分化', shortGateOpen: true },
    },
    trustGates: {
      tail: {
        tier: 'L0',
        recR: 0.0,
        closedCount: 698,
        liveClosedCount: 5,
        histFalsified: true,
        allowProxyTrial: false,
        histStats: { count: 698, avgR: -0.33, meanNetPct: -0.66 },
      },
    },
  });
  assert.equal(tailHistFalsified.isDailyProxyFallback, false);
  assert.equal(tailHistFalsified.effectiveR, 0);

  // 10) Exp-A 前端对齐：稳健长线底仓 (category='long') 持仓满20日浮盈仅+1%时不触发短线 TIME_STOP，仅在有效跌破 MA60 时预警 MA60_TREND_BROKEN
  const ksHealthy60 = Array.from({ length: 60 }, (_, idx) => ({
    date: `2026-10-${String((idx % 28) + 1).padStart(2, '0')}`,
    close: 20.0,
  }));
  const steadyHealthy = evaluateHoldingLifecycle(
    {
      code: '601318',
      name: '中国平安',
      category: 'long',
      tier: 'long',
      shares: 1000,
      cost: 20.0,
      price: 20.2,
      entryDate: '2026-11-20',
      _ks: ksHealthy60,
    },
    { now: new Date('2026-12-24T14:00:00+08:00') }
  );
  assert.equal(steadyHealthy.engine, 'long');
  assert.equal(steadyHealthy.timeStopDue, false);
  assert.equal(steadyHealthy.ma60TrendBroken, false);
  assert.equal(steadyHealthy.phase, 'HOLD_LURK');

  const ksBroken60 = [
    ...ksHealthy60.slice(0, 58),
    { date: '2026-12-23', close: 19.65 },
    { date: '2026-12-24', close: 19.60 },
  ];
  const steadyBroken = evaluateHoldingLifecycle(
    {
      code: '601318',
      name: '中国平安',
      category: 'long',
      tier: 'long',
      shares: 1000,
      cost: 20.0,
      price: 19.6,
      entryDate: '2026-11-20',
      _ks: ksBroken60,
    },
    { now: new Date('2026-12-24T14:00:00+08:00') }
  );
  assert.equal(steadyBroken.ma60TrendBroken, true);
  assert.equal(steadyBroken.phase, 'MA60_TREND_BROKEN');

  // 11) 横盘起爆 T+1 09:25 集合竞价温和红开门禁 (0%~+2.5%) 硬接入 computeOneRSizing，且盘后/T0当日不误拦
  const auctionMorning = new Date('2026-12-22T09:26:00+08:00');
  const afterClose = new Date('2026-12-22T16:10:00+08:00');
  const ignBase = {
    code: '601908',
    name: '京运通',
    planStrategy: 'ignition',
    strategyTag: '起爆',
    signalDate: '2026-12-21',
    shares: 0,
    prevClose: 10.0,
    price: 10.0,
    stopPrice: 9.5,
    isMainTheme: true,
    rs5d: 2.5,
    score: 86,
    stage: 'SHAKEOUT_READY',
  };
  const ignGreenOpen = computeOneRSizing({
    stock: { ...ignBase, open: 9.92, price: 9.92 },
    entryPrice: 9.92,
    stopPrice: 9.45,
    totalAssets: 200000,
    availableCash: 100000,
    allowedCapPct: 80,
    sentiment: { riskValve: 'GREEN', rotationGate: { fiveState: 'BROAD_RALLY' } },
    trustGates: { ignition: { tier: 'L2', recR: 1.0 } },
    now: auctionMorning,
  });
  assert.equal(ignGreenOpen.rPolicy.ignAuctionGate?.status, 'SKIP_WEAK');
  assert.equal(ignGreenOpen.effectiveR, 0);
  assert.equal(ignGreenOpen.recommendedShares, 0);

  const ignHotGap = computeOneRSizing({
    stock: { ...ignBase, open: 10.32, price: 10.32 },
    entryPrice: 10.32,
    stopPrice: 9.8,
    totalAssets: 200000,
    availableCash: 100000,
    allowedCapPct: 80,
    sentiment: { riskValve: 'GREEN', rotationGate: { fiveState: 'BROAD_RALLY' } },
    trustGates: { ignition: { tier: 'L2', recR: 1.0 } },
    now: auctionMorning,
  });
  assert.equal(ignHotGap.rPolicy.ignAuctionGate?.status, 'SKIP_GAP');
  assert.equal(ignHotGap.effectiveR, 0);
  assert.equal(ignHotGap.recommendedShares, 0);

  const ignSweetOpen = computeOneRSizing({
    stock: { ...ignBase, open: 10.12, price: 10.12 },
    entryPrice: 10.12,
    stopPrice: 9.6,
    totalAssets: 200000,
    availableCash: 100000,
    allowedCapPct: 80,
    sentiment: { riskValve: 'GREEN', rotationGate: { fiveState: 'BROAD_RALLY' } },
    trustGates: { ignition: { tier: 'L2', recR: 1.0 } },
    now: auctionMorning,
  });
  assert.equal(ignSweetOpen.rPolicy.ignAuctionGate?.status, 'QUALIFIED');
  assert.equal(ignSweetOpen.effectiveR, 1.0);
  assert.ok(ignSweetOpen.recommendedShares >= 100);

  // 盘后复盘 (16:10) 不得误拿当日 T0 开盘价锁死明日计划；T0 当日信号亦不得误判
  const ignAfterClose = computeOneRSizing({
    stock: { ...ignBase, open: 9.8, price: 10.0 },
    entryPrice: 10.0,
    stopPrice: 9.5,
    totalAssets: 200000,
    availableCash: 100000,
    allowedCapPct: 80,
    sentiment: { riskValve: 'GREEN', rotationGate: { fiveState: 'BROAD_RALLY' } },
    trustGates: { ignition: { tier: 'L2', recR: 1.0 } },
    now: afterClose,
  });
  assert.equal(ignAfterClose.rPolicy.ignAuctionGate, null);
  assert.equal(ignAfterClose.effectiveR, 1.0);

  const ignSameDay = computeOneRSizing({
    stock: { ...ignBase, signalDate: '2026-12-22', open: 9.8, price: 10.0 },
    entryPrice: 10.0,
    stopPrice: 9.5,
    totalAssets: 200000,
    availableCash: 100000,
    allowedCapPct: 80,
    sentiment: { riskValve: 'GREEN', rotationGate: { fiveState: 'BROAD_RALLY' } },
    trustGates: { ignition: { tier: 'L2', recR: 1.0 } },
    now: auctionMorning,
  });
  assert.equal(ignSameDay.rPolicy.ignAuctionGate, null);
  assert.equal(ignSameDay.effectiveR, 1.0);
});

test('Code Review Must-Fix 回归与决策矩阵穷举格：昨日BEAR_STRICT不劫持实时多头、竞价边界、MA60对齐与SYSTEM_VIOLATION_TAGS', () => {
  // 1) 昨日静态 wbLatest BEAR_STRICT 绝不劫持今日实时多头 sentiment
  const liveRallySent = {
    riskValve: 'GREEN',
    upRatio: 72.5,
    macroTiming: { structure: 'UPTREND', posture: 'FULL_ATTACK' },
    rotationGate: { fiveState: 'BROAD_RALLY', fiveStateLabel: '🔥 普涨共振期', shortGateOpen: true },
  };
  const staleBearWb = {
    env: { level: 'BAD', regimeMode: 'BEAR_STRICT', text: '昨日大盘下行' },
  };
  const polRally = resolvePositionRMultiplier({
    auctionOpenPct: 0,
    stock: { code: '601908', planStrategy: 'ignition', shares: 0, isMainTheme: true, score: 85, rs5d: 2.0 },
    sentiment: liveRallySent,
    wbLatest: staleBearWb,
    trustGates: { ignition: { tier: 'L2', recR: 1.0 } },
  });
  assert.equal(polRally.fiveState, 'BROAD_RALLY');
  assert.equal(polRally.effectiveR, 1.0);

  // 2) Sweep Grid：WASHOUT_BOUNCE + RED 必须锁死非抄底策略为 0R；未知 fiveState 绝不 Fail-Open 为 1.0R
  for (const strat of ['ignition', 'short', 'tail', 'board', 'steady']) {
    const washRed = resolvePositionRMultiplier({
      stock: { code: '600001', planStrategy: strat, tier: strat === 'steady' ? 'long' : 'short', shares: 0 },
      sentiment: {
        riskValve: 'RED',
        rotationGate: { fiveState: 'WASHOUT_BOUNCE', fiveStateLabel: '🛟 冰点修复期', shortGateOpen: false },
      },
    });
    assert.equal(washRed.regimeR, 0.0, `WASHOUT_BOUNCE+RED 下 ${strat} 必须返回 0R`);
  }
  const washRedBottom = resolvePositionRMultiplier({
    stock: { code: '600001', planStrategy: 'bottom', strategyTag: '抄底', shares: 0 },
    sentiment: {
      riskValve: 'RED',
      rotationGate: { fiveState: 'WASHOUT_BOUNCE', fiveStateLabel: '🛟 冰点修复期', shortGateOpen: false },
    },
  });
  assert.equal(washRedBottom.regimeR, 0.5);

  const unknownStatePol = resolvePositionRMultiplier({
    stock: { code: '600001', planStrategy: 'ignition', shares: 0 },
    sentiment: { riskValve: 'GREEN', rotationGate: { fiveState: 'MYSTERY_STATE' } },
  });
  assert.ok(unknownStatePol.regimeR <= 0.5, '未知五态枚举绝不 Fail-Open 为 1.0R');

  // tail/board 代理试错不得绕过历史因果 FREEZE
  const frozenTailProxy = resolvePositionRMultiplier({
    stock: { code: '600001', isTailActive: true, shares: 0 },
    trustGates: {
      tail: { tier: 'L0', recR: 0.0, liveClosedCount: 3, closedCount: 80, histStats: { avgR: 0.02, meanNetPct: 0.1 }, causalHealth: { histAction: 'FREEZE' } },
    },
  });
  assert.equal(frozenTailProxy.trustR, 0.0);

  // 3) 竞价门禁边界：精确 +2.50% (12.30/12.00) 必须 QUALIFIED；09:20 未定盘不触发；非 ISO signalDate 不可绕过；非法时钟不漏放
  const at0926 = new Date('2026-12-22T09:26:00+08:00');
  const at0920 = new Date('2026-12-22T09:20:00+08:00');
  const ignExact25 = computeOneRSizing({
    stock: { code: '601908', planStrategy: 'ignition', signalDate: '2026-12-21', shares: 0, prevClose: 12.0, open: 12.3, price: 12.3, stopPrice: 11.4 },
    entryPrice: 12.3,
    stopPrice: 11.4,
    totalAssets: 200000,
    availableCash: 100000,
    now: at0926,
  });
  assert.equal(ignExact25.rPolicy.ignAuctionGate?.status, 'QUALIFIED');

  const ignPre0925 = computeOneRSizing({
    stock: { code: '601908', planStrategy: 'ignition', signalDate: '2026-12-21', shares: 0, prevClose: 12.0, open: 11.8, price: 11.8, stopPrice: 11.4 },
    entryPrice: 11.8,
    stopPrice: 11.4,
    totalAssets: 200000,
    now: at0920,
  });
  assert.equal(ignPre0925.rPolicy.ignAuctionGate, null);

  const ignBadSigDate = computeOneRSizing({
    stock: { code: '601908', planStrategy: 'ignition', signalDate: '2026/12/21', shares: 0, prevClose: 10.0, open: 9.8, price: 9.8, stopPrice: 9.5 },
    entryPrice: 9.8,
    stopPrice: 9.5,
    totalAssets: 200000,
    now: at0926,
  });
  assert.equal(ignBadSigDate.rPolicy.ignAuctionGate?.status, 'SKIP_WEAK');

  const ignInvalidDate = computeOneRSizing({
    stock: { code: '601908', planStrategy: 'ignition', signalDate: '2026-12-21', shares: 0, prevClose: 10.0, open: 9.8, price: 9.8, stopPrice: 9.5 },
    entryPrice: 9.8,
    stopPrice: 9.5,
    totalAssets: 200000,
    now: new Date('invalid'),
  });
  assert.equal(ignInvalidDate.rPolicy.ignAuctionGate, null);

  // 显式 short 携带 stopPrice 不得误归类为 ignition
  const shortPlan = resolveStockTradePlan({
    code: '600111',
    planStrategy: 'short',
    tier: 'short',
    price: 10.0,
    ignitionMeta: { stopPrice: 9.6 },
  });
  assert.equal(shortPlan.strategyKey, 'short');

  // 4) evaluateHoldingLifecycle MA60：当 _ks 末根为 T-1（不含当日）时，必须拿 T-1 而非 T-2 构成两日破线判定
  const ksPrevDayOnly = Array.from({ length: 60 }, (_, idx) => ({
    date: idx === 58 ? '2026-12-22' : idx === 59 ? '2026-12-23' : `2026-09-${String((idx % 28) + 1).padStart(2, '0')}`,
    close: idx === 59 ? 19.6 : 20.0, // T-2=20.0 在线上, T-1=19.6 破线 (<19.8)
  }));
  const lcBrokenT1 = evaluateHoldingLifecycle(
    {
      code: '601318',
      category: 'long',
      tier: 'long',
      shares: 1000,
      cost: 20.0,
      price: 19.65, // 今日 19.65 也破线 (<19.79)，与 T-1 构成连续两日破 MA60*0.99
      entryDate: '2026-11-20',
      _ks: ksPrevDayOnly,
    },
    { now: new Date('2026-12-24T14:00:00+08:00') }
  );
  assert.equal(lcBrokenT1.ma60TrendBroken, true);
  assert.equal(lcBrokenT1.phase, 'MA60_TREND_BROKEN');

  // 5) SYSTEM_VIOLATION_TAGS 纳入 overcap / single_overcap 对齐 PerfPage L3 人机对账
  assert.ok(SYSTEM_VIOLATION_TAGS.has('overcap'));
  assert.ok(SYSTEM_VIOLATION_TAGS.has('single_overcap'));
});
