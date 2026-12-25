import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { deriveRotationGateFromSentiment, evaluateIgnitionAuctionGate } from '../src/services/positionSizing.js';

const require = createRequire(import.meta.url);
const swc = require('../node_modules/next/dist/build/swc');

function createReactComponentHarness(jsxRelPath, stubModules = {}) {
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
  });
  Component = moduleObj.exports.default || moduleObj.exports;

  function commitRender(props = currentProps) {
    currentProps = props;
    hookIdx = 0;
    pendingEffects = [];
    lastTree = Component(props);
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
