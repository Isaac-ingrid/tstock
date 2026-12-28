import * as riskRules from '../src/services/risk.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { createReactComponentHarness } from './react-harness.mjs';
import * as guard from '../src/services/preTradeGuard.js';
import * as vault from '../src/services/vaultSync.js';
import { savePosRules, loadPosRules, evaluatePilotEligibility, PILOT_POS_RULES } from '../src/services/risk.js';
import { computeOneRSizing } from '../src/services/positionSizing.js';
import { decodeBrokerFileBuffer, parseBrokerTrades } from '../src/services/brokerImport.js';
import { inventoryStatus } from '../src/services/inventory.js';

import { fetchPaperAttribution } from '../src/services/backendApi.js';

test('反代 HTML 错误有可读提示，归因缺失时对账卡仍可渲染', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>Bad gateway</html>', { status: 502 }));
  await assert.rejects(fetchPaperAttribution, /账户核验失败/);
  const card = createReactComponentHarness('src/components/ReconciliationCard.jsx', {
    '../services/api.js': { fetchPaperAttribution: async () => ({ BrokerActual: {}, qualified: false }) },
  });
  t.after(() => card.unmount());
  card.render({ totalAssets: 50000 });
  await new Promise(resolve => setImmediate(resolve));
  const tree = card.render({ totalAssets: 50000 });
  assert.equal(tree.props.style.fontVariantNumeric, 'tabular-nums');
  assert.match(JSON.stringify(tree), /—/);
});

const now = Date.now();
const meta = { loaded: true, lastUpdatedAt: now };
const sentiment = { riskValve: 'GREEN', rotationGate: { fiveState: 'BROAD_RALLY' } };
const stock = { code: '600001', planStrategy: 'steady', strategyVersion: 'steady-v2' };
const trustGates = { steady: { tier: 'L3', recR: .5 } };
const readinessAudit = { evaluatedAt: new Date(now).toISOString(), ttlSeconds: 300,
  overallVerdict: 'READY_FOR_LIMITED_PILOT', authorizedCandidates: [{ candidate: 'steady', strategyVersion: 'steady-v2' }],
  forwardSampleGate: { todayAllowedCandidates: ['steady'], checks: { slippageFloor: true } } };
const admission = { readinessAudit, readinessMeta: meta, pilotMode: true, openHoldings: [] };
const order = { kind: 'buy', now, stock, sentiment, trustGates, sentimentMeta: meta, trustGateMeta: meta,
  totalAssets: 50000, cash: 50000, marketValue: 0, price: 10, qty: 100, outflow: 1005.01,
  inventory: { sellableShares: 1000 } };
const check = changes => guard.checkPreTrade({ ...order, ...changes });
function reductionsOnly(changes, kinds = ['buy', '正T', '倒T']) {
  for (const kind of kinds) assert.equal(check({ ...changes, kind }).ok, false, kind);
  assert.equal(check({ ...changes, kind: 'sell' }).ok, true);
}

