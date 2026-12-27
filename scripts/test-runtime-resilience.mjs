import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import * as inventory from '../src/services/inventory.js';
import * as utils from '../src/services/utils.js';
import * as calendar from '../src/services/calendar.js';
import * as vaultSync from '../src/services/vaultSync.js';
import { feedMeta, FEED_TTL } from '../src/services/preTradeGuard.js';
import { deriveRotationGateFromSentiment, evaluateIgnitionAuctionGate } from '../src/services/positionSizing.js';

const require = createRequire(import.meta.url);
const swc = require('../node_modules/next/dist/build/swc');

function createReactComponentHarness(jsxRelPath, stubModules = {}, { entry = 'default', globals = {}, onUpdate } = {}) {
  const fullPath = path.resolve(jsxRelPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const transformed = swc.transformSync(src, {
    filename: path.basename(fullPath),
    jsc: { parser: { syntax: 'ecmascript', jsx: true }, transform: { react: { runtime: 'classic' } } },
    module: { type: 'commonjs' },
  });

  const hooks = [];
  let hookIdx = 0;
  let pendingEffects = [];
  const mountedCleanups = [];
  let currentProps = null;
  let Component = null;
  let lastTree = null;

  const reactStub = {
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children } };
    },
    Fragment: Symbol('Fragment'),
    useState(initial) {
      const idx = hookIdx++;
      if (!(idx in hooks)) {
        hooks[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (valOrFn) => {
        const nextVal = typeof valOrFn === 'function' ? valOrFn(hooks[idx]) : valOrFn;
        hooks[idx] = nextVal;
        onUpdate?.(nextVal);
      };
      return [hooks[idx], setState];
    },
    useRef(initial) {
      const idx = hookIdx++;
      if (!(idx in hooks)) {
        hooks[idx] = { current: initial };
      }
      return hooks[idx];
    },
    useMemo(factory, deps) {
      const idx = hookIdx++;
      const prev = hooks[idx];
      if (!prev || !deps || !prev.deps || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        const value = factory();
        hooks[idx] = { value, deps: deps ? [...deps] : null };
      }
      return hooks[idx].value;
    },
    useCallback(fn, deps) {
      return reactStub.useMemo(() => fn, deps);
    },
    useLayoutEffect(effect, deps) { reactStub.useEffect(effect, deps); },
    useEffect(effect, deps) {
      const idx = hookIdx++;
      const prev = hooks[idx];
      const changed = !prev || !deps || !prev.deps || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        pendingEffects.push({ idx, effect, deps: deps ? [...deps] : null });
      }
    },
  };

  const exportsObj = {};
  const moduleObj = { exports: exportsObj };
  const sandboxRequire = (id) => {
    if (id === 'react') return reactStub;
    if (id in stubModules) return stubModules[id];
    throw new Error(`Unexpected import in harness: ${id}`);
  };
  vm.runInNewContext(transformed.code, {
    require: sandboxRequire,
    module: moduleObj,
    exports: exportsObj,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    Date,
    Math,
    JSON,
    String,
    Number,
    Array,
    Object,
    Boolean,
    document: { hidden: false },
    queueMicrotask,
    ...globals,
  });
  Component = moduleObj.exports[entry] || moduleObj.exports;

  function commitRender(props = currentProps) {
    currentProps = props;
    hookIdx = 0;
    pendingEffects = [];
    lastTree = Array.isArray(props) ? Component(...props) : Component(props);
    const toRun = pendingEffects;
    pendingEffects = [];
    for (const item of toRun) {
      const prev = hooks[item.idx];
      if (prev && typeof prev.cleanup === 'function') prev.cleanup();
      const cleanup = item.effect();
      hooks[item.idx] = { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
    }
    return lastTree;
  }

  function unmount() {
    for (const h of hooks) {
      if (h && typeof h.cleanup === 'function') h.cleanup();
    }
    for (const c of mountedCleanups) c();
  }

  return { render: commitRender, unmount, getLastTree: () => lastTree };
}

function collectElements(node, pred, acc = []) {
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, pred, acc);
    return acc;
  }
  if (!node || typeof node !== 'object') return acc;
  if (pred(node)) acc.push(node);
  const children = node.props?.children || [];
  collectElements(children, pred, acc);
  return acc;
}

