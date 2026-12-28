import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { createReactComponentHarness } from './react-harness.mjs';
import * as site from '../src/data/site.js';
import * as api from '../src/services/api.js';
import * as guard from '../src/services/preTradeGuard.js';
import * as risk from '../src/services/risk.js';
import * as calendar from '../src/services/calendar.js';
import * as trading from '../src/services/tradingSystem.js';
import * as utils from '../src/services/utils.js';
import * as inventory from '../src/services/inventory.js';

const stock = { code: '600001', name: '甲', shares: 800, price: 10, cost: 9, tier: 'long', stopPrice: 9 };
const pool = [stock, { ...stock, code: '600002', name: '乙' }, { ...stock, code: '600003', tier: 'short' }];
const events = { addEventListener() {}, removeEventListener() {} };
const modules = {
  '../data/site.js': site, '../services/utils.js': utils, '../services/inventory.js': inventory,
  '../services/api.js': { ...api, fetchQuotes: async () => ({}) },
  '../services/calendar.js': { ...calendar, syncRemoteTradeCalendar: async () => {} },
  '../services/preTradeGuard.js': guard, '../services/risk.js': risk, '../services/tradingSystem.js': trading,
  './ModalLayer.jsx': 'layer', './Icons.jsx': 'icon', './RiskConfirmCard.jsx': 'risk-confirm',
};
function mount(t, name, overrides = {}, options = {}) {
  const h = createReactComponentHarness('src/components/' + name + '.jsx',
    { ...modules, ...overrides }, { globals: { window: events, document: events }, ...options });
  t.after(() => h.unmount());
  return h;
}
function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return tree?.props ? [tree, ...nodes(tree.props.children)] : [];
}
function text(tree, skipDetails = false) {
  if (Array.isArray(tree)) return tree.map(x => text(x, skipDetails)).join('');
  if (skipDetails && tree?.type === 'details') return '';
  return tree?.props ? text(tree.props.children, skipDetails) : ['number','string'].includes(typeof tree) ? String(tree) : '';
}
const find = (tree, type) => nodes(tree).find(el => el.type === type);
const button = (tree, label) => nodes(tree).find(el => el.type === 'button' && text(el).includes(label));
function inner(h, props) {
  const root = h.render(props);
  return root.type(root.props);
}

test('作战卡连续切换不触发定位滚动，收起、嵌套 Escape 均保留分类', t => {
  let keydown, topDialog = false;
  const window = { ...events, matchMedia: () => ({ ...events, matches: true }),
    addEventListener(name, fn) { if (name === 'keydown') keydown = fn; } };
  const h = mount(t, 'ConsoleSection', {
    './StockCard.jsx': 'stock', './BattleCardGrid.jsx': 'grid',
    './PositionRiskBar.jsx': { ...risk, __esModule: true, default: 'bar' },
  }, { globals: { window, document: { querySelector: () => topDialog } } });
  const props = { pool, onSelectStock(code, opts) {
    assert.equal(opts.preserveScroll, true);
    props.activeStockCode = code;
  } };
  const render = () => h.render(props);
  button(render(), '长线底仓').props.onClick();
  for (const item of pool.slice(0, 2)) {
    const grid = find(render(), 'grid');
    assert.equal(grid.props.stocks.length, 2);
    grid.props.onToggleExpand(item.code);
    assert.equal(find(render(), 'stock').props.stock, item);
    assert.equal(find(render(), 'aside').props.id, 'detailDrawer_' + item.code);
  }
  button(render(), '收起详情').props.onClick();
  assert.equal(find(render(), 'stock'), undefined);
  find(render(), 'grid').props.onToggleExpand(stock.code);
  render();
  topDialog = true;
  keydown({ key: 'Escape' });
  assert.ok(find(render(), 'stock'));
  topDialog = false;
  keydown({ key: 'Escape' });
  assert.equal(find(render(), 'stock'), undefined);
  assert.equal(button(render(), '长线底仓').props['aria-pressed'], true);
  button(render(), '短线机动').props.onClick();
  props.pool = pool.map(item => ({ ...item, price: 11 }));
  render();
  assert.equal(button(render(), '短线机动').props['aria-pressed'], true);
  button(render(), '全部展开').props.onClick();
  assert.equal(find(render(), 'stock').props.stock.code, pool[2].code);
  assert.equal(find(render(), 'aside'), undefined);
});

