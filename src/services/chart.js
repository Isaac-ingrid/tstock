/* ============================================================
   A股做T执行台 · Canvas 多周期手绘图表引擎 (chart.js)
   ============================================================ */

import { f2, f3, pct, money, fvol, calcTBreakeven, todayStr, GRID, escapeHtml } from './utils.js';
import { maArr, bollArr, rsiArr, macdArr, m5Slot, calc, computeExperimentalATRGrid, computeExperimentalStockDNA, buildIntradayObvSeries, computeTA } from './api.js';
import { getCNClock, isAShareTradeDay } from './calendar.js';
import { pool } from './state.js';

/* ===================== 图表引擎（Canvas 手绘，零依赖 · 多周期） =====================
   周期：分时 / 1分 / 5分 / 15分 / 30分 / 60分 / 日K / 周K / 月K
   叠加：MA5/10/20/60、BOLL(20,2)、20日箱体、持仓成本、支撑压力位
   副图：成交量常显 + MACD / RSI 可切换
   配色遵循 A 股惯例：涨红跌绿。悬停显示该根的时间、OHLC 与各指标取值。 */
/* 图表配色：与 CSS 变量同源。涨红跌绿、线色对比度 ≥3:1（非文本标准），
   文字类（txt/mute）按 ≥4.5 取。注意 Canvas 读不到 CSS 变量，必须在这里同步改。 */
const isDarkChart = () => typeof document !== 'undefined' && document.documentElement?.dataset?.theme !== 'light';
const CH_LIGHT = {
  up:'#d32f2f', dn:'#0a7f42', grid:'#eef1f4', grid2:'#e5e7eb', gridSub:'#f1f5f9', gridMid:'#c9d2dd',
  bg:'#ffffff', tagBg:'rgba(255,255,255,0.92)', tipBg:'rgba(255,255,255,0.96)',
  txt:'#515c69', mute:'#66707c',
  ma5:'#2563eb', ma10:'#c2185b', ma20:'#0891b2', ma60:'#a16207',
  bollU:'#4f46e5', bollM:'#6366f1',
  sr:'#991b1b', cost:'#0284c7', box:'#6b7280', avg:'#0e7490', vma:'#4b5563'
};
const CH_DARK = {
  up:'#f04438', dn:'#12b76a', grid:'rgba(255,255,255,0.07)', grid2:'rgba(255,255,255,0.13)', gridSub:'rgba(255,255,255,0.05)', gridMid:'rgba(255,255,255,0.18)',
  bg:'#12161f', tagBg:'rgba(18,22,31,0.92)', tipBg:'rgba(23,28,39,0.96)',
  txt:'#cbd5e1', mute:'#94a3b8',
  ma5:'#60a5fa', ma10:'#f472b6', ma20:'#22d3ee', ma60:'#fbbf24',
  bollU:'#818cf8', bollM:'#6366f1',
  sr:'#f87171', cost:'#38bdf8', box:'#94a3b8', avg:'#2dd4bf', vma:'#94a3b8'
};
export const CH = new Proxy(CH_DARK, {
  get(_, k) {
    return (isDarkChart() ? CH_DARK : CH_LIGHT)[k];
  }
});
export const _hover = {};                       // 每张图的悬停索引
export function setHover(id, idx) { _hover[id] = idx; }
export const OV_DEF = { ma:'均线', boll:'BOLL', box:'箱体', cost:'成本', sr:'支撑压力' };
export const SUB_DEF = { macd:'MACD', rsi:'RSI' };
export const SUB_RT_DEF = { obv:'分时OBV', vr:'放量倍数' };
export const OV_RT_DEF = {
  book: '五档盘口',
  bench: '大盘对比',
  cost: '持仓成本',
  be: '做T保本',
  zones: '推荐买卖带',
  signal: '推荐买卖点',
  actual: '实盘买卖',
  radar: '防出货雷达'
};

/**
 * 将 HHMM（如 "0930"、"1130"、"1300"、"1500"）映射为 A 股全天标准 241 分钟槽位 [0..240]
 * 09:30 -> 0, 10:30 -> 60, 11:30/13:00 -> 120, 14:00 -> 180, 15:00 -> 240
 */
export function hhmmToSlot241(hhmm) {
  const clean = String(hhmm || '').replace(':', '').trim().slice(0, 4);
  if (!/^\d{4}$/.test(clean)) return NaN;
  const mins = (+clean.slice(0, 2)) * 60 + (+clean.slice(2, 4));
  if (mins <= 570) return 0; // <= 09:30
  if (mins <= 690) return mins - 570; // 09:30 ~ 11:30 -> 0..120
  if (mins < 780) return 120; // 11:31 ~ 12:59 -> 120
  if (mins <= 900) return 120 + (mins - 780); // 13:00 ~ 15:00 -> 120..240
  return 240;
}

function _hhmmToPtIdx(pts, hhmm) {
  if (!hhmm || !pts || !pts.length) return -1;
  const targetSlot = hhmmToSlot241(hhmm);
  if (!Number.isFinite(targetSlot)) return -1;
  let bestIdx = -1;
  let bestDiff = 9999;
  for (let i = 0; i < pts.length; i++) {
    const pSlot = hhmmToSlot241(pts[i].t);
    if (!Number.isFinite(pSlot)) continue;
    const d = Math.abs(pSlot - targetSlot);
    if (d < bestDiff) {
      bestDiff = d;
      bestIdx = i;
    }
  }
  return bestDiff <= 15 ? bestIdx : -1;
}

const RT_SIG_LEDGER_KEY = 't-rt-signal-ledger-v3';
const LEGACY_RT_SIG_LEDGER_KEYS = ['t-rt-signal-ledger-v1', 't-rt-signal-ledger-v2'];
const _rtSignalLedgerMem = {};

function _normalizeSessionDate(rawDate) {
  const digits = String(rawDate || '').replace(/\D/g, '');
  if (digits.length >= 8) {
    return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  }
  return '';
}

function _loadRtSignalLedger(key, sessionDate) {
  if (_rtSignalLedgerMem[key]) return _rtSignalLedgerMem[key];
  if (typeof sessionStorage !== 'undefined') {
    try {
      // 淘汰历史版本旧账本缓存，避免旧版误判买点残留页面
      LEGACY_RT_SIG_LEDGER_KEYS.forEach((legacyKey) => {
        if (sessionStorage.getItem(legacyKey)) {
          sessionStorage.removeItem(legacyKey);
        }
      });
      const all = JSON.parse(sessionStorage.getItem(RT_SIG_LEDGER_KEY) || '{}');
      if (all && typeof all === 'object' && Array.isArray(all[key])) {
        _rtSignalLedgerMem[key] = all[key];
        return all[key];
      }
      // 清理非当日旧键防止膨胀
      if (all && typeof all === 'object' && sessionDate) {
        let pruned = false;
        Object.keys(all).forEach((k) => {
          if (!k.startsWith(`${sessionDate}|`)) {
            delete all[k];
            pruned = true;
          }
        });
        if (pruned) sessionStorage.setItem(RT_SIG_LEDGER_KEY, JSON.stringify(all));
      }
    } catch (_) {}
  }
  return [];
}

function _saveRtSignalLedger(key, sessionDate, items) {
  const cloned = items.map((x) => ({ ...x }));
  _rtSignalLedgerMem[key] = cloned;
  if (typeof sessionStorage !== 'undefined') {
    try {
      const all = JSON.parse(sessionStorage.getItem(RT_SIG_LEDGER_KEY) || '{}') || {};
      if (sessionDate) {
        Object.keys(all).forEach((k) => {
          if (!k.startsWith(`${sessionDate}|`)) delete all[k];
        });
      }
      all[key] = cloned;
      sessionStorage.setItem(RT_SIG_LEDGER_KEY, JSON.stringify(all));
    } catch (_) {}
  }
}

export function clearRtSignalLedger(code = null) {
  if (!code) {
    Object.keys(_rtSignalLedgerMem).forEach((k) => delete _rtSignalLedgerMem[k]);
    if (typeof sessionStorage !== 'undefined') {
      try {
        sessionStorage.removeItem(RT_SIG_LEDGER_KEY);
        LEGACY_RT_SIG_LEDGER_KEYS.forEach((legacyKey) => sessionStorage.removeItem(legacyKey));
      } catch (_) {}
    }
    return;
  }
  const code6 = String(code).replace(/\D/g, '').padStart(6, '0');
  Object.keys(_rtSignalLedgerMem).forEach((k) => {
    if (k.includes(`|${code6}|`)) delete _rtSignalLedgerMem[k];
  });
  if (typeof sessionStorage !== 'undefined') {
    try {
      const all = JSON.parse(sessionStorage.getItem(RT_SIG_LEDGER_KEY) || '{}') || {};
      Object.keys(all).forEach((k) => {
        if (k.includes(`|${code6}|`)) delete all[k];
      });
      sessionStorage.setItem(RT_SIG_LEDGER_KEY, JSON.stringify(all));
    } catch (_) {}
  }
}

/**
 * 综合计算分时图上的三层买卖信号（纯因果 + 历史确认点不可变锁定）：
 * 1. zones: 规则+ATR 算出的当前计划买区/卖区/止损红线（供当前盯盘挂单参考，联动均线反压锁买）
 * 2. points: 盘中买卖点——
 *    - 仅使用截至第 i 分钟的历史数据 pts[0..i] 与当日盘前静态锚点（昨收/开盘/昨日完成ATR与DNA），
 *      绝不拿当前最新价的 zones 回扫历史，也不偷看未收盘的下一分钟 pNext；
 *    - 严格因果联动「均线破位反压 + OBV派发 + 局部低谷/波峰结构 + 破位止损」：
 *      均线反压期间严禁连发抄底买点，反抽均线受阻回落或跌破止损线及时发出卖点；
 *    - 已收盘分钟一旦确认即写入当日不可变账本（只追加、永不篡改或撤回）；
 *    - 当前正在跳动的最新 1 分钟仅以「◐ 试探点」呈现，不落账本、不影响历史点。
 * 3. actualMarkers: 台账 tradeLogs 中当日真实已成交买卖点
 */
