import test from 'node:test';
import assert from 'node:assert/strict';

import { computeRtTradeOverlays, clearRtSignalLedger } from '../src/services/chart.js';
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
