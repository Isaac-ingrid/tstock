import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RT_SIG_LEDGER_KEY,
  normalizeMinutePts,
  mergeMinuteSnapshot,
  isRtSessionLive,
  loadRtSignalLedger,
  appendRtSignalLedger,
  clearRtSignalLedger,
  runCausalIntradayEngine,
} from '../src/services/rtSignalEngine.js';
import { computeRtTradeOverlays } from '../src/services/chart.js';
import { calc, applyMergedMinuteData, resetCalcGridHysteresis } from '../src/services/api.js';
import { todayStr } from '../src/services/utils.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function makeDailyKs(days = 40, basePrice = 10) {
  const ks = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(Date.UTC(2026, 9, 1 + i));
    const c = +(basePrice + i * 0.004).toFixed(2);
    ks.push({
      date: d.toISOString().slice(0, 10),
      open: +(c - 0.02).toFixed(2),
      close: c,
      high: +(c * 1.022).toFixed(2),
      low: +(c * 0.982).toFixed(2),
      vol: 100000 + i * 800,
    });
  }
  return ks;
}

function makeMinutePts(prices, vols = null, startMin = 570) {
  let cumVol = 0;
  let cumAmt = 0;
  return prices.map((px, idx) => {
    const mins = startMin + idx;
    const hh = String(Math.floor(mins / 60)).padStart(2, '0');
    const mm = String(mins % 60).padStart(2, '0');
    const v = vols ? vols[idx] : 1500;
    cumVol += v;
    cumAmt += px * v * 100;
    return {
      t: `${hh}${mm}`,
      price: px,
      vol: v,
      amt: px * v * 100,
      cumVol,
      cumAmt,
      avg: cumVol > 0 ? cumAmt / (cumVol * 100) : px,
    };
  });
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    _dump: () => Object.fromEntries(map.entries()),
  };
}

function withSessionStorageMock(mockOrGetter, fn) {
  const hadOwn = Object.prototype.hasOwnProperty.call(globalThis, 'sessionStorage');
  const prevDesc = hadOwn ? Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage') : null;
  if (typeof mockOrGetter === 'function') {
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get: mockOrGetter,
    });
  } else {
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      writable: true,
      value: mockOrGetter,
    });
  }
  try {
    return fn();
  } finally {
    if (hadOwn && prevDesc) {
      Object.defineProperty(globalThis, 'sessionStorage', prevDesc);
    } else {
      delete globalThis.sessionStorage;
    }
  }
}

test('M1: 跨股加载昨图/停牌股绝不误清今日全池 sessionStorage 账本，且受限沙箱抛 SecurityError 不崩溃', () => {
  const storage = makeMemoryStorage();
  const today = todayStr();
  // 计算前一日与更早 5 天前日期
  const dObj = new Date(`${today}T00:00:00Z`);
  const dPrev = new Date(dObj.getTime() - 86400000).toISOString().slice(0, 10);
  const dOld = new Date(dObj.getTime() - 5 * 86400000).toISOString().slice(0, 10);

  withSessionStorageMock(storage, () => {
    clearRtSignalLedger();
    // 写入 5 天前旧账本与今日股票 A 账本
    appendRtSignalLedger(dOld, '600000', [{ t: '0945', type: 'BUY', px: 9.8, confirmed: true }]);
    appendRtSignalLedger(today, '600001', [{ t: '0942', type: 'BUY', px: 10.1, confirmed: true }]);

    // 加载停牌/昨图股 B（dPrev）
    const recB = loadRtSignalLedger(dPrev, '600002');
    assert.equal(recB.events.length, 0);

    // 校验 sessionStorage 中今日股票 A 完好无损，仅 5 天前旧账本被清理
    const raw = JSON.parse(storage.getItem(RT_SIG_LEDGER_KEY) || '{}');
    assert.ok(raw[`${today}|600001|v4`], '查看昨图/停牌股 B 后，今日股票 A 账本绝不可被误清');
    assert.equal(raw[`${today}|600001|v4`].events.length, 1);
    assert.equal(raw[`${dOld}|600000|v4`], undefined, '严格早于 min(today, keepDate) 的过旧记录应被清理');
  });

  // 隐私模式 / iframe 沙箱读取 sessionStorage getter 直接抛 SecurityError
  withSessionStorageMock(() => {
    const err = new Error('The operation is insecure.');
    err.name = 'SecurityError';
    throw err;
  }, () => {
    assert.doesNotThrow(() => {
      clearRtSignalLedger('600009');
      const loaded = loadRtSignalLedger(today, '600009');
      assert.equal(loaded.events.length, 0);
      const saved = appendRtSignalLedger(today, '600009', [{ t: '0950', type: 'SELL', px: 10.5, confirmed: true }]);
      assert.equal(saved.events.length, 1);
    }, 'sessionStorage 抛 SecurityError 时必须安全降级到内存账本，绝不崩溃');
  });
});

