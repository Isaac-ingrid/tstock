import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeRtTradeOverlays, clearRtSignalLedger, analyzeIntradayDistribution } from '../src/services/chart.js';
import {
  normalizeMinutePts,
  mergeMinuteSnapshot,
  evaluateDailyAnchorReadiness,
  isRtSessionLive,
  loadRtSignalLedger,
  resolveCausalHysteresisChannel,
} from '../src/services/rtSignalEngine.js';
import {
  calc,
  resetCalcGridHysteresis,
  parseOrderBook5,
  applyFresherBook5,
  recordOrderFlowSample,
  resetOrderFlowRing,
  computeLeadingMomentum,
  computeTA,
} from '../src/services/api.js';
import { isAShareTradingNow, isAShareAuctionNow, isAShareLiveWatchNow } from '../src/services/calendar.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function makeDailyKs(days = 40, basePrice = 10) {
  const ks = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(Date.UTC(2026, 9, 1 + i));
    const ds = d.toISOString().slice(0, 10);
    const c = +(basePrice * (1 + Math.sin(i / 4) * 0.015)).toFixed(2);
    ks.push({
      date: ds,
      open: +(c * 0.995).toFixed(2),
      close: c,
      high: +(c * 1.022).toFixed(2),
      low: +(c * 0.982).toFixed(2),
      vol: 100000 + i * 500,
    });
  }
  return ks;
}

function makeMinutePts(prices, vols = null) {
  let cumVol = 0;
  let cumAmt = 0;
  return prices.map((px, idx) => {
    const mins = 570 + idx; // 09:30 + idx
    const hh = String(Math.floor(mins / 60)).padStart(2, '0');
    const mm = String(mins % 60).padStart(2, '0');
    const v = vols ? vols[idx] : 1000;
    cumVol += v;
    cumAmt += px * v * 100;
    return {
      t: `${hh}${mm}`,
      price: px,
      vol: v,
      amt: px * v * 100,
      avg: cumVol > 0 ? cumAmt / (cumVol * 100) : px,
    };
  });
}

function makeQtArray({
  name = '测试股份',
  code = '600001',
  price = 10.0,
  prevClose = 10.0,
  outer = 5000,
  inner = 4000,
  bids = [[9.99, 200], [9.98, 180], [9.97, 160], [9.96, 150], [9.95, 140]],
  asks = [[10.01, 220], [10.02, 190], [10.03, 170], [10.04, 150], [10.05, 130]],
  updatedAt = '20261201100510',
  ceiling = 11.0,
  floor = 9.0,
} = {}) {
  const f = new Array(55).fill('0');
  f[1] = name;
  f[2] = code;
  f[3] = String(price);
  f[4] = String(prevClose);
  f[7] = String(outer);
  f[8] = String(inner);
  for (let i = 0; i < 5; i++) {
    f[9 + i * 2] = String(bids[i]?.[0] ?? 0);
    f[10 + i * 2] = String(bids[i]?.[1] ?? 0);
    f[19 + i * 2] = String(asks[i]?.[0] ?? 0);
    f[20 + i * 2] = String(asks[i]?.[1] ?? 0);
  }
  f[30] = updatedAt;
  f[47] = String(ceiling);
  f[48] = String(floor);
  return f;
}

test('分时历史买卖点严格纯因果且不可变锁定，后续暴跌/暴涨绝不重绘已确认点', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  const ks = makeDailyKs(40, 10);
  // 早盘开盘 10.00，缓慢回踩至静态买区 9.83 后在第 10 分钟缩量企稳反弹到 9.87，第 11 分钟收 9.89
  const earlyPrices = [10.00, 9.98, 9.96, 9.94, 9.92, 9.90, 9.88, 9.86, 9.84, 9.83, 9.87, 9.89];
  const earlyVols   = [ 1200, 1100, 1000, 1000,  950,  900,  850,  800,  700,  450,  600,  750];

  const stock = {
    code: '600888',
    name: '测试样本',
    prevClose: 10.0,
    open: 10.0,
    high: 10.0,
    low: 9.83,
    price: 9.89,
    avg: 9.93,
    vr: 1.0,
    _ks: ks,
  };

  const ptsT1 = makeMinutePts(earlyPrices, earlyVols);
  const resT1 = computeRtTradeOverlays(stock, ptsT1, 10.0, [], { sessionDate: '2026-12-01', isLive: true });
  const confirmedT1 = resT1.points.filter((p) => p.confirmed);
  assert.ok(confirmedT1.length >= 1, '第 10 分钟已完成拐头应产生至少 1 个已确认买点');
  assert.equal(confirmedT1[0].type, 'BUY');
  assert.equal(confirmedT1[0].t, ptsT1[10].t);
  assert.match(confirmedT1[0].reason, /缩量止跌拐头/, '真实缩量时才标注缩量止跌拐头');

  // 随后股价大幅下杀至 9.40（如果用旧逻辑按新 zones 回扫，早盘 9.87 买点会消失甚至反手变卖点）
  const crashPrices = [...earlyPrices, 9.85, 9.80, 9.75, 9.70, 9.65, 9.60, 9.55, 9.50, 9.45, 9.40, 9.42];
  const crashVols   = [...earlyVols,   1200, 1500, 1600, 1700, 1800, 1900, 2000, 2100, 2200, 2300, 2400];
  stock.price = 9.42;
  stock.low = 9.40;
  const ptsT2 = makeMinutePts(crashPrices, crashVols);
  const resT2 = computeRtTradeOverlays(stock, ptsT2, 10.0, [], { sessionDate: '2026-12-01', isLive: true });

  const matchedInT2 = resT2.points.find((p) => p.t === confirmedT1[0].t);
  assert.ok(matchedInT2, '后续暴跌后，先前已锁定的买点绝不能消失');
  assert.equal(matchedInT2.type, confirmedT1[0].type, '历史买点绝不能反手变成卖点');
  assert.equal(matchedInT2.px, confirmedT1[0].px, '历史买点价格不可篡改');
  assert.equal(matchedInT2.confirmed, true);

  // 随后午后暴力拉升至 10.60（同样不能抹除或改动早盘已锁定点）
  const rallyPrices = [...crashPrices, 9.60, 9.80, 10.00, 10.15, 10.30, 10.45, 10.55, 10.60, 10.58];
  const rallyVols   = [...crashVols,   1500, 1600, 1700, 1800, 1900, 2000, 1800, 1600, 1400];
  stock.price = 10.58;
  stock.high = 10.60;
  const ptsT3 = makeMinutePts(rallyPrices, rallyVols);
  const resT3 = computeRtTradeOverlays(stock, ptsT3, 10.0, [], { sessionDate: '2026-12-01', isLive: true });
  const matchedInT3 = resT3.points.find((p) => p.t === confirmedT1[0].t);
  assert.ok(matchedInT3 && matchedInT3.type === 'BUY' && matchedInT3.px === confirmedT1[0].px);
});

