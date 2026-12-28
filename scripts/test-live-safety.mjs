import { parseBrokerTrades } from '../src/services/brokerImport.js';
import { applyLogUpdate } from '../src/services/buyRiskReview.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { getTodayTStatus, todayStr } from '../src/services/utils.js';
import { inventoryStatus, tailInventory, saleProtection, resetTP1 } from '../src/services/inventory.js';
import { evaluateHoldingLifecycle } from '../src/services/tradingLifecycle.js';
import { computeOneRSizing } from '../src/services/positionSizing.js';
import { oneRBudget } from '../src/services/positionSizing.js';
import { stockRiskSector } from '../src/services/risk.js';
import { code6 as riskCode, orderAccount, dailyRiskContext, checkPreTrade, FEED_TTL } from '../src/services/preTradeGuard.js';
import { getAllowedPosCap } from '../src/services/risk.js';
import { resolvePositionRMultiplier } from '../src/services/positionPolicy.js';
import { isLocalEmpty, hydrationAction, queueSnapshot, acknowledge, mergeVault, uniqueEvents, newEventId } from '../src/services/vaultSync.js';

const date = '2026-12-22';
const now = new Date(date + 'T09:25:00+08:00');
const stock = { code: '600123', shares: 0, planStrategy: 'ignition', open: 10, prevClose: 10, signalDate: '2026-12-21' };
const log = (dir, qty = 100) => ({ date, code: stock.code, dir, qty });
const status = (shares, ...logs) => inventoryStatus({ ...stock, shares }, logs, date);
const sentiment = { riskValve: 'GREEN', rotationGate: { fiveState: 'BROAD_RALLY' } };
const trustGates = { ignition: { tier: 'L2', recR: 1 } };
const context = { stock, now, sentiment, trustGates, explicitRMultiplier: 1.5 };
const meta = { loaded: true, lastUpdatedAt: +now };
const order = { ...context, kind: 'buy', now: +now, qty: 100, price: 10, cash: 2000,
  outflow: 1005, totalAssets: 100000, marketValue: 0, sentimentMeta: meta, trustGateMeta: meta };

test('成对正倒T消耗昨仓，独立未平买腿不被抵消，旧日志仍支持名称匹配', () => {
  for (const dir of ['正T', '倒T']) {
    const one = getTodayTStatus({ ...stock, shares: 100 }, [{ date: todayStr(), stock: '证券 (600123)', dir, qty: 100 }]);
    assert.deepEqual([one.sellableShares, one.t1LockedShares, one.prevBaseShares, one.closedTCount], [0, 100, 100, 1]);
    const two = status(300, log(dir));
    assert.equal(two.sellableShares, 200);
    const three = status(100, log(dir), log('底仓减持', 200));
    assert.deepEqual([three.sellableShares, three.t1LockedShares, three.prevBaseShares], [0, 100, 300]);
    for (const buy of ['正T买入', '正T开仓', '买入加仓']) {
      const mixed = status(400, log(dir), log(buy));
      assert.deepEqual([mixed.unclosedShares, mixed.sellableShares, mixed.t1LockedShares], [100, 200, 200]);
    }
  }
});

test('首日、先卖后买及分批成交保持股数守恒', () => {
  assert.equal(status(200, log('买入建仓', 200)).sellableShares, 0);
  for (const rows of [[log('直接卖出'), log('直接买入')], [log('正T买入'), log('正T卖出')]]) {
    const t = status(300, ...rows);
    assert.deepEqual([t.sellableShares, t.t1LockedShares, t.unclosedShares], [200, 100, 0]);
  }
  const t = status(400, log('买入加仓', 200), log('直接卖出'));
  assert.equal(t.unclosedShares, 100);
  assert.equal(t.sellableShares + t.t1LockedShares, 400);
  assert.equal(inventoryStatus({ ...stock, shares: 100, entryDate: date }, [], date).sellableShares, 0);
});