export function computeRtTradeOverlays(s, pts, prev, tradeLogs = [], options = {}) {
  const safePrev = prev > 0 ? prev : (pts?.[0]?.price || +s.prevClose || 0);
  let plan = null;
  let atrGrid = null;
  let dna = null;
  try { plan = calc(s); } catch (_) {}
  try { atrGrid = computeExperimentalATRGrid(s); } catch (_) {}
  try { dna = computeExperimentalStockDNA(s); } catch (_) {}

  const code6 = String(s.code || '').replace(/\D/g, '').padStart(6, '0');
  const is20cm = code6.startsWith('30') || code6.startsWith('68');
  const effGrid = atrGrid ? atrGrid.adaptiveGrid : (is20cm ? +(GRID * 1.45).toFixed(2) : GRID);
  const effStopRatio = Math.max(0.015, Math.min(0.035, (effGrid * 1.15) / 100));

  // 当前瞬时雷达（仅用于当前可操作区带 zones 的锁买提示，绝不参与 evalCausalAt 历史回扫）
  const curRadar = options.radar || (pts && pts.length >= 5 ? analyzeIntradayDistribution(pts, safePrev, s) : null);
  const buyLocked = Boolean(
    plan?.intradayDistLock ||
    plan?.brokenLock ||
    plan?.bear ||
    curRadar?.status === 'resistance' ||
    curRadar?.status === 'spike_trap'
  );
  const buyLockReason = plan?.brokenLock
    ? `形态破位(${plan.breakDesc || '失守支撑'})`
    : (curRadar?.status === 'resistance' || plan?.intradayDistLock)
    ? '均线破位反压(主力派发·严禁抄底)'
    : curRadar?.status === 'spike_trap'
    ? '疑似脉冲诱多出货(严禁追高接盘)'
    : plan?.bear
    ? '日线空头反压'
    : '';

  const zones = {
    buyHi: plan && +plan.inA > 0 ? +plan.inA : 0,
    buyLo: plan && +plan.inB > 0 ? +plan.inB : 0,
    sellLo: plan && +plan.outA > 0 ? +plan.outA : 0,
    sellHi: plan && +plan.outB > 0 ? +plan.outB : 0,
    stopPx: plan && +plan.slA > 0 ? +plan.slA : 0,
    flyPx: plan && +plan.fly > 0 ? +plan.fly : 0,
    mode: buyLocked && plan?.mode === 'BUY' ? 'REV' : (plan?.mode || 'WAIT'),
    atrStep: effGrid,
    buyLocked,
    buyLockReason,
  };

  // 个股波动率 + 历史DNA 校准分时偏离触发门槛（均仅基于截至昨日完成的日K + 今日开盘价，全天稳定）
  const baseBias = atrGrid ? Math.max(1.05, Math.min(2.6, atrGrid.adaptiveGrid * 1.25)) : 1.75;
  const highOpenSmash = !!(dna && dna.gapUpTotal >= 6 && dna.gapUpSmashRate >= 65);
  const weakVRebound = !!(dna && dna.dipTotal >= 6 && dna.dipWinRate <= 35);
  const buyBiasThresh = weakVRebound ? -(baseBias * 1.35) : -baseBias;
  const sellBiasThresh = highOpenSmash ? Math.max(1.25, baseBias * 0.90) : Math.max(1.55, baseBias * 1.12);

  // 当日盘前/开盘静态锚点（绝不依赖当前实时价 s.price 或当前 MKT.gate，从根源杜绝历史重绘）
  const openPx = pts && pts[0] && pts[0].price > 0 ? +pts[0].price : (+s.open > 0 ? +s.open : safePrev);
  const openGapPct = safePrev > 0 && openPx > 0 ? ((openPx - safePrev) / safePrev) * 100 : 0;
  const staticAnchor = openPx > 0 ? openPx : safePrev;
  const staticBuyHi = staticAnchor > 0 ? +(staticAnchor * (1 - effGrid / 100)).toFixed(2) : 0;
  const staticSellLo = staticAnchor > 0 ? +(staticAnchor * (1 + effGrid / 100)).toFixed(2) : 0;
  const customStopPx = +s.stopPrice > 0 ? +s.stopPrice : 0;
  const staticStopPx = customStopPx > 0
    ? customStopPx
    : (staticBuyHi > 0 ? +(staticBuyHi * (1 - effStopRatio)).toFixed(2) : 0);
  const ceilPx = +s.ceiling > 0 ? +s.ceiling : 0;

  // 截至昨日完成的日K空头/破位状态（盘前静态恒定，确保历史扫描不会随盘中现价翻面）
  let preBear = false;
  let preBoxBroken = false;
  const rawKs = Array.isArray(s._ks) ? s._ks : [];
  if (rawKs.length >= 21) {
    const tDayStr = todayStr();
    const histKs = (rawKs[rawKs.length - 1]?.date === tDayStr || rawKs[rawKs.length - 1]?._live)
      ? rawKs.slice(0, -1)
      : rawKs;
    if (histKs.length >= 20) {
      const hCloses = histKs.map((k) => +k.close || 0);
      const meanTail = (arr, n) => arr.slice(-n).reduce((a, b) => a + b, 0) / n;
      const yClose = hCloses[hCloses.length - 1];
      const yMa5 = meanTail(hCloses, 5);
      const yMa10 = meanTail(hCloses, 10);
      const yMa20 = meanTail(hCloses, 20);
      preBear = yMa5 < yMa10 && yMa10 < yMa20 && yClose < yMa5;
      if (histKs.length >= 21) {
        const prev19Low = Math.min(...histKs.slice(-21, -1).map((k) => +k.low || Infinity));
        preBoxBroken = Number.isFinite(prev19Low) && yClose < prev19Low;
      }
    }
  }

  // 判定当前分时序列是否仍处于盘中实时推进状态（最新 1 根尚未收盘）
  const cnNow = getCNClock();
  const tDay = cnNow.dateStr;
  const sessionDate = _normalizeSessionDate(options.sessionDate || s._k?.rt?.min?.date || '') || tDay;
  const lastPtRaw = pts && pts.length ? pts[pts.length - 1] : null;
  const lastSlot = lastPtRaw ? hhmmToSlot241(lastPtRaw.t) : 240;
  const isTodaySession = sessionDate === tDay;
  const isLiveSession = options.isLive !== undefined
    ? Boolean(options.isLive)
    : Boolean(isTodaySession && isAShareTradeDay() && cnNow.mins >= 570 && cnNow.mins < 900 && lastSlot < 240);

  // 预计算纯因果辅助序列（每个索引 k 仅依赖 pts[0..k] 与盘前/开盘静态基准，绝无未来函数）
  const causalObvInfo = pts && pts.length ? buildIntradayObvSeries(pts, safePrev, openPx, is20cm) : null;
  const causalObv = causalObvInfo?.obv || [];
  const causalObvEma10 = causalObvInfo?.ema10 || [];
  const dayLowSoFar = [];
  const brokenStopState = [];
  if (pts && pts.length) {
    let runLow = Infinity;
    let stopBroken = false;
    for (let k = 0; k < pts.length; k++) {
      const pk = +pts[k]?.price || 0;
      if (pk > 0 && pk < runLow) runLow = pk;
      dayLowSoFar.push(runLow);
      if (staticStopPx > 0 && pk > 0) {
        if (pk < staticStopPx * 0.995) {
          stopBroken = true;
        } else if (
          stopBroken &&
          k >= 2 &&
          [pts[k], pts[k - 1], pts[k - 2]].every(
            (x) => x && x.price > 0 && x.avg > 0 && x.price >= x.avg && x.price >= staticStopPx * 1.005
          )
        ) {
          // 连续 3 分钟强势收回分时均线且站回止损线上方，视为真正企稳反转并解除破位锁
          stopBroken = false;
        }
      }
      brokenStopState.push(stopBroken);
    }
  }

  const buildSigCtx = (list) => {
    const lastSig = list.length ? list[list.length - 1] : null;
    let consecutiveBuys = 0;
    for (let k = list.length - 1; k >= 0 && list[k].type === 'BUY'; k--) consecutiveBuys += 1;
    let consecutiveSells = 0;
    for (let k = list.length - 1; k >= 0 && list[k].type === 'SELL'; k--) consecutiveSells += 1;
    let lastBuyPx = 0;
    let hasPriorBuy = false;
    let stopSellEmitted = false;
    for (let k = 0; k < list.length; k++) {
      if (list[k].type === 'BUY') {
        hasPriorBuy = true;
        lastBuyPx = +list[k].px || lastBuyPx;
      }
      if (list[k].type === 'SELL' && (list[k].kind === 'stop_sell' || String(list[k].reason || '').includes('破位离场'))) {
        stopSellEmitted = true;
      }
    }
    return {
      lastSig,
      lastSignalIdx: lastSig ? lastSig.idx : -999,
      consecutiveBuys,
      consecutiveSells,
      lastBuyPx,
      hasPriorBuy,
      stopSellEmitted,
    };
  };

  // 纯因果单根判定：在确认分钟 i，仅读取 pts[0..i] 与当日静态基准，绝不偷看 pts[i+1]
  const evalCausalAt = (i, isLiveProbe, sigCtx) => {
    const p = pts[i];
    const pPrev = pts[i - 1];
    const pPrev2 = pts[i - 2];
    const pPrev3 = i >= 3 ? pts[i - 3] : null;
    if (!p || !pPrev || !pPrev2 || !(p.price > 0) || !(pPrev.price > 0)) return null;

    const bCur = p.avg > 0 ? ((p.price - p.avg) / p.avg) * 100 : 0;
    const bPrev = pPrev.avg > 0 ? ((pPrev.price - pPrev.avg) / pPrev.avg) * 100 : 0;
    const minStep = Math.max(0.01, +(pPrev.price * 0.0008).toFixed(3));
    const chgFromPrev = safePrev > 0 ? ((p.price - safePrev) / safePrev) * 100 : 0;

    // 截至 i-1 的因果局部均量（最多取前 10 根正成交量，真实量化缩量/放量）
    const volWin = pts.slice(Math.max(0, i - 10), i).map((x) => +x.vol || 0).filter((v) => v > 0);
    const avgVolWin = volWin.length ? volWin.reduce((a, b) => a + b, 0) / volWin.length : 0;

    // 近 10 分钟局部极值窗口（纯因果 pts[i-10..i-1]，用于区分真低谷 vs 反抽波峰）
    const lookbackPx = pts.slice(Math.max(0, i - 10), i).map((x) => +x.price || 0).filter((v) => v > 0);
    const winMin = lookbackPx.length ? Math.min(...lookbackPx) : pPrev.price;
    const winMax = lookbackPx.length ? Math.max(...lookbackPx) : pPrev.price;

    // 因果「均线破位反压」与「OBV 派发」态（与顶部防出货雷达同口径，零未来函数；弱反抽贴近均线但未站上均线时保持锁买不解除）
    const vwapWin = pts.slice(Math.max(0, i - 19), i + 1);
    const belowVwapCount = vwapWin.filter((x) => x.avg > 0 && x.price < x.avg).length;
    const belowRatio = vwapWin.length ? belowVwapCount / vwapWin.length : 0;
    const vwapMinBias = vwapWin.length
      ? Math.min(...vwapWin.map((x) => (x.avg > 0 ? ((x.price - x.avg) / x.avg) * 100 : 0)))
      : 0;
    const vwapResistance =
      (vwapWin.length >= 15 && belowRatio >= 0.80 && bCur < -0.5) ||
      (vwapWin.length >= 15 && belowRatio >= 0.85 && bCur < 0 && vwapMinBias <= -0.8);
    const weakVwapContext = vwapWin.length >= 12 && belowRatio >= 0.72;

    const obvCur = causalObv[i] ?? 0;
    const obvEma = causalObvEma10[i] ?? 0;
    const obv10Ago = i >= 10 ? (causalObv[i - 10] ?? 0) : 0;
    const obvDistributing = i >= 10 && obvCur < 0 && obvCur < obvEma && obvCur < obv10Ago;

    // 早盘前 15 分钟单边破均线缓跌守卫（弥补 vwapWin<15 时缓慢阴跌绕过防飞刀的盲区）
    const earlySlice = i >= 7 && i < 15 ? pts.slice(1, i + 1) : null;
    const earlyBelowRatio = earlySlice && earlySlice.length
      ? earlySlice.filter((x) => x.avg > 0 && x.price < x.avg).length / earlySlice.length
      : 0;
    const earlyVwapRef = i >= 7 && i < 15 ? (pts[Math.max(1, i - 5)]?.avg || 0) : 0;
    const earlyVwapBreakdown = Boolean(
      earlySlice &&
      earlyBelowRatio >= 0.88 &&
      p.avg > 0 &&
      earlyVwapRef > 0 &&
      p.avg < earlyVwapRef * 0.9985 &&
      bCur < -0.65 &&
      obvCur < 0 &&
      obvCur < obvEma &&
      !(avgVolWin > 0 && (+p.vol || 0) >= avgVolWin * 1.25)
    );

    // 高开砸盘防半山腰接飞刀守卫：高开 ≥2% 砸破均线且仍在昨收上方时，严禁按开盘锚点在红盘高位发买点
    const highOpenSmashGuard = Boolean(
      openGapPct >= 2.0 &&
      safePrev > 0 &&
      p.price > safePrev * 1.005 &&
      p.avg > 0 &&
      p.price < p.avg
    );

    // 连续破均线急跌 / 放量恐慌下杀防飞刀过滤（跳过 pts[0] 防首分钟 price===avg 导致守卫失效）
    const knifeWin = pts.slice(Math.max(1, i - 6), i + 1);
    const knifeBelowRatio = knifeWin.length
      ? knifeWin.filter((x) => x.avg > 0 && x.price < x.avg).length / knifeWin.length
      : 0;
    const mostlyBelowAvg = knifeWin.length >= 4 && knifeBelowRatio >= 0.80 && p.avg > 0 && p.price < p.avg;
    const refDropPx = pts[Math.max(0, i - 4)]?.price || pPrev2.price;
    const droppingFast = pPrev.price < refDropPx * 0.994;
    const panicVol = avgVolWin > 0 && (+pPrev.vol || 0) >= avgVolWin * 2.0 && (+p.vol || 0) >= avgVolWin * 1.6;
    const fallingKnifeGuard = mostlyBelowAvg && (droppingFast || panicVol);

    const { lastSig, lastSignalIdx, consecutiveBuys, consecutiveSells, lastBuyPx, hasPriorBuy, stopSellEmitted } = sigCtx;
    const gapSinceLast = i - lastSignalIdx;
    const canEmitBuy = !lastSig
      ? true
      : lastSig.type === 'SELL'
      ? gapSinceLast >= 6
      : (
          gapSinceLast >= 20 &&
          consecutiveBuys < 2 &&
          (!(lastBuyPx > 0) || p.price <= lastBuyPx * (1 - Math.max(0.006, (effGrid * 0.45) / 100)))
        );
    const canEmitNormalSell = !lastSig
      ? true
      : lastSig.type === 'BUY'
      ? gapSinceLast >= 5
      : (gapSinceLast >= 18 && consecutiveSells < 3);
    const canEmitStopSell = !stopSellEmitted && (!lastSig || gapSinceLast >= 3);

    // 1) 买点检测：严守「均线反压禁抄底 + 早盘缓跌/高开砸盘拦截 + OBV派发过滤 + 防飞刀 + 局部真低谷拐头 + 破位止损后锁买」
    const aboveStop = !(staticStopPx > 0 && (p.price < staticStopPx * 0.995 || pPrev.price < staticStopPx * 0.995));
    const notBrokenStop = !brokenStopState[i];
    const notObvDump = !(obvDistributing && bCur < -1.0 && belowRatio >= 0.72);
    const notDeepCrash = !(chgFromPrev <= (is20cm ? -9.0 : -5.5) && p.avg > 0 && p.price < p.avg);
    const hitBuyZone = staticBuyHi > 0 && pPrev.price <= staticBuyHi * 1.002 && pPrev.price >= staticStopPx * 0.995;
    const hitBuyBias = bPrev <= buyBiasThresh || bCur <= buyBiasThresh;

    const nearWinLow = winMin > 0 && pPrev.price <= winMin * 1.0018;
    const hadRealPullback = winMax > 0 && winMax >= pPrev.price * 1.0035;
    const strictDip = pPrev.price < pPrev2.price || (pPrev.price <= pPrev2.price && pPrev3 && pPrev2.price < pPrev3.price);
    const isLocalTrough = nearWinLow && hadRealPullback && strictDip;
    const turnedUp = p.price >= pPrev.price + minStep;

    const isShrinkVol = avgVolWin > 0 && ((+pPrev.vol || 0) <= avgVolWin * 0.85 || (+p.vol || 0) <= (+pPrev.vol || 0) * 0.85);
    const isReclaimVol = avgVolWin > 0 && (+p.vol || 0) >= avgVolWin * 1.25 && p.price > pPrev.price;

    // 昨日已空头/破位时严格收紧买点，且不再在急跌飞刀中放行抄底
    const bearBuyPass = !(preBear || preBoxBroken) || (
      bPrev <= buyBiasThresh * 1.25 && (!avgVolWin || (+p.vol || 0) <= avgVolWin * 1.25) && !obvDistributing
    );

    if (
      canEmitBuy &&
      aboveStop &&
      notBrokenStop &&
      !vwapResistance &&
      !earlyVwapBreakdown &&
      !highOpenSmashGuard &&
      notObvDump &&
      notDeepCrash &&
      !fallingKnifeGuard &&
      (hitBuyZone || hitBuyBias) &&
      isLocalTrough &&
      turnedUp &&
      bearBuyPass
    ) {
      const parts = [];
      if (hitBuyZone) parts.push(`踩静态买区≤¥${f2(staticBuyHi)}`);
      if (hitBuyBias) parts.push(`偏离均价${Math.min(bPrev, bCur).toFixed(2)}%`);
      if (preBear || preBoxBroken) parts.push('弱势超跌反抽');
      if (isLiveProbe) {
        parts.push('试探拐头(待本分钟收盘确认)');
      } else if (isShrinkVol) {
        parts.push('缩量止跌拐头');
      } else if (isReclaimVol) {
        parts.push('放量承接拐头');
      } else {
        parts.push('右侧企稳拐头');
      }
      return {
        type: 'BUY',
        confirmed: !isLiveProbe,
        locked: !isLiveProbe,
        idx: i,
        t: p.t,
        px: p.price,
        bias: bCur,
        reason: parts.join('·'),
      };
    }

    // 2) 卖点检测（三路径闭环：A.强势冲高滞涨 / B.均线反压反抽受阻回落 / C.跌破静态止损破位离场）
    const nearCeiling = ceilPx > 0 && p.price >= ceilPx * 0.993;
    const turnedDown = p.price <= pPrev.price - minStep;
    const nearWinHigh = winMax > 0 && pPrev.price >= winMax * 0.9982;
    const hadRealBounce = winMin > 0 && pPrev.price >= winMin * 1.0035;
    const strictPeak = pPrev.price > pPrev2.price || (pPrev.price >= pPrev2.price && pPrev3 && pPrev2.price > pPrev3.price);
    const isLocalPeak = nearWinHigh && hadRealBounce && strictPeak;

    // 2A) 强势冲高触静态卖区或高位乖离回落
    const hitSellZone = staticSellLo > 0 && pPrev.price >= staticSellLo * 0.998;
    const hitSellBias = bPrev >= sellBiasThresh || bCur >= sellBiasThresh;
    if (canEmitNormalSell && !nearCeiling && (hitSellZone || hitSellBias) && isLocalPeak && turnedDown) {
      const isHeavyStall = avgVolWin > 0 && (+pPrev.vol || 0) >= avgVolWin * 1.5;
      const isLightPush = avgVolWin > 0 && (+pPrev.vol || 0) <= avgVolWin * 0.85;
      const parts = [];
      if (hitSellZone) parts.push(`触静态卖区≥¥${f2(staticSellLo)}`);
      if (hitSellBias) parts.push(`偏离均价+${Math.max(bPrev, bCur).toFixed(2)}%`);
      if (highOpenSmash) parts.push('高开易回落基因');
      if (isLiveProbe) {
        parts.push('试探滞涨(待本分钟收盘确认)');
      } else if (isHeavyStall) {
        parts.push('放量滞涨回落');
      } else if (isLightPush) {
        parts.push('缩量冲高回落');
      } else {
        parts.push('冲高回落拐头');
      }
      return {
        type: 'SELL',
        kind: 'high_sell',
        confirmed: !isLiveProbe,
        locked: !isLiveProbe,
        idx: i,
        t: p.t,
        px: p.price,
        bias: bCur,
        reason: parts.join('·'),
      };
    }

    // 2B) 弱势均线反压格局：反抽逼近分时均线或明显反弹波峰后受阻回落（倒T/逃命减仓卖点）
    if (canEmitNormalSell && !nearCeiling && weakVwapContext && isLocalPeak && turnedDown && p.avg > 0 && p.price < p.avg) {
      const lowSoFar = dayLowSoFar[i - 1] || pPrev.price;
      const hadMeaningfulDrop = staticAnchor > 0 && lowSoFar <= staticAnchor * (1 - Math.max(0.012, (effGrid * 0.55) / 100));
      const nearVwapResist = pPrev.avg > 0 && pPrev.price >= pPrev.avg * 0.986 && pPrev.price <= pPrev.avg * 1.008;
      const low20Arr = pts.slice(Math.max(0, i - 20), i).map((x) => +x.price || 0).filter((v) => v > 0);
      const low20 = low20Arr.length ? Math.min(...low20Arr) : 0;
      const validBounceOffLow = low20 > 0 && pPrev.price >= low20 * (1 + Math.max(0.006, (effGrid * 0.30) / 100));
      if (hadMeaningfulDrop && (nearVwapResist || validBounceOffLow)) {
        const parts = ['反抽均线受阻回落'];
        if (obvDistributing) parts.push('OBV派发');
        parts.push(isLiveProbe ? '试探倒T卖点(待本分钟收盘确认)' : '倒T减仓');
        return {
          type: 'SELL',
          kind: 'vwap_reject_sell',
          confirmed: !isLiveProbe,
          locked: !isLiveProbe,
          idx: i,
          t: p.t,
          px: p.price,
          bias: bCur,
          reason: parts.join('·'),
        };
      }
    }

    // 2C) 跌破静态止损线：破位离场提示（当日至多触发 1 次，避免直线阴跌中重复刷屏）
    if (
      canEmitStopSell &&
      !nearCeiling &&
      staticStopPx > 0 &&
      i >= 6 &&
      p.price < staticStopPx * 0.996 &&
      turnedDown &&
      p.avg > 0 &&
      p.price < p.avg
    ) {
      const freshBreak =
        pPrev.price >= staticStopPx * 0.996 ||
        pPrev2.price >= staticStopPx * 0.996 ||
        !brokenStopState[Math.max(0, i - 4)] ||
        hasPriorBuy;
      if (freshBreak) {
        return {
          type: 'SELL',
          kind: 'stop_sell',
          confirmed: !isLiveProbe,
          locked: !isLiveProbe,
          idx: i,
          t: p.t,
          px: p.price,
          bias: bCur,
          reason: `跌破止损位¥${f2(staticStopPx)}·${isLiveProbe ? '试探破位(待本分钟收盘确认)' : '破位离场'}`,
        };
      }
    }

    return null;
  };

  const points = [];
  if (pts && pts.length >= 8) {
    const lastClosedIdx = isLiveSession ? pts.length - 2 : pts.length - 1;
    const useLedger = options.useLedger !== false && /^\d{6}$/.test(code6) && safePrev > 0;
    // 将昨日已完成日K决定的静态参数纳入账本键，防止日K异步到达前由默认1.33%格距产生脏缓存并永久锁死
    const ksReady = rawKs.length >= 21 ? 1 : 0;
    const lKey = `${sessionDate}|${code6}|${f2(safePrev)}|g${effGrid.toFixed(2)}|b${preBear ? 1 : 0}${preBoxBroken ? 1 : 0}|s${customStopPx > 0 ? f2(customStopPx) : '0'}|k${ksReady}`;

    // 先加载当日已锁定的历史确认买卖点（只追加、绝不回溯改写或删除）
    const ptIdxByTime = new Map();
    for (let i = 0; i < pts.length; i++) {
      if (pts[i]?.t) ptIdxByTime.set(pts[i].t, i);
    }

    const lockedPoints = [];
    let scanStartIdx = 5;

    if (useLedger) {
      const saved = _loadRtSignalLedger(lKey, sessionDate);
      for (let k = 0; k < saved.length; k++) {
        const item = saved[k];
        if (!item || !item.t) continue;
        const mappedIdx = ptIdxByTime.has(item.t) ? ptIdxByTime.get(item.t) : -1;
        if (mappedIdx >= 0 && mappedIdx <= lastClosedIdx) {
          lockedPoints.push({ ...item, idx: mappedIdx, confirmed: true, locked: true });
          if (mappedIdx + 1 > scanStartIdx) scanStartIdx = mappedIdx + 1;
        }
      }
    }

    let ledgerDirty = false;
    for (let i = scanStartIdx; i <= lastClosedIdx; i++) {
      const sig = evalCausalAt(i, false, buildSigCtx(lockedPoints));
      if (sig) {
        lockedPoints.push(sig);
        ledgerDirty = true;
      }
    }

    if (useLedger && ledgerDirty) {
      _saveRtSignalLedger(lKey, sessionDate, lockedPoints);
    }

    points.push(...lockedPoints);

    // 仅对正在跳动的最新 1 分钟计算未确认试探点（不入账本，绝不影响已锁定历史点）
    if (isLiveSession && pts.length - 1 >= 5) {
      const liveSig = evalCausalAt(pts.length - 1, true, buildSigCtx(lockedPoints));
      if (liveSig) {
        points.push(liveSig);
      }
    }
  }

  // 读取当日台账中该股实际买卖记录（仅在展示当日分时图时叠加，避免昨图叠今单）
  const actualMarkers = [];
  if (isTodaySession) {
    (tradeLogs || []).forEach((lg) => {
      if (!lg || lg.date !== tDay) return;
      const matchCode = lg.code ? String(lg.code).padStart(6, '0') === code6 : String(lg.stock || '').includes(code6);
      if (!matchCode) return;
      const timeIdx = _hhmmToPtIdx(pts, lg.time);
      const matchPtIdx = (px) => (
        timeIdx >= 0 && pts[timeIdx] && px > 0 && Math.abs(pts[timeIdx].price - px) / px <= 0.018
          ? timeIdx
          : -1
      );
      if (+lg.buy > 0) {
        const bpx = +lg.buy;
        const matchedIdx = matchPtIdx(bpx);
        actualMarkers.push({
          side: 'B',
          px: bpx,
          time: matchedIdx >= 0 ? (lg.time || '') : '',
          idx: matchedIdx,
          dir: lg.dir || '买入',
          qty: +lg.qty || 0,
        });
      }
      if (+lg.sell > 0) {
        const spx = +lg.sell;
        const matchedIdx = matchPtIdx(spx);
        actualMarkers.push({
          side: 'S',
          px: spx,
          time: matchedIdx >= 0 ? (lg.time || '') : '',
          idx: matchedIdx,
          dir: lg.dir || '卖出',
          qty: +lg.qty || 0,
        });
      }
    });
  }

  const lastPt = pts && pts.length ? pts[pts.length - 1] : null;
  const curPx = lastPt ? lastPt.price : (+s.price || safePrev);
  const distToBuyPct = zones.buyHi > 0 && curPx > 0 ? ((zones.buyHi - curPx) / curPx) * 100 : null;
  const distToSellPct = zones.sellLo > 0 && curPx > 0 ? ((zones.sellLo - curPx) / curPx) * 100 : null;

  return {
    zones,
    staticAnchors: {
      openPx,
      buyHi: staticBuyHi,
      sellLo: staticSellLo,
      stopPx: staticStopPx,
    },
    points,
    actualMarkers,
    dna,
    atrGrid,
    buyBiasThresh: Math.round(buyBiasThresh * 100) / 100,
    sellBiasThresh: Math.round(sellBiasThresh * 100) / 100,
    distToBuyPct,
    distToSellPct,
    sessionDate,
    isLiveSession,
    outOfView: [],
  };
}