test('最新未收盘分钟仅标为试探态，本分钟走坏时不会误伤已锁定历史点；跌穿止损线禁止出买点', () => {
  clearRtSignalLedger();
  const ks = makeDailyKs(40, 10);
  const stock = {
    code: '600889',
    prevClose: 10.0,
    open: 10.0,
    high: 10.0,
    low: 9.83,
    price: 9.87,
    avg: 9.93,
    stopPrice: 9.85, // 硬止损设为 9.85
    _ks: ks,
  };

  // 第 10 根为当前正在跳动的最新未收盘分钟
  const livePrices = [10.00, 9.98, 9.96, 9.94, 9.92, 9.90, 9.88, 9.86, 9.84, 9.83, 9.87];
  const liveVols   = [ 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1800, 2200]; // 放量非缩量
  const resLive = computeRtTradeOverlays(stock, makeMinutePts(livePrices, liveVols), 10.0, [], { sessionDate: '2026-12-01', isLive: true });
  assert.equal(resLive.points.length, 1);
  assert.equal(resLive.points[0].confirmed, false, '最新未收盘分钟只能是未确认试探点');
  assert.equal(resLive.points[0].locked, false);

  // 同一分钟 8 秒后砸穿硬止损 9.85 到 9.72，未确认试探点撤销且跌破止损线不出买点
  const brokePrices = [10.00, 9.98, 9.96, 9.94, 9.92, 9.90, 9.88, 9.86, 9.80, 9.70, 9.74];
  const resBroke = computeRtTradeOverlays(stock, makeMinutePts(brokePrices, liveVols), 10.0, [], { sessionDate: '2026-12-01', isLive: true });
  const buyBelowStop = resBroke.points.filter((p) => p.type === 'BUY');
  assert.equal(buyBelowStop.length, 0, '跌破硬止损线下方绝不发出常规买点');
});

test('calc(s) 网格滞回彻底消除「到价即逃逸」悖论，触价并小幅下穿仍锁定原买/卖格', () => {
  resetCalcGridHysteresis();
  const baseStock = {
    code: '600501',
    prevClose: 10.0,
    open: 10.0,
    high: 10.2,
    low: 9.8,
    price: 10.0,
    avg: 10.0,
    vr: 1.0,
  };
  const r0 = calc({ ...baseStock, price: 10.0 });
  const initInA = r0.inA;
  const initOutA = r0.outA;
  assert.ok(initInA < 10.0 && initOutA > 10.0, '平开初始应上下各留一格');

  // 价格精准触及并轻微下穿 initInA（0.2 格以内），原买点 initInA 和原卖点 initOutA 必须纹丝不动
  const rTouch = calc({ ...baseStock, price: initInA });
  const rDip = calc({ ...baseStock, price: +(initInA - 0.03).toFixed(2) });
  assert.equal(rTouch.inA, initInA, '刚触及买点时 inA 不得逃逸');
  assert.equal(rTouch.outA, initOutA, '刚触及买点时 outA 不得反手下压');
  assert.equal(rDip.inA, initInA, '轻微毛刺下穿买点 0.2 格内 inA 必须保持锁定');
  assert.equal(rDip.outA, initOutA, '轻微毛刺下穿买点时原买点不得变卖点');

  // 反向上冲触及并轻微越过 initOutA（0.2 格以内），outA 同样保持锁定
  const rSellTouch = calc({ ...baseStock, price: initOutA });
  const rSellPoke = calc({ ...baseStock, price: +(initOutA + 0.03).toFixed(2) });
  assert.equal(rSellTouch.outA, initOutA, '刚触及卖点时 outA 不得向上逃逸');
  assert.equal(rSellPoke.outA, initOutA, '轻微越过卖点 0.2 格内 outA 必须保持锁定');

  // 有效向下击穿超过 0.35 格后才切到下一格通道
  const rBreakDown = calc({ ...baseStock, price: +(initInA - 0.08).toFixed(2) });
  assert.ok(rBreakDown.inA < initInA, '有效破位超过 0.35 格后应顺畅切换至下一支撑格');
});

test('computeTA(s) 正确落盘 s._ta 缓存并在参数不变时命中复用', () => {
  const s = { code: '600502', price: 10.1, prevClose: 10.0, vol: 50000, _ks: makeDailyKs(40, 10) };
  const ta1 = computeTA(s);
  assert.ok(ta1 && s._ta === ta1, 'computeTA 应将结果写入 s._ta');
  const ta2 = computeTA(s);
  assert.strictEqual(ta2, ta1, '价格与K线未变时应直接命中 s._ta 缓存');
  s.price = 10.35;
  const ta3 = computeTA(s);
  assert.notStrictEqual(ta3, ta1, '实时价变动后应自动失效重建');
});

test('五档盘口单调时间戳防护：慢源旧快照绝不覆盖 _book5 且绝不误清 _flowRing', () => {
  resetOrderFlowRing();
  const s = { code: '600777', price: 20.0, prevClose: 20.0, avg: 20.0 };
  const t0 = Date.UTC(2026, 11, 1, 2, 5, 0); // 10:05:00 CST

  // 第 1 拍 qt 快照（10:05:00）
  const qt1 = parseOrderBook5(
    makeQtArray({ code: '600777', price: 20.0, prevClose: 20.0, outer: 10000, inner: 9000, updatedAt: '20261201100500' }),
    { recordFlow: false, source: 'qt' }
  );
  recordOrderFlowSample('600777', qt1, t0);
  applyFresherBook5(s, qt1);

  // 第 2 拍 qt 快照（10:05:30，外盘增量 +200 手）
  const qt2 = parseOrderBook5(
    makeQtArray({ code: '600777', price: 20.05, prevClose: 20.0, outer: 10200, inner: 9020, updatedAt: '20261201100530' }),
    { recordFlow: false, source: 'qt' }
  );
  recordOrderFlowSample('600777', qt2, t0 + 30_000);
  applyFresherBook5(s, qt2);
  assert.equal(s._book5.updatedAt, '20261201100530');
  assert.equal(s._prevBook5.updatedAt, '20261201100500', '更新时应保留上一拍 _prevBook5 供算 Δ手');

  // 模拟并发的 fetchMinute 返回 3 秒前的旧快照（10:05:27，outer 更小）
  const staleMin = parseOrderBook5(
    makeQtArray({ code: '600777', price: 20.02, prevClose: 20.0, outer: 10120, inner: 9010, updatedAt: '20261201100527' }),
    { recordFlow: false, source: 'min' }
  );
  const appliedStale = applyFresherBook5(s, staleMin, { allowRecordFlow: true });
  recordOrderFlowSample('600777', staleMin, t0 + 31_000);

  assert.equal(appliedStale, false, '更旧时间戳的 min 快照必须被拒绝');
  assert.equal(s._book5.updatedAt, '20261201100530', '_book5 必须保持更新鲜的 qt 快照');

  // 验证 _flowRing 没有被旧快照误清空，computeLeadingMomentum 仍能正确算出增量外盘
  const lm = computeLeadingMomentum(s, t0 + 31_000);
  assert.equal(lm.isIncremental, true, '乱序旧包到达后增量环形队列仍应完好有效');
  assert.equal(lm.dOuter, 200);
  assert.equal(lm.dInner, 20);
});