test('尾盘当日、周末、老记录与丢失日期均安全锁仓，次交易日解锁', () => {
  const act = { ...stock, shares: 100 };
  for (const field of ['entryDate', 'date', 'buyDate']) {
    const item = { ...act, [field]: date };
    const inventory = tailInventory(item, [], date);
    assert.equal(inventory.lockReason, 'SAME_DAY_T0');
    assert.equal(tailInventory(item, [], '2026-12-26').lockReason, 'NON_TRADE_DAY');
    assert.equal(checkPreTrade({ ...order, kind: 'sell', inventory }).ok, false);
    assert.equal(tailInventory(item, [], '2026-12-23').sellableShares, 100);
    assert.equal(tailInventory(item, [], '2026-12-26').sellableShares, 0);
  }
  assert.equal(tailInventory(act, [log('尾盘买入')], date).sellableShares, 0);
  assert.equal(tailInventory(act, [log('尾盘买入')], '2026-12-23').sellableShares, 100);
  assert.equal(tailInventory(act, [], '2026-12-23').lockReason, 'MISSING_DATE');
  assert.equal(tailInventory(act, [], '2026-12-23').sellableShares, 0);
});

test('TP1 分笔成交、JSON重登、回落、防守告警及清仓重开', () => {
  const plan = { tp1: 11, stopPrice: 9 };
  let p = { ...stock, shares: 400, cost: 9.8, initialCost: 10, price: 11.5 };
  assert.deepEqual(saleProtection(p, plan, 100, 10.9, date), {});
  p = { ...p, ...saleProtection(p, plan, 100, 11, date), shares: 300 };
  p = JSON.parse(JSON.stringify({ ...p, ...saleProtection(p, plan, 100, 11.2, 'later'), shares: 200, price: 10.1 }));
  assert.deepEqual([p.tp1FilledQty, p.tp1FillPrice, p.tp1FilledAt, p.effectiveStop], [200, 11.2, 'later', 10]);
  assert.equal(evaluateHoldingLifecycle(p, { now }).phase, 'TP1_FILLED');
  assert.equal(evaluateHoldingLifecycle({ ...p, price: 9.8 }, { now }).phase, 'TP1_STOP_ALERT');
  assert.deepEqual(saleProtection(p, plan, 200, 10, date), resetTP1);
  assert.equal(evaluateHoldingLifecycle({ ...p, shares: 0 }), null);
  assert.notEqual(evaluateHoldingLifecycle({ ...p, ...resetTP1 }, { now }).phase, 'TP1_FILLED');
});

test('无天时、无信任、红灯、竞价缺失与L0均不可用显式倍率穿透', () => {
  for (const s of [null, undefined, {}, { riskValve: 'STALE' }]) {
    assert.equal(getAllowedPosCap(s).capPct, 0);
    assert.equal(checkPreTrade({ ...order, sentiment: s }).ok, false);
  }
  for (const gates of [null, {}, { short: { recR: 1 } }, { ignition: {} }]) {
    const p = resolvePositionRMultiplier({ ...context, trustGates: gates });
    assert.equal(p.trustR, 0);
    assert.equal(p.effectiveR, 0);
    assert.match(p.reason, /信任门控未就绪/);
  }
  for (const props of [{ open: 0 }, { prevClose: NaN }, { open: undefined }]) {
    const p = resolvePositionRMultiplier({ ...context, stock: { ...stock, ...props } });
    assert.equal(p.ignAuctionGate.pass, false);
    assert.equal(p.effectiveR, 0);
    assert.match(p.reason, /行情/);
  }
  for (const override of [{ auctionOpenPct: 2.51 }, { auctionOpenPct: -0.01 },
    { trustGates: { ignition: { tier: 'L0', recR: 1 } } }, { sentiment: { riskValve: 'RED' } }]) {
    assert.equal(resolvePositionRMultiplier({ ...context, ...override }).effectiveR, 0);
  }
  assert.equal(checkPreTrade(order).ok, true);
});