test('M2: 早盘脉冲回落后缓步创新高至涨停，sellPullbackActive 正确解锁，涨停板绝不报回撤 -0.00% 确认卖点', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  const ks = makeDailyKs(40, 10);
  // 09:30..09:34 急拉至 10.66 后回落到 10.46（触发 pulse_pullback_sell & sellPullbackActive=true）
  // 随后每分钟仅缓步涨 +0.02（< 0.2%/min），一路推升越过 10.66 直至涨停 11.00
  const prices = [
    10.00, 10.18, 10.42, 10.66, 10.46, 10.48, 10.50, 10.52, 10.54, 10.56,
    10.58, 10.60, 10.62, 10.64, 10.66, 10.68, 10.70, 10.72, 10.74, 10.76,
    10.78, 10.80, 10.82, 10.84, 10.86, 10.88, 10.90, 10.92, 10.94, 10.96,
    10.98, 11.00,
  ];
  const vols = prices.map((_, idx) => (idx <= 4 ? 3800 : 2200));
  const pts = makeMinutePts(prices, vols);
  const stock = {
    code: '601370',
    name: '涨停解锁验证',
    prevClose: 10.0,
    open: 10.0,
    high: 11.0,
    low: 10.0,
    ceiling: 11.0,
    floor: 9.0,
    price: 11.0,
    avg: pts[pts.length - 1].avg,
    vr: 2.1,
    shares: 1000,
    cost: 10.0,
    _ks: ks,
    _rtPts: pts,
    _k: { rt: { type: 'line', min: { date: '20261215', pts, prev: 10.0 } } },
  };

  const eng = runCausalIntradayEngine(stock, pts, 10.0, { sessionDate: '2026-12-15', isLive: false });
  assert.ok(eng.points.some((p) => p.kind === 'pulse_pullback_sell'), '前置条件：09:34 急拉回落先触发过 pulse_pullback_sell');
  assert.equal(eng.causalState.sellPullbackActive, false, '缓步创新高并封涨停后 sellPullbackActive 必须解锁');
  assert.equal(eng.causalState.nearCeiling, true);

  const plan = calc(stock, { isLive: false });
  assert.notEqual(plan.sellGate.stage, 'CONFIRMED_SELL', '封死涨停(回撤0%)绝不可仍报 CONFIRMED_SELL');
  assert.equal(plan.sellGate.stage, 'STRONG_HOLD_RUN', '涨停封板应处于 STRONG_HOLD_RUN 强势持有观察态');
});

test('M3: 缺行账本事件在主循环内实时注入，缺失已锁定 stop_sell 时绝不重复发第 2 个 stop_sell 且冷却不击穿', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  const ks = makeDailyKs(40, 10);
  // 持续放量跌破静态止损的阴跌序列（>=12根以建立 OBV 派发上下文，随后在后续推进中临时缺失已锁定 stop_sell 分钟）
  const prices = [
    10.00, 9.95, 9.90, 9.85, 9.80, 9.74, 9.68, 9.62, 9.56, 9.50,
    9.45, 9.40, 9.36, 9.32, 9.28, 9.24, 9.20,
  ];
  const vols = [
    1800, 2000, 2200, 2400, 2600, 2800, 3000, 3200, 3400, 3600,
    3800, 3900, 3700, 3500, 3400, 3300, 3200,
  ];
  const fullPts = makeMinutePts(prices, vols);
  const stock = {
    code: '601371',
    prevClose: 10.0,
    open: 10.0,
    high: 10.0,
    low: 9.20,
    price: 9.20,
    avg: fullPts[fullPts.length - 1].avg,
    vr: 1.5,
    _ks: ks,
  };

  // 第 1 次完整回放锁定 stop_sell（取前 12 根）
  const res1 = computeRtTradeOverlays(stock, fullPts.slice(0, 12), 10.0, [], { sessionDate: '2026-12-16', isLive: false });
  const stop1 = res1.points.filter((p) => p.kind === 'stop_sell');
  assert.equal(stop1.length, 1, '首次跌破止损应锁定 1 个 stop_sell');
  const lockedStopTime = stop1[0].t;

  // 第 2 次：新包推进到 09:46，但临时缺失了 lockedStopTime 那根分钟
  const gappedPts = fullPts.filter((p) => p.t !== lockedStopTime);
  const res2 = computeRtTradeOverlays(stock, gappedPts, 10.0, [], { sessionDate: '2026-12-16', isLive: false });
  const stops2 = res2.points.filter((p) => p.kind === 'stop_sell');
  assert.equal(stops2.length, 1, '即使行情临时缺失已锁定 stop_sell 分钟，也绝不可重复发出第 2 个 stop_sell');
  assert.equal(stops2[0].t, lockedStopTime);
});

