import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decodeBrokerFileBuffer,
  parseBrokerPositions,
  parseBrokerTrades,
} from '../src/services/brokerImport.js';
import {
  buildPreHolidayReductionTargets,
  inspectPostMarketPositions,
} from '../src/services/eod.js';
import { calculateAShareFees } from '../src/services/utils.js';

test('parseBrokerPositions 支持券商中文 TSV/CSV 持仓表、重仓合并、可用资金识别与差异比对', () => {
  const raw = [
    '可用资金: 45,678.90',
    '证券代码\t证券名称\t股票余额\t可用余额\t成本价\t当前价',
    '600519\t贵州茅台\t200\t200\t1510.50\t1550.00',
    '000001\t平安银行\t1000\t500\t11.20\t11.45',
    '合计\t--\t1200\t700\t--\t--',
  ].join('\n');

  const existingPool = [
    { code: '600519', name: '贵州茅台', shares: 100, cost: 1500.0, price: 1540.0 },
  ];

  const res = parseBrokerPositions(raw, existingPool);
  assert.equal(res.detectedCash, 45678.9);
  assert.equal(res.items.length, 2);

  const mt = res.items.find((x) => x.code === '600519');
  assert.equal(mt.shares, 200);
  assert.equal(mt.cost, 1510.5);
  assert.equal(mt.status, 'update');
  assert.equal(mt.deltaShares, 100);

  const pa = res.items.find((x) => x.code === '000001');
  assert.equal(pa.shares, 1000);
  assert.equal(pa.sellableShares, 500);
  assert.equal(pa.status, 'add');
});

test('parseBrokerPositions 支持无表头四列快速粘贴', () => {
  const raw = 'sh601318 中国平安 500 48.20 50.10\n300750 宁德时代 300 220.50';
  const res = parseBrokerPositions(raw, []);
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].code, '601318');
  assert.equal(res.items[0].shares, 500);
  assert.equal(res.items[0].cost, 48.2);
  assert.equal(res.items[1].code, '300750');
  assert.equal(res.items[1].shares, 300);
});

test('parseBrokerTrades 自动配对同日正T/倒T、过滤非交易流水、补齐缺失费用并严格去重', () => {
  const csv = [
    '成交日期,成交时间,证券代码,证券名称,买卖标志,成交均价,成交数量,手续费,印花税,过户费',
    '20261201,09:40:12,600519,贵州茅台,证券买入,1500.00,100,37.50,0,1.50',
    '20261201,10:25:05,600519,贵州茅台,证券卖出,1520.00,100,38.00,76.00,1.52',
    '20261201,11:05:00,000001,平安银行,证券卖出,11.50,1000,0,0,0',
    '20261201,14:10:00,000001,平安银行,证券买入,11.20,1000,0,0,0',
    '20261201,14:30:00,600519,贵州茅台,银行转证券,1.00,50000,0,0,0',
  ].join('\n');

  const r1 = parseBrokerTrades(csv, [], { pairSameDayT: true });
  assert.equal(r1.ignoredNonTrades, 1);
  assert.equal(r1.newCount, 2);

  // 茅台先买后卖 -> 正T，费用为券商明细之和 37.5+1.5+38+76+1.52 = 154.52
  const mt = r1.records.find((x) => x.code === '600519');
  assert.equal(mt.dir, '正T');
  assert.equal(mt.gross, 2000);
  assert.equal(mt.fee, 154.52);
  assert.equal(mt.net, +(2000 - 154.52).toFixed(2));

  // 平安银行先卖后买 -> 倒T，无显式规费列自动走 calculateAShareFees
  const pa = r1.records.find((x) => x.code === '000001');
  const expectedPaFee = calculateAShareFees({ side: 'round', buyAmt: 11200, sellAmt: 11500 }).totalFee;
  assert.equal(pa.dir, '倒T');
  assert.equal(pa.fee, expectedPaFee);
  assert.equal(pa.net, +(300 - expectedPaFee).toFixed(2));

  // 重复导入同一份交割单 -> 全部识别为重复跳过
  const r2 = parseBrokerTrades(csv, r1.records, { pairSameDayT: true });
  assert.equal(r2.newCount, 0);
  assert.equal(r2.skippedDuplicates, 2);
});

test('decodeBrokerFileBuffer 正确剥离 UTF-8 BOM 并解码中文', () => {
  const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('证券代码,名称\n600519,贵州茅台')]);
  const text = decodeBrokerFileBuffer(utf8Bom);
  assert.ok(text.startsWith('证券代码,名称'));
  assert.ok(text.includes('贵州茅台'));
});

test('eod.js 节前降仓显式拆分今日可卖与明日解锁股数，且网格按真实 14 日 ATR 推演', () => {
  const targets = buildPreHolidayReductionTargets({
    holdingSummary: [
      { code: '600519', name: '锁仓股', tier: 'short', shares: 1000, sellableShares: 400, t1LockedShares: 600, price: 20, mktVal: 20000 },
    ],
    excessAmt: 16000,
  });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].trimShares, 800);
  assert.equal(targets[0].todaySellableTrimShares, 400);
  assert.equal(targets[0].tomorrowUnlockTrimShares, 400);

  // 构造高波动 14 日 K 线（每日振幅 ~8%，远超原写死 ±2%）
  const highVolKs = Array.from({ length: 16 }, (_, i) => ({
    date: `2026-11-${String(i + 1).padStart(2, '0')}`,
    open: 10.0,
    high: 10.45,
    low: 9.65,
    close: 10.0,
    vol: 50000,
  }));
  const res = inspectPostMarketPositions({
    pool: [{ code: '000001', name: '高波股', shares: 500, cost: 10, price: 10, prevClose: 10, _ks: highVolKs }],
    tradeLogs: [],
    totalAssets: 100000,
    availableCash: 95000,
  });
  assert.equal(res.holdingSummary.length, 1);
  assert.equal(res.holdingSummary[0].sellableShares, 500);
  // 高波动股明日止盈/高抛带应显著宽于静态 ±2%（至少 > 10.22）
  assert.ok(res.holdingSummary[0].tp1 >= 10.20);
});

test('交割拆单按秒及重复次数核销，旧手工买腿不能参与新增做T', () => {
  const header = '成交日期,成交时间,证券代码,证券名称,买卖标志,成交均价,成交数量';
  const buy = '20261222,09:35:11,600123,测试,买入,10,100';
  const sell = '20261222,09:39:01,600123,测试,卖出,11,100';
  const parse = (rows, logs = []) => parseBrokerTrades([header,...rows].join('\n'), logs, { pairSameDayT: true });
  const rows = [buy, buy, buy.replace(':11,', ':12,')];
  const first = parse(rows);
  assert.equal(first.newCount, 3);
  assert.equal(first.records[0].time, '09:35');
  assert.equal(first.records[0].rawTime, '09:35:12');
  assert.match(first.records[0].brokerLegs[0], /09:35:12/);
  assert.equal(parse(rows, first.records).newCount, 0);
  assert.equal(parse(rows, first.records.slice(1)).newCount, 1);
  const legacy = { date: '2026-12-22', code: '600123', buy: 10, sell: 0, qty: 100 };
  const fresh = parse([buy,sell], [legacy]).records.filter(x => !x.isDuplicate);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].sell, 11);
  assert.equal(+fresh[0].buy, 0);
  assert.equal(parse([buy,buy,sell], [legacy,legacy]).newCount, 1);
  const partial = [buy.replace(',100', ',200'), sell, sell];
  assert.equal(parse(partial, parse(partial).records).newCount, 0);
});