test('五档集合竞价未匹配量、涨跌停边界、金额口径大单墙与盯盘时段窗口验证', () => {
  // 1) 09:22 早盘集合竞价：买一=卖一=10.50，买二 price=0 vol=800 为未匹配买单
  const aucBook = parseOrderBook5(
    makeQtArray({
      code: '000001',
      price: 0,
      prevClose: 10.0,
      outer: 0,
      inner: 0,
      bids: [[10.50, 1200], [0, 800], [0, 0], [0, 0], [0, 0]],
      asks: [[10.50, 1200], [0, 0], [0, 0], [0, 0], [0, 0]],
      updatedAt: '20261201092215',
    }),
    { recordFlow: false }
  );
  assert.equal(aucBook.isAuction, true);
  assert.equal(aucBook.auctionMatchPrice, 10.50);
  assert.equal(aucBook.auctionMatchVol, 1200);
  assert.equal(aucBook.unmatchedBuy, 800);
  assert.equal(aucBook.unmatchedSell, 0);
  assert.equal(aucBook.weiBi, 100);
  assert.equal(aucBook.bidRatio, 100);

  // 2) 20cm 股票涨 +10% 瞬时卖盘空档但未到 ceiling(12.00) 不得误判涨停封板
  const notLimit20 = parseOrderBook5(
    makeQtArray({
      code: '300001',
      price: 11.0,
      prevClose: 10.0,
      ceiling: 12.0,
      floor: 8.0,
      bids: [[11.0, 500], [10.99, 200], [10.98, 100], [10.97, 100], [10.96, 100]],
      asks: [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0]],
    }),
    { recordFlow: false }
  );
  assert.equal(notLimit20.sealType, null, '有明确涨停价 12.00 时，11.00 不应误判涨停封板');
  assert.equal(notLimit20.bidRatio, 100, '无卖盘时 bidRatio 应为 100% 而非 96%');

  // 3) 真正封死涨停时正确识别 sealType='UP' 且 scaleMaxVol 防止其他档位被压扁
  const realLimit20 = parseOrderBook5(
    makeQtArray({
      code: '300001',
      price: 12.0,
      prevClose: 10.0,
      ceiling: 12.0,
      floor: 8.0,
      bids: [[12.0, 80000], [11.99, 300], [11.98, 250], [11.97, 200], [11.96, 150]],
      asks: [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0]],
    }),
    { recordFlow: false }
  );
  assert.equal(realLimit20.sealType, 'UP');
  assert.ok(realLimit20.scaleMaxVol < 1000, '巨额封单时 scaleMaxVol 应回落至次大档尺度，保证买二~买五可读');

  // 4) 大单墙金额口径：¥3 低价股 500 手(15万)不应标墙，¥200 高价股 60 手(120万)应标墙
  const lowPxBook = parseOrderBook5(
    makeQtArray({ code: '600010', price: 3.0, prevClose: 3.0, ceiling: 3.3, floor: 2.7 }),
    { recordFlow: false }
  );
  const highPxBook = parseOrderBook5(
    makeQtArray({
      code: '688001',
      price: 200.0,
      prevClose: 200.0,
      ceiling: 240.0,
      floor: 160.0,
      bids: [[199.9, 10], [199.8, 12], [199.7, 10], [199.6, 8], [199.5, 10]],
      asks: [[200.1, 60], [200.2, 10], [200.3, 10], [200.4, 10], [200.5, 10]],
    }),
    { recordFlow: false }
  );
  assert.ok(lowPxBook.wallThreshold > 2000, '3 元低价股大单墙门槛应按金额提高至 2000+ 手');
  assert.ok(highPxBook.wallThreshold <= 60, '200 元高价股 60 手(120万元)应达到大单墙门槛');

  // 5) 交易日历窗口：09:20 属于竞价实时盯盘，不属于连续竞价
  const d0920 = new Date('2026-12-01T09:20:00+08:00');
  const d0910 = new Date('2026-12-01T09:10:00+08:00');
  const d1000 = new Date('2026-12-01T10:00:00+08:00');
  assert.equal(isAShareAuctionNow(d0920), true);
  assert.equal(isAShareLiveWatchNow(d0920), true);
  assert.equal(isAShareTradingNow(d0920), false);
  assert.equal(isAShareLiveWatchNow(d0910), false);
  assert.equal(isAShareTradingNow(d1000), true);
});

test('均线破位反压单边阴跌（复现京蓝科技-8%场景）：禁发反抽假买点、准确出反抽/破位卖点且calc锁正T', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  // 构造高波动震荡日K（日均振幅 ~8%，adaptiveGrid 钳位到 2.6%，但日线非空头排列）
  const ks = [];
  for (let i = 0; i < 40; i++) {
    const d = new Date(Date.UTC(2026, 9, 1 + i));
    const ds = d.toISOString().slice(0, 10);
    const c = +(4.70 + Math.sin(i / 3) * 0.12).toFixed(2);
    ks.push({
      date: ds,
      open: +(c * 0.99).toFixed(2),
      close: c,
      high: +(c * 1.045).toFixed(2),
      low: +(c * 0.962).toFixed(2),
      vol: 300000 + i * 1000,
    });
  }

  // 复现 000711 低开 4.67 (-0.85%) 后全天均线破位反压阴跌，中途多次反抽均线下方波峰(4.51/4.50/4.47)，午后砸穿 4.41 跌至 4.33 (-8.07%)
  const prices = [
    // 09:30~09:39 快速破位下杀（0~9）
    4.67, 4.64, 4.61, 4.58, 4.55, 4.53, 4.54, 4.52, 4.50, 4.48,
    // 09:40~09:59 弱势下探至 4.45 后反抽 4.51 停顿微抬 4.51->4.51->4.52 再遇阻回落（10~29）
    4.47, 4.46, 4.45, 4.45, 4.46, 4.47, 4.48, 4.49, 4.50, 4.51,
    4.51, 4.52, 4.50, 4.48, 4.47, 4.46, 4.45, 4.44, 4.45, 4.46,
    // 10:00~10:29 第二轮反抽均线受阻回落（30~59）
    4.47, 4.48, 4.49, 4.50, 4.50, 4.51, 4.49, 4.47, 4.46, 4.45,
    4.44, 4.45, 4.46, 4.47, 4.48, 4.49, 4.50, 4.50, 4.48, 4.46,
    4.45, 4.44, 4.43, 4.44, 4.45, 4.46, 4.47, 4.48, 4.47, 4.45,
    // 10:30~10:59 午后弱反抽 4.47 后砸穿静态止损 4.41 一路阴跌至 4.33（60~89）
    4.44, 4.43, 4.42, 4.43, 4.44, 4.45, 4.46, 4.47, 4.47, 4.45,
    4.43, 4.42, 4.41, 4.40, 4.38, 4.37, 4.36, 4.37, 4.35, 4.34,
    4.35, 4.34, 4.33, 4.34, 4.33, 4.32, 4.33, 4.33, 4.34, 4.33,
  ];
  // 模拟下跌放量、反抽缩量（OBV 单边下沉）
  const vols = prices.map((px, i) => {
    if (i === 0) return 3000;
    return px < prices[i - 1] ? 2400 : 900;
  });
  const allPts = makeMinutePts(prices, vols);

  const stock = {
    code: '000711',
    name: '京蓝科技',
    prevClose: 4.71,
    open: 4.67,
    high: 4.67,
    low: 4.32,
    price: 4.33,
    avg: allPts[allPts.length - 1].avg,
    vr: 0.77, // 缩量阴跌！此前 below && !heavy 会误判为「正T」
    ma5: 4.72,
    ma10: 4.69,
    ma20: 4.70,
    ceiling: 5.18,
    floor: 4.24,
    _ks: ks,
    _rtPts: allPts,
  };

  // 逐分钟实时推进：验证已锁定历史点永不消失、绝不从卖点翻成买点
  const lockedSnapshot = new Map();
  let lastRes = null;
  for (let end = 10; end <= allPts.length; end++) {
    const slice = allPts.slice(0, end);
    const cur = slice[slice.length - 1];
    stock.price = cur.price;
    stock.avg = cur.avg;
    stock.low = Math.min(...slice.map((x) => x.price));
    stock._rtPts = slice;
    const res = computeRtTradeOverlays(stock, slice, 4.71, [], {
      sessionDate: '2026-12-03',
      isLive: end < allPts.length,
    });
    lastRes = res;
    for (const pt of res.points.filter((x) => x.confirmed)) {
      if (lockedSnapshot.has(pt.t)) {
        const prevPt = lockedSnapshot.get(pt.t);
        assert.equal(pt.type, prevPt.type, `时间点 ${pt.t} 信号方向绝不可翻转(${prevPt.type}->${pt.type})`);
        assert.equal(pt.px, prevPt.px, `时间点 ${pt.t} 价格不可篡改`);
      } else {
        lockedSnapshot.set(pt.t, { ...pt });
      }
    }
    for (const [tKey] of lockedSnapshot) {
      assert.ok(res.points.some((x) => x.t === tKey && x.confirmed), `已锁定点 ${tKey} 绝不可在后续刷新中消失`);
    }
  }

  const confirmedBuys = lastRes.points.filter((p) => p.confirmed && p.type === 'BUY');
  const confirmedSells = lastRes.points.filter((p) => p.confirmed && p.type === 'SELL');
  assert.equal(confirmedBuys.length, 0, `均线破位反压单边阴跌全天不应产出假买点，实际产出 ${confirmedBuys.length} 个`);
  assert.ok(confirmedSells.length >= 2, `均线反压多次反抽受阻+破位应产出卖点提示，实际 ${confirmedSells.length} 个`);
  assert.ok(
    confirmedSells.some((p) => p.kind === 'vwap_reject_sell' || String(p.reason).includes('反抽均线受阻')),
    '应识别反抽均线受阻回落的倒T/减仓卖点'
  );
  assert.ok(
    confirmedSells.some((p) => p.kind === 'stop_sell' || String(p.reason).includes('破位离场')),
    '跌破静态止损位后应发出一次性破位离场卖点'
  );
  assert.equal(lastRes.zones.buyLocked, true, '分时推荐区带在均线反压态下必须锁定买区');

  // 同步核查主决策 calc(stock)：绝不可在 -8.07% + 均线反压下误报「正T」
  const plan = calc(stock);
  assert.notEqual(plan.mode, 'BUY', '均线破位反压且深跌 -8% 严禁给出「正T」BUY 模式');
  assert.equal(plan.mode, 'REV', '均线破位反压应切换为「倒T/减仓」REV 模式');
  assert.equal(plan.intradayDistLock, true);
  assert.equal(plan.buyGate.stage, 'DIST_LOCKED');
  assert.equal(plan.buyGate.confirmed, false);
});