test('入选理由与提醒中心共用原生右侧抽屉', t => {
  for (const entry of ['StockReasonModal', 'AlertCenterModal']) {
    const h = mount(t, 'Modals', {}, { entry });
    const layer = inner(h, { open: true, pool: [], modalData: { open: true, stock } });
    assert.equal(layer.type, 'layer');
    assert.equal(layer.props.className, 'terminal-drawer');
  }
});

const settle = () => new Promise(resolve => setImmediate(resolve));
test('快诊加载、重试、公告和价位，按池内外定位/观察，完整诊断回传六位代码', async t => {
  let calls = 0, located, full, added, closed = 0;
  const h = mount(t, 'QuickDiagnosisDrawer', { '../services/api.js': {
    async fetchStockDiagnosis(code) {
      if (!calls++) throw new Error('暂时离线');
      return { ok: true, quote: { price: 10, chg: -2 }, decision: { canBuyVerdict: '谨慎观察' },
        redFlags: code === stock.code ? [{ tag: '减持', title: '公告原文' }] : [],
        noticeUnchecked: code === '600002', chips: { boxBot: 9, boxTop: 11, profitRatio: 0 },
        prescriptions: ['做T参考摘要'] };
    },
  } });
  const props = { code: stock.code, pool, onClose: () => closed++, onSelectStock: c => located = c,
    onAddStock: c => added = c, onOpenFullDiagnosis: c => full = c };
  const render = () => h.render(props);
  function summary() {
    const child = nodes(render()).find(el => typeof el.type === 'function');
    return text(child.type(child.props));
  }
  assert.match(text(render()), /正在获取/);
  await settle();
  assert.match(text(render()), /暂时离线/);
  button(render(), '重试').props.onClick();
  render();
  await settle();
  assert.match(summary(), /谨慎观察.*10.00.*-2.00%.*减持.*公告原文.*9.00.*11.00.*0.00%.*做T参考摘要/);
  button(render(), '定位到作战台卡片').props.onClick();
  assert.equal(located, stock.code);
  props.code = '600002';
  render();
  await settle();
  assert.match(summary(), /未核验/);
  assert.doesNotMatch(summary(), /未检出高危公告/);
  props.code = '1';
  render();
  await settle();
  assert.match(summary(), /未检出高危公告/);
  await button(render(), '加入自选观察').props.onClick();
  assert.equal(added, '000001');
  button(render(), '打开完整全景诊断页').props.onClick();
  assert.equal(full, '000001');
  assert.equal(closed, 2);
});

test('桌面五个父入口和移动固定五格，尾盘只改变角标', t => {
  const rail = mount(t, 'SideRail');
  for (const [activeTab, parent] of [['tabTail', '选股中心'], ['tabAccount', '账户与台账']]) {
    const nav = find(rail.render({ activeTab, tailWindow: true }), 'nav');
    const links = nodes(nav).filter(el => el.type === 'a');
    assert.deepEqual(links.map(el => text(nodes(el).find(x => x.props.className === 'sr-item-lbl'))),
      ['今日作战台','打板连板','尾盘起爆','账户与账本','策略战绩']);
    assert.deepEqual(links.map(el => el.props['aria-label']), ['今日作战','市场看板','选股中心','账户与台账','策略战绩']);
    assert.equal(links.find(el => el.props['aria-current'])?.props['aria-label'], parent);
    assert.match(text(nav), /尾盘/);
  }
  let mins = 600, tradingDay = true, opened = false;
  const top = mount(t, 'TopNav', {
    './DirectMoneyInput.jsx': 'input', './ReadinessDrawer.jsx': 'drawer',
    '../services/calendar.js': { ...modules['../services/calendar.js'],
      getCNClock: () => ({ mins }), isAShareTradeDay: () => tradingDay },
  });
  const render = () => top.render({ activeTab: 'tabTail', posRate: 0, onOpenRules: () => opened = true });
  for ([mins, tradingDay] of [[600,true],[860,true],[905,true],[906,true],[890,false]]) {
    const dock = find(render(), 'nav');
    const links = nodes(dock).filter(el => ['button','a'].includes(el.type));
    assert.deepEqual(links.map(el => text(el)), ['今日','市场','选股','台账','更多']);
    assert.equal(links[2].props.href, '#/ignition');
    assert.equal(links[2].props['aria-current'], 'page');
    assert.equal(!!find(dock, 'i'), tradingDay && mins >= 860 && mins <= 905);
  }
  button(find(render(), 'nav'), '更多').props.onClick();
  button(render(), '实战纪律速查').props.onClick();
  assert.equal(opened, true);
});