test('真实轮询超时、坏包、TTL 到期均只允许减仓', async () => {
  const timers = [];
  let mode = 'healthy';
  const harness = createReactComponentHarness('src/services/useRiskFeeds.js', {
    './preTradeGuard.js': guard, './api.js': {
      fetchReadinessAudit: async () => { if (mode === 'timeout') throw new Error(mode); return readinessAudit; },
      fetchLimitUpPool: async () => ({ ok: true, sentiment }),
      fetchStrategyPerf: async () => {
        if (mode === 'timeout') throw new Error(mode);
        return { ok: true, dataProvenance: { degraded: mode === 'degraded' }, trustGates: mode === 'bad' ? {} : trustGates };
      },
    },
  }, { entry: 'useRiskFeeds', globals: { setInterval: fn => timers.push(fn), setTimeout: () => 1,
    document: { hidden: false, addEventListener() {}, removeEventListener() {} } } });
  const args = [true, () => {}];
  function feeds() {
    const f = harness.render(args);
    return { ...f, sentiment: f.liveSentiment, trustGates: f.strategyTrustGates, now: Date.now() };
  }
  try {
    feeds();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(feeds().readinessAudit);
    mode = 'timeout';
    await timers[2]();
    assert.equal(feeds().readinessAudit, null);
    assert.ok(feeds().readinessMeta.isStale);
    mode = 'healthy';
    for (const fault of ['timeout', 'bad', 'degraded']) {
      assert.equal(check(feeds()).ok, true);
      mode = fault;
      await timers[1]();
      assert.ok(feeds().trustGateMeta.error);
      reductionsOnly(feeds());
      mode = 'healthy';
      await timers[1]();
    }
    const bad = { ok: true, dataProvenance: { degraded: true }, sentiment, trustGates };
    const bar = createReactComponentHarness('src/components/MarketSentimentBar.jsx', {
      '../services/api.js': { fetchLimitUpPool: async () => bad },
      '../services/calendar.js': {}, '../services/positionSizing.js': {},
    });
    const perf = createReactComponentHarness('src/views/PerfPage.jsx', {
      '../components/ReconciliationCard.jsx': {},
      '../services/api.js': { fetchStrategyPerf: async () => bad, loadLocalTrackedCodes: () => [] },
      '../services/risk.js': {}, '../services/utils.js': {}, '../components/board/boardShared.jsx': {},
    });
    const before = feeds();
    bar.render({ onSentimentChange: before.setLiveSentiment });
    perf.render({ onTrustGatesChange: before.setStrategyTrustGates });
    await new Promise(resolve => setImmediate(resolve));
    bar.unmount();
    perf.unmount();
    for (const key of ['sentimentMeta', 'trustGateMeta']) {
      assert.match(feeds()[key].error, /数据源降级/);
      assert.equal(feeds()[key].lastUpdatedAt, before[key].lastUpdatedAt);
    }
    assert.equal(before.setLiveSentiment(sentiment), false);
    assert.equal(before.setStrategyTrustGates(trustGates), false);
    reductionsOnly(feeds());
    const proof = { degraded: true, degradationLevel: 'LIMITED_SENTIMENT' };
    assert.equal(before.setLiveSentiment({ ...bad, dataProvenance: proof }), false);
    proof.breadthVerified = true;
    assert.equal(before.setLiveSentiment({ ...bad, dataProvenance: proof }), true);
    assert.equal(feeds().sentimentMeta.degradationLevel, 'LIMITED_SENTIMENT');
    assert.equal(before.setStrategyTrustGates({ ...bad, dataProvenance: proof }), false);
    reductionsOnly(feeds());
    await timers[1]();
    await timers[0]();
    const f = feeds();
    assert.equal(f.sentimentMeta.degradationLevel, 'NORMAL');
    reductionsOnly({ ...f, now: f.trustGateMeta.lastUpdatedAt + guard.FEED_TTL });
  } finally { harness.unmount(); }
});