test('门卫区分新增风险和减仓，冲突、过期、无现金均禁止买入，卖出仍校验库存', () => {
  for (const override of [{ conflict: true }, { quoteStale: true }, { cash: null }, { cash: 1000 }, { now: +now + FEED_TTL },
    { trustGateMeta: { ...meta, error: 'timeout' } }, { sentimentMeta: null }]) {
    const changes = { ...order, ...override, inventory: { sellableShares: 100 } };
    for (const kind of ['buy', '正T', '倒T']) assert.equal(checkPreTrade({ ...changes, kind }).ok, false);
    assert.equal(checkPreTrade({ ...changes, kind: 'sell' }).ok, true);
    assert.equal(checkPreTrade({ ...changes, kind: 'sell', qty: 200 }).ok, false);
  }
});

test('金库恢复检查持仓、校准现金与修订号，旧上传回包不得清除新成交', () => {
  const base = { pool: [], logs: [], availableCash: 100000 };
  for (const item of [{ pool: [stock] }, { availableCash: 0 }, { initialCapital: 80000 }, { tradeLogs: [{}] },
    { snapshots: [{}] }, { eodArchives: [{}] }, { tailActives: [{}] }]) assert.equal(isLocalEmpty(item), false);
  assert.equal(isLocalEmpty(base, true), false);
  const a = { eventId: newEventId(), qty: 100 };
  const b = { eventId: newEventId(), qty: 100 };
  const sent = queueSnapshot(null, 1, base, { ...base, logs: [a, a] }, 'v1');
  assert.equal(sent.snapshot.logs.length, 1);
  const pending = queueSnapshot(sent, 1, base, { ...base, logs: [b, a] }, 'v2');
  assert.equal(hydrationAction({ pending, revision: 1 }), 'resume');
  assert.equal(hydrationAction({ pending, revision: 2 }), 'conflict');
  const remaining = acknowledge(pending, sent, 2);
  assert.deepEqual(remaining.eventIds, [b.eventId]);
  assert.equal(remaining.baseRevision, 2);
  assert.equal(acknowledge(remaining, remaining, 3), null);
  assert.throws(() => uniqueEvents([a, { ...a, qty: 200 }]));
});

test('三方合并保留两端独立记录，双方改现金拒绝猜算', () => {
  const base = { logs: [], availableCash: 10000 };
  const local = { logs: [{ eventId: 'a' }], availableCash: 9000 };
  const remote = { logs: [{ eventId: 'b' }], availableCash: 10000 };
  const merged = mergeVault(base, local, remote);
  assert.equal(merged.logs.length, 2);
  assert.equal(merged.availableCash, 9000);
  assert.throws(() => mergeVault(base, local, { ...remote, availableCash: 8000 }));
  assert.throws(() => mergeVault(base, local, { ...remote, availableCash: 9000 }), /流水不同/);
  assert.equal(mergeVault(base, local, structuredClone(local)).logs.length, 1);
});

import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { calculateAShareFees, isValidAShareLot } from '../src/services/utils.js';
import { resolveStockTradePlan } from '../src/services/positionPlan.js';

test('从战绩加入自选时保留版本与点火子型，单独更新任一字段均触发签名变化', () => {
  const perf = readFileSync(new URL('../src/views/PerfPage.jsx', import.meta.url), 'utf8');
  const segment = perf.slice(perf.indexOf('const handleAddSingleToPool ='), perf.indexOf('const inPoolCodes ='));
  const row = { strategy: 'ignition', strategyVersion: 'ignition-v3',
    ignitionSubtype: 'CONVERGED_WAIT', subType: 'CONVERGED_WAIT' };
  let meta;
  const handler = vm.runInNewContext(segment + 'handleAddSingleToPool', {
    useCallback: fn => fn, STRAT_META: { ignition: { label: '点火' } }, onAddStock: (_, value) => { meta = value; },
  });
  handler(stock.code, '测试', row);
  for (const key of Object.keys(row)) assert.equal(meta[key], row[key]);
  const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  const expr = app.slice(app.indexOf('const signature = useMemo'), app.indexOf('const { vaultReadyRef'));
  const signature = change => vm.runInNewContext(expr + 'signature', {
    useMemo: fn => fn(), pool: [{ ...stock, ...change }], tradeLogs: [], tailActives: [], snapshots: [],
    eodArchives: [], posRules: {}, initialCapital: 50000, availableCash: 50000,
  });
  const base = signature({});
  for (const change of [{ strategyVersion: row.strategyVersion }, { ignitionSubtype: row.ignitionSubtype },
    ...['stage', 'subType', 'ignitionSubtype'].map(k => ({ ignitionMeta: { [k]: row.ignitionSubtype } }))])
    assert.notEqual(signature(change), base);
});