/**
 * 主力出货风险雷达（分时量化诊断）
 * 捕捉：1. 均线破位反压；2. 脉冲诱多（钓鱼波）；3. 高位放量滞涨；4. 均线上方健康承接
 */
export function analyzeIntradayDistribution(pts, prev, stock) {
  if (!pts || pts.length < 5) {
    return {
      status: 'normal',
      level: 'normal',
      title: '🟡 分时数据累计中',
      badge: '🟡 数据积累中',
      color: '#64748b',
      bg: '#f8fafc',
      border: '#cbd5e1',
      desc: '分时分钟数据较少，正在持续累计盘口形态…',
      bias: 0
    };
  }

  const last = pts[pts.length - 1];
  const pxNow = last.price;
  const avgNow = last.avg;
  const bias = avgNow > 0 ? ((pxNow - avgNow) / avgNow) * 100 : 0;

  // 1. 均线破位反压 (VWAP Breakdown & Resistance)
  const recentLen = Math.min(pts.length, 20);
  const recentPts = pts.slice(-recentLen);
  const belowCount = recentPts.filter(p => p.price < p.avg).length;
  const belowRatio = belowCount / recentLen;

  let hasFailedRebound = false;
  for (let i = 1; i < recentPts.length; i++) {
    const prevPt = recentPts[i - 1];
    const curPt = recentPts[i];
    if (Math.abs(prevPt.price - prevPt.avg) / prevPt.avg < 0.0035 && curPt.price < prevPt.price && curPt.price < curPt.avg) {
      hasFailedRebound = true;
      break;
    }
  }

  // 2. 脉冲诱多检测 (Spike Trap)
  let hasSpikeTrap = false;
  let spikeDesc = '';
  for (let i = 6; i < pts.length; i++) {
    const pStart = pts[i - 6];
    const pPeak = pts[i - 3];
    const pNow = pts[i];
    const spikePct = ((pPeak.price - pStart.price) / pStart.price) * 100;
    if (spikePct >= 2.2 && pNow.price < pPeak.price * 0.985 && pNow.price <= pNow.avg * 1.002) {
      hasSpikeTrap = true;
      spikeDesc = `在 ${pPeak.t.slice(0, 2)}:${pPeak.t.slice(2)} 脉冲急拉 +${spikePct.toFixed(1)}% 后迅速砸穿均线`;
      break;
    }
  }

  // 3. 高位放量滞涨 (High Volume Stagnation / Divergence)
  const maxPrice = Math.max(...pts.map(p => p.price));
  const minPrice = Math.min(...pts.map(p => p.price));
  const priceRng = maxPrice - minPrice;
  const isNearHigh = priceRng > 0 ? (pxNow - minPrice) / priceRng >= 0.78 : false;
  const avgVol = pts.reduce((a, b) => a + b.vol, 0) / pts.length || 1;
  const recentVol = recentPts.reduce((a, b) => a + b.vol, 0) / recentLen || 0;
  const isHeavyVol = recentVol >= avgVol * 1.8;
  const priceStagnant = recentPts[recentPts.length - 1].price <= recentPts[0].price * 1.002;
  const hasStagnation = isNearHigh && isHeavyVol && priceStagnant && bias > 0;

  const minRecentBias = recentPts.length
    ? Math.min(...recentPts.map(p => (p.avg > 0 ? ((p.price - p.avg) / p.avg) * 100 : 0)))
    : 0;
  const isPersistentResistance =
    (belowRatio >= 0.8 && bias < -0.5) ||
    (recentLen >= 15 && belowRatio >= 0.85 && bias < 0 && (minRecentBias <= -0.8 || hasFailedRebound));

  if (isPersistentResistance) {
    return {
      status: 'resistance',
      level: 'danger',
      title: '🚨 均线破位反压 (主力派发，严禁抄底)',
      badge: '🚨 均线反压',
      color: '#dc2626',
      bg: '#fef2f2',
      border: '#fca5a5',
      desc: hasFailedRebound
        ? `现价受制于分时黄线反压 (偏离度 ${bias.toFixed(2)}%)，反抽黄线均被大单砸回，主力借反抽出货，严禁逆势低吸！`
        : `现价持续运行在分时黄线下方 (偏离度 ${bias.toFixed(2)}%)，全天均价形成强阻力，弱势格局，切勿盲目接飞刀！`,
      bias
    };
  }

  if (hasSpikeTrap && pxNow <= avgNow * 1.005) {
    return {
      status: 'spike_trap',
      level: 'danger',
      title: '⚠️ 疑似脉冲出货 (钓鱼波诱多，防追高)',
      badge: '⚠️ 脉冲诱多',
      color: '#ea580c',
      bg: 'var(--warn-bg)',
      border: '#fdba74',
      desc: `${spikeDesc}。主力借脉冲拉高吸引跟风挂单后倾倒筹码，切忌冲动追高！`,
      bias
    };
  }

  if (hasStagnation) {
    return {
      status: 'stagnation',
      level: 'warn',
      title: '⚠️ 高位放量滞涨 (量大价滞，防主力开闸)',
      badge: '⚠️ 放量滞涨',
      color: '#b45309',
      bg: 'var(--warn-bg)',
      border: '#fde68a',
      desc: `高位成交量放大至均量的 ${(recentVol / avgVol).toFixed(1)} 倍，但股价滞涨停顿，警惕主力高位对倒出货！`,
      bias
    };
  }

  if (pxNow > avgNow && bias >= 0.4) {
    return {
      status: 'support',
      level: 'safe',
      title: '🟢 均线上方健康承接 (主力护盘意愿良好)',
      badge: '🟢 均线支撑',
      color: '#16a34a',
      bg: '#f0fdf4',
      border: '#86efac',
      desc: `股价稳健运行在分时均线上方 (偏离度 +${bias.toFixed(2)}%)，均线提供动态托底，日内可依托均线支撑轻仓低吸。`,
      bias
    };
  }

  return {
    status: 'neutral',
    level: 'normal',
    title: '🟡 围绕分时均线窄幅震荡 (方向待抉择)',
    badge: '🟡 窄幅震荡',
    color: '#0284c7',
    bg: '#f0f9ff',
    border: '#bae6fd',
    desc: `股价紧贴分时黄线波动 (偏离度 ${bias >= 0 ? '+' : ''}${bias.toFixed(2)}%)，多空处于平衡期，建议等待方向明确或在保本空间内操作。`,
    bias
  };
}