test('健康震荡做T日：早盘缩量回踩真低谷出买点，随后站上均线冲高卖区回落出卖点', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  const ks = makeDailyKs(40, 10);
  // 09:30 开盘 10.00，温和缩量回踩至 9.83 后企稳拉起站上均线，冲高至 10.22 滞涨回落
  const prices = [
    10.00, 9.98, 9.96, 9.94, 9.92, 9.90, 9.88, 9.86, 9.84, 9.83, 9.87, 9.90,
    9.93, 9.96, 10.00, 10.04, 10.08, 10.12, 10.16, 10.19, 10.22, 10.18, 10.15,
  ];
  const vols = [
    1200, 1100, 1000, 1000, 950, 900, 850, 800, 700, 450, 600, 900,
    1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 2600, 1400, 1200,
  ];
  const pts = makeMinutePts(prices, vols);
  const stock = {
    code: '600890',
    name: '震荡做T样本',
    prevClose: 10.0,
    open: 10.0,
    high: 10.22,
    low: 9.83,
    price: 10.15,
    avg: pts[pts.length - 1].avg,
    vr: 1.1,
    _ks: ks,
    _rtPts: pts,
  };

  const res = computeRtTradeOverlays(stock, pts, 10.0, [], { sessionDate: '2026-12-03', isLive: false });
  const buys = res.points.filter((p) => p.confirmed && p.type === 'BUY');
  const sells = res.points.filter((p) => p.confirmed && p.type === 'SELL');
  assert.equal(buys.length, 1, '健康早盘回踩应精准给出 1 个低吸买点');
  assert.equal(buys[0].px, 9.87);
  assert.equal(sells.length, 1, '站上均线冲高至静态卖区滞涨回落应精准给出 1 个高抛卖点');
  assert.equal(sells[0].px, 10.18);
  assert.equal(res.zones.buyLocked, false, '健康震荡日不应误锁买区');
});

test('对抗边界1：均线反压期弱反抽贴近均线(bias=-0.25%)绝不解除锁买，calc绝不翻回正T', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  const ks = makeDailyKs(40, 10);
  // 前 18 分钟持续运行在均线下方(跌至9.73, bias<-1.2%)，最后2分钟弱反抽贴近均线但未站上(bias≈-0.25%)
  const prices = [
    10.00, 9.95, 9.91, 9.88, 9.85, 9.82, 9.80, 9.78, 9.76, 9.74,
    9.73, 9.74, 9.75, 9.76, 9.77, 9.78, 9.79, 9.80, 9.81, 9.81,
  ];
  const vols = prices.map((px, i) => (i === 0 ? 2000 : px < prices[i - 1] ? 2200 : 800));
  const pts = makeMinutePts(prices, vols);
  const last = pts[pts.length - 1];
  const lastBias = ((last.price - last.avg) / last.avg) * 100;
  assert.ok(lastBias < 0 && lastBias > -0.5, `测试样本末根偏离应落在 (-0.5%, 0%)，实际 ${lastBias.toFixed(2)}%`);

  const stock = {
    code: '600891',
    prevClose: 10.0,
    open: 10.0,
    high: 10.0,
    low: 9.75,
    price: last.price,
    avg: last.avg,
    vr: 0.75,
    _ks: ks,
    _rtPts: pts,
  };

  const radar = analyzeIntradayDistribution(pts, 10.0, stock);
  assert.equal(radar.status, 'resistance', '弱反抽贴近均线但未站上均线时，雷达必须维持「均线破位反压」不松口');
  const plan = calc(stock);
  assert.equal(plan.intradayDistLock, true, '弱反抽未站上均线时 calc 必须维持锁买');
  assert.notEqual(plan.mode, 'BUY', '严禁在反抽均线最高点翻回正T');
  const ov = computeRtTradeOverlays(stock, pts, 10.0, [], { sessionDate: '2026-12-03', isLive: false });
  assert.equal(ov.zones.buyLocked, true);
  assert.equal(ov.points.filter((p) => p.type === 'BUY').length, 0, '弱反抽贴线过程不得发出假买点');
});