test('试运行资金、参数、持仓去重、单票及总仓、红灯、纸面和冻结边界', () => {
  assert.ok(Object.isFrozen(PILOT_POS_RULES) && Object.isFrozen(PILOT_POS_RULES.paperOnlyStrategies));
  const pilot = admission;
  for (const override of [null, ...['PAPER_ONLY', 'BLOCKED'].map(overallVerdict => ({ ...readinessAudit, overallVerdict })),
    { ...readinessAudit, authorizedCandidates: [] },
    { ...readinessAudit, forwardSampleGate: { ...readinessAudit.forwardSampleGate, checks: { slippageFloor: false } } }])
    reductionsOnly({ ...pilot, readinessAudit: override });
  reductionsOnly({ ...pilot, readinessMeta: { ...meta, lastUpdatedAt: now - guard.FEED_TTL } });
  reductionsOnly({ ...pilot, stock: { ...stock, strategyVersion: 'steady-v1' } });
  reductionsOnly({ ...pilot, stock: { ...stock, strategyVersion: undefined } });
  const candidate = 'ignition.CONVERGED_WAIT';
  const ignition = { ...pilot, trustGates: { ignition: trustGates.steady },
    stock: { ...stock, planStrategy: 'ignition', strategyVersion: 'ignition-v3', ignitionSubtype: 'CONVERGED_WAIT',
      prevClose: 10, open: 10.1 },
    readinessAudit: { ...readinessAudit, authorizedCandidates: [{ candidate, strategyVersion: 'ignition-v3' }],
      forwardSampleGate: { ...readinessAudit.forwardSampleGate, todayAllowedCandidates: [candidate] } } };
  assert.ok(check(ignition).ok);
  for (const ignitionSubtype of [undefined, 'OTHER', 'SHAKEOUT_READY'])
    reductionsOnly({ ...ignition, stock: { ...ignition.stock, ignitionSubtype } });
  reductionsOnly({ pilotMode: true });
  for (const pct of [.25, .35, .5]) {
    const posRules = { ...PILOT_POS_RULES, riskPerTradePct: pct };
    assert.equal(computeOneRSizing({ ...order, posRules, entryPrice: 10, stopPrice: 9 }).riskPct, pct);
    assert.ok(check({ ...pilot, posRules }).ok);
  }
  for (const [key, low, high] of [['riskPerTradePct', .25, .5], ['singleMaxPct', 10, 15],
    ['greenMaxPct', 20, 30], ['maxOpenPositions', 1, 2]]) {
    for (const value of [low, high]) assert.ok(check({ ...pilot, posRules: { [key]: value } }).ok);
    for (const value of [low - .01, high + .01]) {
      const posRules = { [key]: value };
      assert.equal(evaluatePilotEligibility({ totalAssets: 50000, posRules }).ok, false);
      reductionsOnly({ ...pilot, posRules });
    }
  }
  const openHoldings = ['sz000001', '000001', '600002'].map(code => ({ code, shares: 100 }));
  assert.ok(check({ ...pilot, openHoldings: openHoldings.slice(0, 2) }).ok);
  assert.ok(check({ ...pilot, openHoldings: [...openHoldings.slice(0, 2), { ...stock, shares: 100 }] }).ok);
  assert.ok(check({ ...pilot, existingStockValue: 5000, marketValue: 11500, sizedShares: 100 }).ok);
  for (const change of [{ openHoldings }, { sizedShares: 99 }, { existingStockValue: 5001 },
    { marketValue: 11501 }, { sentiment: { ...sentiment, riskValve: 'RED' } },
    { sentiment: { ...sentiment, riskValve: 'YELLOW' }, marketValue: 6501 },
    { trustGates: { steady: { tier: 'L0', recR: 0 } } },
    ...[10000, 20000, 49999].map(totalAssets => ({ totalAssets })),
    ...['tail', 'board'].map(strategy => ({ strategy }))]) reductionsOnly({ ...pilot, ...change });
  reductionsOnly({ sizedShares: 0 });
  reductionsOnly({ posRules: { ...PILOT_POS_RULES }, existingStockValue: 5001 });
});

test('交割单乱序、重复及重叠批次、GBK 和 BOM、缺费、跨日库存及缺 R', () => {
  const header = '成交日期,成交时间,证券代码,证券名称,买卖标志,成交均价,成交数量';
  const gbk = Buffer.from('b3c9bdbbc8d5c6da2cb3c9bdbbcab1bce42cd6a4c8afb4fac2eb2cd6a4c8afc3fbb3c62cc2f2c2f4b1ead6be2cb3c9bdbbbef9bcdb2cb3c9bdbbcafdc1bf', 'hex');
  assert.equal(decodeBrokerFileBuffer(gbk), header);
  const buy = '20261222,09:40:12,600001,测试,证券买入,10,100';
  const sell = '20261222,10:10:12,600001,测试,证券卖出,11,100';
  const other = '20261222,11:15:00,600002,样本,证券买入,10,100';
  const parse = (rows, logs = []) => parseBrokerTrades(decodeBrokerFileBuffer(
    Buffer.from('\ufeff' + [header, ...rows].join('\n'))), logs, { pairSameDayT: true });
  const first = parse([sell, buy]);
  assert.equal(first.records[0].dir, '正T');
  assert.ok(first.records[0].fee >= 10);
  assert.equal(first.records[0].feeEstimated, true);
  assert.equal(first.records[0].source, 'broker_import');
  assert.equal(parse([buy, sell], first.records).newCount, 0);
  assert.equal(parse([sell], first.records).newCount, 0);
  const split = parse([sell, buy], parse([buy]).records);
  assert.deepEqual(split.records.filter(r => !r.isDuplicate).map(r => r.dir), ['直接卖出']);
  const next = parse([other, sell, buy], first.records);
  assert.equal(next.newCount, 1);
  const logs = next.records;
  const inventory = d => inventoryStatus({ ...stock, shares: 100 }, logs, d);
  assert.equal(check({ kind: 'sell', inventory: inventory('2026-12-22') }).ok, false);
  assert.ok(check({ kind: 'sell', inventory: inventory('2026-12-23') }).ok);
  const dailyRisk = guard.dailyRiskContext(logs, '2026-12-22', 'steady', '', .5);
  assert.match(check({ dailyRisk }).reason, /核对当日风险预算/);
  reductionsOnly({ dailyRisk }, ['buy']);
});