// Run the actual App event handlers without a broker, browser or network. Replace only React state and I/O.
function executionHarness() {
  const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  const start = app.indexOf('  const settleCash =');
  const end = app.indexOf('  const handleApplyBrokerPositions =', start);
  const initial = { ...stock, shares: 300, tp1: 11, cost: 10, initialCost: 10 };
  const refs = { poolRef: { current: [initial] }, cashRef: { current: 20000 },
    tradeLogsRef: { current: [] }, tailActivesRef: { current: [] } };
  let day = date;
  const errors = [];
  const noop = () => {};
  const fresh = { loaded: true, lastUpdatedAt: Date.now() };
  const state = { ...refs, uniqueEvents, saleProtection, resolveStockTradePlan, resetTP1, tailInventory, newEventId,
    riskCode, applyLogUpdate, oneRBudget, stockRiskSector, orderAccount, dailyRiskContext, computeOneRSizing, checkPreTrade, calculateAShareFees, isValidAShareLot, cash: 20000, totalAssets: 100000, marketValue: 3000,
    isStale: false, vaultStatus: { ready: true }, liveSentiment: sentiment,
    strategyTrustGates: { ...trustGates, tail: { recR: 1 } }, wbLatest: null, trustGateMeta: fresh, sentimentMeta: fresh, readinessAudit: null, readinessMeta: null,
    posRules: { greenMaxPct: 80 }, tiltState: {}, appAllowedCapPct: 80, todayStr: () => day, nowTimeHHMM: () => '14:45',
    getTodayTStatus: (s, logs) => inventoryStatus(s, logs, day), calc: () => ({}), money: String, f2: String,
    toastErr: msg => errors.push(msg), toastOk: noop, setAvailableCash: noop, setTradeLogs: noop,
    setTailActives: noop, setQuickTModal: noop, handleUpdateStock: s => { refs.poolRef.current = [s]; },
    evaluatePreTradeDisciplineGuard: () => ({}), auditTradeExecution: () => ({}), tcodeFromCode: c => 'sh' + c,
    tradeLogs: [], pool: [initial], tailActives: [] };
  const handlers = vm.runInNewContext(app.slice(start, end) +
    app.slice(app.indexOf('  const handleApplyBrokerTrades ='), app.indexOf('  const handleExport =', end)) +
    '\n({ handleUpdateLog, handleBuyStock, handleApplyBrokerTrades, handleConfirmQuickT, handleExecTailBuy, handleExecTailExit })', state);
  return { ...refs, ...handlers, errors, initial, state, advance: () => { day = '2026-12-23'; } };
}