test('对抗边界2：高开+4.5%砸破均线(仍在红盘+2%)与早盘15分钟内缓跌均禁发半山腰买点', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  const ks = makeDailyKs(40, 10);
  // A) 高开 +4.5% (10.45) 后迅速砸破均线到 10.22，微弹 10.25（仍红盘 +2.5%）
  const highOpenPrices = [10.45, 10.42, 10.38, 10.35, 10.31, 10.28, 10.25, 10.22, 10.25, 10.24];
  const highOpenVols   = [ 3000,  2200,  2000,  1800,  1800,  1600,  1500,  1400,   900,  1200];
  const highPts = makeMinutePts(highOpenPrices, highOpenVols);
  const sHigh = {
    code: '600892',
    prevClose: 10.0,
    open: 10.45,
    high: 10.45,
    low: 10.22,
    price: 10.24,
    avg: highPts[highPts.length - 1].avg,
    vr: 1.1,
    _ks: ks,
    _rtPts: highPts,
  };
  const ovHigh = computeRtTradeOverlays(sHigh, highPts, 10.0, [], { sessionDate: '2026-12-03', isLive: false });
  assert.equal(ovHigh.points.filter((p) => p.type === 'BUY').length, 0, '高开砸盘在红盘半山腰且位于均线下方时严禁发买点');
  const planHigh = calc(sHigh);
  assert.equal(planHigh.intradayDistLock, true, '高开砸破均线回落时主决策也应锁买');
  assert.notEqual(planHigh.mode, 'BUY');

  // B) 早盘前 12 分钟缓慢破均线阴跌且 OBV 持续为负，微弹 1 分钱（bias < -0.65%）
  const slowBleedPrices = [10.00, 9.98, 9.96, 9.94, 9.92, 9.90, 9.88, 9.86, 9.84, 9.82, 9.81, 9.82, 9.81];
  const slowBleedVols   = [ 2000, 1800, 1800, 1700, 1700, 1600, 1600, 1600, 1600, 1600, 1600,  700, 1500];
  const slowPts = makeMinutePts(slowBleedPrices, slowBleedVols);
  const sSlow = {
    code: '600893',
    prevClose: 10.0,
    open: 10.0,
    high: 10.0,
    low: 9.81,
    price: 9.81,
    avg: slowPts[slowPts.length - 1].avg,
    vr: 0.85,
    _ks: ks,
    _rtPts: slowPts,
  };
  const ovSlow = computeRtTradeOverlays(sSlow, slowPts, 10.0, [], { sessionDate: '2026-12-03', isLive: false });
  assert.equal(ovSlow.points.filter((p) => p.type === 'BUY').length, 0, '早盘持续破均线缓跌且OBV为负时，无力微弹不应触发假买点');
});

test('对抗边界3：日K历史不足21根时严格Fail-Closed不发假信号，日K到达后切回真实ATR锚点', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  // 先在 _ks 未到达时调用：按 Fail-Closed 纪律，历史日K不足 21 根时绝不发默认步长假买卖点
  const prices = [10.00, 9.98, 9.96, 9.94, 9.92, 9.90, 9.89, 9.88, 9.87, 9.86, 9.89, 9.90];
  const vols   = [ 1200, 1100, 1000, 1000,  950,  900,  850,  800,  700,  450,  600,  750];
  const pts = makeMinutePts(prices, vols);
  const stockNoKs = {
    code: '600894',
    prevClose: 10.0,
    open: 10.0,
    high: 10.0,
    low: 9.86,
    price: 9.90,
    avg: pts[pts.length - 1].avg,
    vr: 1.0,
    _ks: [],
  };
  const resBefore = computeRtTradeOverlays(stockNoKs, pts, 10.0, [], { sessionDate: '2026-12-03', isLive: false });
  assert.equal(resBefore.anchorReady, false, '历史日K不足21根时 anchorReady 必须为 false');
  assert.equal(resBefore.staticAnchors.buyHi, 0, '未就绪时不得伪造默认 1.33% 静态买区');
  assert.equal(resBefore.points.length, 0, '未就绪时必须 Fail-Closed 输出 0 个买卖信号');
  assert.equal(resBefore.zones?.anchorReady, false);

  // 即使只有 20 根已完成历史日K + 1 根今日 _live K线，仍不足 21 根历史样本，必须继续 Fail-Closed
  const ks20PlusLive = makeDailyKs(20, 10);
  ks20PlusLive.push({ date: '2026-12-03', open: 10.0, close: 9.90, high: 10.0, low: 9.86, vol: 50000, _live: true });
  const readiness20 = evaluateDailyAnchorReadiness({ ...stockNoKs, _ks: ks20PlusLive }, '2026-12-03');
  assert.equal(readiness20.ready, false, '20根历史+1根今日实时K线必须排除今日后判定未就绪');
  assert.equal(readiness20.histCount, 20);

  // 随后高波动日K（日均振幅 ~8%，真实 ATR 步长 2.60%，staticBuyHi = 9.74）加载完成
  const highVolKs = [];
  for (let i = 0; i < 40; i++) {
    const d = new Date(Date.UTC(2026, 9, 1 + i));
    const c = +(10.0 + Math.sin(i / 3) * 0.25).toFixed(2);
    highVolKs.push({
      date: d.toISOString().slice(0, 10),
      open: +(c * 0.99).toFixed(2),
      close: c,
      high: +(c * 1.045).toFixed(2),
      low: +(c * 0.962).toFixed(2),
      vol: 200000,
    });
  }
  const stockWithKs = { ...stockNoKs, _ks: highVolKs };
  const resAfter = computeRtTradeOverlays(stockWithKs, pts, 10.0, [], { sessionDate: '2026-12-03', isLive: false });
  assert.equal(resAfter.anchorReady, true, '日K达到40根后 anchorReady 应为 true');
  assert.equal(resAfter.staticAnchors.buyHi, 9.74, '日K加载完成后应切换至真实 ATR 静态买区 9.74');
  assert.equal(resAfter.points.filter((p) => p.type === 'BUY').length, 0, '日K到达后不应存在未就绪阶段的脏买点');
});