test('金库 Hook → FastAPI 断网、401 重登、云端旧版、合并、损坏恢复', async () => {
  const python = ['backend/.venv/Scripts/python.exe', 'backend/.venv/bin/python'].find(existsSync) || 'python';
  const proc = spawn(python, ['-m', 'backend.tests.test_week4_drills', '--bridge'],
    { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const exit = once(proc, 'exit');
  async function request(method, data = null) {
    proc.stdin.write(JSON.stringify([method, data]) + '\n');
    const [status, body] = JSON.parse((await lines.next()).value);
    if (status !== 200) throw Object.assign(new Error(JSON.stringify(body)), { status });
    return body;
  }
  const store = new Map();
  const localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v),
    removeItem: k => store.delete(k) };
  let local = { logs: [], availableCash: 100000 };
  let offline = false;
  let expired = 0;
  const hooks = createReactComponentHarness('src/services/useVaultSync.js', {
    './vaultSync.js': vault, './utils.js': { toastOk() {}, toastWarn() {} },
    './api.js': { AUTH_LAST_USER_KEY: 'last', fetchUserVault: () => request('GET'),
      saveUserVault: payload => {
        if (offline) throw new Error('offline');
        return request('POST', payload);
      } },
  }, { entry: 'useVaultSync', globals: { localStorage, window: { confirm: () => true }, setTimeout: () => 0 } });
  const props = { user: 'alice', read: () => local, apply: v => { local = v; },
    expire: () => expired++, reset() {}, refresh() {} };
  const render = () => hooks.render({ ...props, signature: JSON.stringify(local) });
  const login = async () => {
    await render().hydrateAuthenticatedVault({ username: props.user }, 'login');
    return render();
  };
  const key = 't-vault-outbox:alice';
  try {
    const v1 = await request('POST', local);
    await request('POST', { ...local, expectedRevision: v1.revision });
    await login();
    offline = true;
    local = { ...local, availableCash: 98994.99, pool: [{ ...stock, shares: 100 }],
      logs: [{ code: stock.code, eventId: 'buy1', buy: 10, qty: 100, fee: 5.01 }] };
    await render().performVaultSync();
    assert.equal(render().vaultStatus.error, 'offline');
    assert.equal(JSON.parse(store.get(key)).snapshot.availableCash, 98994.99);
    offline = false;
    await request('logout');
    await render().performVaultSync();
    assert.equal(expired, 1);
    await request('login');
    await request('rollback');
    local = { logs: [] };
    const conflict = await login();
    assert.equal(local.availableCash, 98994.99);
    assert.ok(conflict.vaultStatus.conflict);
    reductionsOnly({ conflict: conflict.vaultStatus.conflict });
    await conflict.resolveVault('merge');
    assert.equal(store.has(key), false);
    const saved = (await request('GET')).vault;
    assert.equal(saved.availableCash, 98994.99);
    assert.deepEqual(saved.logs.map(x => x.eventId), ['buy1']);
    assert.equal(saved.pool[0].shares, 100);
    render();
    store.set(key, '{bad');
    const corrupt = await login();
    assert.equal(corrupt.vaultStatus.corrupt, true);
    reductionsOnly({ conflict: corrupt.vaultStatus.conflict });
    await corrupt.performVaultSync(true);
    assert.equal(store.get(key), '{bad');
    await corrupt.resolveVault('pull');
    assert.equal(store.has(key), false);
    assert.equal(render().vaultStatus.conflict, false);
    assert.equal(local.availableCash, saved.availableCash);
  } finally {
    hooks.unmount();
    proc.stdin.end();
    assert.equal((await exit)[0], 0);
  }
});