export const PERIODS = [
  ['rt','分时'], ['m1','1分'], ['m5','5分'], ['m15','15分'], ['m30','30分'], ['m60','60分'],
  ['day','日K'], ['week','周K'], ['month','月K']
];
export const PERIOD_LABEL = {}; PERIODS.forEach(([k,v])=> PERIOD_LABEL[k]=v);
export const P_MAIN = [
  ['rt', '分时'],
  ['day', '日K'],
  ['week', '周K'],
  ['month', '月K']
];
export const P_MAIN_KEYS = ['rt', 'day', 'week', 'month'];
export const P_MORE = PERIODS.filter(([k])=> P_MAIN_KEYS.indexOf(k) < 0);
export const VIEWS = { rt:999, m1:240, m5:64, m15:64, m30:64, m60:64, day:60, week:60, month:40 };

/* 图表用指标：同一套函数在任意周期上复用 —— 周期一换，指标就跟着换成该周期的口径 */
export function chartInd(ks){
  const closes = ks.map(k=>k.close), vols = ks.map(k=>k.vol||0);
  return { closes,
    ma5:maArr(closes,5), ma10:maArr(closes,10), ma20:maArr(closes,20), ma60:maArr(closes,60),
    boll:bollArr(closes,20,2),
    rsi6:rsiArr(closes,6), rsi12:rsiArr(closes,12), rsi24:rsiArr(closes,24),
    macd:macdArr(closes), vma5:maArr(vols,5) };
}
/* 数字格式化：null / 空 / NaN 一律显示为「—」，避免图表和卡片上出现 "null" 或 "NaN" */
const nf = (v, d)=> (v == null || v === '' || Number.isNaN(+v)) ? '—' : (+v).toFixed(d === undefined ? 2 : d);
/* 金额缩写：元 → 万 / 亿（大单金额动辄上亿，原样写出来读不动） */
function money$(v){
  v = +v || 0;
  const a = Math.abs(v);
  if (a >= 1e8) return (v/1e8).toFixed(2) + '亿';
  if (a >= 1e4) return (v/1e4).toFixed(1) + '万';
  return Math.round(v) + '';
}
/* 把一段文字画成带底色的信息条（悬停提示 / 轴上标注共用；支持按 maxW 自动省略防窄屏溢出） */
function chipText(ctx, txt, x, y, col, bg, maxW){
  let out = String(txt || '');
  if (maxW && maxW > 24 && ctx.measureText(out).width + 7 > maxW) {
    while (out.length > 4 && ctx.measureText(out + '…').width + 7 > maxW) {
      out = out.slice(0, -1);
    }
    out += '…';
  }
  const tw = ctx.measureText(out).width;
  ctx.globalAlpha = .94; ctx.fillStyle = bg || CH.tagBg;
  ctx.fillRect(x, y-8, tw+7, 15);
  ctx.globalAlpha = 1; ctx.fillStyle = col;
  ctx.fillText(out, x+3.5, y);
  return tw + 7;
}

let _chartDataLoader = null;
export function registerChartLoader(fn){
  _chartDataLoader = fn;
}

export function chartEntry(kind, obj){
  const e = Object.assign({ kind, at: Date.now() }, obj);
  if (kind === 'bar' && e.ks && e.ks.length) e.ind = chartInd(e.ks);
  return e;
}