test('九条历史 Hash 与 PWA 快捷方式均保留股票代码', t => {
  assert.deepEqual(site.NAV_ROUTES.map(r => r.path), ['/trade','/board','/ignition','/tail','/diagnosis','/account','/ledger','/perf','/rules']);
  for (const { tab, path } of site.NAV_ROUTES) {
    for (const pwa of [false, true]) {
      const location = pwa ? { search: '?tab=' + path.slice(1) + '&code=600001' } : { hash: '#' + path + '?code=600001' };
      const h = createReactComponentHarness('src/router/useRoute.js', { '../data/site.js': site },
        { globals: { window: { ...events, location }, URLSearchParams } });
      t.after(() => h.unmount());
      const route = h.render({});
      assert.equal(route.activeTab, tab);
      assert.equal(route.query.code, '600001');
    }
  }
});

test('四向成交核心输入、试算和提交常驻，详细试算默认折叠', t => {
  for (const dir of ['正T','倒T','直接买入','直接卖出']) {
    const h = mount(t, 'Modals', {}, { entry: 'QuickTModal' });
    const tree = inner(h, { modalData: { open: true, stock, defaultDir: dir }, holidayReminder: null });
    assert.match(text(tree, true), /正T.*倒T.*买入.*卖出.*价.*股数.*100股.*200股.*费用.*可卖/);
    const details = find(tree, 'details');
    assert.equal(details.props.className, 'quickt-adv-details');
    assert.ok(!details.props.open);
    assert.ok(!find(details, 'input'));
    assert.ok(nodes(tree).some(el => el.type === 'button' && /记入台账|记录已成交/.test(text(el))));
  }
});

test('熔断、节前超限、T+1 和提交时硬错误始终在折叠区外', t => {
  const h = mount(t, 'Modals', {}, { entry: 'QuickTModal' });
  const props = { modalData: { open: true, stock, defaultDir: '直接买入', defaultQty: 200 },
    currentMktVal: 49000, totalAssets: 100000, availableCash: 0,
    holidayReminder: { isHighAlert: true, closedDays: 4, remainingTradeDays: 1, holidayName: '小长假', reopenDate: '2026-05-06', closureStart: '2026-05-02', closureEnd: '2026-05-05' } };
  const render = () => inner(h, props);
  button(render(), '200股').props.onClick();
  assert.match(text(render(), true), /节前控仓黄牌/);
  button(render(), '记录已成交买入').props.onClick();
  assert.match(find(render(), 'risk-confirm').props.hardErrors.join(''), /现金不足/);
  assert.equal(find(find(render(), 'details'), 'risk-confirm'), undefined);
  props.tiltState = { isLocked: true, reasons: ['当日亏损'] };
  assert.match(text(render(), true), /熔断保护.*当日亏损/);
  assert.equal(button(render(), '熔断期已锁定').props.disabled, true);
  button(render(), '卖出').props.onClick();
  props.tradeLogs = [{ code: stock.code, date: utils.todayStr(), dir: '买入建仓', qty: 800, buy: 10 }];
  assert.match(text(render(), true), /T\+1 可卖不足/);
});

test('App 的普通诊股留页，深链和全景出口按六位代码跳转', () => {
  const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  const handlers = app.slice(app.indexOf('  const handleJumpDiagnosis ='), app.indexOf('  const handleJumpIgnition ='));
  const state = {
    useCallback: fn => fn, activeTab: 'tabTail', path: '/tail',
    setQuickDiagCode: code => state.quick = code,
    setActiveStockCode: code => state.selected = code,
    navigate: path => state.path = path,
  };
  const { handleJumpDiagnosis, handleDiagnosisLink } = vm.runInNewContext(
    handlers + '({ handleJumpDiagnosis, handleDiagnosisLink })', state);
  const click = { target: { closest: () => ({ hash: '#/diagnosis?code=600001' }) },
    preventDefault() { this.defaultPrevented = true; } };
  handleDiagnosisLink({ ...click, ctrlKey: true });
  assert.equal(state.quick, undefined);
  handleDiagnosisLink(click);
  assert.ok(click.defaultPrevented);
  assert.equal(state.quick, stock.code);
  assert.equal(state.path, '/tail');
  assert.equal(state.selected, undefined);
  handleJumpDiagnosis(stock.code, { fullPage: true });
  assert.equal(state.quick, '');
  assert.equal(state.path, '/diagnosis?code=600001');
  state.activeTab = 'tabDiagnosis';
  handleJumpDiagnosis('1');
  assert.equal(state.path, '/diagnosis?code=000001');
});