test('三级降级限制情绪策略、稳健累计风险、黄灯仓位和做T整手数', () => {
  const sentimentMeta = { ...meta, degradationLevel: 'LIMITED_SENTIMENT' };
  const limited = { sentimentMeta, trustGates: { steady: { recR: 1 } }, sizedShares: 100,
    dailyRisk: { requestedR: .25, usedSymbolR: .25 } };
  assert.ok(check(limited).ok);
  for (const planStrategy of ['board','short','ignition','tail','bottom']) {
    assert.match(check({ ...limited, stock: { ...stock, planStrategy } }).reason, /情绪降级/);
  }
  for (const change of [{ sizedShares: 99 }, { qty: 200 }, { marketValue: 24001 },
    { dailyRisk: { requestedR: .26, usedSymbolR: .25 } }]) {
    assert.equal(check({ ...limited, ...change }).ok, false);
  }
  for (const kind of ['正T','倒T']) {
    const input = { kind, sentimentMeta, inventory: { sellableShares: 1100 } };
    assert.ok(check({ ...input, qty: 500 }).ok);
    assert.match(check({ ...input, qty: 600 }).reason, /500 股/);
  }
  reductionsOnly({ sentimentMeta: { ...meta, degradationLevel: 'BLOCKED' } });
  reductionsOnly({ sentimentMeta, trustGateMeta: { ...meta, error: 'stale' } });
});

test('持久化保留试运行边界，同日同票加仓不可降低止损或突破策略额度', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const store = new Map();
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
      getItem: k => store.get(k), setItem: (k,v) => store.set(k,v) } });
    assert.equal(loadPosRules().maxOpenPositions, undefined);
    savePosRules({ riskPerTradePct: .25, yellowMaxPct: 0, maxOpenPositions: 2, pilotMode: true });
    const r = loadPosRules();
    assert.equal(r.pilotMode, true);
    assert.deepEqual([r.riskPerTradePct, r.yellowMaxPct, r.maxOpenPositions], [.25, 0, 2]);
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  }
  const day = '2026-12-22';
  const row = { date: day, code: 'sh600001', buy: 10, riskSector: ' 银行 ', usedRiskR: .25 };
  const holding = { code: '600001.SH', shares: 100, hybk: '银行' };
  const ctx = (code, sector = '银行', rows = [row], held = [holding]) =>
    guard.dailyRiskContext(rows, day, 'steady', sector, .25, held, code);
  const add = { existingShares: 100, existingCost: 11, prevStopPrice: 9, stopPrice: 9, dailyRisk: ctx(stock.code) };
  assert.equal(add.dailyRisk.usedSymbolR, .25);
  assert.ok(check(add).ok);
  assert.match(check({ ...add, dailyRisk: { ...add.dailyRisk, requestedR: .251 } }).reason, /同票/);
  for (const stopPrice of [0, 8.99, 10]) assert.match(check({ ...add, stopPrice }).reason, /止损/);
  assert.match(check({ ...add, ...admission, openHoldings: [holding] }).reason, /水下/);
  assert.ok(ctx('600002').sectorOccupied);
  assert.ok(ctx('600002','银行',[]).sectorOccupied);
  assert.equal(ctx('600002','银行',[],[{ ...holding, status: 'closed' }]).sectorOccupied, false);
  assert.equal(ctx('600002','尾盘黑马',[{ ...row, riskSector: '尾盘黑马' }]).sectorOccupied, false);
});