export function drawChart(cv, s){
  const p = s.p || 'day';
  s._k = s._k || {};
  let entry = s._k[p];
  if ((!entry || (entry.kind === 'bar' && (!entry.ks || !entry.ks.length))) && p === 'day' && s._ks && s._ks.length) {
    s._k['day'] = chartEntry('bar', { ks: s._ks });
    entry = s._k['day'];
  }
  const ov = s.ov || (s.ov = {});
  const subKind = s.sub || 'macd';

  const rawW = cv.clientWidth || cv.parentElement?.clientWidth || 640;
  const W = Math.max(260, rawW);
  const isNarrow = W < 460;
  const PL = isNarrow ? 6 : 8;
  const PR = isNarrow ? 48 : 54;
  const PT = 34;
  const PB = isNarrow ? 18 : 20;                // PT 留出两行信息条的高度（图例已移到画布外的 HTML 里）
  const hMain = isNarrow ? 186 : 216;
  const hVol = isNarrow ? 46 : 56;
  const subH = isNarrow ? 68 : 86;
  const gap = isNarrow ? 7 : 9;
  const H = PT + hMain + gap + hVol + gap + subH + PB;

  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(W*dpr) || cv.height !== Math.round(H*dpr)){
    cv.width = Math.round(W*dpr); cv.height = Math.round(H*dpr);
  }
  cv.style.height = H + 'px';
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.clearRect(0,0,W,H);
  ctx.font = isNarrow ? '10.5px ui-monospace,Consolas,monospace' : '11px ui-monospace,Consolas,monospace';
  ctx.textBaseline = 'middle';

  const y0 = PT, y1 = y0 + hMain;
  const v0 = y1 + gap, v1 = v0 + hVol;
  const s0 = v1 + gap, s1 = s0 + subH;
  const innerW = W - PL - PR;

  if (!entry){
    cv._geo = null;
    ctx.fillStyle = CH.mute; ctx.textAlign = 'center';
    ctx.fillText('正在取数…（切换周期首次约 0.3~1 秒）', W/2, H/2);
    if (_chartDataLoader && !s._chartLoading) {
      s._chartLoading = true;
      _chartDataLoader(s, true).then(() => {
        s._chartLoading = false;
        drawChart(cv, s);
        const ci = cv.dataset.ki;
        const metaEl = ci != null ? document.getElementById(`kmeta-${ci}`) : null;
        if (metaEl) metaEl.textContent = chartMeta(s);
        if (typeof cv._onDraw === 'function') cv._onDraw();
      }).catch(() => {
        s._chartLoading = false;
      });
    }
    return;
  }
  if (entry.kind === 'line'){
    drawRt(cv, s, entry.min, ctx, {W,H,PL,PR,y0,y1,v0,v1,s0,s1,innerW});
    if (typeof cv._onDraw === 'function') cv._onDraw();
    return;
  }

  const ks = entry.ks || [];
  if (ks.length < 12){
    cv._geo = null;
    ctx.fillStyle = CH.mute; ctx.textAlign = 'center';
    ctx.fillText('该周期K线不足（仅 ' + ks.length + ' 根），换回日K / 周K 看', W/2, H/2);
    return;
  }
  const ind = entry.ind || chartInd(ks);
  const N = Math.min(VIEWS[p] || 60, ks.length);
  const i0 = ks.length - N;
  const view = ks.slice(i0);
  const bw = innerW / N;
  const X = i => PL + bw*(i+0.5);
  const sv = a => a ? a.slice(i0) : null;
  cv._geo = { kind:'bar', n:N, i0, bw, PL, innerW, view, ind };

  const ta = s._ta || computeTA(s);                  // 日线口径技术面（箱体/支撑压力与所选周期无关）
  const hasBoll = !!(ov.boll && ind.boll && ind.boll.up);
  const vBollU = hasBoll ? sv(ind.boll.up) : null;
  const vBollM = hasBoll ? sv(ind.boll.mid) : null;
  const vBollD = hasBoll ? sv(ind.boll.dn) : null;
  const vMa5 = ov.ma ? sv(ind.ma5) : null, vMa10 = ov.ma ? sv(ind.ma10) : null;
  const vMa20 = ov.ma ? sv(ind.ma20) : null, vMa60 = ov.ma ? sv(ind.ma60) : null;

  /* ---- 价格轴：以蜡烛高低点为主体，叠加线只有"离得不远"的才纳入，防止一条 MA60 把图压扁 ---- */
  let pLo = Infinity, pHi = -Infinity;
  view.forEach(k=>{ if (k.low < pLo) pLo = k.low; if (k.high > pHi) pHi = k.high; });
  const tol = ((pHi - pLo) || 1) * 0.08;
  const take = v => { if (v == null || !isFinite(v)) return;
    if (v > pLo - tol && v < pHi + tol){ if (v < pLo) pLo = v; if (v > pHi) pHi = v; } };
  [vMa5,vMa10,vMa20,vMa60,vBollU,vBollM,vBollD].forEach(a=> a && a.forEach(take));
  const cost = +s.cost || 0;
  if (ov.cost && cost > 0) take(cost);
  if (ov.box && ta && ta.box20){ take(ta.box20.top); take(ta.box20.bot); }
  let srRes = [], srSup = [];
  if (ov.sr && ta && ta.levels){
    srRes = ta.levels.res; srSup = ta.levels.sup;
    srRes.forEach(l=> take(l.p)); srSup.forEach(l=> take(l.p));
  }
  const rng = (pHi - pLo) || 1;
  pLo -= rng*0.045; pHi += rng*0.045;
  const Y = v => y1 - (v - pLo)/(pHi - pLo) * (y1 - y0);

  // ---- 主图网格 + 右侧价格刻度 ----
  ctx.textAlign = 'left';
  for (let k=0; k<=4; k++){
    const pv = pLo + (pHi-pLo)*k/4, yy = Y(pv);
    ctx.strokeStyle = CH.grid; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(PL, yy+.5); ctx.lineTo(W-PR, yy+.5); ctx.stroke();
    ctx.fillStyle = CH.mute; ctx.fillText(f2(pv), W-PR+5, yy);
  }
  ctx.strokeStyle = CH.grid2;
  ctx.beginPath(); ctx.moveTo(PL, v1+.5); ctx.lineTo(W-PR, v1+.5); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(PL, s1+.5); ctx.lineTo(W-PR, s1+.5); ctx.stroke();

  // ---- 布林通道（先铺底，蜡烛压在上面）----
  if (hasBoll){
    ctx.beginPath();
    let started = false;
    vBollU.forEach((v,i)=>{ if (v==null) return; if (!started){ ctx.moveTo(X(i), Y(v)); started = true; } else ctx.lineTo(X(i), Y(v)); });
    for (let i=vBollD.length-1; i>=0; i--){ const v = vBollD[i]; if (v==null) continue; ctx.lineTo(X(i), Y(v)); }
    ctx.closePath();
    ctx.fillStyle = 'rgba(2,132,199,.07)'; ctx.fill();
  }

  // ---- 蜡烛 ----
  view.forEach((k,i)=>{
    const rise = k.close >= k.open;
    const col = rise ? CH.up : CH.dn;
    const x = X(i), bodyW = Math.max(1.5, bw*0.62);
    ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, Y(k.high)); ctx.lineTo(x, Y(k.low)); ctx.stroke();
    const yo = Y(k.open), yc = Y(k.close);
    const top = Math.min(yo,yc), hgt = Math.max(1, Math.abs(yc-yo));
    if (rise){ ctx.fillStyle = CH.bg; ctx.fillRect(x-bodyW/2, top, bodyW, hgt);
               ctx.strokeRect(x-bodyW/2+.5, top+.5, bodyW-1, hgt-1); }
    else     { ctx.fillRect(x-bodyW/2, top, bodyW, hgt); }
  });

  // ---- 成交量柱 ----
  const vols = view.map(k=>k.vol || 0);
  const vMax = Math.max(...vols, 1);
  view.forEach((k,i)=>{
    const rise = k.close >= k.open;
    const vh = (k.vol||0)/vMax*(hVol-6);
    ctx.fillStyle = rise ? CH.up : CH.dn; ctx.globalAlpha = .6;
    ctx.fillRect(X(i)-Math.max(1,bw*0.32), v1-vh, Math.max(1.2,bw*0.64), vh);
    ctx.globalAlpha = 1;
  });
  const vma5 = sv(ind.vma5);
  if (vma5){
    ctx.strokeStyle = CH.vma; ctx.lineWidth = 1.1; ctx.beginPath();
    let st = false;
    vma5.forEach((v,i)=>{ if (v==null) return; const yy = v1 - v/vMax*(hVol-6);
      if (!st){ ctx.moveTo(X(i), yy); st = true; } else ctx.lineTo(X(i), yy); });
    ctx.stroke();
  }
  ctx.fillStyle = CH.mute; ctx.textAlign = 'left'; ctx.fillText('量', PL+1, v0+8);
  ctx.fillStyle = CH.vma; ctx.fillText('VMA5', PL+18, v0+8);

  // ---- 横线（箱体 / 成本 / 支撑压力 / 现价）----
  const hline = (val, col, dash, label, above, alpha)=>{
    if (val == null || !isFinite(val)) return;
    const yy = Y(val);
    if (yy < y0-2 || yy > y1+2) return;
    ctx.save();
    ctx.strokeStyle = col; ctx.lineWidth = 1; ctx.globalAlpha = alpha || .85;
    ctx.setLineDash(dash || [4,3]);
    ctx.beginPath(); ctx.moveTo(PL, yy+.5); ctx.lineTo(W-PR, yy+.5); ctx.stroke();
    ctx.restore();
    if (label){
      ctx.textAlign = 'left';
      chipText(ctx, label, PL+2, above ? yy-9 : yy+10, col, CH.tagBg);
    }
  };
  if (ov.sr){
    /* 支撑压力线画细虚线、不加文字标签，只把「压1/撑1…」小标签贴在右侧内缘 —— 
       左侧已经被箱顶/箱底/成本/现价四个标签占满了，再挤过去会糊成一片。 */
    const srTag = (l, i, isRes)=>{
      const yy = Y(l.p);
      if (yy < y0-2 || yy > y1+2) return;
      const col = isRes ? CH.sr : CH.dn;
      ctx.save();
      ctx.strokeStyle = col; ctx.lineWidth = 1; ctx.globalAlpha = .5;
      ctx.setLineDash([2,3]);
      ctx.beginPath(); ctx.moveTo(PL, yy+.5); ctx.lineTo(W-PR, yy+.5); ctx.stroke();
      ctx.restore();
      if (i > 1) return;                        // 只标注最近的两档，第三档留给卡片里的明细
      ctx.font = '9.5px ui-monospace,Consolas,monospace';
      const lab = (isRes ? '压' : '撑') + (i+1) + ' ' + f2(l.p);
      const tw = ctx.measureText(lab).width;
      ctx.fillStyle = CH.tagBg;
      ctx.fillRect(W-PR-4-tw, yy-16, tw+7, 14);
      ctx.fillStyle = col; ctx.textAlign = 'left';
      ctx.fillText(lab, W-PR-1-tw, yy-9);
      ctx.font = '11px ui-monospace,Consolas,monospace';
    };
    srSup.forEach((l,i)=> srTag(l, i, false));      // 撑1 = 离现价最近的支撑
    srRes.forEach((l,i)=> srTag(l, i, true));       // 压1 = 离现价最近的压力
  }
  if (ov.box && ta && ta.box20){
    hline(ta.box20.top, CH.box, [5,3], '箱顶 ' + f2(ta.box20.top), true);
    hline(ta.box20.bot, CH.box, [5,3], '箱底 ' + f2(ta.box20.bot), false);
  }
  if (ov.cost && cost > 0) hline(cost, CH.cost, [6,3], '成本 ' + f2(cost), true);

  // ---- 均线 / 布林轨（画在蜡烛之上，交叉关系才看得清）----
  /* yf：可选的自定义纵坐标映射。副图（MACD / RSI）必须传自己的映射函数，
     否则会被当成主图价格去算 Y()，画成贯穿全屏的竖线（这个坑踩过一次）。 */
  const poly = (arr, col, w, dash, yf)=>{
    if (!arr) return;
    const F = yf || Y;
    ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = w || 1.2;
    if (dash) ctx.setLineDash(dash);
    ctx.beginPath();
    let st = false;
    arr.forEach((v,i)=>{ if (v==null) return;
      if (!st){ ctx.moveTo(X(i), F(v)); st = true; } else ctx.lineTo(X(i), F(v)); });
    ctx.stroke(); ctx.restore();
  };
  if (hasBoll){
    poly(vBollU, CH.bollU, 1, [4,3]); poly(vBollD, CH.bollU, 1, [4,3]);
    poly(vBollM, CH.bollM, 1.1, [4,3]);
  }
  poly(vMa5, CH.ma5, 1.2); poly(vMa10, CH.ma10, 1.2);
  poly(vMa20, CH.ma20, 1.2); poly(vMa60, CH.ma60, 1.2);

  const lastClose = view[view.length-1].close;
  hline(lastClose, lastClose >= +s.prevClose ? CH.up : CH.dn, [2,2], '现价 ' + f2(lastClose), true);

  // ---- 副图：MACD 或 RSI ----
  const hs = _hover[cv.id];
  const hi = (hs != null && hs >= 0 && hs < N) ? hs : -1;

  if (subKind === 'rsi'){
    const r6 = sv(ind.rsi6), r12 = sv(ind.rsi12), r24 = sv(ind.rsi24);
    const RY = v => s1 - (Math.max(0, Math.min(100, v)))/100*(s1-s0);
    [30,50,70].forEach(v=>{
      ctx.strokeStyle = v===50 ? CH.grid2 : CH.gridSub; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(PL, RY(v)+.5); ctx.lineTo(W-PR, RY(v)+.5); ctx.stroke();
      ctx.fillStyle = CH.mute; ctx.textAlign = 'left'; ctx.fillText(String(v), W-PR+5, RY(v));
    });
    // 超买 / 超卖带
    ctx.globalAlpha = .07; ctx.fillStyle = CH.up; ctx.fillRect(PL, RY(100), innerW, RY(70)-RY(100));
    ctx.fillStyle = CH.dn; ctx.fillRect(PL, RY(30), innerW, RY(0)-RY(30));
    ctx.globalAlpha = 1;
    poly(r6, CH.ma5, 1.2, null, RY); poly(r12, CH.ma10, 1.2, null, RY); poly(r24, CH.ma20, 1.2, null, RY);
    ctx.textAlign = 'left'; ctx.fillStyle = CH.mute; ctx.fillText('RSI(6/12/24)', PL+1, s0+8);
  } else {
    const md = ind.macd;
    const difS = md ? sv(md.dif) : null, deaS = md ? sv(md.dea) : null, barS = md ? sv(md.bar) : null;
    if (difS){
      const span = Math.max(...[...difS, ...deaS, ...barS].map(v=> Math.abs(v||0)), 0.01)*1.15;
      const yMid = (s0+s1)/2;
      const MY = v => yMid - v/span*((s1-s0)/2 - 2);
      ctx.strokeStyle = CH.grid2; ctx.beginPath(); ctx.moveTo(PL, yMid+.5); ctx.lineTo(W-PR, yMid+.5); ctx.stroke();
      view.forEach((k,i)=>{
        const v = barS[i]; if (v == null) return;
        const yy = MY(v);
        ctx.fillStyle = v >= 0 ? CH.up : CH.dn; ctx.globalAlpha = .55;
        ctx.fillRect(X(i)-Math.max(1,bw*0.3), Math.min(yy,yMid), Math.max(1,bw*0.6), Math.abs(yy-yMid));
        ctx.globalAlpha = 1;
      });
      poly(difS, CH.ma5, 1.3, null, MY); poly(deaS, CH.ma10, 1.3, null, MY);
      ctx.textAlign = 'left'; ctx.fillStyle = CH.mute; ctx.fillText('MACD(12,26,9)', PL+1, s0+8);
    }
  }

  // ---- 底部时间刻度 ----
  ctx.textAlign = 'center'; ctx.fillStyle = CH.mute;
  const dlab = k => p === 'day' || p === 'week' || p === 'month' ? String(k.date).slice(2, 10)
                : String(k.date).slice(8,10) + ':' + String(k.date).slice(10,12);
  [0, Math.floor(N/2), N-1].forEach(i=>{ if (view[i]) ctx.fillText(dlab(view[i]), X(i), H-7); });

  // ---- 悬停十字光标 ----
  if (hi >= 0){
    const k = view[hi];
    ctx.save();
    ctx.strokeStyle = '#66707c'; ctx.lineWidth = 1; ctx.setLineDash([3,3]);
    ctx.beginPath(); ctx.moveTo(X(hi)+.5, y0); ctx.lineTo(X(hi)+.5, s1); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(PL, Y(k.close)+.5); ctx.lineTo(W-PR, Y(k.close)+.5); ctx.stroke();
    ctx.restore();
  }

  // ---- 顶部信息条：第 1 行 OHLC + 量额，第 2 行各指标在该根上的取值 ----
  const hv = hi >= 0 ? view[hi] : view[view.length-1];
  const hj = hi >= 0 ? hi : view.length-1;
  const chg = (hv.close - hv.open)/hv.open*100;
  const volTxt = hv.vol >= 10000
    ? (hv.vol/10000).toFixed(isNarrow ? 1 : 2) + (isNarrow ? '万' : '万手')
    : (hv.vol||0) + (isNarrow ? '' : '手');
  const row1 = isNarrow
    ? `${dlab(hv)} 开${f2(hv.open)} 高${f2(hv.high)} 低${f2(hv.low)} 收${f2(hv.close)} ${pct(chg)} 量${volTxt}`
    : dlab(hv) + '  开' + f2(hv.open) + ' 高' + f2(hv.high) + ' 低' + f2(hv.low) + ' 收' + f2(hv.close)
      + '  ' + pct(chg) + '  量' + volTxt;
  const g = (arr)=> arr ? arr[hj] : null;
  const p2 = [];
  if (ov.ma) p2.push('MA5 ' + nf(g(ind.ma5)), 'MA10 ' + nf(g(ind.ma10)), 'MA20 ' + nf(g(ind.ma20)), 'MA60 ' + nf(g(ind.ma60)));
  if (hasBoll) p2.push('BOLL ' + nf(g(ind.boll.dn)) + '/' + nf(g(ind.boll.mid)) + '/' + nf(g(ind.boll.up)));
  if (ind.rsi6) p2.push('RSI6 ' + nf(g(ind.rsi6),1), 'RSI12 ' + nf(g(ind.rsi12),1));
  if (ind.macd) p2.push('DIF ' + nf(g(ind.macd.dif),3), 'DEA ' + nf(g(ind.macd.dea),3));
  const row2 = p2.join('  ');
  ctx.textAlign = 'left';
  chipText(ctx, row1, PL, 12, hv.close >= hv.open ? CH.up : CH.dn, CH.tagBg, W - PL - 4);
  // 第二行：按可用宽度自适应取舍 —— 宁可少显示两项，也不要让文字溢出画布被裁掉
  if (row2){
    const parts = p2.slice();
    let line = '';
    for (let i=0;i<parts.length;i++){
      const t = line ? line + '  ' + parts[i] : parts[i];
      if (ctx.measureText(t).width > W - PL - 12) break;
      line = t;
    }
    if (line) chipText(ctx, line, PL, 27, CH.mute, CH.tagBg, W - PL - 4);
  }
}

/* ===================== 分时图 =====================
   分时图自成一套坐标系：以昨收为中轴上下对称，右侧刻度同时看得到价格与涨跌幅，
   分时均价线（权威算法：累计成交额 ÷ 累计成交量）是判断"强于/弱于大盘"的关键线。
   支持叠加：持仓成本线、做T保本线、做T低吸/高抛点、主力出货风险雷达。 */