test('MarketSentimentBar、PreMarketPanel 与 TradePage 行为防死循环、防竞态与空池清理', async () => {
  let limitUpFetchCount = 0;
  let resolveLimitUp = null;
  const barHarness = createReactComponentHarness('src/components/MarketSentimentBar.jsx', {
    '../services/api.js': {
      fetchLimitUpPool: () => {
        limitUpFetchCount += 1;
        return new Promise((r) => { resolveLimitUp = r; });
      },
    },
    '../services/calendar.js': { isAShareLiveWatchNow: () => true },
    '../services/positionSizing.js': { deriveRotationGateFromSentiment },
  });

  // 每次重渲染都传全新的匿名内联函数，也不得再次触发 fetchLimitUpPool
  const sentEvents = [];
  barHarness.render({ onSentimentChange: (s) => sentEvents.push(s) });
  barHarness.render({ onSentimentChange: (s) => sentEvents.push(s) });
  assert.equal(limitUpFetchCount, 1);

  resolveLimitUp({ ok: true, sentiment: { temperature: 72, riskValve: 'GREEN' } });
  await new Promise((r) => setTimeout(r, 10));
  barHarness.render({ onSentimentChange: (s) => sentEvents.push(s) });
  assert.equal(limitUpFetchCount, 1, '回调变更后不得陷入无限拉取循环');
  assert.equal(sentEvents.length, 1);
  barHarness.unmount();

  // 卸载期间在途请求回包不得回调父组件
  let lateResolve = null;
  const lateEvents = [];
  const barLate = createReactComponentHarness('src/components/MarketSentimentBar.jsx', {
    '../services/api.js': {
      fetchLimitUpPool: () => new Promise((r) => { lateResolve = r; }),
    },
    '../services/calendar.js': { isAShareLiveWatchNow: () => true },
    '../services/positionSizing.js': { deriveRotationGateFromSentiment },
  });
  barLate.render({ onSentimentChange: (s) => lateEvents.push(s) });
  barLate.unmount();
  lateResolve({ ok: true, sentiment: { temperature: 66, riskValve: 'YELLOW' } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(lateEvents.length, 0);

  // PreMarketPanel：竞态乱序回包拦截 + 空池清理 + 未核验不误标安全
  const resolvers = [];
  const riskUpdates = [];
  const pmHarness = createReactComponentHarness('src/components/PreMarketPanel.jsx', {
    '../services/api.js': {
      fetchBatchNoticeRisk: () => new Promise((r) => { resolvers.push(r); }),
      computeAuctionSignalLead: () => null,
    },
    '../services/auction.js': { getAuctionTier: () => ({ tag: '平开', color: '#888' }) },
    '../services/positionSizing.js': { evaluateIgnitionAuctionGate },
    '../services/utils.js': { f2: (n) => Number(n || 0).toFixed(2) },
    '../services/calendar.js': {
      isAShareTradeDay: () => true,
      getCNClock: () => ({ mins: 560, dateStr: '2026-12-22' }), // 09:20 默认展开表格
      getUpcomingHolidayReminder: () => null,
      syncRemoteTradeCalendar: async () => {},
    },
  });

  pmHarness.render({
    pool: [{ code: '600519', name: '贵州茅台', prevClose: 1500, open: 1505, price: 1505 }],
    onNoticeRisksChange: (items) => riskUpdates.push(items),
  });
  pmHarness.render({
    pool: [{ code: '000001', name: '平安银行', prevClose: 10, open: 10.1, price: 10.1 }],
    onNoticeRisksChange: (items) => riskUpdates.push(items),
  });
  assert.equal(resolvers.length, 2);

  // 请求2（新股池）先返回且标注未核验；请求1（旧股池）后返回必须被丢弃
  resolvers[1]({ ok: true, items: { '000001': { riskLevel: '未核验', noticeUnchecked: true } } });
  await new Promise((r) => setTimeout(r, 10));
  resolvers[0]({ ok: true, items: { '600519': { riskLevel: '高风险', redFlags: [{ tag: '减持' }] } } });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(Object.keys(riskUpdates.at(-1) || {}), ['000001']);

  const treeUnchecked = pmHarness.render({
    pool: [{ code: '000001', name: '平安银行', prevClose: 10, open: 10.1, price: 10.1 }],
    onNoticeRisksChange: (items) => riskUpdates.push(items),
  });
  const textLeaves = collectElements(treeUnchecked, (el) => el.props?.className?.includes?.('pm-rk'));
  const badgeText = JSON.stringify(textLeaves);
  assert.ok(badgeText.includes('未核验'), '未核验标的不得显示绿色安全');
  assert.ok(!badgeText.includes('安全'));

  // Must-Fix 回归：起爆标的缺少真实 open (open=0) 时绝不能用 prevClose 兜底成 0.00% 误亮「起爆红开达标」
  const treeNoOpen = pmHarness.render({
    pool: [{ code: '601908', name: '京运通', planStrategy: 'ignition', signalDate: '2026-12-21', shares: 0, prevClose: 10.0, open: 0, price: 10.0 }],
    onNoticeRisksChange: (items) => riskUpdates.push(items),
  });
  assert.ok(!JSON.stringify(treeNoOpen).includes('起爆红开达标'), '缺真实开盘价时不得误亮起爆红开达标');

  // 清空股池应重置 noticeRisks 为 {}
  pmHarness.render({ pool: [], onNoticeRisksChange: (items) => riskUpdates.push(items) });
  assert.equal(JSON.stringify(riskUpdates.at(-1)), '{}');

  // TradePage：多次重渲染向 MarketSentimentBar 传递的 onSentimentChange 引用保持恒等
  const DummyBar = () => null;
  const tradeHarness = createReactComponentHarness('src/views/TradePage.jsx', {
    '../components/SelectionSection.jsx': { __esModule: true, default: () => null },
    '../components/ConsoleSection.jsx': { __esModule: true, default: () => null },
    '../components/MarketSentimentBar.jsx': { __esModule: true, default: DummyBar },
    '../components/PreMarketPanel.jsx': { __esModule: true, default: () => null },
  });
  const t1 = tradeHarness.render({ pool: [{ code: '600519' }], fastRefresh: true });
  const t2 = tradeHarness.render({ pool: [{ code: '000001' }], fastRefresh: false });
  const cb1 = collectElements(t1, (el) => el.type === DummyBar)[0].props.onSentimentChange;
  const cb2 = collectElements(t2, (el) => el.type === DummyBar)[0].props.onSentimentChange;
  assert.equal(typeof cb1, 'function');
  assert.strictEqual(cb1, cb2, 'TradePage 传入 MarketSentimentBar 的回调引用必须稳定');
});

test('local-service CLI 解析、严格前端探活与进程归属白名单绝不误杀其他项目', async () => {
  const svcMod = await import('../scripts/local-service.mjs');
  assert.equal(svcMod.parseCliArgs(['restart', '--no-open']).action, 'restart');
  assert.equal(svcMod.parseCliArgs(['start', 'restart']).action, 'restart');
  assert.equal(svcMod.parseCliArgs(['--restart']).action, 'restart');
  assert.equal(svcMod.parseCliArgs(['foo']).valid, false);

  // 严格探活：非本项目的 HTTP 200 页面不得认作健康
  const foreignRes = svcMod.probeFrontendResponse({ ok: true, status: 200, body: '<html><title>Grafana</title></html>' });
  assert.equal(foreignRes.healthy, false);
  assert.equal(foreignRes.foreign, true);
  assert.equal(svcMod.probeFrontendResponse({ ok: true, status: 200, body: '<title>智策战情室</title>' }).healthy, true);

  // 进程归属：其他路径下的 Next 项目即便是 start-server.js 也不得进入 killTargets
  const repoRoot = path.resolve('.');
  const fakeChains = (pid) => {
    if (pid === 1001) {
      return [
        { pid: 1001, commandLine: 'node C:\\other-project\\node_modules\\next\\dist\\server\\lib\\start-server.js', parentPid: 1000 },
        { pid: 1000, commandLine: 'node C:\\other-project\\node_modules\\next\\dist\\bin\\next dev', parentPid: 1 },
      ];
    }
    return [
      { pid: 2002, commandLine: 'node worker-child', parentPid: 2001 },
      { pid: 2001, commandLine: `"${process.execPath}" "${path.join(repoRoot, 'node_modules', 'next', 'dist', 'bin', 'next')}" dev`, parentPid: 1 },
    ];
  };
  const decision = svcMod.evaluateStopTargets(svcMod.SERVICES.frontend, [1001, 2002], fakeChains, repoRoot);
  assert.deepEqual(decision.killTargets.map((x) => x.targetPid), [2001]);
  assert.deepEqual(decision.skippedPids.map((x) => x.listeningPid), [1001]);

  // 真实子进程校验：传入非法动作应退出码 2
  const cliBad = spawnSync(process.execPath, [path.resolve('scripts/local-service.mjs'), 'unknown-verb'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(cliBad.status, 2);
});

test('common.js 隔离 .env 优先级、空文件自愈及 scoped proxy 凭据生成', () => {
  const {
    getInternalCronToken,
    getInternalProxyToken,
    deriveInternalProxyToken,
    isLoopbackHttpUrl,
  } = require('../timing_task/tasks/common.js');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tstock-env-'));
  const dataDir = path.join(tmpRoot, 'data');
  const emptyEnvDir = path.join(tmpRoot, 'empty-env');
  const pairEnvDir = path.join(tmpRoot, 'pair-env');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(emptyEnvDir, { recursive: true });
  fs.mkdirSync(pairEnvDir, { recursive: true });

  const prevEnv = process.env.TSTOCK_INTERNAL_CRON_TOKEN;
  const prevDisable = process.env.TSTOCK_DISABLE_DOTENV;
  try {
    delete process.env.TSTOCK_INTERNAL_CRON_TOKEN;

    // 1. 预埋 0 字节损坏密钥文件（隔离宿主 dotenv），必须自愈为合法主密钥且派生出不同子凭据
    const tokFile = path.join(dataDir, 'internal_cron_token');
    fs.writeFileSync(tokFile, '   \n', 'utf8');
    const healed1 = getInternalCronToken({ dataDir, envRoot: emptyEnvDir });
    const healed2 = getInternalCronToken({ dataDir, envRoot: emptyEnvDir });
    assert.ok(healed1 && healed1.length >= 32);
    assert.equal(healed1, healed2);
    assert.equal(fs.readFileSync(tokFile, 'utf8').trim(), healed1);

    const proxyTok = getInternalProxyToken({ dataDir, envRoot: emptyEnvDir });
    assert.equal(proxyTok, deriveInternalProxyToken(healed1));
    assert.notEqual(proxyTok, healed1);

    // 2. .env.local 必须优先于 .env（且 .env.local 空值不阻断 .env）
    fs.writeFileSync(path.join(pairEnvDir, '.env'), 'TSTOCK_INTERNAL_CRON_TOKEN=dotenv-token-value\n', 'utf8');
    fs.writeFileSync(path.join(pairEnvDir, '.env.local'), 'TSTOCK_INTERNAL_CRON_TOKEN=\n', 'utf8');
    assert.equal(getInternalCronToken({ dataDir, envRoot: pairEnvDir }), 'dotenv-token-value');

    fs.writeFileSync(path.join(pairEnvDir, '.env.local'), 'TSTOCK_INTERNAL_CRON_TOKEN=env-local-token-value\n', 'utf8');
    assert.equal(getInternalCronToken({ dataDir, envRoot: pairEnvDir }), 'env-local-token-value');

    // 3. 回环地址校验
    assert.equal(isLoopbackHttpUrl('http://127.0.0.1:18765'), true);
    assert.equal(isLoopbackHttpUrl('https://evil.example.com:18765'), false);
  } finally {
    if (prevEnv === undefined) delete process.env.TSTOCK_INTERNAL_CRON_TOKEN;
    else process.env.TSTOCK_INTERNAL_CRON_TOKEN = prevEnv;
    if (prevDisable === undefined) delete process.env.TSTOCK_DISABLE_DOTENV;
    else process.env.TSTOCK_DISABLE_DOTENV = prevDisable;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('vwap.js 凭据发送边界、403/401 分流及非指数股前复权口径', async () => {
  const { fetchDailyKline, fetchMinuteKline, resetVwapStateForTests } = require('../选股引擎/vwap.js');
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'tstock-vwap-'));
  const prevFetch = globalThis.fetch;
  const prevBase = process.env.STOCK_API_BASE;
  const prevDataDir = process.env.TSTOCK_DATA_DIR;
  const prevDisableDotenv = process.env.TSTOCK_DISABLE_DOTENV;
  const prevCronTok = process.env.TSTOCK_INTERNAL_CRON_TOKEN;

  try {
    process.env.TSTOCK_DATA_DIR = tmpData;
    process.env.TSTOCK_DISABLE_DOTENV = '1';
    delete process.env.STOCK_API_BASE;
    delete process.env.TSTOCK_INTERNAL_CRON_TOKEN;

    // Case 1: /api/stock/klines 不得附带任何内部凭据；仅回环 /api/proxy 带 X-Internal-Proxy-Token 且禁用重定向
    //         且若 18765 报 401，应故障转移至 8000；若上游通过 proxy 透传 403 (带 X-TStock-Cache)，不得误封本地端口
    resetVwapStateForTests();
    const seenRequests = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const hdrs = init.headers || {};
      seenRequests.push({ u, hdrs, redirect: init.redirect });
      if (u.startsWith('http://127.0.0.1:18765/api/proxy')) {
        return new Response(JSON.stringify({ detail: 'unauth' }), { status: 401 });
      }
      if (u.startsWith('http://127.0.0.1:8000/api/proxy')) {
        return new Response(
          JSON.stringify({ code: 0, data: { sh600519: { m30: [['2026-12-07 10:00', '1500']] } } }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'X-TStock-Cache': 'MISS' } }
        );
      }
      throw new Error(`unexpected: ${u}`);
    };
    const mData = await fetchMinuteKline('600519', 'm30', 10);
    assert.equal(mData.length, 1);
    const proxyReqs = seenRequests.filter((r) => r.u.includes('/api/proxy'));
    assert.equal(proxyReqs.length, 2);
    for (const r of proxyReqs) {
      assert.ok(r.hdrs['X-Internal-Proxy-Token'], '回环 /api/proxy 应携带作用域派生子凭据');
      assert.equal(r.hdrs['X-Internal-Cron-Token'], undefined, '禁止将 cron 主密钥直接用于代理');
      assert.equal(r.redirect, 'manual');
    }

    // Case 2: 配置外部非回环 STOCK_API_BASE 时，禁止发送 X-Internal-Proxy-Token 且不探测其他端口
    resetVwapStateForTests();
    process.env.STOCK_API_BASE = 'https://remote-api.example.com';
    const remoteCalls = [];
    globalThis.fetch = async (url, init = {}) => {
      remoteCalls.push({ u: String(url), hdrs: init.headers || {} });
      throw new Error('offline');
    };
    await fetchMinuteKline('600519', 'm30', 10);
    const remoteProxyCall = remoteCalls.find((r) => r.u.startsWith('https://remote-api.example.com/api/proxy'));
    assert.ok(remoteProxyCall);
    assert.equal(remoteProxyCall.hdrs['X-Internal-Proxy-Token'], undefined);
    assert.equal(remoteCalls.some((r) => r.u.includes('127.0.0.1')), false);

    // Case 3: 上游经 /api/proxy 透传 HTTP 403 (带 X-TStock-Cache: MISS) 不得触发本地代理 10 分钟封禁
    delete process.env.STOCK_API_BASE;
    resetVwapStateForTests();
    let proxyUpstream403Count = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1:18765/api/proxy')) {
        proxyUpstream403Count += 1;
        if (proxyUpstream403Count === 1) {
          return new Response('forbidden upstream', { status: 403, headers: { 'X-TStock-Cache': 'MISS' } });
        }
        return new Response(
          JSON.stringify({ code: 0, data: { sh600519: { m30: [['2026-12-07 10:05', '1505']] } } }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'X-TStock-Cache': 'MISS' } }
        );
      }
      if (u.includes('web.ifzq.gtimg.cn')) throw new Error('direct fallback fail');
      throw new Error(`unexpected: ${u}`);
    };
    await fetchMinuteKline('600519', 'm30', 10);
    const recoveredMinute = await fetchMinuteKline('600519', 'm30', 10);
    assert.equal(proxyUpstream403Count, 2, '上游透传 403 不得封禁本地 /api/proxy');
    assert.equal(recoveredMinute.length, 1);

    // Case 4: 非指数个股严格拒绝腾讯不复权 day（只接受 qfqday），指数允许 day；/api/stock/klines 不带凭据
    resetVwapStateForTests();
    const klineCalls = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      klineCalls.push({ u, hdrs: init.headers || {} });
      if (u.startsWith('http://127.0.0.1:')) throw new Error('local down');
      if (u.includes('proxy.finance.qq.com') && u.includes('sh600519')) {
        // 仅返回不复权 day，不含 qfqday：个股必须跳过并继续回退东财前复权 fqt=1
        return new Response(
          JSON.stringify({ code: 0, data: { sh600519: { day: [['2026-12-07', '1400', '1410', '1420', '1390', '1000']] } } }),
          { status: 200 }
        );
      }
      if (u.includes('push2his.eastmoney.com') && u.includes('fqt=1')) {
        return new Response(
          JSON.stringify({ data: { klines: ['2026-12-07,1500,1512,1520,1495,13456,20000000'] } }),
          { status: 200 }
        );
      }
      throw new Error(`unexpected: ${u}`);
    };
    const stockBars = await fetchDailyKline('600519', 30);
    assert.equal(stockBars.length, 1);
    assert.equal(stockBars[0].close, 1512, '非指数个股不得使用不复权 day，必须走前复权源');
    const localKlineReqs = klineCalls.filter((r) => r.u.includes('/api/stock/klines'));
    for (const r of localKlineReqs) {
      assert.equal(r.hdrs['X-Internal-Proxy-Token'], undefined);
      assert.equal(r.hdrs['X-Internal-Cron-Token'], undefined);
    }
  } finally {
    resetVwapStateForTests();
    globalThis.fetch = prevFetch;
    if (prevBase === undefined) delete process.env.STOCK_API_BASE;
    else process.env.STOCK_API_BASE = prevBase;
    if (prevDataDir === undefined) delete process.env.TSTOCK_DATA_DIR;
    else process.env.TSTOCK_DATA_DIR = prevDataDir;
    if (prevDisableDotenv === undefined) delete process.env.TSTOCK_DISABLE_DOTENV;
    else process.env.TSTOCK_DISABLE_DOTENV = prevDisableDotenv;
    if (prevCronTok === undefined) delete process.env.TSTOCK_INTERNAL_CRON_TOKEN;
    else process.env.TSTOCK_INTERNAL_CRON_TOKEN = prevCronTok;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('实装金库 Hook：401 后按账号恢复、同版续传、异版冻结及显式拉取', async () => {
  const store = new Map();
  const localStorage = {
    getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k),
  };
  let local = { pool: [], logs: [], availableCash: 100000 };
  let remote = { ...local, revision: 1 };
  let offline = true;
  let expired = 0;
  const writes = [];
  const api = {
    AUTH_LAST_USER_KEY: 'last',
    fetchUserVault: async () => ({ ok: true, exists: true, vault: remote }),
    saveUserVault: async payload => {
      writes.push(payload);
      if (offline) throw Object.assign(new Error('expired'), { status: 401 });
      assert.equal(payload.expectedRevision, remote.revision);
      remote = { ...payload, revision: remote.revision + 1 };
      return { ok: true, revision: remote.revision };
    },
  };
  const harness = createReactComponentHarness('src/services/useVaultSync.js', {
    './api.js': api, './vaultSync.js': vaultSync, './utils.js': { toastWarn() {}, toastOk() {} },
  }, { entry: 'useVaultSync', globals: { localStorage, window: { confirm: () => true } } });
  const props = { read: () => local, apply: v => { local = v; }, reset: () => { local = { logs: [] }; },
    expire: () => { expired++; }, refresh() {}, user: 'alice' };
  const render = () => harness.render({ ...props, signature: JSON.stringify(local) });
  const login = async () => {
    await render().hydrateAuthenticatedVault({ username: 'alice' }, 'login');
    await new Promise(resolve => setImmediate(resolve));
    return render();
  };
  try {
    await login();
    local = { ...local, availableCash: 98000, logs: [{ eventId: 'fill-1' }] };
    await render().performVaultSync();
    assert.equal(expired, 1);
    const key = 't-vault-outbox:alice';
    assert.equal(JSON.parse(store.get(key)).snapshot.availableCash, 98000);
    assert.equal(store.has('t-vault-outbox:bob'), false);
    local = { logs: [] };
    offline = false;
    await login();
    assert.equal(local.availableCash, 98000);
    assert.equal(remote.logs.length, 1);
    assert.equal(store.has(key), false);
    local = { ...local, logs: [...local.logs, { eventId: 'fill-2' }], availableCash: 97000 };
    render();
    assert.equal(JSON.parse(store.get(key)).snapshot.logs.length, 2);
    remote = { ...remote, revision: 3, availableCash: 98500 };
    const conflict = await login();
    assert.equal(conflict.vaultStatus.conflict, true);
    assert.equal(local.availableCash, 97000);
    await conflict.performVaultSync(true);
    assert.equal(writes.length, 2);
    await conflict.resolveVault('pull');
    assert.equal(local.availableCash, 98500);
    assert.equal(store.has(key), false);
  } finally { harness.unmount(); }
});

test('实装轮询 Hook：成功后持续更新，超时清空有效值并暴露错误', async () => {
  const timers = [];
  let attempts = 0;
  const api = {
    fetchLimitUpPool: async () => ({ ok: true, sentiment: { riskValve: 'GREEN' } }),
    fetchStrategyPerf: async () => {
      if (++attempts === 2) throw new Error('timeout');
      return { ok: true, trustGates: { short: { recR: 1 } } };
    },
  };
  const harness = createReactComponentHarness('src/services/useRiskFeeds.js', {
    './api.js': api, './preTradeGuard.js': { feedMeta, FEED_TTL },
  }, { entry: 'useRiskFeeds', globals: { document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    setInterval: fn => timers.push(fn), setTimeout: () => 0 } });
  const args = [true, () => {}];
  try {
    harness.render(args);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(harness.render(args).strategyTrustGates.short.recR, 1);
    await timers[1]();
    const after = harness.render(args);
    assert.equal(after.strategyTrustGates, null);
    assert.equal(after.trustGateMeta.error, 'timeout');
    await timers[1]();
    assert.equal(harness.render(args).strategyTrustGates.short.recR, 1);
  } finally { harness.unmount(); }
});

test('尾盘页真实按钮：当日禁用并展示锁仓，下一交易日可提交', () => {
  const harness = createReactComponentHarness('src/components/TailSection.jsx', {
    '../services/inventory.js': inventory,
    '../services/utils.js': utils,
    '../services/calendar.js': { ...calendar, syncRemoteTradeCalendar: async () => true },
    '../services/risk.js': { loadPosRules: () => ({}) },
    '../services/tradingSystem.js': { resolvePositionRMultiplier: () => ({ effectiveR: 0, reason: '冻结' }) },
    '../services/tail.js': { getTailBuyCandidates: () => [] },
    '../services/api.js': { loadLocalTrackedCodes: () => [], fetchIgnitionTracking: async () => ({ ok: false }) },
    './board/boardShared.jsx': {}, './DirectMoneyInput.jsx': {},
  });
  const act = { id: 'tail1', code: '600001', cost: 10, price: 10, shares: 100, buyDate: '2026-12-22' };
  let received;
  const render = day => harness.render({ referenceDate: day + 'T10:00:00+08:00', totalAssets: 100000,
    actives: [act], onExecTailExit: item => { received = item; } });
  try {
    const first = render('2026-12-22');
    const lock = collectElements(first, e => e.type === 'span' && e.props.children.join('').includes('T+1 锁仓'));
    assert.equal(lock.length, 1);
    assert.ok(collectElements(first, e => e.type === 'button' && e.props.children.includes(lock[0]))[0].props.disabled);
    assert.ok(JSON.stringify(render('2026-12-26')).includes('非交易日休市'));
    delete act.buyDate;
    assert.ok(JSON.stringify(render('2026-12-23')).includes('建仓日缺失 · 请核账'));
    act.buyDate = '2026-12-22';
    const next = render('2026-12-23');
    const exit = collectElements(next, e => e.type === 'button' && e.props.children.includes('⚡ 平仓回笼现金'))[0];
    assert.equal(exit.props.disabled, false);
    exit.props.onClick();
    assert.equal(received, act);
  } finally { harness.unmount(); }
});

test('损坏 outbox 隔离并显式拉取，云端 ACK 先释放 outbox，修订号缓存超额不误报', async () => {
  const key = 't-vault-outbox:alice';
  const store = new Map([[key, '{broken']]);
  const revWrites = [];
  const localStorage = {
    getItem: k => store.get(k) ?? null,
    removeItem: k => store.delete(k),
    setItem: (k, v) => {
      if (k.startsWith('t-vault-revision:')) {
        revWrites.push([v, store.has(key)]);
        throw new Error('QuotaExceededError');
      }
      store.set(k, v);
    },
  };
  let local = { logs: [], availableCash: 100 };
  let writes = 0;
  const harness = createReactComponentHarness('src/services/useVaultSync.js', {
    './api.js': { AUTH_LAST_USER_KEY: 'last',
      fetchUserVault: async () => ({ ok: true, exists: true, revision: 3, vault: { logs: [], availableCash: 500 } }),
      saveUserVault: async () => { writes++; return { ok: true, revision: 4 }; } },
    './vaultSync.js': vaultSync, './utils.js': { toastWarn() {}, toastOk() {} },
  }, { entry: 'useVaultSync', globals: { localStorage, window: { confirm: () => true } } });
  const props = { user: 'alice', read: () => local, apply: v => { local = v; }, refresh() {}, reset() {}, expire() {} };
  const render = () => harness.render({ ...props, signature: JSON.stringify(local) });
  try {
    await render().hydrateAuthenticatedVault({ username: 'alice' }, 'login');
    const result = render();
    assert.equal(result.vaultStatus.ready, true);
    assert.equal(result.vaultStatus.conflict, true);
    assert.match(result.vaultStatus.error, /缓存损坏/);
    await result.resolveVault('keep');
    assert.equal(store.get(key), '{broken');
    assert.equal(writes, 0);
    assert.equal(local.availableCash, 100);
    await result.resolveVault('pull');
    assert.equal(render().vaultStatus.conflict, false);
    assert.equal(local.availableCash, 500);
    local = { ...local, logs: [{ eventId: 'new' }] };
    const saved = await render().performVaultSync();
    assert.equal(saved.ok, true);
    assert.equal(writes, 1);
    assert.deepEqual(revWrites.at(-1), ['4', false]);
    assert.equal(store.has(key), false);
    assert.equal(render().vaultStatus.error, undefined);
  } finally { harness.unmount(); }
});

test('风控轮询挂起时 TTL 定时器主动唤醒两路状态并撤下有效值', async () => {
  let now = 1000000;
  const timers = [], intervals = [], updates = [];
  const fetch = value => async () => now === 1000000 ? { ok: true, ...value } : new Promise(() => {});
  const harness = createReactComponentHarness('src/services/useRiskFeeds.js', {
    './api.js': { fetchLimitUpPool: fetch({ sentiment: { riskValve: 'GREEN' } }),
      fetchStrategyPerf: fetch({ trustGates: { short: { recR: 1 } } }) },
    './preTradeGuard.js': { feedMeta, FEED_TTL },
  }, { entry: 'useRiskFeeds', onUpdate: v => updates.push(v), globals: {
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    Date: { now: () => now }, setInterval: fn => intervals.push(fn),
    setTimeout: (fn, ms) => timers.push({ fn, ms }), clearTimeout() {},
  } });
  const args = [true, () => {}];
  try {
    harness.render(args);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(harness.render(args).liveSentiment.riskValve, 'GREEN');
    assert.deepEqual(timers.map(t => t.ms), [FEED_TTL, FEED_TTL]);
    now += FEED_TTL - 1;
    intervals[0]();
    intervals[1]();
    assert.equal(harness.render(args).trustGateMeta.isStale, false);
    updates.length = 0;
    now++;
    timers.forEach(t => t.fn());
    assert.deepEqual(updates.map(v => v.value), [null, null]);
    const expired = harness.render(args);
    assert.ok(expired.sentimentMeta.isStale && expired.trustGateMeta.isStale);
    assert.equal(expired.liveSentiment, null);
    assert.equal(expired.strategyTrustGates, null);
  } finally { harness.unmount(); }
});

test('冲突统一交给 SafetyStatus，损坏缓存只允许显式拉取，台账隐藏旧覆盖按钮', () => {
  const ledger = fs.readFileSync('src/components/LedgerSection.jsx', 'utf8');
  assert.match(ledger, /vaultStatus\?\.guarded && !vaultStatus\.conflict && vaultStatus\?\.remoteSummary/);
  assert.match(ledger, /vaultStatus\?\.connected && !vaultStatus\.conflict && onForceSyncVault/);
  const harness = createReactComponentHarness('src/components/SafetyStatus.jsx');
  const actions = [];
  const props = { trustGateMeta: {}, sentimentMeta: {}, resolveVault: action => actions.push(action) };
  try {
    for (const corrupt of [true, false]) {
      actions.length = 0;
      const tree = harness.render({ ...props, vaultStatus: { ready: true, conflict: true, corrupt, error: '缓存损坏' } });
      collectElements(tree, e => e.type === 'button').forEach(e => e.props.onClick());
      assert.deepEqual(actions, corrupt ? ['pull'] : ['keep', 'merge', 'pull']);
    }
  } finally { harness.unmount(); }
});