test('App 真实尾盘执行回调：禁止当日回款，跨日分批及重复点击不能重复记账', () => {
  const h = executionHarness();
  h.handleExecTailBuy({ code: '600789', name: '测试', stop: 9, tp1: 11 }, 10, 200);
  assert.deepEqual(h.errors, []);
  const [act] = h.tailActivesRef.current;
  assert.ok(h.tradeLogsRef.current[0].usedRiskR > 0);
  assert.equal(h.tradeLogsRef.current[0].riskStrategy, "tail");
  assert.equal(act.buyDate, date);
  assert.equal(act.entryDate, date);
  assert.equal(act.eventId, h.tradeLogsRef.current[0].eventId);
  const after = h.cashRef.current;
  h.handleExecTailExit(act, 11);
  assert.equal(h.cashRef.current, after);
  assert.match(h.errors.at(-1), /T\+1/);
  h.advance();
  h.state.vaultStatus.conflict = true;
  h.handleExecTailExit(act, 11, 100);
  assert.equal(h.tailActivesRef.current[0].shares, 100);
  h.handleExecTailExit(act, 11);
  const final = h.cashRef.current;
  assert.ok(final > after);
  h.handleExecTailExit(act, 11);
  assert.equal(h.cashRef.current, final);
  assert.equal(h.tradeLogsRef.current.length, 3);
});

test('App 真实快捷回调：成对T、旧弹窗重复卖出、TP1部分成交与清仓重置', () => {
  const h = executionHarness();
  const input = { stock: h.initial, buy: 10, sell: 11, qty: 100 };
  h.handleConfirmQuickT({ ...input, dir: '正T' });
  assert.deepEqual(h.errors, []);
  h.state.vaultStatus.conflict = true;
  h.handleConfirmQuickT({ ...input, dir: '底仓减持' });
  assert.equal(h.poolRef.current[0].tp1FilledQty, 100);
  h.handleConfirmQuickT({ ...input, dir: '直接卖出' });
  const final = h.cashRef.current;
  h.handleConfirmQuickT({ ...input, dir: '直接卖出' });
  assert.equal(h.cashRef.current, final);
  assert.equal(h.poolRef.current[0].shares, 100);
  assert.equal(h.poolRef.current[0].tp1FilledQty, 200);
  h.advance();
  h.handleConfirmQuickT({ ...input, dir: '清仓卖出' });
  assert.equal(h.poolRef.current[0].shares, 0);
  assert.equal(h.poolRef.current[0].tp1Triggered, false);
});

test('无天时上下文及缺日期缺行情均拒绝，明确当日信号免竞价检查', () => {
  const blocked = resolvePositionRMultiplier({ ...context, sentiment: null, wbLatest: null });
  assert.equal(blocked.regimeR, 0);
  assert.equal(blocked.effectiveR, 0);
  assert.match(blocked.reason, /天时总阀未就绪/);
  for (const signalDate of [undefined, '', 'bad', '2026-12-21', date]) {
    const p = resolvePositionRMultiplier({ ...context, stock: { ...stock, signalDate, open: undefined } });
    if (signalDate === date) assert.equal(p.ignAuctionGate, null);
    else {
      assert.equal(p.ignAuctionGate.status, 'MISSING_QUOTE');
      assert.equal(p.auctionR, 0);
      assert.equal(p.effectiveR, 0);
    }
  }
});

test('快捷正T按买价核算仓位，容忍浮点误差，双腿价格均须有效，审计读取最新流水', () => {
  const h = executionHarness();
  h.tailActivesRef.current = [{ code: '000001', price: 10 + 1e-12, shares: 7600 }];
  h.cashRef.current = 21000;
  const input = { stock: h.initial, dir: '正T', qty: 100, buy: 10, sell: 11 };
  h.handleConfirmQuickT({ ...input, buy: 10.01, sell: 9 });
  assert.match(h.errors.pop(), /总仓上限/);
  for (const dir of ['正T', '倒T']) for (const field of ['buy', 'sell']) {
    h.handleConfirmQuickT({ ...input, dir, [field]: 0 });
    assert.match(h.errors.pop(), /价格/);
  }
  assert.equal(h.tradeLogsRef.current.length, 0);
  h.handleConfirmQuickT(input);
  assert.equal(h.tradeLogsRef.current.length, 1);
  const before = h.tradeLogsRef.current;
  const pool = h.poolRef.current;
  let audit;
  h.state.auditTradeExecution = data => { audit = data; return {}; };
  h.handleConfirmQuickT(input);
  assert.equal(audit.prevLogs, before);
  assert.equal(audit.poolList, pool);
});