test('倒T 优先整对核销，再按手工单腿队列匹配，孤腿不被消费', () => {
  const head = '成交日期,成交时间,证券代码,操作,成交均价,成交数量';
  const buy = '20261222,11:00:00,600001,买入,10,100';
  const sell = '20261222,10:00:00,600001,卖出,11,100';
  const parse = (lines, logs) => parseBrokerTrades([head, ...lines].join('\n'), logs);
  const single = { id: 1, date: '2026-12-22', code: '600001', dir: '买入建仓', qty: 100, buy: 10 };
  const pair = { ...single, id: 2, dir: '倒T', sell: 11 };
  const other = { ...single, id: 3, dir: '直接卖出', buy: 0, sell: 11 };
  const preview = parse([buy, sell, buy, sell], [single, pair, other]);
  assert.deepEqual(preview.records.map(r => r.replacesManualIds), [[2], [1, 3]]);
  assert.equal(preview.upgradeCount, 2);
  assert.ok(preview.records.every(r => !r.isDuplicate && r.feeEstimated));
  const partial = parse([buy, sell.replace('10:00', '14:00'), buy.replace('11:00', '09:30')], [single]);
  assert.ok(partial.records.some(r => r.partialMatch && !r.isVoucherUpgrade));
  assert.deepEqual(partial.records.find(r => r.isVoucherUpgrade).replacesManualIds, [1]);
});

// Render the real event handlers and effects with isolated service responses.
function elements(tree) {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  return tree?.props ? [tree, ...elements(tree.props.children)] : [];
}
function content(tree) {
  if (Array.isArray(tree)) return tree.map(content).join('');
  if (tree?.props) return content(tree.props.children);
  return typeof tree === 'string' || typeof tree === 'number' ? String(tree) : '';
}
const button = (tree, label) => elements(tree).find(el => el.type === 'button' && content(el).includes(label));
const settle = () => new Promise(resolve => setImmediate(resolve));
const modalStub = { './ModalLayer.jsx': 'dialog' };
const calendarStub = {
  getCNClock: () => ({ mins: 600 }), isAShareTradeDay: () => true,
  getUpcomingHolidayReminder: () => null, syncRemoteTradeCalendar: async () => {},
};

test('步骤 06 同窗核销和同步，归因随 refreshKey 刷新，复核成功回传结果', async t => {
  const Card = () => null;
  let opened, synced = 0, reviewed, requests = 0;
  const post = createReactComponentHarness('src/components/PostMarketModal.jsx', {
    ...modalStub, './ReconciliationCard.jsx': Card, '../services/utils.js': { todayStr: () => '2026-12-22' },
  });
  const props = { open: true, totalAssets: 50000, refreshKey: 1, vaultSynced: true,
    onReconciled: r => { reviewed = r; }, onOpenBrokerImport: tab => { opened = tab; }, onSyncVault: () => synced++ };
  const tree = post.render(props);
  assert.match(content(tree), /步骤 06/);
  assert.match(content(tree), /券商对账 · 待核对或无成交/);
  button(tree, '导入/核销券商交割单').props.onClick();
  assert.equal(opened, 'trades');
  button(tree, '同步最新金库').props.onClick();
  assert.equal(synced, 1);
  const cardProps = elements(tree).find(el => el.type === Card).props;
  const result = { qualified: true, todayReconciled: true, reconciledDays: 4 };
  const card = createReactComponentHarness('src/components/ReconciliationCard.jsx', {
    '../services/api.js': {
      fetchPaperAttribution: async () => (++requests === 1
        ? { qualified: false, BrokerActual: { manualCount: 1 } }
        : { qualified: true, BrokerActual: { manualCount: 0, brokerImportedCount: 1 }, ...reviewed }),
      submitPaperReconciliation: async body => { assert.equal(body.totalAssets, 50000); return result; },
    },
  });
  t.after(() => { card.unmount(); post.unmount(); });
  card.render(cardProps);
  await settle();
  opened = null;
  button(card.render(), '导入/核销今日券商交割单').props.onClick();
  assert.equal(opened, 'trades');
  assert.equal(requests, 1);
  card.render({ ...cardProps, refreshKey: 2, vaultSynced: false });
  await settle();
  assert.equal(requests, 2);
  assert.ok(button(card.render(), '确认归档').props.disabled);
  const confirm = button(card.render({ ...cardProps, refreshKey: 2 }), '确认归档');
  assert.equal(confirm.props.disabled, false);
  await confirm.props.onClick();
  assert.equal(reviewed, result);
  const success = /今日已归档，同日重核只计一天/;
  card.render({ ...cardProps, refreshKey: 3 });
  assert.match(content(card.render()), success, '同账户刷新期间保留归档提示');
  await settle();
  assert.equal(requests, 3);
  assert.match(content(card.render()), success, '刷新完成后仍展示已核对状态');
  assert.doesNotMatch(content(card.render({ ...cardProps, refreshKey: 'other:2026-12-22:1' })), success);
  assert.match(content(post.render({ ...props, ...reviewed })), /今日已核对 · 4 \/ 10 日/);
});