test('P0-1 同账本缺行防翻面：已确认 BUY 在数据源临时缺失/恢复分钟时永不消失、永不反转为 SELL', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  const ks = makeDailyKs(40, 10);
  // 构造 09:30..09:41（12 根）序列：温和回踩买区 9.83 后缩量企稳反弹并在 09:40 确认买点 @ 9.87
  const prices = [10.00, 9.98, 9.96, 9.94, 9.92, 9.90, 9.88, 9.86, 9.84, 9.83, 9.87, 9.89];
  const vols   = [ 1200, 1100, 1000, 1000,  950,  900,  850,  800,  700,  450,  600,  750];
  const fullPts = makeMinutePts(prices, vols);
  const stock = {
    code: '600895',
    prevClose: 10.0,
    open: 10.0,
    high: 10.0,
    low: 9.83,
    price: 9.89,
    avg: fullPts[fullPts.length - 1].avg,
    vr: 1.0,
    _ks: ks,
  };

  // 第 1 次：完整数据确认出买点
  const ov1 = computeRtTradeOverlays(stock, fullPts, 10.0, [], { sessionDate: '2026-12-05', isLive: true });
  const buys1 = ov1.points.filter((p) => p.type === 'BUY' && p.confirmed);
  assert.ok(buys1.length >= 1, '完整序列应至少确认 1 个 BUY 买点');
  const lockedBuy = buys1[0];

  // 第 2 次：模拟行情源突发缺行（删除 09:32, 09:33 及锁定时点前一根与锁定时点本身）
  const dropSet = new Set(['0932', '0933', lockedBuy.t]);
  const prevIdx = fullPts.findIndex((p) => p.t === lockedBuy.t) - 1;
  if (prevIdx > 0) dropSet.add(fullPts[prevIdx].t);
  const gappedPts = fullPts.filter((p) => !dropSet.has(p.t));
  const ov2 = computeRtTradeOverlays(stock, gappedPts, 10.0, [], { sessionDate: '2026-12-05', isLive: true });
  const sameAt2 = ov2.points.find((p) => p.t === lockedBuy.t);
  assert.ok(sameAt2, `即使数据源临时丢失 ${lockedBuy.t}，不可变账本也必须保留已确认事件`);
  assert.equal(sameAt2.type, 'BUY', '缺行期间已确认 BUY 绝不允许反转为 SELL');

  // 第 3 次：数据源只恢复了 lockedBuy.t 但前一根仍缺失，且当前价剧烈跳高（过去会触发同分钟 SELL 覆写）
  const partialPts = fullPts
    .filter((p) => !dropSet.has(p.t) || p.t === lockedBuy.t)
    .map((p) => (p.t === lockedBuy.t ? { ...p, price: 10.35, avg: 9.95 } : p));
  const ov3 = computeRtTradeOverlays(stock, partialPts, 10.0, [], { sessionDate: '2026-12-05', isLive: true });
  const sameAt3 = ov3.points.find((p) => p.t === lockedBuy.t);
  assert.ok(sameAt3, '部分恢复时已确认事件必须继续存在');
  assert.equal(sameAt3.type, 'BUY', '同分钟即使局部重算算出反向信号，永久只追加账本也必须锁死为 BUY');
  assert.equal(sameAt3.px, lockedBuy.px, '已确认事件的成交锚价不得被后续包改写');

  // 第 4 次：完整数据恢复后，账本中该分钟仍唯一且保持 BUY
  const ov4 = computeRtTradeOverlays(stock, fullPts, 10.0, [], { sessionDate: '2026-12-05', isLive: true });
  const matches4 = ov4.points.filter((p) => p.t === lockedBuy.t);
  assert.equal(matches4.length, 1);
  assert.equal(matches4[0].type, 'BUY');
  const ledger = loadRtSignalLedger('2026-12-05', '600895');
  assert.ok(ledger.events.some((e) => e.t === lockedBuy.t && e.type === 'BUY'));
});

test('P0-2 分时快照单调合并：拒绝旧交易日/回退短包，并从缓存自动修补丢失分钟', () => {
  const fullPts = makeMinutePts([10.00, 10.02, 10.05, 10.08, 10.10, 10.12]);
  const snap1 = mergeMinuteSnapshot(null, { date: '20261206', pts: fullPts, prev: 10.0 });
  assert.equal(snap1.pts.length, 6);
  assert.equal(snap1._snapVersion, 1);

  // 1) 更旧交易日包必须被拒绝
  const snapOldDate = mergeMinuteSnapshot(snap1, { date: '20261205', pts: fullPts.slice(0, 2), prev: 10.0 });
  assert.equal(snapOldDate.date, '20261206');
  assert.equal(snapOldDate.pts.length, 6);

  // 2) 同日但末尾时间回退的短包必须被忽略，不丢已收分钟
  const snapStale = mergeMinuteSnapshot(snap1, { date: '20261206', pts: fullPts.slice(0, 3), prev: 10.0 });
  assert.equal(snapStale.pts.length, 6);
  assert.equal(snapStale.pts[snapStale.pts.length - 1].t, '0935');

  // 3) 新推进到 09:36 但中间丢了 09:32/09:33 且带重复 09:36：应自动补齐 09:32/09:33 并去重
  const nextPts = [
    fullPts[0],
    fullPts[1],
    fullPts[4],
    fullPts[5],
    { t: '0936', price: 10.14, vol: 900, amt: 912600, avg: 10.07 },
    { t: '0936', price: 10.15, vol: 1100, amt: 1116500, avg: 10.08 },
  ];
  const snapRepaired = mergeMinuteSnapshot(snap1, { date: '20261206', pts: nextPts, prev: 10.0 });
  assert.equal(snapRepaired.pts.length, 7, '丢失的 09:32/09:33 应从前序缓存修补保留');
  assert.deepEqual(
    snapRepaired.pts.map((p) => p.t),
    ['0930', '0931', '0932', '0933', '0934', '0935', '0936']
  );
  assert.equal(snapRepaired.pts[6].price, 10.15, '同分钟重复应保留最新更完整样本');
  assert.equal(snapRepaired.repairedFromCache, true);
  assert.equal(snapRepaired._snapVersion, 2);
});

test('P0-3 s._ta 缓存失效与 ignition 降级：冲高后回落时绝不残留过时 ignition 或强制 BUY', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  // 构造满足 ta.ignition 条件的日K序列（前期缩量横盘，今日放量长阳站上 MA5/MA10/MA20）
  const ks = [];
  for (let i = 0; i < 30; i++) {
    const d = new Date(Date.UTC(2026, 9, 1 + i));
    const c = +(10.0 - (i % 3) * 0.04).toFixed(2);
    ks.push({
      date: d.toISOString().slice(0, 10),
      open: +(c + 0.05).toFixed(2),
      close: c,
      high: +(c + 0.12).toFixed(2),
      low: +(c - 0.10).toFixed(2),
      vol: 80000,
    });
  }
  // 压低前一日收盘与量能，再追加当日放量冲高 _live 日K
  ks[ks.length - 1] = { ...ks[ks.length - 1], open: 10.02, close: 9.96, high: 10.05, low: 9.92, vol: 60000 };
  const liveBarUp = { date: '2026-12-10', open: 10.00, close: 10.62, high: 10.66, low: 9.98, vol: 260000, _live: true };
  ks.push(liveBarUp);

  const surgePrices = [10.00, 10.18, 10.40, 10.62, 10.66, 10.52, 10.46];
  const surgePts = makeMinutePts(surgePrices, [2200, 2600, 3000, 3500, 3200, 2800, 2600]);
  const stock = {
    code: '601361',
    name: '爆发降级测试',
    prevClose: 10.0,
    open: 10.0,
    high: 10.66,
    low: 9.98,
    price: 10.46,
    avg: surgePts[surgePts.length - 1].avg,
    vr: 2.2,
    shares: 1000,
    cost: 10.1,
    _ks: ks,
    _rtPts: surgePts,
    _k: { rt: { type: 'line', min: { date: '20261210', pts: surgePts, prev: 10.0 } } },
  };

  // 先显式计算并写入 _ta，模拟页面首次处于冲高态
  const taUp = computeTA(stock);
  assert.equal(Boolean(taUp?.ignition), true, '前置条件：放量长阳应触发日线 ignition 背景');
  const cUp = calc(stock);
  assert.notEqual(cUp.mode, 'BUY', 'ignition 仅作为趋势背景，高位冲高回落时绝不得把 mode 强行改写为 BUY');

  // 随后当日股价大幅回落到 10.05（跌破均线，live 日K 收盘同步变低），且故意不手动清空 stock._ta
  ks[ks.length - 1] = { date: '2026-12-10', open: 10.00, close: 10.05, high: 10.66, low: 9.98, vol: 260000, _live: true };
  const dropPrices = [...surgePrices, 10.30, 10.18, 10.10, 10.05];
  const dropPts = makeMinutePts(dropPrices, [2200, 2600, 3000, 3500, 3200, 2800, 2600, 2400, 2200, 2000, 1900]);
  stock.price = 10.05;
  stock.avg = dropPts[dropPts.length - 1].avg;
  stock._rtPts = dropPts;
  stock._k = { rt: { type: 'line', min: { date: '20261210', pts: dropPts, prev: 10.0 } } };

  const cDown = calc(stock);
  assert.equal(cDown.ignitionActive, false, 'calc(s) 必须走 computeTA(s) 校验 taKey，禁止沿用过期 s._ta.ignition');
  assert.notEqual(cDown.mode, 'BUY', '冲高回落跌破均线后 mode 绝不能停留在 BUY');
});