test('快诊切换标的时忽略迟到的旧报告', async t => {
  let finish;
  const h = mount(t, 'QuickDiagnosisDrawer', { '../services/api.js': {
    fetchStockDiagnosis: code => code === stock.code
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve({ ok: true, code, quote: { name: '新报告' } }),
  } });
  h.render({ code: stock.code });
  h.render({ code: '600002' });
  await settle();
  finish({ ok: true, code: stock.code, quote: { name: '旧报告' } });
  await settle();
  assert.match(text(h.render()), /新报告/);
  assert.doesNotMatch(text(h.render()), /旧报告/);
});

test('首次拉取保持 BLOCKED，失败、停用和迟到回包均不会误显示校验中', async t => {
  let acceptTrust, rejectMood;
  const doc = { ...events, hidden: false };
  const h = createReactComponentHarness('src/services/useRiskFeeds.js', {
    './preTradeGuard.js': guard,
    './api.js': {
      fetchReadinessAudit: () => new Promise(() => {}),
      fetchStrategyPerf: () => new Promise(resolve => { acceptTrust = resolve; }),
      fetchLimitUpPool: () => new Promise((_, reject) => { rejectMood = reject; }),
    },
  }, { entry: 'useRiskFeeds', globals: { document: doc, setTimeout: () => 1, clearTimeout() {} } });
  t.after(() => h.unmount());
  const args = [true, () => {}];
  const cold = h.render(args);
  for (const meta of [cold.trustGateMeta, cold.sentimentMeta, cold.readinessMeta]) {
    assert.equal(meta.loading, true);
    assert.equal(meta.isStale, true);
    assert.equal(meta.degradationLevel, 'BLOCKED');
  }
  assert.equal(cold.strategyTrustGates, null);
  assert.equal(cold.liveSentiment, null);
  acceptTrust({ ok: true, trustGates: { steady: { recR: 1 } } });
  rejectMood(new Error('离线'));
  await settle();
  const ready = h.render(args);
  assert.equal(ready.trustGateMeta.loading, false);
  assert.equal(ready.trustGateMeta.degradationLevel, 'NORMAL');
  assert.equal(ready.sentimentMeta.loading, false);
  assert.equal(ready.sentimentMeta.error, '离线');
  assert.equal(ready.sentimentMeta.degradationLevel, 'BLOCKED');
  const disabled = [false, args[1]];
  assert.equal(h.render(disabled).sentimentMeta.error, '');
  doc.hidden = true;
  h.render(args);
  assert.equal(h.render(args).trustGateMeta.loading, false);
  h.render(disabled);
  doc.hidden = false;
  h.render(args);
  assert.equal(h.render(args).trustGateMeta.loading, true);
  assert.equal(h.render(disabled).trustGateMeta.loading, false);
  acceptTrust({ ok: true, trustGates: { steady: { recR: 1 } } });
  await settle();
  assert.equal(h.render(disabled).trustGateMeta.degradationLevel, 'BLOCKED');
});

test('安全条区分校验、过期、错误、情绪降级与金库操作', t => {
  const h = mount(t, 'SafetyStatus');
  const actions = [];
  const props = { trustGateMeta: { isStale: true, loading: true },
    sentimentMeta: { isStale: true, loaded: true }, vaultStatus: { conflict: true },
    resolveVault: action => actions.push(action) };
  const tree = h.render({ ...props, onExport: () => actions.push('export') });
  assert.equal(tree.props.role, 'alert');
  assert.match(text(tree), /策略信任门控 · 校验中.*天时总阀 · 数据已过期.*云金库版本冲突/);
  for (const label of ['导出备份', '保留本地并推送', '合并后同步', '放弃本地拉取云端'])
    button(tree, label).props.onClick();
  assert.deepEqual(actions, ['export', 'keep', 'merge', 'pull']);
  assert.equal(button(h.render(props), '导出备份'), undefined);
  const retry = h.render({ ...props, trustGateMeta: { isStale: true, loading: true, error: '失败' },
    vaultStatus: { error: '离线' } });
  assert.match(text(retry), /门控 · 失败.*金库未同步.*离线/);
  button(retry, '重试同步').props.onClick();
  assert.equal(actions.at(-1), 'retry');
  const ok = { vaultStatus: { ready: true }, trustGateMeta: {}, sentimentMeta: {} };
  assert.equal(h.render(ok), null);
  assert.equal(h.render({ ...ok, sentimentMeta: { degradationLevel: 'LIMITED_SENTIMENT' } }).props.role, 'status');
});