test('M4: 默认日K视图下 applyMergedMinuteData 仍保持单调合并，拒绝短包/空包覆盖，且同步已有 rt 视图', () => {
  const todayCompact = todayStr().replace(/-/g, '');
  const fullPts = makeMinutePts([10.00, 10.03, 10.06, 10.09, 10.12, 10.15]);

  // 默认周期为 'day'（尚未建立 s._k.rt）
  const s = { code: '601372', p: 'day', prevClose: 10.0 };
  applyMergedMinuteData(s, { date: todayCompact, prev: 10.0, pts: fullPts }, { writeChartEntry: false });
  assert.equal(s._rtPts.length, 6);
  assert.equal(s._k.rt, undefined, '未开 rt 视图且 writeChartEntry=false 时不强制新建 s._k.rt');
  assert.equal(s._rtMin.pts.length, 6, '应持久化 s._rtMin 作为单调合并状态');

  // 收到滞后短包（仅 3 根）：必须被单调合并拒绝，绝不回退
  applyMergedMinuteData(s, { date: todayCompact, prev: 10.0, pts: fullPts.slice(0, 3) }, { writeChartEntry: false });
  assert.equal(s._rtPts.length, 6, '默认日K视图下滞后短包绝不可覆盖已有 6 根分时');

  // 收到降级空包（date='' pts=[]）：绝不清空已有 _rtPts
  applyMergedMinuteData(s, { date: '', prev: 10.0, pts: [] }, { writeChartEntry: false });
  assert.equal(s._rtPts.length, 6, '降级空包绝不可清空已有 _rtPts');

  // 若已建立 rt 视图，后续 writeChartEntry=false 推进新分钟也应同步刷新 s._k.rt.min
  applyMergedMinuteData(s, { date: todayCompact, prev: 10.0, pts: fullPts }, { writeChartEntry: true });
  const extPts = makeMinutePts([10.00, 10.03, 10.06, 10.09, 10.12, 10.15, 10.18]);
  applyMergedMinuteData(s, { date: todayCompact, prev: 10.0, pts: extPts }, { writeChartEntry: false });
  assert.equal(s._rtPts.length, 7);
  assert.equal(s._k.rt.min.pts.length, 7, '已开 rt 视图时 s._k.rt.min 必须与 s._rtPts 保持同步');
});

test('M5: mergeMinuteSnapshot 补全缺失分钟后按 cumVol/cumAmt 重算差分，消除成交量双计', () => {
  // 已有快照含 09:30(cumVol=100), 09:31(300), 09:32(600)
  const snap1 = mergeMinuteSnapshot(null, {
    date: '20261218',
    prev: 10.0,
    pts: [
      { t: '0930', price: 10.00, vol: 100, amt: 100000, cumVol: 100, cumAmt: 100000, avg: 10.00 },
      { t: '0931', price: 10.05, vol: 200, amt: 201000, cumVol: 300, cumAmt: 301000, avg: 10.03 },
      { t: '0932', price: 10.10, vol: 300, amt: 303000, cumVol: 600, cumAmt: 604000, avg: 10.07 },
    ],
  });

  // 新响应漏吐 09:32，导致 fetchMinute 将 09:32+09:33 累计量差分给 09:33（vol=700, cumVol=1000）
  const snap2 = mergeMinuteSnapshot(snap1, {
    date: '20261218',
    prev: 10.0,
    pts: [
      { t: '0930', price: 10.00, vol: 100, amt: 100000, cumVol: 100, cumAmt: 100000, avg: 10.00 },
      { t: '0931', price: 10.05, vol: 200, amt: 201000, cumVol: 300, cumAmt: 301000, avg: 10.03 },
      { t: '0933', price: 10.12, vol: 700, amt: 707800, cumVol: 1000, cumAmt: 1008800, avg: 10.09 },
    ],
  });

  assert.equal(snap2.pts.length, 4);
  assert.equal(snap2.repairedFromCache, true);
  assert.equal(snap2.pts[2].t, '0932');
  assert.equal(snap2.pts[2].vol, 300);
  assert.equal(snap2.pts[3].t, '0933');
  assert.equal(snap2.pts[3].vol, 400, '补回 09:32 后 09:33 单分钟量必须重算为 1000-600=400，严禁残留 700 双计');
  const sumVol = snap2.pts.reduce((a, p) => a + p.vol, 0);
  assert.equal(sumVol, 1000, '四根单分钟量之和必须严格等于累计成交量 1000');
});