test('快捷尾盘平仓从 ref 查持仓，拦截时保留弹窗，仅成交后关闭', () => {
  const h = executionHarness();
  let closed = 0;
  h.state.setQuickTModal = () => closed++;
  const act = { id: 't', code: stock.code, name: '尾盘', shares: 100, buyDate: date, cost: 10 };
  h.tailActivesRef.current = [act];
  const sell = () => h.handleConfirmQuickT({ dir: '直接卖出', sell: 11, qty: 100,
    stock: { isTailActive: true, tailActiveId: act.id } });
  sell();
  assert.equal(closed, 0);
  assert.match(h.errors.at(-1), /T\+1/);
  assert.equal(h.handleExecTailExit(act, 11), false);
  h.advance();
  sell();
  assert.equal(closed, 1);
  assert.equal(h.handleExecTailExit(act, 11), false);
});

test('交割单冲突在 React 更新前拒绝，连续导入同步更新 ref', () => {
  const h = executionHarness();
  const row = { eventId: 'broker1', code: stock.code, date, qty: 100, dir: '直接卖出' };
  const updates = [];
  h.state.setTradeLogs = value => updates.push(value);
  h.handleApplyBrokerTrades([row]);
  assert.equal(updates[0], h.tradeLogsRef.current);
  assert.doesNotThrow(() => h.handleApplyBrokerTrades([{ ...row, qty: 200 }]));
  assert.match(h.errors.at(-1), /成交编号/);
  assert.equal(updates.length, 1);
  assert.equal(h.tradeLogsRef.current[0].qty, 100);
  h.handleApplyBrokerTrades([{ ...row, eventId: 'broker2', time: '11:00' }]);
  assert.equal(h.tradeLogsRef.current.length, 2);
  assert.equal(h.tradeLogsRef.current[0].eventId, 'broker2');
});

test('合并持仓时补齐六位证券代码，避免生成重复仓位', () => {
  const base = { pool: [{ code: 1, shares: 100 }] };
  const merged = mergeVault(base, base, { pool: [{ code: '000001', shares: 200 }] });
  assert.deepEqual(merged.pool, [{ code: '000001', shares: 200 }]);
  assert.throws(() => mergeVault({}, base, { pool: [{ code: '000001', shares: 200 }] }), /双方均有修改/);
});

import { createReactComponentHarness } from './react-harness.mjs';
import * as review from '../src/services/buyRiskReview.js';
import * as guard from '../src/services/preTradeGuard.js';
import * as sizing from '../src/services/positionSizing.js';
import * as utils from '../src/services/utils.js';
import * as ledger from '../src/services/ledger.js';
import * as risk from '../src/services/risk.js';
import * as system from '../src/services/tradingSystem.js';

test('真实买入回调使用实时资产、单票市值、半R股数与同票当日累计占用', () => {
  const h = executionHarness();
  Object.assign(h.initial, { planStrategy: 'steady', hybk: '银行', price: 10, stopPrice: 9 });
  h.state.strategyTrustGates.steady = { recR: 1 };
  h.state.sentimentMeta = { ...h.state.sentimentMeta, degradationLevel: 'LIMITED_SENTIMENT' };
  const buy = (qty, stopPriceOverride = 9) => h.handleBuyStock({ stock: h.initial, qty, buy: 10, stopPriceOverride });
  assert.equal(buy(200), false);
  assert.match(h.errors.pop(), /定仓/);
  h.tailActivesRef.current = [{ code: 'sh600123', shares: 500, price: 10, stop: 9 }];
  assert.equal(buy(100), false);
  assert.match(h.errors.pop(), /单票/);
  h.tailActivesRef.current = [];
  assert.equal(buy(100, 8.99), false);
  assert.match(h.errors.pop(), /止损/);
  h.tailActivesRef.current = [{ code: '000001', shares: 5000, status: 'closed', hybk: '银行', price: 10 }];
  assert.equal(buy(100), true, h.errors.join());
  assert.equal(h.tradeLogsRef.current[0].oneRAmount, 345);
  assert.equal(h.tradeLogsRef.current[0].riskSector, '银行');
  assert.equal(buy(100), false);
  assert.match(h.errors.pop(), /同票/);
  assert.equal(h.poolRef.current[0].shares, 400);
});

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  return node?.props ? [node, ...elements(node.props.children)] : [];
}

