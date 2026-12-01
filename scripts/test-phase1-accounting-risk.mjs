import test from 'node:test';
import assert from 'node:assert/strict';

import { calculateAShareFees, isValidAShareLot, todayStr } from '../src/services/utils.js';
import { logNet, auditTradeExecution } from '../src/services/ledger.js';
import { tRealOf } from '../src/services/api.js';
import { computeDailyTiltState, evaluatePreTradeDisciplineGuard } from '../src/services/risk.js';
import { prevAShareTradeDate } from '../src/services/calendar.js';

test('calculateAShareFees 严格按万2.5含5元最低佣金+单边0.05%印花税+十万分之1过户费核算，无0.22%双倍扣费', () => {
  // 小额单：买入 ¥10,000 -> 佣金5元(最低) + 过户费0.10 = 5.10
  const smallBuy = calculateAShareFees({ side: 'buy', buyAmt: 10000 });
  assert.equal(smallBuy.buyFee, 5.1);
  assert.equal(smallBuy.sellFee, 0);
  assert.equal(smallBuy.totalFee, 5.1);

  // 小额单：卖出 ¥10,200 -> 佣金5元(最低) + 印花税5.10 + 过户费0.102 = 10.20
  const smallSell = calculateAShareFees({ side: 'sell', sellAmt: 10200 });
  assert.equal(smallSell.buyFee, 0);
  assert.equal(smallSell.sellFee, 10.2);
  assert.equal(smallSell.totalFee, 10.2);

  // 小额往返做T：买10,000 + 卖10,200 -> 5.10 + 10.20 = 15.30（远优于旧版 0.22% 双扣 44.44）
  const smallRound = calculateAShareFees({ side: 'round', buyAmt: 10000, sellAmt: 10200 });
  assert.equal(smallRound.totalFee, 15.3);

  // 大额往返做T：买50,000 + 卖51,000 -> buy(12.50+0.50=13.00) + sell(12.75+25.50+0.51=38.76) = 51.76
  const largeRound = calculateAShareFees({ side: 'round', buyAmt: 50000, sellAmt: 51000 });
  assert.equal(largeRound.buyFee, 13);
  assert.equal(largeRound.sellFee, 38.76);
  assert.equal(largeRound.totalFee, 51.76);
});

test('isValidAShareLot 强制买入/做T 100股整数倍，允许清仓全部可用零股', () => {
  assert.equal(isValidAShareLot(100), true);
  assert.equal(isValidAShareLot(500), true);
  assert.equal(isValidAShareLot(150), false);
  assert.equal(isValidAShareLot(50), false);
  assert.equal(isValidAShareLot(0), false);
  assert.equal(isValidAShareLot(50, { allowOddSell: true, sellableShares: 50 }), true);
  assert.equal(isValidAShareLot(50, { allowOddSell: true, sellableShares: 150 }), false);
});

test('logNet 与 tRealOf 回退核算与统一 A 股费用完全一致，杜绝 gross - fee !== net', () => {
  const row = { code: '600519', dir: '正T', buy: 10.0, sell: 10.2, qty: 1000 };
  const expectedFee = calculateAShareFees({ side: 'round', buyAmt: 10000, sellAmt: 10200 }).totalFee;
  const expectedNet = Math.round(((10.2 - 10.0) * 1000 - expectedFee) * 100) / 100;
  assert.equal(logNet(row), expectedNet);

  const real = tRealOf('600519', [row]);
  assert.equal(real.n, 1);
  assert.equal(real.sum, expectedNet);
});

test('computeDailyTiltState 捕获跨日 T+1 连续闭环亏损并触发防上头熔断', () => {
  const today = todayStr();
  const prevDay = prevAShareTradeDate(today);
  const logs = [
    { id: 2, date: today, time: '10:15', dir: '直接卖出', buy: 10, sell: 9.6, qty: 500, net: -210 },
    { id: 1, date: prevDay, time: '14:20', dir: '清仓卖出', buy: 20, sell: 19.2, qty: 300, net: -250 },
  ];
  const st = computeDailyTiltState({
    tradeLogs: logs,
    pool: [],
    tailActives: [],
    totalAssets: 100000,
    posRules: { maxConsecLosses: 2, dailyLossLimitPct: 5.0, tiltLockEnabled: true },
  });
  assert.equal(st.todayConsecLosses, 1);
  assert.equal(st.crossDayConsecLosses, 2);
  assert.equal(st.consecLosses, 2);
  assert.equal(st.isLocked, true);
  assert.ok(st.reasons.some((r) => r.includes('跨日连续止损/亏损')));
});

test('evaluatePreTradeDisciplineGuard 与 auditTradeExecution 完整捕获总仓超限、单票超限与缺止损并写入审计标签', () => {
  const guard = evaluatePreTradeDisciplineGuard({
    stock: { code: '600519', name: '测试龙头', shares: 1000, price: 25 },
    buyAmt: 15000,
    totalAssets: 100000,
    currentMktVal: 70000,
    allowedCapPct: 80,
    posRules: { singleMaxPct: 30 },
    stopPrice: 0,
  });
  assert.equal(guard.needsConfirm, true);
  assert.ok(guard.violationTags.includes('overcap'));
  assert.ok(guard.violationTags.includes('single_overcap'));
  assert.ok(guard.violationTags.includes('no_stop_plan'));

  const audit = auditTradeExecution({
    stock: { code: '600519', name: '测试龙头', shares: 1000, price: 25 },
    code: '600519',
    dir: '买入加仓',
    buy: 25,
    sell: 0,
    qty: 600,
    net: -5.15,
    plan: '自动判定',
    extraMistakeTags: guard.violationTags,
    totalAssets: 100000,
  });
  assert.equal(audit.plan, '计划外');
  assert.ok(audit.mistakeTags.includes('overcap'));
  assert.ok(audit.mistakeTags.includes('single_overcap'));
  assert.ok(audit.mistakeTags.includes('no_stop_plan'));
  assert.ok(audit.disciplineScore < 65);
});