test('顶栏独立展示归档与四种准入状态，过期或错误不沿用就绪结果', t => {
  const nav = createReactComponentHarness('src/components/TopNav.jsx', {
    '../services/utils.js': { money: String }, '../data/site.js': { NAV_ROUTES: [{ label: '今日作战' }] },
    '../services/calendar.js': calendarStub, '../services/risk.js': riskRules,
    './DirectMoneyInput.jsx': 'input', './Icons.jsx': 'svg', './ReadinessDrawer.jsx': 'drawer',
  }, { globals: { document: { addEventListener() {}, removeEventListener() {} } } });
  t.after(() => nav.unmount());
  const render = changes => nav.render({ posRate: 0, onOpenEodModal() {}, readinessAudit, ...changes });
  for (const [flags, label] of [[{}, '归档'], [{ isPostMarketWindow: true }, '待归档'],
    [{ todayArchived: true }, '待对账'], [{ todayArchived: true, todayReconciled: true }, '已归档']]) {
    const archive = elements(render(flags)).find(x => x.props.id === 'btnEodArchive');
    assert.equal(content(archive).trim(), label);
    assert.equal(archive.props.className.includes('is-archived'), label === '已归档');
  }
  for (const readinessMeta of [{ isStale: true }, { error: 'offline' }])
    assert.ok(button(render({ readinessMeta }), '状态待核实'));
  assert.ok(button(render({ readinessAudit: null }), '状态待核实'));
  assert.ok(button(render({}), '有限试点就绪'));
  assert.ok(button(render({ readinessAudit: { overallVerdict: 'BLOCKED' } }), '工程阻塞'));
  const props = { readinessAudit: { overallVerdict: 'PAPER_ONLY', forwardSampleGate: { paperVsBrokerReconciledDays: 3 } } };
  button(render(props), '策略仅观察 · 对账 3/10').props.onClick();
  assert.ok(elements(render(props)).some(el => el.type === 'drawer'));
});

test('准入抽屉展示同一候选的五项真实进度，十日不等于准入', () => {
  const drawer = createReactComponentHarness('src/components/ReadinessDrawer.jsx', modalStub);
  let path;
  const tree = drawer.render({ onClose() {}, onTabChange: p => { path = p; }, audit: {
    overallVerdict: 'PAPER_ONLY', forwardSampleGate: { paperVsBrokerReconciledDays: 10, verifiedAssets: 49000,
      checks: { currentData: true, reconciliation: true, slippageFloor: false, capital: false, independentSamples: false },
      strategies: { a: { liveVersionedClosedCount: 2, liveSymbols: 8, liveSignalDays: 2 },
        b: { liveVersionedClosedCount: 8, liveSymbols: 5, liveSignalDays: 6 } } },
  } });
  const gates = elements(tree).filter(el => el.type === 'li').map(content);
  assert.equal(gates.length, 5);
  assert.match(gates[0], /通过.*10 \/ 10 日/);
  assert.match(gates[1], /8 \/ 20 笔.*6 \/ 15 日.*5 \/ 10 股/);
  assert.match(gates[2], /未过线.*0.25%/);
  assert.match(gates[3], /49,000.*50,000/);
  assert.match(gates[4], /通过.*行情与广度/);
  assert.match(content(tree), /仅累计 10 日对账无法解锁/);
  button(tree, '前往策略战绩页').props.onClick();
  assert.equal(path, '/perf');
});