test('台账逐笔核对仅改风险字段，止损与人工占用均可保存，超额继续限买', () => {
  const input = { price: 10, qty: 100, totalAssets: 50000, posRules: { riskPerTradePct: .5 } };
  assert.equal(sizing.computeBackfilledBuyRisk(input).ok, false);
  const calc = sizing.computeBackfilledBuyRisk({ ...input, stopPrice: 9 });
  assert.equal(calc.usedRiskR, .4);
  for (const manualR of [null, .4, 2.1]) {
    const h = executionHarness();
    const row = { ...log('买入建仓'), eventId: 'order', stock: '证券 (600123)', buy: 10, sell: 0, net: 0, note: '保留' };
    h.tradeLogsRef.current = [row];
    const pending = () => dailyRiskContext(h.tradeLogsRef.current, date, 'steady', '', .1);
    assert.ok(pending().missingRiskLog);
    const Marker = () => null;
    const view = createReactComponentHarness('src/components/LedgerSection.jsx', {
      '../services/buyRiskReview.js': review, '../services/preTradeGuard.js': guard,
      '../services/utils.js': { ...utils, todayStr: () => date }, '../services/ledger.js': ledger,
      '../services/risk.js': risk, '../services/tradingSystem.js': system,
      '../services/api.js': { fetchCoachConfig: async () => ({}) },
      './BuyRiskFields.jsx': { __esModule: true, default: Marker },
    });
    const fields = createReactComponentHarness('src/components/BuyRiskFields.jsx', { '../services/buyRiskReview.js': review });
    const render = () => elements(view.render({ ...input, logs: h.tradeLogsRef.current, onUpdateLog: h.handleUpdateLog }));
    const button = () => render().find(n => n.type === 'button' && n.props.children.includes('逐笔核对'));
    button().props.onClick();
    const form = () => render().find(n => n.type === Marker).props;
    const controls = elements(fields.render(form()));
    assert.equal(controls.filter(n => n.type === 'input' && n.props.readOnly).length, 3);
    const change = patch => form().setDraft(prev => ({ ...prev, ...patch }));
    change({ riskSector: ' 银行 ', riskStrategy: 'steady', stopPrice: 9 });
    if (manualR) {
      change({ riskSource: 'manual_r', manualR: 0 });
      assert.match(form().preview.error, /正数/);
      change({ manualR });
      assert.match(form().preview.error, /依据/);
      change({ riskReason: '原止损缺失，按成交记录核定' });
    }
    assert.equal(form().preview.remaining, 2 - (manualR || .4));
    render().find(n => n.type === 'form').props.onSubmit({ preventDefault() {} });
    assert.equal(button(), undefined);
    const [saved] = h.tradeLogsRef.current;
    assert.equal(saved.usedRiskR, manualR || .4);
    assert.equal(saved.riskSource, manualR ? 'manual_r' : 'confirmed_stop');
    assert.ok(saved.riskConfirmedAt);
    assert.equal(saved.oneRAmount, 250);
    assert.equal(saved.riskSector, '银行');
    for (const k of Object.keys(row)) assert.equal(saved[k], row[k]);
    assert.equal(h.cashRef.current, 20000);
    assert.equal(h.poolRef.current[0], h.initial);
    assert.equal(pending().missingRiskLog, false);
    assert.equal(checkPreTrade({ ...order, dailyRisk: pending() }).ok, manualR !== 2.1);
    view.unmount();
    fields.unmount();
  }
});