test('准入五项独立显示，进度条不授予资格，未知检查保持待核实', t => {
  const h = mount(t, 'ReadinessDrawer');
  const tree = h.render({ audit: { overallVerdict: 'PAPER_ONLY', authorizedCandidates: [{ candidate: '错误授权' }],
    forwardSampleGate: { paperVsBrokerReconciledDays: 11, checks: { reconciliation: true, independentSamples: false },
      strategies: { steady: { liveVersionedClosedCount: 7 }, excluded: { paperOnly: true, liveVersionedClosedCount: 22 } } } } });
  const gates = nodes(tree).filter(el => el.type === 'li');
  assert.equal(gates.length, 5);
  assert.deepEqual(gates.map(g => text(find(g, 'span'))), ['通过','未过线','待核实','待核实','待核实']);
  assert.deepEqual(nodes(tree).filter(el => el.type === 'progress').map(p => [p.props.value, p.props.max]), [[10,10],[7,20]]);
  assert.match(text(tree), /未获准.*仅累计 10 日对账无法解锁/);
  assert.doesNotMatch(text(tree), /错误授权/);
});

test('对账保留同账户快照，未核销、金库未同步、无效资产和刷新中均禁提交', async t => {
  let qualified = false;
  const h = mount(t, 'ReconciliationCard', { '../services/api.js': {
    fetchPaperAttribution: async () => ({ qualified, todayReconciled: true, BrokerActual: { brokerImportedCount: 4, manualCount: 0 },
      attribution: { brokerNet: 99, portfolioNet: 88 } }),
  } });
  const props = { totalAssets: 100000, refreshKey: 'a:1', vaultSynced: true };
  const disabled = changes => button(h.render({ ...props, ...changes }), '确认归档').props.disabled;
  h.render(props);
  await settle();
  assert.equal(disabled(), true);
  qualified = true;
  props.refreshKey = 'a:2';
  assert.equal(disabled(), true);
  assert.match(text(h.render()), /今日已归档，同日重核只计一天/);
  await settle();
  assert.equal(disabled(), false);
  assert.match(text(h.render()), /实盘净额99.00.*纸面净额88.00.*选股.*门禁.*执行.*仓位与退出.*实盘与纸面差额/);
  assert.equal(disabled({ vaultSynced: false }), true);
  for (const totalAssets of [0, -1, NaN, Infinity]) assert.equal(disabled({ totalAssets }), true);
});

test('终端界面只引用语义色，快记硬警告均位于输入和折叠区之前', () => {
  const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  for (const file of ['src/App.jsx','css/terminal.css', ...['SafetyStatus','TopNav','SideRail','MarketSentimentBar',
    'PreMarketPanel','ConsoleSection','PositionRiskBar','BattleCardGrid','Modals','PostMarketModal','ReadinessDrawer',
    'ReconciliationCard'].map(name => 'src/components/' + name + '.jsx')]) {
    assert.doesNotMatch(read(file), /#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})\b/i, file);
  }
  const app = read('src/App.jsx');
  assert.match(app, /<TopNav\s[\s\S]*?<div className="app-body">\s*<SafetyStatus [^\n]+onExport=\{handleExport\}/);
  const quick = read('src/components/Modals.jsx').split('export function StockReasonModal')[0];
  const guards = quick.split('className="qt-price-grid"')[0];
  assert.match(guards, /isTiltLocked[\s\S]+qt-guard-danger[\s\S]+intradayDistLock[\s\S]+forbidPositiveT[\s\S]+channelDisc[\s\S]+isVirtualTailOnly[\s\S]+qt-guard-warn/);
  assert.doesNotMatch(guards, /<details/);
});