test('M6: calc(s) 与分时图单源共口径：日K不足21根统一 Fail-Closed，未收盘试探不提前触发确认卖点', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  const ptsSurgeDrop = makeMinutePts(
    [10.00, 10.18, 10.42, 10.66, 10.46, 10.35],
    [3000, 3800, 4500, 5200, 4100, 2600]
  );

  // 1) 仅有 10 根日K：图与 calc(s) 均必须 Fail-Closed
  const stock10 = {
    code: '601373',
    prevClose: 10.0,
    open: 10.0,
    high: 10.66,
    low: 10.0,
    price: 10.35,
    avg: ptsSurgeDrop[ptsSurgeDrop.length - 1].avg,
    vr: 1.8,
    shares: 1000,
    cost: 10.0,
    _ks: makeDailyKs(10, 10),
    _rtPts: ptsSurgeDrop,
    _k: { rt: { type: 'line', min: { date: '20261220', pts: ptsSurgeDrop, prev: 10.0 } } },
  };
  const ov10 = computeRtTradeOverlays(stock10, ptsSurgeDrop, 10.0, [], { sessionDate: '2026-12-20', isLive: false });
  const c10 = calc(stock10, { isLive: false });
  assert.equal(ov10.anchorReady, false);
  assert.equal(c10.anchorReady, false);
  assert.equal(c10.mode, 'WAIT', '历史日K不足21根时 calc(s) 也必须 Fail-Closed 为 WAIT');
  assert.equal(c10.sellGate.confirmed, false, '历史日K不足21根时 calc(s) 不得提前输出 CONFIRMED_SELL');
  assert.equal(c10.sellGate.stage, 'ANCHOR_PENDING');
  assert.equal(c10.buyGate.stage, 'ANCHOR_PENDING');

  // 2) 未收盘最后 1 分钟刚回踩触发脉冲卖点（isLive=true）：图只给灰试探点，calc(s) 不得提前确认卖点
  const livePts = makeMinutePts([10.00, 10.18, 10.42, 10.66, 10.46], [3000, 3800, 4500, 5200, 4100]);
  const stockLive = {
    ...stock10,
    code: '601374',
    price: 10.46,
    avg: livePts[livePts.length - 1].avg,
    _ks: makeDailyKs(40, 10),
    _rtPts: livePts,
    _k: { rt: { type: 'line', min: { date: '20261220', pts: livePts, prev: 10.0 } } },
  };
  const ovLive = computeRtTradeOverlays(stockLive, livePts, 10.0, [], { sessionDate: '2026-12-20', isLive: true });
  const cLive = calc(stockLive, { isLive: true });
  assert.equal(ovLive.points.filter((p) => p.confirmed).length, 0, '最后一分钟未收盘时应只有试探点，无已确认点');
  assert.equal(cLive.sellGate.confirmed, false, '未收盘试探期间 calc(s) 不得早于图表提前触发 CONFIRMED_SELL');
});

test('S1 & S2: 二浪真创新高突破不误报遇阻；13:00 午盘开盘未吐新分钟时不把 11:30 翻回探测态；非法分钟过滤', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  // S1: 一浪 10.66 回撤到 10.24，二浪放量真突破前高创 10.85 新高后回撤到 10.74
  const ks = makeDailyKs(40, 10);
  const prices = [
    10.00, 10.18, 10.42, 10.66, 10.46, 10.35, 10.28, 10.24, 10.32, 10.45,
    10.58, 10.70, 10.78, 10.85, 10.74, 10.72,
  ];
  const vols = [
    3000, 3800, 4500, 5200, 4100, 2600, 2100, 1800, 2000, 2400,
    2800, 3200, 3600, 4000, 2800, 2400,
  ];
  const pts = makeMinutePts(prices, vols);
  const eng = runCausalIntradayEngine(
    { code: '601375', prevClose: 10.0, open: 10.0, high: 10.85, low: 10.0, price: 10.72, _ks: ks },
    pts,
    10.0,
    { sessionDate: '2026-12-21', isLive: false }
  );
  assert.equal(
    eng.points.some((p) => p.kind === 'wave2_fail_sell'),
    false,
    '二浪真实突破前高 10.66 创出 10.85 新高，严禁误报 wave2_fail_sell「摸高遇阻」'
  );

  // S2: 13:00:05 末根仍停在 11:30，严禁翻回未收盘探测态；支持未标准化 8 位日期 '20261230'
  assert.equal(
    isRtSessionLive('20261230', [{ t: '1130', price: 10.0 }], { dateStr: '2026-12-30', mins: 780 }, true),
    false,
    '13:00 午盘刚开而末根仍为 1130 时必须返回 false'
  );
  assert.equal(
    isRtSessionLive('20261230', [{ t: '1130', price: 10.0 }, { t: '1300', price: 10.02 }], { dateStr: '2026-12-30', mins: 780 }, true),
    true,
    '13:00 下午新分钟到达后应正常进入实时探测态'
  );

  // 非法交易分钟过滤：0925（竞价）、0965（非法分）、1145（午休）、1505（盘后）必须被剔除
  const norm = normalizeMinutePts([
    { t: '0925', price: 10.0, vol: 100 },
    { t: '0930', price: 10.0, vol: 100 },
    { t: '0965', price: 10.1, vol: 100 },
    { t: '1145', price: 10.1, vol: 100 },
    { t: '1300', price: 10.2, vol: 100 },
    { t: '1505', price: 10.3, vol: 100 },
  ]);
  assert.deepEqual(norm.pts.map((p) => p.t), ['0930', '1300']);
});