test('紧凑风控条常驻超限和熔断，规则草稿取消不写入，Pilot 校验资金与参数后保存', t => {
  const bar = createReactComponentHarness('src/components/PositionRiskBar.jsx', {
    '../services/api.js': { posCalc: () => ({ hasPos: true, curMkt: 40000 }) },
    '../services/utils.js': { money: String }, '../services/calendar.js': calendarStub,
    '../services/risk.js': riskRules, './RiskRulesModal.jsx': 'rules',
  });
  t.after(() => bar.unmount());
  const tree = bar.render({ pool: [stock], unclosedTCount: 1, tiltState: { isLocked: true }, sentiment });
  assert.match(content(tree), /仓位 40.0%.*未平T 1 笔.*单票超限.*熔断锁/);
  assert.ok(!elements(tree).some(x => x.type === 'input' || x.type === 'rules'));
  button(tree, '规则设置').props.onClick();
  assert.ok(elements(bar.render()).some(x => x.type === 'rules'));

  const saved = [], funds = [];
  let closed = 0;
  const props = { totalAssets: 49000, cash: 49000, posRules: riskRules.DEFAULT_POS_RULES,
    onUpdateCash: n => funds.push(n), onUpdateRules: value => saved.push(value), onClose: () => closed++ };
  const mount = () => createReactComponentHarness('src/components/RiskRulesModal.jsx', {
    ...modalStub, '../services/risk.js': riskRules,
  });
  const cancelled = mount();
  elements(cancelled.render(props)).find(x => x.props.type === 'number').props.onChange({ target: { value: '90000' } });
  button(cancelled.render(), '取消').props.onClick();
  assert.equal(closed, 1);
  assert.deepEqual(funds, []);
  assert.deepEqual(saved, []);
  const modal = mount();
  elements(modal.render(props)).find(x => x.props.type === 'checkbox').props.onChange({ target: { checked: true } });
  const save = () => button(modal.render(), '保存规则').props.onClick();
  save();
  assert.match(content(modal.render()), /至少 50000/);
  elements(modal.render()).find(x => x.props.type === 'number').props.onChange({ target: { value: '50000' } });
  const setMax = value => elements(modal.render()).find(x => x.props.name === 'maxOpenPositions').props.onChange({ target: { value } });
  setMax('3');
  save();
  assert.match(content(modal.render()), /1 至 2 只/);
  assert.deepEqual(funds, []);
  setMax('2');
  save();
  assert.deepEqual(funds, [50000]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].pilotMode, true);
  assert.equal(saved[0].riskPerTradePct, .35);
  assert.equal(closed, 2);
});

test('仅印花税不能标记为真实券商费，费用合计与明细不可重复相加', () => {
  const csv = suffix => parseBrokerTrades('成交日期,证券代码,操作,成交均价,成交数量,印花税' + suffix[0] +
    '\n20261222,600001,卖出,10,100,0.5' + suffix[1]).records[0];
  assert.equal(csv(['', '']).feeEstimated, true);
  assert.equal(csv([',手续费,总费用', ',5,5.5']).fee, 5.5);
});

test('今日选股在竞价窗口展开，离开窗口后可手动展开并收起', () => {
  const trade = createReactComponentHarness('src/views/TradePage.jsx', {
    '../components/SelectionSection.jsx': 'selection', '../components/ConsoleSection.jsx': 'console',
    '../components/MarketSentimentBar.jsx': 'sentiment', '../components/PreMarketPanel.jsx': 'premarket',
  });
  const props = { pool: [], wbLatest: { candidates: [1, 2], steady: [1] } };
  const expanded = tree => elements(tree).some(x => x.type === 'selection');
  assert.ok(expanded(trade.render({ ...props, isAuctionWindow: true })));
  const closed = trade.render(props);
  assert.ok(!expanded(closed));
  assert.match(content(closed), /短线 2 只 · 稳健 1 只/);
  button(closed, '点击展开').props.onClick();
  assert.ok(expanded(trade.render()));
  button(trade.render(), '收起').props.onClick();
  assert.ok(!expanded(trade.render()));
});