function drawRt(cv, s, min, ctx, L){
  const { W, H, PL, PR, y0, y1, v0, v1, s0, s1, innerW } = L;
  const pts = (min && min.pts) || [];
  if (pts.length < 5){
    cv._geo = null;
    ctx.fillStyle = CH.mute; ctx.textAlign = 'center';
    ctx.fillText(min ? '今日暂无分时数据（非交易日或停牌）' : '正在取数…', W/2, H/2);
    return;
  }
  const prev = (min.prev || +s.prevClose || pts[0].price);

  // 分时做T叠加开关与保本价准备（新增默认开启的五档盘口 book 与大盘对比线 bench）
  const ovRt = Object.assign({ book: 1, bench: 1, cost: 1, be: 1, zones: 1, signal: 1, actual: 1, radar: 1 }, s.ovRt || {});
  s.ovRt = ovRt;
  const cost = +s.cost || 0;
  let bePrice = +s.bePrice || 0;
  if (!bePrice && cost > 0) {
    try {
      const res = calcTBreakeven({ mode: 'BUY', entryPx: cost, qty: 1000, commRate: 0.00025, hasMin5: true });
      bePrice = res.targetPx;
      s.bePrice = bePrice;
    } catch (_) {}
  }

  // 标准 241 分钟固定槽位映射（09:30=0, 11:30/13:00=120, 15:00=240）
  const ptSlots = pts.map((p, idx) => {
    const sl = hhmmToSlot241(p.t);
    return Number.isFinite(sl) ? sl : Math.min(240, idx);
  });
  const lastSlot = ptSlots[ptSlots.length - 1] ?? 0;

  // 解析同期基准指数分时涨跌幅序列（按 241 槽位对齐）
  const benchRaw = min && min.bench && Array.isArray(min.bench.pts) && min.bench.prev > 0 ? min.bench : null;
  const benchName = benchRaw ? (benchRaw.name || '大盘') : '';
  const benchSlotPct = {};
  const benchDrawPts = [];
  let benchMaxAbsPct = 0;
  if (benchRaw) {
    const bPrev = +benchRaw.prev;
    benchRaw.pts.forEach((bp) => {
      const bSl = hhmmToSlot241(bp.t);
      if (!Number.isFinite(bSl) || bSl > lastSlot + 2 || !(bp.price > 0)) return;
      const bPct = (bp.price - bPrev) / bPrev;
      benchSlotPct[bSl] = bPct;
      benchDrawPts.push({ slot: bSl, pct: bPct });
      if (Math.abs(bPct) > benchMaxAbsPct) benchMaxAbsPct = Math.abs(bPct);
    });
  }

  const lastPtRef = pts[pts.length - 1];
  const tradeLogsRef = s._rtTradeLogs || [];
  const rtCacheKey = [
    s.code || '',
    min?.date || '',
    pts.length,
    lastPtRef?.t || '',
    lastPtRef?.price || 0,
    lastPtRef?.vol || 0,
    prev,
    +s.price || 0,
    +s.avg || 0,
    +s.stopPrice || 0,
    +s.shares || 0,
    (s._ks && s._ks.length) || 0,
    tradeLogsRef.length,
    s._vm?.at || 0,
    s._t || '',
    benchRaw?.pts?.length || 0,
  ].join('|');

  let rtBundle;
  let radar;
  let cachedObvInfo = null;
  if (s._rtDrawCache && s._rtDrawCache.key === rtCacheKey) {
    rtBundle = s._rtDrawCache.rtBundle;
    radar = s._rtDrawCache.radar;
    cachedObvInfo = s._rtDrawCache.obvInfo;
  } else {
    radar = analyzeIntradayDistribution(pts, prev, s);
    rtBundle = computeRtTradeOverlays(s, pts, prev, tradeLogsRef, { sessionDate: min?.date || '', radar });
    s._rtDrawCache = { key: rtCacheKey, rtBundle, radar, obvInfo: null };
  }
  const { zones, staticAnchors, points: recPoints, actualMarkers } = rtBundle;

  let mx = 0.002;
  pts.forEach(p=>{
    const d1 = Math.abs(p.price - prev)/prev, d2 = Math.abs(p.avg - prev)/prev;
    if (d1 > mx) mx = d1; if (d2 > mx) mx = d2;
  });
  if (ovRt.bench && benchMaxAbsPct > mx && benchMaxAbsPct < 0.10) {
    mx = Math.max(mx, benchMaxAbsPct);
  }

  // 仅当成本/保本价或推荐买卖区距昨收未显著超出分时波动时，才轻微外扩纵轴（避免远距线压扁分时曲线）
  const maybeStretchMx = (pxVal, maxRatioLimit = 1.35) => {
    if (!(pxVal > 0 && prev > 0)) return;
    const d = Math.abs(pxVal - prev) / prev;
    if (d < 0.18 && d > mx && d <= mx * maxRatioLimit) mx = d;
  };
  if (ovRt.cost && cost > 0) {
    const dCost = Math.abs(cost - prev) / prev;
    if (dCost < 0.18 && dCost > mx && dCost <= mx * 1.45) mx = dCost;
  }
  if (ovRt.be && bePrice > 0) {
    const dBe = Math.abs(bePrice - prev) / prev;
    if (dBe < 0.18 && dBe > mx && dBe <= mx * 1.45) mx = dBe;
  }
  if (ovRt.zones) {
    if (!zones.buyLocked) maybeStretchMx(zones.buyHi, 1.35);
    maybeStretchMx(zones.sellLo, 1.35);
  }

  mx = Math.min(0.2, Math.ceil(mx*100*1.12)/100);      // 上下各留 12% 余量，上限 20%（防止极端值压扁）
  const yHi = prev*(1+mx), yLo = prev*(1-mx);
  const Y = v => y1 - (v-yLo)/(yHi-yLo)*(y1-y0);
  const XSlot = sl => PL + (Math.max(0, Math.min(240, sl)) / 240) * innerW;
  const X = i => XSlot(ptSlots[i]);
  cv._geo = { kind:'line', n:pts.length, PL, PR, innerW, pts, ptSlots, prev, y0, y1, yLo, yHi, recPoints };

  // 记录超出分时主图可视范围的推荐区间提示
  const displayStopPx = zones.buyLocked && staticAnchors?.stopPx > zones.stopPx
    ? staticAnchors.stopPx
    : zones.stopPx;
  const outOfView = [];
  if (!zones.buyLocked && zones.buyHi > 0 && zones.buyHi < yLo) outOfView.push(`买区¥${f2(zones.buyLo || zones.buyHi)}~${f2(zones.buyHi)}(低于视口)`);
  if (zones.sellLo > 0 && zones.sellLo > yHi) outOfView.push(`卖区¥${f2(zones.sellLo)}~${f2(zones.sellHi || zones.sellLo)}(高于视口)`);
  if (displayStopPx > 0 && displayStopPx < yLo) outOfView.push(`止损¥${f2(displayStopPx)}(低于视口)`);
  rtBundle.outOfView = outOfView;

  // 计算最新超额 Alpha（个股涨跌幅 - 同期指数涨跌幅）
  const lastPt = pts[pts.length - 1];
  const latestStockPct = prev > 0 ? ((lastPt.price - prev) / prev) * 100 : 0;
  let latestBenchPct = null;
  if (benchDrawPts.length > 0) {
    latestBenchPct = benchDrawPts[benchDrawPts.length - 1].pct * 100;
  }
  const latestAlpha = latestBenchPct !== null ? +(latestStockPct - latestBenchPct).toFixed(2) : null;
  rtBundle.benchName = benchName;
  rtBundle.benchPct = latestBenchPct !== null ? +latestBenchPct.toFixed(2) : null;
  rtBundle.alphaPct = latestAlpha;
  s._rtSignals = rtBundle;

  // 1) 固定时段纵向网格线 + 11:30/13:00 午盘休市分界中轴
  [60, 120, 180].forEach((sl) => {
    const sx = Math.round(XSlot(sl)) + 0.5;
    ctx.save();
    if (sl === 120) {
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
    } else {
      ctx.strokeStyle = CH.gridSub;
      ctx.lineWidth = 1;
    }
    ctx.beginPath();
    ctx.moveTo(sx, y0);
    ctx.lineTo(sx, s1);
    ctx.stroke();
    ctx.restore();
  });

  // 2) 横向价格网格 + 右侧防重叠价格/涨跌幅刻度
  const curY = Y(lastPt.price);
  ctx.textAlign = 'left';
  for (let k=-2; k<=2; k++){
    const pv = prev*(1 + mx*k/2), yy = Y(pv);
    ctx.strokeStyle = k === 0 ? '#cbd5e1' : CH.grid; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(PL, yy+.5); ctx.lineTo(W-PR, yy+.5); ctx.stroke();
    // 若该刻度与最新现价右轴胶囊距离过近（<15px），让位给现价实时标签，杜绝右轴叠字
    if (Math.abs(yy - curY) < 15 && lastSlot < 239) continue;
    ctx.fillStyle = k === 0 ? CH.txt : CH.mute;
    ctx.fillText(f2(pv), W-PR+5, yy - 4);
    ctx.fillStyle = k === 0 ? CH.mute : (pv >= prev ? CH.up : CH.dn);
    ctx.fillText((k>0?'+':'') + (k*mx/2*100).toFixed(2) + '%', W-PR+5, yy + 7);
  }

  // 绘制推荐买卖区间带 & 止损线（买区被均线反压/破位锁定时隐藏红色买带，杜绝误导抄底）
  if (ovRt.zones) {
    if (!zones.buyLocked && zones.buyHi > 0 && zones.buyHi >= yLo && (zones.buyLo || zones.buyHi) <= yHi) {
      const topVal = Math.min(yHi, zones.buyHi);
      const botVal = Math.max(yLo, zones.buyLo > 0 ? zones.buyLo : zones.buyHi * 0.992);
      const yTop = Y(topVal);
      const yBot = Y(botVal);
      ctx.save();
      ctx.fillStyle = 'rgba(220, 38, 38, 0.055)';
      ctx.fillRect(PL, yTop, innerW, Math.max(4, yBot - yTop));
      ctx.strokeStyle = 'rgba(220, 38, 38, 0.55)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(PL, yTop + 0.5);
      ctx.lineTo(W - PR, yTop + 0.5);
      ctx.stroke();
      ctx.restore();
    }

    if (zones.sellLo > 0 && zones.sellLo <= yHi && (zones.sellHi || zones.sellLo) >= yLo) {
      const botVal = Math.max(yLo, zones.sellLo);
      const topVal = Math.min(yHi, zones.sellHi > 0 ? zones.sellHi : zones.sellLo * 1.008);
      const yTop = Y(topVal);
      const yBot = Y(botVal);
      ctx.save();
      ctx.fillStyle = 'rgba(22, 163, 74, 0.055)';
      ctx.fillRect(PL, yTop, innerW, Math.max(4, yBot - yTop));
      ctx.strokeStyle = 'rgba(22, 163, 74, 0.55)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(PL, yBot + 0.5);
      ctx.lineTo(W - PR, yBot + 0.5);
      ctx.stroke();
      ctx.restore();
    }

    if (displayStopPx > 0 && displayStopPx >= yLo && displayStopPx <= yHi) {
      const ys = Y(displayStopPx);
      ctx.save();
      ctx.strokeStyle = 'rgba(180, 83, 9, 0.72)';
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(PL, ys + 0.5);
      ctx.lineTo(W - PR, ys + 0.5);
      ctx.stroke();
      ctx.restore();
    }
  }

  // 3) 同期大盘/板块基准对比虚线（将指数涨跌幅等比投射到昨收中轴坐标系，直观看出个股抗跌/领涨剪刀差）
  if (ovRt.bench && benchDrawPts.length >= 2) {
    ctx.save();
    ctx.strokeStyle = '#64748b';
    ctx.lineWidth = 1.25;
    ctx.setLineDash([4, 3]);
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    benchDrawPts.forEach((bp, idx) => {
      const eqPx = Math.max(yLo, Math.min(yHi, prev * (1 + bp.pct)));
      const bx = XSlot(bp.slot);
      const by = Y(eqPx);
      if (idx === 0) ctx.moveTo(bx, by);
      else ctx.lineTo(bx, by);
    });
    ctx.stroke();
    ctx.restore();
  }

  // 4) 价格线（相对昨收的红绿）+ 昨收中轴淡填充
  const lineCol = lastPt.price >= prev ? CH.up : CH.dn;
  ctx.beginPath();
  pts.forEach((p,i)=>{ const yy = Y(p.price); if (i === 0) ctx.moveTo(X(i), yy); else ctx.lineTo(X(i), yy); });
  ctx.strokeStyle = lineCol; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.lineTo(X(pts.length-1), Y(prev)); ctx.lineTo(X(0), Y(prev)); ctx.closePath();
  ctx.fillStyle = lineCol; ctx.globalAlpha = .07; ctx.fill(); ctx.globalAlpha = 1;

  // 5) 分时均价线（VWAP）
  ctx.beginPath();
  pts.forEach((p,i)=>{ const yy = Y(p.avg); if (i === 0) ctx.moveTo(X(i), yy); else ctx.lineTo(X(i), yy); });
  ctx.strokeStyle = CH.avg; ctx.lineWidth = 1.3; ctx.stroke();

  // 6) 盘中最新现价水平延伸虚线 + 末端呼吸光晕圆点 + 右轴独立现价胶囊
  if (lastPt.price >= yLo && lastPt.price <= yHi) {
    const lx = X(pts.length - 1);
    ctx.save();
    ctx.strokeStyle = lineCol;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(lx, curY + 0.5);
    ctx.lineTo(W - PR, curY + 0.5);
    ctx.stroke();
    ctx.restore();

    if (lastSlot < 239) {
      ctx.save();
      ctx.fillStyle = lastPt.price >= prev ? 'rgba(211, 47, 47, 0.22)' : 'rgba(10, 127, 66, 0.22)';
      ctx.beginPath();
      ctx.arc(lx, curY, 6.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = lineCol;
      ctx.beginPath();
      ctx.arc(lx, curY, 3.0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      const safeCurTagY = Math.max(y0 + 9, Math.min(y1 - 9, curY));
      chipText(ctx, f2(lastPt.price), W - PR + 2, safeCurTagY, '#ffffff', lineCol);
    }
  }

  // 7) 持仓成本线与做T保本线（采用内侧右缘防碰撞排布，彻底告别与右轴刻度叠字）
  const innerRefTags = [];
  if (ovRt.cost && cost > 0 && cost >= yLo && cost <= yHi) {
    const yy = Y(cost);
    ctx.save();
    ctx.strokeStyle = CH.cost;
    ctx.lineWidth = 1.15;
    ctx.setLineDash([5, 3]);
    ctx.beginPath(); ctx.moveTo(PL, yy + 0.5); ctx.lineTo(W - PR, yy + 0.5); ctx.stroke();
    ctx.restore();
    innerRefTags.push({ yy, text: `持仓 ¥${f2(cost)}`, bg: CH.cost });
  }

  if (ovRt.be && bePrice > 0 && bePrice >= yLo && bePrice <= yHi) {
    const yy = Y(bePrice);
    ctx.save();
    ctx.strokeStyle = '#d97706';
    ctx.lineWidth = 1.15;
    ctx.setLineDash([3, 2]);
    ctx.beginPath(); ctx.moveTo(PL, yy + 0.5); ctx.lineTo(W - PR, yy + 0.5); ctx.stroke();
    ctx.restore();
    innerRefTags.push({ yy, text: `保本 ¥${f2(bePrice)}`, bg: '#d97706' });
  }

  if (innerRefTags.length > 0) {
    innerRefTags.sort((a, b) => a.yy - b.yy);
    const minGap = 17;
    for (let i = 0; i < innerRefTags.length; i++) {
      innerRefTags[i].drawY = Math.max(y0 + 9, Math.min(y1 - 9, innerRefTags[i].yy));
      if (i > 0 && innerRefTags[i].drawY - innerRefTags[i - 1].drawY < minGap) {
        innerRefTags[i].drawY = Math.min(y1 - 9, innerRefTags[i - 1].drawY + minGap);
      }
    }
    if (innerRefTags.length === 2 && innerRefTags[1].drawY - innerRefTags[0].drawY < minGap) {
      innerRefTags[0].drawY = Math.max(y0 + 9, innerRefTags[1].drawY - minGap);
    }
    innerRefTags.forEach((tg) => {
      const tw = ctx.measureText(tg.text).width + 7;
      const tx = Math.max(PL + 4, W - PR - tw - 4);
      if (Math.abs(tg.drawY - tg.yy) >= 2) {
        ctx.save();
        ctx.strokeStyle = tg.bg;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(tx + tw, tg.drawY);
        ctx.lineTo(W - PR - 1, tg.yy);
        ctx.stroke();
        ctx.restore();
      }
      chipText(ctx, tg.text, tx, tg.drawY, '#fff', tg.bg);
    });
  }

  // 8) 绘制动态推荐买卖点（纯净红点=买点 / 绿点=卖点；实心=右侧确认锁定，空心带光晕=预备试探）
  if (ovRt.signal && recPoints.length > 0) {
    recPoints.forEach((sig) => {
      const px = X(sig.idx);
      const py = Y(sig.px);
      const isBuy = sig.type === 'BUY';
      const col = isBuy ? '#dc2626' : '#16a34a';
      ctx.save();
      if (sig.confirmed) {
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(px, py, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.4;
        ctx.stroke();
      } else {
        ctx.fillStyle = isBuy ? 'rgba(220, 38, 38, 0.22)' : 'rgba(22, 163, 74, 0.22)';
        ctx.beginPath();
        ctx.arc(px, py, 7.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(px, py, 4.3, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = col;
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      ctx.restore();
    });
  }

  // 9) 绘制今日实盘已成交买卖点（红菱形=实盘买 / 绿菱形=实盘卖，金边区分）
  if (ovRt.actual && actualMarkers.length > 0) {
    let fallbackIdx = 0;
    actualMarkers.forEach((mk) => {
      const isBuy = mk.side === 'B';
      const fill = isBuy ? '#b91c1c' : '#15803d';
      if (mk.idx >= 0) {
        const px = X(mk.idx);
        const rawY = Y(mk.px);
        const py = Math.max(y0 + 8, Math.min(y1 - 8, rawY));
        ctx.save();
        ctx.fillStyle = fill;
        ctx.strokeStyle = '#fef08a';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(px, py - 5.5);
        ctx.lineTo(px + 5.5, py);
        ctx.lineTo(px, py + 5.5);
        ctx.lineTo(px - 5.5, py);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      } else if (mk.px >= yLo && mk.px <= yHi) {
        const py = Y(mk.px);
        ctx.save();
        ctx.strokeStyle = fill;
        ctx.lineWidth = 1.1;
        ctx.setLineDash([5, 3]);
        ctx.beginPath();
        ctx.moveTo(PL, py + 0.5);
        ctx.lineTo(W - PR, py + 0.5);
        ctx.stroke();
        ctx.restore();
        const tagY = Math.max(y0 + 10, Math.min(y1 - 10, py + (fallbackIdx % 2 === 0 ? -7 : 7)));
        chipText(ctx, `${mk.side}¥${f2(mk.px)}`, PL + 2, tagY, '#fff', fill);
        fallbackIdx += 1;
      }
    });
  }

  const isNarrow = W < 460;
  s._distRadar = radar;
  let radarBadgeW = 0;
  if (ovRt.radar && !isNarrow) {
    radarBadgeW = ctx.measureText(radar.badge).width + 12;
    chipText(ctx, radar.badge, W - PR - radarBadgeW, 12, radar.color, radar.bg);
  }

  // 10) 成交量柱（按 241 分钟标准栅格宽度绘制，避免早盘柱体失真变胖）
  const vMax = Math.max(...pts.map(p=>p.vol), 1);
  const unitBarW = Math.max(1.1, (innerW / 241) * 0.72);
  pts.forEach((p,i)=>{
    const pp = i > 0 ? pts[i-1].price : prev;
    const vh = p.vol/vMax*(v1-v0-4);
    ctx.fillStyle = p.price >= pp ? CH.up : CH.dn; ctx.globalAlpha = .62;
    ctx.fillRect(X(i)-unitBarW/2, v1-vh, unitBarW, vh);
    ctx.globalAlpha = 1;
  });
  ctx.fillStyle = CH.mute; ctx.textAlign = 'left'; ctx.fillText('分时量', PL+1, v0+8);

  // 11) 第 2 副图位：支持一键切换「分时OBV能量潮先行（默认）」与「放量倍数（÷前5日同刻均量）」
  ctx.strokeStyle = CH.grid2; ctx.beginPath(); ctx.moveTo(PL, s1+.5); ctx.lineTo(W-PR, s1+.5); ctx.stroke();
  const rtSub = s.rtSub || 'obv';
  if (rtSub === 'obv') {
    const is20 = String(s.code || '').startsWith('30') || String(s.code || '').startsWith('68');
    let obvInfo = cachedObvInfo;
    if (!obvInfo) {
      obvInfo = buildIntradayObvSeries(pts, prev, +s.avg || prev, is20);
      if (s._rtDrawCache && s._rtDrawCache.key === rtCacheKey) {
        s._rtDrawCache.obvInfo = obvInfo;
      }
    }
    const obvArr = obvInfo.obv;
    const ema10 = obvInfo.ema10;
    const allVals = [...obvArr, ...ema10, 0];
    let oMin = Math.min(...allVals);
    let oMax = Math.max(...allVals);
    if (oMax - oMin < 10) { oMax += 10; oMin -= 10; }
    const padO = (oMax - oMin) * 0.12;
    oMin -= padO;
    oMax += padO;
    const OY = v => (s1 - 3) - ((v - oMin) / ((oMax - oMin) || 1)) * ((s1 - 3) - (s0 + 14));

    // 零轴与前高突破颈线
    if (0 >= oMin && 0 <= oMax) {
      const yZero = OY(0);
      ctx.strokeStyle = CH.grid2;
      ctx.beginPath(); ctx.moveTo(PL, yZero + 0.5); ctx.lineTo(W - PR, yZero + 0.5); ctx.stroke();
    }
    if (pts.length >= 18 && obvInfo.priorMax >= oMin && obvInfo.priorMax <= oMax) {
      const yPrior = OY(obvInfo.priorMax);
      ctx.save();
      ctx.strokeStyle = obvInfo.obvNewHigh ? 'rgba(220, 38, 38, 0.55)' : '#cbd5e1';
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(PL, yPrior + 0.5); ctx.lineTo(W - PR, yPrior + 0.5); ctx.stroke();
      ctx.restore();
    }

    // 近15分钟窄幅箱体横盘蓄势/暗出高亮底色
    if (obvInfo.isTightBox && pts.length >= 15) {
      const xStart = X(Math.max(0, pts.length - 15));
      const xEnd = X(pts.length - 1);
      ctx.save();
      ctx.fillStyle = obvInfo.winObvNetRatio >= 0
        ? 'rgba(249, 115, 22, 0.10)'
        : 'rgba(16, 185, 129, 0.10)';
      ctx.fillRect(xStart, s0 + 13, Math.max(6, xEnd - xStart), s1 - s0 - 15);
      ctx.restore();
    }

    // EMA10 慢线 + 实时 OBV 主曲线
    if (ema10.length >= 2) {
      ctx.save();
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ema10.forEach((v, i) => { const yy = OY(v); if (i === 0) ctx.moveTo(X(i), yy); else ctx.lineTo(X(i), yy); });
      ctx.stroke();
      ctx.restore();
    }
    const curObv = obvArr[obvArr.length - 1] || 0;
    const curEma = ema10[ema10.length - 1] || 0;
    const obvCol = curObv >= curEma ? '#dc2626' : '#0891b2';
    ctx.save();
    ctx.strokeStyle = obvCol;
    ctx.lineWidth = 1.45;
    ctx.beginPath();
    obvArr.forEach((v, i) => { const yy = OY(v); if (i === 0) ctx.moveTo(X(i), yy); else ctx.lineTo(X(i), yy); });
    ctx.stroke();
    if (obvInfo.obvNewHigh) {
      const lx = X(pts.length - 1);
      const ly = OY(curObv);
      ctx.fillStyle = '#dc2626';
      ctx.beginPath(); ctx.arc(lx, ly, 3.2, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();

    // 右轴手数刻度
    const fmtObv = v => {
      const abs = Math.abs(v);
      const sg = v > 0 ? '+' : v < 0 ? '-' : '';
      if (abs >= 10000) return sg + (abs / 10000).toFixed(1) + '万';
      return sg + Math.round(abs);
    };
    ctx.fillStyle = CH.mute; ctx.textAlign = 'left';
    ctx.fillText(fmtObv(oMax - padO), W - PR + 4, s0 + 18);
    ctx.fillText(fmtObv(oMin + padO), W - PR + 4, s1 - 8);

    const obvHead = isNarrow
      ? '分时OBV(橙EMA10·虚线前高)'
      : '分时OBV能量潮（红/青=累计主动量，橙线=EMA10，虚线=前高颈线）';
    ctx.fillStyle = CH.mute;
    ctx.fillText(obvHead, PL + 1, s0 + 8);
    if (obvInfo.isTightBox && obvInfo.obvNewHigh) {
      const tagTxt = '🚀 窄幅蓄势·OBV先行新高';
      const tw = ctx.measureText(tagTxt).width + 8;
      chipText(ctx, tagTxt, Math.max(PL + 4, W - PR - tw - 4), s0 + 8, '#b91c1c', '#fee2e2');
    } else if (obvInfo.isTightBox && obvInfo.obvNewLow) {
      const tagTxt = '⚠️ 横盘OBV暗中下沉';
      const tw = ctx.measureText(tagTxt).width + 8;
      chipText(ctx, tagTxt, Math.max(PL + 4, W - PR - tw - 4), s0 + 8, '#047857', '#d1fae5');
    }
  } else {
    const _vslots = (s._vm && s._vm.ok && s._vm.slots) ? s._vm.slots : null;
    const avgV = pts.reduce((a,p)=>a+p.vol,0)/pts.length || 1;
    const expCache = {};
    const expOf = t => {
      if (!_vslots) return avgV;
      if (expCache[t] != null) return expCache[t];
      const mm = (+t.slice(0,2))*60 + (+t.slice(2,4));
      const slotKey = typeof m5Slot === 'function' ? m5Slot(mm) : null;
      const bv = (slotKey && _vslots) ? _vslots[slotKey] : 0;
      return (expCache[t] = (bv > 0 ? bv/5 : avgV));
    };
    const ratioOf = p => { const e = expOf(p.t); return e > 0 ? p.vol/e : 0; };
    const rMax = Math.max(3, Math.ceil(Math.max(...pts.map(ratioOf))));
    const RY2 = r => s1 - Math.min(r, rMax)/rMax*(s1-s0);
    [1, 2, 3].forEach(r=>{
      if (r > rMax) return;
      ctx.strokeStyle = r === 1 ? CH.gridMid : CH.gridSub;
      ctx.beginPath(); ctx.moveTo(PL, RY2(r)+.5); ctx.lineTo(W-PR, RY2(r)+.5); ctx.stroke();
      ctx.fillStyle = r === 1 ? CH.txt : CH.mute; ctx.textAlign='left';
      ctx.fillText(r + '×', W-PR+5, RY2(r));
    });
    pts.forEach((p,i)=>{
      const r = ratioOf(p), yy = RY2(r), pp = i > 0 ? pts[i-1].price : prev;
      ctx.fillStyle = p.price >= pp ? CH.up : CH.dn; ctx.globalAlpha = .52;
      ctx.fillRect(X(i)-unitBarW/2, yy, unitBarW, s1-yy);
      ctx.globalAlpha = 1;
    });
    ctx.fillStyle = CH.mute; ctx.textAlign = 'left';
    const subTitle = isNarrow
      ? (_vslots ? '放量倍数(÷5日同刻均量, 1×常态)' : '放量倍数(÷当日均量)')
      : (_vslots ? '放量倍数（该分钟量 ÷ 前5日同一时段均量，1× = 常态）'
                 : '放量倍数（该分钟量 ÷ 当日均量 —— 早盘天然偏高，基准未取到）');
    ctx.fillText(subTitle, PL+1, s0+8);
  }

  // 12) 固定全天时间轴刻度（无论早盘几点，始终展示 09:30 ~ 11:30/13:00 ~ 15:00 全天比例）
  const sessionTicks = isNarrow
    ? [
        { slot: 0, label: '09:30', align: 'left' },
        { slot: 120, label: '11:30/13:00', align: 'center' },
        { slot: 240, label: '15:00', align: 'right' },
      ]
    : [
        { slot: 0, label: '09:30', align: 'left' },
        { slot: 60, label: '10:30', align: 'center' },
        { slot: 120, label: '11:30/13:00', align: 'center' },
        { slot: 180, label: '14:00', align: 'center' },
        { slot: 240, label: '15:00', align: 'right' },
      ];
  ctx.fillStyle = CH.mute;
  sessionTicks.forEach((tk) => {
    ctx.textAlign = tk.align;
    const tx = tk.align === 'left' ? PL + 2 : tk.align === 'right' ? W - PR - 2 : XSlot(tk.slot);
    ctx.fillText(tk.label, tx, H - 7);
  });

  // 13) 悬停 / 触屏十字准星 + 信号圆点原因浮窗气泡
  const hs = _hover[cv.id];
  const hi = (hs != null && hs >= 0 && hs < pts.length) ? hs : -1;
  const nearSig = hi >= 0 ? recPoints.find(sp => Math.abs(sp.idx - hi) <= 4) : null;
  const nearAct = hi >= 0 ? actualMarkers.find(am => am.idx >= 0 && Math.abs(am.idx - hi) <= 4) : null;

  if (hi >= 0){
    const p = pts[hi];
    const hx = X(hi);
    const hy = Y(p.price);
    ctx.save(); ctx.strokeStyle = '#66707c'; ctx.lineWidth = 1; ctx.setLineDash([3,3]);
    ctx.beginPath(); ctx.moveTo(hx+.5, y0); ctx.lineTo(hx+.5, s1); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(PL, hy+.5); ctx.lineTo(W-PR, hy+.5); ctx.stroke();
    ctx.restore();

    // 当光标靠近推荐买卖圆点或实盘成交点时，在圆点旁弹出高对比度信号原因浮窗
    if (nearSig || nearAct) {
      const targetSig = nearSig;
      const sx = targetSig ? X(targetSig.idx) : X(nearAct.idx);
      const sy = targetSig ? Y(targetSig.px) : Y(nearAct.px);
      const isBuy = targetSig ? targetSig.type === 'BUY' : nearAct.side === 'B';
      const accentCol = isBuy ? '#dc2626' : '#15803d';
      const line1 = targetSig
        ? `${targetSig.confirmed ? '● 锁定确认' : '◐ 实时试探'}${isBuy ? '买点' : '卖点'} ¥${f2(targetSig.px)}`
        : `◆ 实盘已成交${isBuy ? '买入' : '卖出'} ¥${f2(nearAct.px)} (${nearAct.qty || 0}股)`;
      const line2 = targetSig
        ? `${targetSig.reason}${isNarrow ? '' : ' · 点击圆点快捷带单'}`
        : `${nearAct.dir || '成交'} ${nearAct.time || ''}`;

      ctx.save();
      const padX = 8;
      const boxH = 36;
      const boxW = Math.min(innerW - 12, Math.max(ctx.measureText(line1).width, ctx.measureText(line2).width) + padX * 2);
      let bx = sx + 10;
      if (bx + boxW > W - PR - 4) bx = Math.max(PL + 4, sx - boxW - 10);
      let by = sy - boxH - 8;
      if (by < y0 + 4) by = Math.min(y1 - boxH - 4, sy + 10);

      ctx.fillStyle = CH.tipBg;
      ctx.strokeStyle = accentCol;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(bx, by, boxW, boxH, 6);
      } else {
        ctx.rect(bx, by, boxW, boxH);
      }
      ctx.fill();
      ctx.stroke();

      ctx.textAlign = 'left';
      ctx.fillStyle = accentCol;
      ctx.fillText(line1, bx + padX, by + 11);
      ctx.fillStyle = CH.txt;
      let l2 = line2;
      while (l2.length > 6 && ctx.measureText(l2).width > boxW - padX * 2) {
        l2 = l2.slice(0, -2) + '…';
      }
      ctx.fillText(l2, bx + padX, by + 26);
      ctx.restore();
    }
  }

  const p = hi >= 0 ? pts[hi] : lastPt;
  const pSlot = hi >= 0 ? ptSlots[hi] : lastSlot;
  const pctv = (p.price - prev)/prev*100;
  const bias = p.avg > 0 ? ((p.price - p.avg) / p.avg * 100) : 0;
  const hoverBenchPct = benchSlotPct[pSlot] != null ? benchSlotPct[pSlot] * 100 : latestBenchPct;
  const hoverAlpha = hoverBenchPct != null ? (pctv - hoverBenchPct) : null;
  const alphaTxt = hoverAlpha != null ? ` 超额${hoverAlpha >= 0 ? '+' : ''}${hoverAlpha.toFixed(2)}%` : '';

  const sigTag = nearSig
    ? `${nearSig.confirmed ? '●确认' : '◐试探'}${nearSig.type === 'BUY' ? '买' : '卖'}`
    : '';
  const row = isNarrow
    ? `${p.t.slice(0,2)}:${p.t.slice(2)} 价${f2(p.price)} ${pct(pctv)} 均${f2(p.avg)} 偏${bias >= 0 ? '+' : ''}${bias.toFixed(2)}%${alphaTxt}`
      + (nearSig ? ` | ${sigTag}` : '')
    : p.t.slice(0,2) + ':' + p.t.slice(2) + '  价 ' + f2(p.price) + '  ' + pct(pctv)
      + '  均价 ' + f2(p.avg) + '  偏离 ' + (bias >= 0 ? '+' : '') + bias.toFixed(2) + '%'
      + (hoverBenchPct != null ? `  ${benchName} ${hoverBenchPct >= 0 ? '+' : ''}${hoverBenchPct.toFixed(2)}%(Alpha ${hoverAlpha >= 0 ? '+' : ''}${hoverAlpha.toFixed(2)}%)` : '')
      + '  量 ' + p.vol + '手'
      + (nearSig ? `  | ${sigTag}` : '');
  ctx.textAlign = 'left';
  const row1MaxW = radarBadgeW > 0 ? (W - PR - radarBadgeW - PL - 6) : (W - PL - 4);
  chipText(ctx, row, PL, 12, pctv >= 0 ? CH.up : CH.dn, CH.tagBg, row1MaxW);

  const rtTa = s._ta || computeTA(s);
  const row2Parts = [
    '昨收 ' + f2(prev),
    '量比 ' + nf(+s.vr, 2),
    '换手 ' + (rtTa && rtTa.turnover ? rtTa.turnover.toFixed(2) + '%' : (+s.to > 0 ? (+s.to).toFixed(2) + '%' : '—')),
    radar.badge,
  ];
  if (latestAlpha != null) {
    row2Parts.push(`${ latestAlpha >= 0 ? '🔥强于' : '❄️弱于' }${benchName} ${latestAlpha >= 0 ? '+' : ''}${latestAlpha.toFixed(2)}%`);
  }
  if (cost > 0) row2Parts.push((isNarrow ? '成本 ¥' : '持仓成本 ¥') + f2(cost));
  if (bePrice > 0) row2Parts.push((isNarrow ? '保本 ¥' : '做T保本 ¥') + f2(bePrice));
  let row2Line = '';
  for (let i = 0; i < row2Parts.length; i++) {
    const cand = row2Line ? (row2Line + (isNarrow ? '  ' : '　') + row2Parts[i]) : row2Parts[i];
    if (ctx.measureText(cand).width > W - PL - 12 && row2Line) break;
    row2Line = cand;
  }
  chipText(ctx, row2Line, PL, 27, CH.txt, CH.tagBg, W - PL - 4);
}

/* ===================== 图表工具条（周期 / 叠加 / 副图） ===================== */
export function kbarHTML(i, s){
  const p = s.p || 'day';
  const ov = s.ov || {};
  const sub = s.sub || 'macd';
  const rt = p === 'rt';
  return `<div class="kbar k-main">`
    + `<span class="lbl">周期</span>` + PERIODS.filter(([k])=>P_MAIN_KEYS.indexOf(k)>=0).map(([k,v])=>
        `<span class="chip pd${p===k?' on':''}" data-pd="${i}" data-v="${k}">${v}</span>`).join('')
    + `<details class="pd-more"><summary>更多 ▾</summary><div class="pd-pop">`
    + P_MORE.map(([k,v])=>`<span class="chip pd${p===k?' on':''}" data-pd="${i}" data-v="${k}">${v}</span>`).join('')
    + `</div></details>`
    + (rt ? `<span class="sp"></span><span class="lbl">分时图：241格全天轴 / 价格线 / 均价线 / 大盘对比</span>`
          : `<span class="sp"></span>`
          + `<span class="lbl">叠加</span>` + Object.keys(OV_DEF).map(k=>
              `<span class="chip ov${ov[k]?' on':''}" data-ovl="${i}" data-v="${k}">${OV_DEF[k]}</span>`).join('')
          + `<span class="sp"></span>`
          + `<span class="lbl">副图</span>` + Object.keys(SUB_DEF).map(k=>
              `<span class="chip sb${sub===k?' on':''}" data-sub="${i}" data-v="${k}">${SUB_DEF[k]}</span>`).join(''))
    + `<span class="sp"></span>`
    + `<span class="chip${(s._dd&&s._dd.dd)?' on':''}" data-ddload="${i}" title="拉取当日逐笔成交，按单笔金额分档统计主力/大单净额与净量（约 1 秒）">💰 大单资金</span>`
    + `<span class="rd" id="kmeta-${i}">${chartMeta(s)}</span>`
    + `</div>`;
}
export function chartMeta(s){
  const p = s.p || 'day';
  s._k = s._k || {};
  let e = s._k[p];
  if ((!e || (e.kind === 'bar' && (!e.ks || !e.ks.length))) && p === 'day' && s._ks && s._ks.length) {
    s._k['day'] = chartEntry('bar', { ks: s._ks });
    e = s._k['day'];
  }
  if (!e) return '待取数';
  const n = e.kind === 'line' ? ((e.min && e.min.pts.length) || 0) : ((e.ks && e.ks.length) || 0);
  return (PERIOD_LABEL[p] || p) + ' · ' + n + (e.kind === 'line' ? '/241 分钟' : ' 根') + ' · ' + new Date(e.at).toLocaleTimeString('zh-CN',{hour12:false});
}
export function getChartLegendItems(s){
  const p = s?.p || 'day';
  const ov = s?.ov || {};
  const it = (label, color) => ({ label: String(label ?? ''), color: String(color ?? '') });
  const it2 = (label, color, color2) => ({ label: String(label ?? ''), color: String(color ?? ''), color2: String(color2 ?? '') });
  const out = [];
  if (p === 'rt'){
    const bName = s._rtSignals?.benchName || '大盘';
    out.push(it2('价格线', CH.up, CH.dn), it('均价线', CH.avg), it(`${bName}对比(虚线)`, '#64748b'), it2('分时量', CH.up, CH.dn));
    if ((s.rtSub || 'obv') === 'obv') out.push(it('分时OBV', '#dc2626'), it('OBV·EMA10', '#f59e0b'));
    if (+s.cost > 0) out.push(it('持仓成本', CH.cost));
    if (+s.bePrice > 0) out.push(it('做T保本', '#d97706'));
    out.push(it('推荐买区(红带)', 'rgba(220,38,38,0.40)'), it('推荐卖区(绿带)', 'rgba(22,163,74,0.40)'));
    out.push(it('●已锁确认/◐实时试探买点(点按带单)', '#dc2626'), it('●已锁确认/◐实时试探卖点(点按带单)', '#16a34a'));
    out.push(it('◆ 实盘B买', '#b91c1c'), it('◆ 实盘S卖', '#15803d'));
    if (s._distRadar) {
      out.push(it(s._distRadar.badge, s._distRadar.color));
    }
  } else {
    if (ov.ma) out.push(it('MA5',CH.ma5), it('MA10',CH.ma10), it('MA20',CH.ma20), it('MA60',CH.ma60));
    if (ov.boll) out.push(it('BOLL 上/下轨', CH.bollU), it('BOLL 中轨', CH.bollM));
    out.push(it2('成交量', CH.up, CH.dn), it('VMA5', CH.vma));
  }
  if (ov.box) out.push(it('20日箱体', CH.box));
  if (ov.cost && +s.cost > 0) out.push(it('持仓成本', CH.cost));
  if (ov.sr) out.push(it('压力位', CH.sr), it('支撑位', CH.dn));
  return out;
}
export function chartLegendHTML(s){
  const items = getChartLegendItems(s);
  const html = items.map(item => {
    const bg = item.color2
      ? `linear-gradient(90deg,${escapeHtml(item.color)} 0 50%,${escapeHtml(item.color2)} 50% 100%)`
      : escapeHtml(item.color);
    return `<span><i style="background:${bg}"></i>${escapeHtml(item.label)}</span>`;
  }).join('');
  return `<div class="k-legend">${html}</div>`;
}
export function getChartStatItems(s){
  const ta = s?._ta || computeTA(s);
  const p = s?.p || 'day';
  const e = (s?._k || {})[p];
  const cell = (label, value, cls = '') => ({ label: String(label ?? ''), value: String(value ?? ''), cls });
  const out = [];
  if (p === 'rt'){
    const mn = e && e.min;
    if (mn && mn.pts.length){
      const lastP = mn.pts[mn.pts.length-1];
      const prev = mn.prev || +s.prevClose;
      const bias = lastP.avg > 0 ? ((lastP.price/lastP.avg - 1)*100) : 0;
      out.push(cell('现价', f2(lastP.price), lastP.price >= prev ? 'up' : 'dn'));
      out.push(cell('均价', f2(lastP.avg), lastP.price >= lastP.avg ? 'up' : 'dn'));
      out.push(cell('偏离度', (bias >= 0 ? '+' : '') + bias.toFixed(2) + '%', bias >= 0 ? 'up' : 'dn'));
      if (s._rtSignals && s._rtSignals.alphaPct != null) {
        const al = s._rtSignals.alphaPct;
        const bName = s._rtSignals.benchName || '大盘';
        out.push(cell(`超额vs${bName}`, (al >= 0 ? '+' : '') + al.toFixed(2) + '%', al >= 0 ? 'up' : 'dn'));
      }
      if (+s.cost > 0) out.push(cell('持仓成本', '¥' + f2(s.cost)));
      if (+s.bePrice > 0) out.push(cell('做T保本', '¥' + f2(s.bePrice), lastP.price >= s.bePrice ? 'up' : 'dn'));
      if (s._distRadar) {
        out.push(cell('主力雷达', s._distRadar.badge, s._distRadar.level === 'danger' ? 'up' : s._distRadar.level === 'warn' ? 'warn' : 'dn'));
      }
      const totV = (mn.pts[mn.pts.length-1] && (mn.pts.reduce((a,x)=>a+x.vol,0))) || 0;
      out.push(cell('分时量', totV >= 10000 ? (totV/10000).toFixed(2) + '万手' : totV + '手'));
    }
  }
  if (ta){
    if (ta.turnover) out.push(cell('换手率', ta.turnover.toFixed(2) + '%'));
    out.push(cell('量比', nf(+s.vr, 2)));
    if (ta.bl && ta.bl.up != null) out.push(cell('BOLL', nf(ta.bl.dn) + ' / ' + nf(ta.bl.mid) + ' / ' + nf(ta.bl.up)));
    if (ta.r && ta.r.r6 != null) out.push(cell('RSI6', ta.r.r6.toFixed(1), ta.r.r6 >= 70 ? 'up' : ta.r.r6 <= 30 ? 'dn' : ''));
    if (ta.bwDelta != null) out.push(cell('带宽', ta.bl.bw != null ? ta.bl.bw.toFixed(2) + '%' : '—', ta.bwDelta > 8 ? 'up' : ta.bwDelta < -8 ? 'dn' : ''));
  }
  if (s?._dd && s._dd.dd){
    const d = s._dd.dd;
    out.push(cell('主力净额', (d.main.net >= 0 ? '+' : '') + money$(d.main.net), d.main.net >= 0 ? 'up' : 'dn'));
    out.push(cell('大单净量', (d.main.netv >= 0 ? '+' : '') + d.main.netv.toFixed(0) + '手', d.main.netv >= 0 ? 'up' : 'dn'));
  }
  if (ta && ta.levels && (ta.levels.res.length || ta.levels.sup.length)){
    const r1 = ta.levels.res[0], s1 = ta.levels.sup[0];
    if (s1) out.push(cell('支撑', f2(s1.p) + ' ' + s1.label + '(' + s1.strength + ')', 'dn'));
    if (r1) out.push(cell('压力', f2(r1.p) + ' ' + r1.label + '(' + r1.strength + ')', 'up'));
  }
  return out;
}
export function chartStat(s){
  const items = getChartStatItems(s);
  if (!items.length) return '';
  const html = items.map(item =>
    `<span class="st${item.cls ? ' ' + escapeHtml(item.cls) : ''}"><em>${escapeHtml(item.label)}</em><b>${escapeHtml(item.value)}</b></span>`
  ).join('');
  return `<div class="k-stat">${html}</div>`;
}
