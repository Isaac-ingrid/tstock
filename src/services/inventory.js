import { isAShareTradeDay } from './calendar.js';

export function inventoryStatus(stock, tradeLogs, today) {
  if (!stock) {
    return {
      logs: [],
      boughtQty: 0,
      initBoughtQty: 0,
      addBoughtQty: 0,
      soldQty: 0,
      closedTCount: 0,
      prevBaseShares: 0,
      sellableShares: 0,
      t1LockedShares: 0,
      unclosedShares: 0,
      hasUnclosed: false,
      isFirstDayLocked: false,
      isIgnoredToday: false
    };
  }

  const codeStr = String(stock.code || '').trim();
  const code6 = codeStr ? codeStr.padStart(6, '0') : '';
  const nameStr = String(stock.name || '');

  const logs = (tradeLogs || []).filter(l => {
    if (!l || l.date !== today) return false;
    // A separate tail lot must not lock the same ticker's settled pool position.
    if (l.tailActiveId && !stock.isTailActive) return false;
    const lCode6 = l.code ? String(l.code).trim().padStart(6, '0') : '';
    const st = String(l.stock || '');
    if (code6 && lCode6) return code6 === lCode6;
    return (codeStr && st.includes(codeStr)) || (nameStr && st.includes(nameStr));
  });

  let initBoughtQty = 0;   // 今日首日建仓（买入建仓，当日全部 T+1 锁定不可卖）
  let addBoughtQty = 0;    // 今日加仓或日内开T买入
  let tOpenBoughtQty = 0;  // 明确计入日内待平衡平T口径的新增买入（不含首日建仓、不含尾盘潜伏买入）
  let soldQty = 0;         // 今日已卖出的昨持底仓股数
  let pairedQty = 0;
  let closedTCount = 0;    // 今日已成对闭环的做T笔数

  logs.forEach(l => {
    const d = String(l.dir || '');
    const q = Math.max(0, parseInt(l.qty, 10) || 0);
    if (d === '买入建仓' || d === '底仓建仓') {
      initBoughtQty += q;
    } else if (d === '尾盘买入') {
      addBoughtQty += q;
    } else if (d === '买入加仓' || d === '直接买入' || d === '正T买入' || d === '正T开仓') {
      addBoughtQty += q;
      tOpenBoughtQty += q;
    } else if (d === '直接卖出' || d === '底仓减持' || d === '清仓卖出' || d === '正T卖出' || d === '正T平仓') {
      soldQty += q;
    } else if (d === '正T' || d === '倒T') {
      closedTCount += 1;
      pairedQty += q;
      addBoughtQty += q;
      soldQty += q;
    }
  });

  const curShares = Math.max(0, parseInt(stock.shares, 10) || 0);
  // Calibrated or restored positions can lack the original opening log.
  if (stock.entryDate === today) initBoughtQty = Math.max(initBoughtQty, curShares - addBoughtQty);
  const boughtQty = initBoughtQty + addBoughtQty;

  // 推算昨持底仓 = 当前持仓 - 今日买入增量 + 今日已卖出
  const prevBaseShares = Math.max(0, curShares - boughtQty + soldQty);

  // A股 T+1 制度：今日真实可用可卖股数 = max(0, 昨持底仓 - 今日已卖)
  const t1LockedShares = Math.min(curShares, boughtQty);
  const sellableShares = Math.max(0, curShares - t1LockedShares);

  // 首日买股（或全部筹码均为今日买入）：今日可卖为 0，T+1 锁仓冻结中，根本无法当日卖出或尾盘清T！
  const isFirstDayLocked = curShares > 0 && sellableShares === 0;
  const isIgnoredToday = stock.ignoreTailTDate === today;

  // 仅当昨日有可用底仓（sellableShares > 0）时，才存在 14:40 尾盘平T卖出老底仓的前提
  const manualUnclosed = Math.max(0, parseInt(stock.unclosedTQty, 10) || 0);
  const rawUnclosedFromLogs = Math.max(0, tOpenBoughtQty - (soldQty - pairedQty));
  const candidateUnclosed = isIgnoredToday ? manualUnclosed : Math.max(rawUnclosedFromLogs, manualUnclosed);

  // 强制受今日可卖余额 sellableShares 约束：卖不了的股绝不误报！
  const unclosedShares = sellableShares > 0 ? Math.min(candidateUnclosed, sellableShares) : 0;

  return {
    logs,
    boughtQty,
    initBoughtQty,
    addBoughtQty,
    soldQty,
    closedTCount,
    prevBaseShares,
    sellableShares,
    t1LockedShares,
    unclosedShares,
    hasUnclosed: unclosedShares > 0,
    isFirstDayLocked,
    isIgnoredToday
  };
}

// Legacy tail positions may only have a dated ledger entry. Unknown dates never unlock cash.
export function tailInventory(act, logs, today) {
  const match = (logs || []).filter(l => l?.dir === '尾盘买入' &&
    (l.tailActiveId ? l.tailActiveId === (act.tailActiveId || act.id) :
      String(l.code || l.stock?.match(/\d{6}/)?.[0] || '').padStart(6, '0') === String(act.code).padStart(6, '0')));
  const date = String(act.buyDate || act.entryDate || act.date ||
    match.map(l => l.date).filter(Boolean).sort().at(-1) || '').slice(0, 10);
  const qty = Math.max(0, +act.shares || 0);
  const parsed = new Date(date + 'T00:00:00Z');
  const valid = Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
  const lockReason = !valid || date > today ? 'MISSING_DATE'
    : date === today ? 'SAME_DAY_T0' : !isAShareTradeDay(today) ? 'NON_TRADE_DAY' : null;
  const unlocked = !lockReason;
  return { lockReason, entryDate: date, sellableShares: unlocked ? qty : 0,
    t1LockedShares: unlocked ? 0 : qty, isFirstDayLocked: !unlocked, unclosedShares: 0 };
}

export function protectedStop(stock, original) {
  const stop = +original || 0;
  return stock.tp1Triggered && +stock.shares > 0 ? Math.max(stop, +stock.effectiveStop || 0) : stop;
}

export const resetTP1 = Object.freeze({
  tp1FilledQty: 0, tp1FilledAt: null, tp1FillPrice: null, tp1Triggered: false, effectiveStop: null,
});

export function saleProtection(stock, plan, qty, price, at, explicit = false) {
  if (qty >= stock.shares) return { ...resetTP1 };
  if (!explicit && !(plan.tp1 > 0 && price >= plan.tp1)) return {};
  return {
    tp1Triggered: true, tp1FilledQty: (+stock.tp1FilledQty || 0) + qty,
    tp1FilledAt: at, tp1FillPrice: price,
    effectiveStop: Math.max(+stock.effectiveStop || 0, +plan.stopPrice || 0, +stock.initialCost || 0, +stock.cost || 0),
  };
}