test('M7-M11 & S8-S10: 暗色对比度实体填充令牌、StockCard vcls/买入色、BattleCardGrid 展开区与 ChartCanvas 空仓建仓契约', () => {
  const styleCss = fs.readFileSync(path.join(ROOT_DIR, 'css', 'style.css'), 'utf8');
  assert.match(styleCss, /--sig-buy-fill:\s*#dc2626/, '必须定义达到 WCAG AA 对比度的 --sig-buy-fill');
  assert.match(styleCss, /--sig-buy-fill-hover:\s*#b91c1c/, '必须定义 --sig-buy-fill-hover，严禁拿浅粉 --sig-buy-d 做白字按钮背景');
  assert.match(styleCss, /--sig-sell-fill:\s*#1d4ed8/, '必须定义 --sig-sell-fill');
  assert.match(styleCss, /\.v-go,\.v-rev,\.v-cut/, 'style.css 必须兼容 v-go/v-rev/v-cut 卖点判定条');

  const terminalCss = fs.readFileSync(path.join(ROOT_DIR, 'css', 'terminal.css'), 'utf8');
  assert.equal(/#(?:[a-f\d]{3,4}|[a-f\d]{6}|[a-f\d]{8})\b/i.test(terminalCss), false, 'terminal.css 严禁出现硬编码 hex');
  assert.match(terminalCss, /--sig-buy-fill-hover/, 'terminal.css 买入悬停必须使用 --sig-buy-fill-hover');
  assert.match(terminalCss, /button\.primary\[data-dir="直接买入"\]/, 'QuickT 提交主按钮必须随 data-dir 切换红买/蓝卖');

  const navCss = fs.readFileSync(path.join(ROOT_DIR, 'css', 'nav.css'), 'utf8');
  assert.match(navCss, /\.bc-act-btn\.primary-t\.is-watch-buy\s*\{[^}]*--sig-buy-bg/, '自选卡「＋ 建仓」按钮必须改为红色 --sig-buy-*');

  const stockCard = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'StockCard.jsx'), 'utf8');
  assert.match(stockCard, /onClick=\{handleExecuteBuy\}[\s\S]{0,480}--sig-buy-fill/, 'StockCard 买入主按钮必须使用 --sig-buy-fill 而非硬编码实心蓝');
  assert.match(stockCard, /className=\{`verdict \$\{c\.vcls/, 'StockCard 判定条必须消费 c.vcls');
  assert.equal(stockCard.includes('c.buy1'), false, 'StockCard 失效死字段 c.buy1 应已清理');

  const chartCanvas = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'ChartCanvas.jsx'), 'utf8');
  assert.match(chartCanvas, /hasPos \? '正T' : '直接买入'/, '空仓自选股点击分时买点应传入「直接买入」而非报错的「正T」');
  assert.match(chartCanvas, /sig\.anchorReady !== false && \(\s*<span[^>]*>\s*偏离阈值校准/, '日K未就绪 Fail-Closed 时必须隐藏未校准的默认偏离阈值');

  const diagPage = fs.readFileSync(path.join(ROOT_DIR, 'src', 'views', 'DiagnosisPage.jsx'), 'utf8');
  assert.match(diagPage, /dec\.canBuyLevel === 'STRONG_BUY' \? 'var\(--sig-buy-b\)'/, 'DiagnosisPage 顶部 STRONG_BUY 边框应对齐红买语义');
});