test('P0-4 午休 11:30-12:59 视为收口态且 1130/1300 不碰撞、不误标缺行', () => {
  const ptsMorning = makeMinutePts([10.0, 10.02, 10.05]);
  // 午休时段（11:30, 12:15, 12:59）即使当日是交易日，也必须返回 false（非盘中实时探测）
  assert.equal(isRtSessionLive('2026-12-10', ptsMorning, { dateStr: '2026-12-10', mins: 690 }, true), false, '11:30 午盘收盘不应视为未收盘探测态');
  assert.equal(isRtSessionLive('2026-12-10', ptsMorning, { dateStr: '2026-12-10', mins: 735 }, true), false, '12:15 午休时段不应视为未收盘探测态');
  assert.equal(isRtSessionLive('2026-12-10', ptsMorning, { dateStr: '2026-12-10', mins: 779 }, true), false, '12:59 午休末分不应视为未收盘探测态');
  // 正常连续竞价时段返回 true（午后时段须已有下午分钟到达）
  const ptsAfternoon = [{ t: '1130', price: 10.05 }, { t: '1300', price: 10.06 }, { t: '1315', price: 10.08 }];
  assert.equal(isRtSessionLive('2026-12-10', ptsMorning, { dateStr: '2026-12-10', mins: 615 }, true), true, '10:15 盘中应为实时态');
  assert.equal(isRtSessionLive('2026-12-10', ptsAfternoon, { dateStr: '2026-12-10', mins: 795 }, true), true, '13:15 午后盘中应为实时态');

  // 1130 与 1300 同在序列中：都应保留，且不产生缺口告警
  const crossLunch = normalizeMinutePts([
    { t: '1129', price: 10.10, vol: 500, amt: 505000, avg: 10.08 },
    { t: '1130', price: 10.12, vol: 600, amt: 607200, avg: 10.09 },
    { t: '1300', price: 10.15, vol: 700, amt: 710500, avg: 10.10 },
    { t: '1301', price: 10.16, vol: 650, amt: 660400, avg: 10.11 },
  ]);
  assert.deepEqual(crossLunch.pts.map((p) => p.t), ['1129', '1130', '1300', '1301']);
  assert.equal(crossLunch.missingCount, 0, '11:30 -> 13:00 属于正常午休衔接，不应标记为缺行');
});

test('P0-5 确定性通道与 SELL_ARMED 无路径依赖：全程盯盘 vs 中途首次打开结果完全一致', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  const ks = makeDailyKs(40, 10);
  const prices = [
    10.00, 10.08, 10.22, 10.42, 10.66, 10.46, 10.35, 10.24, 10.32, 10.45,
    10.62, 10.51, 10.40, 10.27, 10.15, 10.05,
  ];
  const vols = [
    2200, 2600, 3200, 3800, 4200, 3500, 2400, 2000, 1800, 2200,
    2900, 2500, 2300, 2200, 2100, 2000,
  ];
  const fullPts = makeMinutePts(prices, vols);

  // 路径 A：从第 1 分钟起逐分钟调用 calc(s)
  let calcContinuous = null;
  for (let i = 1; i <= fullPts.length; i++) {
    const slice = fullPts.slice(0, i);
    const last = slice[slice.length - 1];
    calcContinuous = calc({
      code: '601362',
      prevClose: 10.0,
      open: 10.0,
      high: Math.max(...slice.map((p) => p.price)),
      low: Math.min(...slice.map((p) => p.price)),
      price: last.price,
      avg: last.avg,
      vr: 1.8,
      shares: 1000,
      cost: 10.0,
      _ks: ks,
      _rtPts: slice,
      _k: { rt: { type: 'line', min: { date: '20261211', pts: slice, prev: 10.0 } } },
    });
  }

  // 路径 B：清空内存迟滞状态后，中途首次在最后 1 分钟打开页面
  resetCalcGridHysteresis();
  const lastFull = fullPts[fullPts.length - 1];
  const calcFreshOpen = calc({
    code: '601362',
    prevClose: 10.0,
    open: 10.0,
    high: Math.max(...fullPts.map((p) => p.price)),
    low: Math.min(...fullPts.map((p) => p.price)),
    price: lastFull.price,
    avg: lastFull.avg,
    vr: 1.8,
    shares: 1000,
    cost: 10.0,
    _ks: ks,
    _rtPts: fullPts,
    _k: { rt: { type: 'line', min: { date: '20261211', pts: fullPts, prev: 10.0 } } },
  });

  assert.equal(calcFreshOpen.inA, calcContinuous.inA, 'inA 必须无路径依赖');
  assert.equal(calcFreshOpen.outA, calcContinuous.outA, 'outA 必须无路径依赖');
  assert.equal(calcFreshOpen.mode, calcContinuous.mode, 'mode 必须无路径依赖');
  assert.equal(calcFreshOpen.sellGate.stage, calcContinuous.sellGate.stage, 'sellGate.stage 必须无路径依赖');
  assert.equal(calcFreshOpen.causalState.sellArmed, calcContinuous.causalState.sellArmed, 'sellArmed 必须无路径依赖');

  // 直接校验纯因果通道函数（百分数步长 1.5 表示 1.5%）：验证具体通道落位与确定性
  const ch1 = resolveCausalHysteresisChannel(fullPts, 10.0, 1.5, 10.0);
  const ch2 = resolveCausalHysteresisChannel(fullPts, 10.0, 1.5, 10.0);
  assert.deepEqual(ch1, ch2);
  assert.equal(ch1.kUp1 - ch1.kDn1, 1, '冲高至 +6.6% 再回落后通道应收敛为单格宽');
  assert.ok(ch1.kDn1 >= 0 && ch1.kUp1 <= 2, `10.05 收尾对应 1.5% 网格应在 [0, 2] 附近，实际 ${JSON.stringify(ch1)}`);
});