test('显式倍率服从父级当日上限及嵌套子类型更低的限额', () => {
  const ignition = { recR: 1, todayRecR: .5, subTypeGates: { SHAKEOUT_READY: { recR: 1, todayRecR: .25 } } };
  const policy = patch => resolvePositionRMultiplier({ ...context, stock: { ...stock, ...patch }, trustGates: { ignition } });
  assert.equal(policy({ rotationStrictQualified: false }).effectiveR, .5);
  for (const patch of [{ subType: 'SHAKEOUT_READY' }, { stage: 'old', ignitionMeta: { subType: 'SHAKEOUT_READY' } }])
    assert.equal(policy(patch).effectiveR, .25);
});

test('没有显式止损的老持仓也保留原有计划止损', () => {
  const h = executionHarness();
  Object.assign(h.initial, { planStrategy: 'steady', price: 10 });
  h.state.strategyTrustGates.steady = { recR: 1 };
  const buy = { stock: h.initial, buy: 10, qty: 100 };
  assert.equal(h.handleBuyStock({ ...buy, stopPriceOverride: 9 }), false);
  assert.match(h.errors.pop(), /止损/);
  assert.equal(h.handleBuyStock(buy), true);
  assert.equal(h.poolRef.current[0].stopPrice, 9.3);
});

test('盘中成交核销保留风险审计和资金仓位，二次导入及过期预览均不能重复记账', () => {
  const header = '成交日期,成交时间,证券代码,操作,成交均价,成交数量,手续费';
  const buy = '20261222,09:40:12,600123,买入,10,100,5.01';
  const sell = '20261222,10:01:12,600123,卖出,11,100,5.57';
  for (const pair of [false, true]) {
    const h = executionHarness();
    let refreshed = 0;
    const refresh = () => refreshed++;
    const risk = { usedRiskR: 0.25, stopPrice: 9.5, riskSector: '银行', riskStrategy: 'steady',
      riskReviewed: true, planStrategy: 'steady', strategyVersion: 'v2', riskAuditNote: '复核通过' };
    const logs = [{ ...log('买入加仓'), ...risk, id: 1, eventId: 'm1', buy: 10, fee: 5 }];
    if (pair) logs.unshift({ ...log('清仓卖出'), id: 2, eventId: 'm2', buy: 9, sell: 11,
      usedRiskR: 0.125, stopPrice: 0, riskSector: '' });
    h.tradeLogsRef.current = logs;
    const parse = () => parseBrokerTrades([header, buy, ...(pair ? [sell] : [])].join('\n'), h.tradeLogsRef.current);
    const preview = parse();
    assert.equal(preview.upgradeCount, 1);
    assert.equal(preview.newCount, 0);
    assert.equal(preview.importableCount, 1);
    assert.deepEqual(preview.records[0].replacesManualEventIds, pair ? ['m1', 'm2'] : ['m1']);
    h.handleApplyBrokerTrades(preview.records, refresh);
    assert.equal(h.tradeLogsRef.current.length, 1);
    const [actual] = h.tradeLogsRef.current;
    assert.equal(actual.source, 'broker_import');
    assert.equal(actual.fee, pair ? 10.58 : 5.01);
    assert.equal(actual.feeEstimated, false);
    assert.equal(actual.fingerprint, preview.records[0].fingerprint);
    if (pair) assert.equal(actual.dir, '正T');
    for (const [k, v] of Object.entries(risk)) assert.equal(actual[k], pair && k === 'usedRiskR' ? .375 : v, k);
    assert.equal(parse().skippedDuplicates, 1);
    assert.equal(h.handleApplyBrokerTrades(preview.records, refresh), false);
    assert.equal(h.tradeLogsRef.current.length, 1);
    assert.equal(refreshed, 1);
    assert.equal(h.cashRef.current, 20000);
    assert.equal(h.poolRef.current[0].shares, 300);
  }
});