test('P0-6 三六零形态回放：早盘脉冲回落 + 二浪次高回落均报卖、0假买点、跌出卖区仍保持保护锁且持仓无关', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  const ks = makeDailyKs(40, 10);
  // 还原 601360 早盘冲高 -> 09:34 急回落 -> 缩量企稳 -> 09:58 次高冲顶 -> 09:59 回落 -> 跌回开盘附近
  const prices = [
    10.00, 10.18, 10.42, 10.66, 10.46, 10.35, 10.28, 10.24, 10.29, 10.36,
    10.44, 10.52, 10.59, 10.62, 10.51, 10.40, 10.27, 10.16, 10.09, 10.05,
  ];
  const vols = [
    3000, 3800, 4500, 5200, 4100, 2600, 2100, 1800, 1700, 1900,
    2200, 2500, 2700, 2800, 2600, 2400, 2300, 2200, 2000, 1900,
  ];
  const pts = makeMinutePts(prices, vols);
  const baseStock = {
    code: '601360',
    name: '三六零样本',
    prevClose: 10.0,
    open: 10.0,
    high: 10.66,
    low: 10.00,
    price: 10.05,
    avg: pts[pts.length - 1].avg,
    vr: 1.9,
    _ks: ks,
    _rtPts: pts,
    _k: { rt: { type: 'line', min: { date: '20261230', pts, prev: 10.0 } } },
  };

  // 持仓 vs 空仓（持仓无关一致信号）
  const ovHeld = computeRtTradeOverlays({ ...baseStock, shares: 2000, cost: 10.0 }, pts, 10.0, [], { sessionDate: '2026-12-30', isLive: false });
  clearRtSignalLedger();
  const ovFlat = computeRtTradeOverlays({ ...baseStock, shares: 0, cost: 0 }, pts, 10.0, [], { sessionDate: '2026-12-30', isLive: false });

  assert.deepEqual(
    ovHeld.points.map((p) => ({ t: p.t, type: p.type, kind: p.kind })),
    ovFlat.points.map((p) => ({ t: p.t, type: p.type, kind: p.kind })),
    '图上客观分时买卖点必须与当前账户持仓状态无关'
  );

  const buys = ovHeld.points.filter((p) => p.type === 'BUY');
  const sells = ovHeld.points.filter((p) => p.type === 'SELL');
  assert.equal(buys.length, 0, '三六零早盘冲高回落日必须输出 0 个假买点');
  assert.ok(sells.some((p) => p.kind === 'pulse_pullback_sell'), '早盘 09:34 急拉回落必须捕捉 pulse_pullback_sell');
  assert.ok(sells.some((p) => p.kind === 'wave2_fail_sell'), '二浪次高不破前高回落必须捕捉 wave2_fail_sell');

  // 跌回 10.05（已跌出高位卖区 outA 之下）时，SELL_ARMED 跨分钟保护不得失忆回退 IDLE
  const cAfterDrop = calc({ ...baseStock, shares: 2000, cost: 10.0 });
  assert.equal(cAfterDrop.causalState.sellArmed, true, '曾触发高点冲高后跌回，sellArmed 必须保持 true');
  assert.equal(cAfterDrop.sellGate.confirmed, true, '跌出卖区后仍应维持 CONFIRMED_SELL 回落保护');
  assert.equal(cAfterDrop.sellGate.stage, 'CONFIRMED_SELL');
  assert.equal(cAfterDrop.buyGate.confirmed, false, '卖出保护激活期间绝不能同时出现已确认买点');
  assert.equal(cAfterDrop.buyGate.stage, 'SELL_PROTECT_LOCK');
});

test('P0-7 负向对照：健康单边慢牛新高不误刷卖点，且不伪装成已确认买点', () => {
  clearRtSignalLedger();
  resetCalcGridHysteresis();

  // 构造无日线顶背离的稳健横盘转多头日K基底（避免合成正弦波恰好在最后一天制造日线 MACD 顶背离）
  const ks = [];
  for (let i = 0; i < 40; i++) {
    const d = new Date(Date.UTC(2026, 9, 1 + i));
    const c = +(9.80 + i * 0.005).toFixed(2);
    ks.push({
      date: d.toISOString().slice(0, 10),
      open: +(c - 0.02).toFixed(2),
      close: c,
      high: +(c * 1.018).toFixed(2),
      low: +(c * 0.985).toFixed(2),
      vol: 100000 + i * 1200,
    });
  }
  // 稳健单边推升，微幅停顿均 < 0.25%，且持续位于均价线上方
  const prices = [
    10.00, 10.04, 10.08, 10.12, 10.15, 10.14, 10.19, 10.24, 10.28, 10.27,
    10.32, 10.36, 10.40, 10.39, 10.45, 10.50, 10.54, 10.53, 10.58, 10.62,
  ];
  const vols = new Array(prices.length).fill(2200);
  const pts = makeMinutePts(prices, vols);
  const stock = {
    code: '601363',
    name: '慢牛负向对照',
    prevClose: 10.0,
    open: 10.0,
    high: 10.62,
    low: 10.00,
    price: 10.62,
    avg: pts[pts.length - 1].avg,
    vr: 1.6,
    shares: 1000,
    cost: 10.0,
    _ks: ks,
    _rtPts: pts,
    _k: { rt: { type: 'line', min: { date: '20261231', pts, prev: 10.0 } } },
  };

  const ov = computeRtTradeOverlays(stock, pts, 10.0, [], { sessionDate: '2026-12-31', isLive: false });
  assert.equal(ov.points.filter((p) => p.type === 'SELL').length, 0, '单边稳步新高且回撤极小时不应误刷卖点');
  const c = calc(stock);
  assert.equal(c.sellGate.stage, 'STRONG_HOLD_RUN', '单边主升不破均线且未深度回撤应维持 STRONG_HOLD_RUN 持仓观察');
  assert.equal(c.buyGate.confirmed, false, '高位主升持仓观察绝不能同时标为已确认买点');
});

test('P0-8 红买蓝卖语义、未收盘探测禁点与零 _ta 脏缓存静态契约', () => {
  const styleCss = fs.readFileSync(path.join(ROOT_DIR, 'css', 'style.css'), 'utf8');
  assert.match(styleCss, /--sig-buy:\s*#/, 'style.css 必须定义 --sig-buy 红色买点语义变量');
  assert.match(styleCss, /--sig-sell:\s*#/, 'style.css 必须定义 --sig-sell 深蓝卖点语义变量');
  assert.match(styleCss, /--sig-hold:\s*#/, 'style.css 必须定义 --sig-hold 紫色持有语义变量');
  assert.match(styleCss, /--sig-probe:\s*#/, 'style.css 必须定义 --sig-probe 中性灰探测语义变量');

  const chartCanvas = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'ChartCanvas.jsx'), 'utf8');
  assert.match(chartCanvas, /sig\.confirmed\s*===\s*true/, 'ChartCanvas 点击快捷记T 必须拦截未确认 live 探测点');
  assert.match(chartCanvas, /g\.showSignal\s*===\s*false/, 'ChartCanvas 点击命中必须服从 showSignal 开关');

  const battleCard = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'BattleCardGrid.jsx'), 'utf8');
  assert.match(battleCard, /STRONG_HOLD_RUN[\s\S]{0,120}kind\s*=\s*'hold'/, 'BattleCardGrid 必须将 STRONG_HOLD_RUN 映射为紫色 kind="hold" 而非红色 buy');
  assert.equal(battleCard.includes('🟢 偏买点'), false, 'BattleCardGrid 不得残留绿灯偏买点矛盾文案');
  assert.equal(battleCard.includes('🔴 非买点'), false, 'BattleCardGrid 不得残留红灯非买点矛盾文案');

  const taCheckFiles = [
    path.join('src', 'services', 'api.js'),
    path.join('src', 'services', 'chart.js'),
    path.join('src', 'components', 'StockCard.jsx'),
    path.join('src', 'components', 'TechAndResearchSection.jsx'),
    path.join('src', 'views', 'DiagnosisPage.jsx'),
  ];
  for (const rel of taCheckFiles) {
    const content = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
    const codeOnly = content
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.equal(/\b(?:s|stock)\._ta\s*\|\|\s*computeTA\(/.test(codeOnly), false, `${rel} 不得存在绕过 taKey 校验的 _ta || computeTA() 写法`);
  }
});
