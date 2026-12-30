/* ============================================================
   A股做T执行台 · 纯因果网格通道与 SELL_ARMED 波段状态机 (rtCausalEngine.js)
   职责：
   1. 纯因果网格通道递推（消除 09:30 盯盘 vs 中途打开的路径依赖）
   2. 持仓无关的 SELL_ARMED 跨分钟保护与波段去重引擎（单源驱动图+卡+提醒）
   3. 主循环内双指针同步缺行账本 + slot241 时间槽冷却（杜绝 idx=-1 击穿冷却或重复 stop_sell）
   4. 区分 priorWavePeakPx 与 dayPeakPx（真突破创新高不误报二波遇阻），缓步新高/涨停正确解除回落锁
   ============================================================ */

import { todayStr, GRID } from './utils.js';
import {
  MIN_HISTORY_DAILY_BARS,
  normalizeSessionDate,
  hhmmToSlot241,
  hhmmToSortKey,
  normalizeMinutePts,
  evaluateDailyAnchorReadiness,
  isRtSessionLive,
} from './rtMinuteSnapshot.js';
import {
  RT_STRATEGY_VERSION,
  isRtLedgerSessionInitialized,
  loadRtSignalLedger,
  appendRtSignalLedger,
} from './rtSignalLedger.js';
import { evalCausalSignalAt } from './rtCausalEvaluator.js';

export const GRID_HYSTERESIS_BAND = 0.35;

/**
 * 给定分钟序列与格距（百分数，如 1.5 表示 1.5%），纯因果逐根递推滞回通道 { kDn1, kUp1 }，
 * 保证 09:30 盯盘与 10:30 首次打开得到 100% 相同的网格边界。
 */
export function resolveCausalHysteresisChannel(pts, prevClose, effGrid, openPx = 0) {
  const pc = +prevClose || 0;
  const grid = Math.max(0.4, +effGrid || GRID);
  const baseOpen = openPx > 0 ? openPx : (pts?.[0]?.price > 0 ? +pts[0].price : pc);
  const openG = pc > 0 && baseOpen > 0 ? (((baseOpen - pc) / pc) * 100) / grid : 0;

  const initState = (seed) => {
    const nearInt = Math.round(seed);
    if (Math.abs(seed - nearInt) <= 0.25) {
      return { kDn1: nearInt - 1, kUp1: nearInt + 1 };
    }
    return { kDn1: Math.floor(seed), kUp1: Math.ceil(seed) };
  };

  let state = initState(openG);
  if (!Array.isArray(pts) || !pts.length || !(pc > 0)) return state;

  for (let i = 0; i < pts.length; i++) {
    const px = +pts[i]?.price || 0;
    if (!(px > 0)) continue;
    const g = (((px - pc) / pc) * 100) / grid;
    if (g < state.kDn1 - GRID_HYSTERESIS_BAND) {
      const dn = Math.floor(g - 0.15);
      state = { kDn1: dn, kUp1: dn + 1 };
    } else if (g > state.kUp1 + GRID_HYSTERESIS_BAND) {
      const up = Math.ceil(g + 0.15);
      state = { kDn1: up - 1, kUp1: up };
    }
  }
  return state;
}

function _eventSlot(ev) {
  if (ev && Number.isFinite(ev.slot241)) return ev.slot241;
  return hhmmToSlot241(ev?.t);
}

function _buildSigCtx(list) {
  const lastSig = list.length ? list[list.length - 1] : null;
  let consecutiveBuys = 0;
  for (let k = list.length - 1; k >= 0 && list[k].type === 'BUY'; k--) consecutiveBuys += 1;
  let lastBuyPx = 0;
  let lastSellSlot = -999;
  let hasPriorBuy = false;
  let stopSellEmitted = false;
  for (let k = 0; k < list.length; k++) {
    const ev = list[k];
    if (ev.type === 'BUY') {
      hasPriorBuy = true;
      lastBuyPx = +ev.px || lastBuyPx;
    }
    if (ev.type === 'SELL') {
      const sl = _eventSlot(ev);
      if (Number.isFinite(sl)) lastSellSlot = sl;
      if (ev.kind === 'stop_sell' || String(ev.reason || '').includes('破位离场')) {
        stopSellEmitted = true;
      }
    }
  }
  const lastSigSlot = lastSig ? _eventSlot(lastSig) : -999;
  return {
    lastSig,
    lastSignalSlot: Number.isFinite(lastSigSlot) ? lastSigSlot : -999,
    lastSellSlot,
    consecutiveBuys,
    lastBuyPx,
    hasPriorBuy,
    stopSellEmitted,
  };
}

function _applySellEventToWaveState(waveState, ev, fallbackPx) {
  if (!ev || ev.type !== 'SELL') return;
  const px = +ev.px || fallbackPx || 0;
  const peakRef = Math.max(+ev.peakPx || 0, waveState.wavePeakPx || 0, waveState.dayPeakPx || 0, px);
  waveState.waveSellEmitted = true;
  waveState.waveSellPeakPx = peakRef;
  if (
    ev.kind === 'pulse_pullback_sell' ||
    ev.kind === 'wave2_fail_sell' ||
    ev.kind === 'vwap_reject_sell' ||
    ev.kind === 'stop_sell'
  ) {
    waveState.sellPullbackActive = true;
    waveState.pullbackRefPeakPx = Math.max(waveState.pullbackRefPeakPx, peakRef);
  }
  if (ev.kind === 'pulse_pullback_sell' || ev.kind === 'wave2_fail_sell' || ev.kind === 'high_sell') {
    waveState.sellArmed = true;
    if (waveState.waveId === 0) waveState.waveId = 1;
    if (peakRef > waveState.wavePeakPx) waveState.wavePeakPx = peakRef;
    if (peakRef > waveState.dayPeakPx) waveState.dayPeakPx = peakRef;
  }
  if (px > 0) waveState.lowSinceLastSell = px;
}

/**
 * 统一纯因果分时信号引擎（持仓无关，单源输出：不可变历史事件 + 实时试探点 + SELL_ARMED 状态）
 */
export function runCausalIntradayEngine(s, rawPts, prev, options = {}) {
  const code6 = String(s?.code || '').replace(/\D/g, '').padStart(6, '0');
  const is20cm = code6.startsWith('30') || code6.startsWith('68');
  const norm = normalizeMinutePts(rawPts);
  const pts = norm.pts;
  const safePrev = prev > 0 ? +prev : (pts?.[0]?.price || +s?.prevClose || 0);
  const sessionDate = normalizeSessionDate(options.sessionDate || s?._k?.rt?.min?.date || s?._rtMin?.date || '') || todayStr();

  const readiness = options.skipDailyReadinessCheck
    ? { ready: true, histCount: MIN_HISTORY_DAILY_BARS, histKs: [], preBear: false, preBoxBroken: false, reason: '' }
    : evaluateDailyAnchorReadiness(s, sessionDate);

  const atrGrid = options.atrGrid || null;
  const dna = options.dna || null;
  const effGrid = atrGrid ? atrGrid.adaptiveGrid : (is20cm ? +(GRID * 1.45).toFixed(2) : GRID);
  const effStopRatio = Math.max(0.015, Math.min(0.035, (effGrid * 1.15) / 100));

  const baseBias = atrGrid ? Math.max(1.05, Math.min(2.6, atrGrid.adaptiveGrid * 1.25)) : 1.75;
  const highOpenSmash = !!(dna && dna.gapUpTotal >= 6 && dna.gapUpSmashRate >= 62);
  const weakVRebound = !!(dna && dna.dipTotal >= 6 && dna.dipWinRate <= 35);
  const buyBiasThresh = weakVRebound ? -(baseBias * 1.35) : -baseBias;
  const sellBiasThresh = highOpenSmash ? Math.max(1.25, baseBias * 0.90) : Math.max(1.55, baseBias * 1.12);

  const openPx = pts.length && pts[0].price > 0 ? +pts[0].price : (+s?.open > 0 ? +s.open : safePrev);
  const openGapPct = safePrev > 0 && openPx > 0 ? ((openPx - safePrev) / safePrev) * 100 : 0;
  const staticAnchor = openPx > 0 ? openPx : safePrev;
  const staticBuyHi = staticAnchor > 0 ? +(staticAnchor * (1 - effGrid / 100)).toFixed(2) : 0;
  const staticSellLo = staticAnchor > 0 ? +(staticAnchor * (1 + effGrid / 100)).toFixed(2) : 0;
  const customStopPx = +s?.stopPrice > 0 ? +s.stopPrice : 0;
  const staticStopPx = customStopPx > 0
    ? customStopPx
    : (staticBuyHi > 0 ? +(staticBuyHi * (1 - effStopRatio)).toFixed(2) : 0);
  const ceilPx = +s?.ceiling > 0 ? +s.ceiling : 0;

  const isLiveSession = isRtSessionLive(
    sessionDate,
    pts,
    options.cnNow,
    options.isTradeDay,
    options.isLive
  );

  const deterministicChannel = resolveCausalHysteresisChannel(pts, safePrev, effGrid, openPx);

  const emptyCausalState = {
    anchorReady: readiness.ready,
    anchorReason: readiness.reason,
    sellArmed: false,
    sellPullbackActive: false,
    strongHoldEligible: false,
    nearCeiling: false,
    waveId: 0,
    wavePeakPx: 0,
    wavePeakTime: '',
    dayPeakPx: 0,
    dayPeakTime: '',
    protectTriggerPx: 0,
    drawdownFromPeakPct: 0,
    intradayBelowRatio: 0,
    vwapResistance: false,
    obvDistributing: false,
    deterministicChannel,
    latestConfirmedEvent: null,
    missingBarsCount: norm.missingCount,
  };

  if (!readiness.ready) {
    return {
      anchorReady: false,
      anchorReason: readiness.reason,
      points: [],
      allLockedEvents: [],
      staticAnchors: {
        openPx,
        buyHi: 0,
        sellLo: 0,
        stopPx: customStopPx,
      },
      buyBiasThresh: Math.round(buyBiasThresh * 100) / 100,
      sellBiasThresh: Math.round(sellBiasThresh * 100) / 100,
      sessionDate,
      isLiveSession,
      causalState: emptyCausalState,
      normalizedPts: pts,
    };
  }

  const { preBear, preBoxBroken } = readiness;
  const causalObv = options.obvInfo?.obv || [];
  const causalObvEma10 = options.obvInfo?.ema10 || [];

  // 预计算纯因果辅助序列（每个索引 k 严格仅依赖 pts[0..k]）
  const dayLowSoFar = new Array(pts.length);
  const brokenStopState = new Array(pts.length);
  const barSlots = new Array(pts.length);
  let runLow = Infinity;
  let stopBroken = false;
  for (let k = 0; k < pts.length; k++) {
    const pk = +pts[k]?.price || 0;
    barSlots[k] = hhmmToSlot241(pts[k].t);
    if (pk > 0 && pk < runLow) runLow = pk;
    dayLowSoFar[k] = runLow;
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
        stopBroken = false;
      }
    }
    brokenStopState[k] = stopBroken;
  }

  // 波段与 SELL_ARMED 纯因果状态（随索引 i 前向推进）
  const baseRefLow = Math.min(openPx > 0 ? openPx : Infinity, safePrev > 0 ? safePrev : Infinity);
  const pulseSurgePctThresh = Math.max(2.5, effGrid * 1.30);
  const pullbackDrawdownRatio = Math.max(0.0065, (effGrid * 0.38) / 100);
  const waveResetDropRatio = Math.max(0.012, (effGrid * 0.65) / 100);
  const waveResetBounceRatio = Math.max(0.010, (effGrid * 0.55) / 100);

  const waveState = {
    sellArmed: false,
    sellPullbackActive: false,
    pullbackRefPeakPx: 0,
    strongHoldEligible: false,
    nearCeiling: false,
    waveId: 0,
    wavePeakPx: 0,
    wavePeakSlot: -1,
    wavePeakTime: '',
    priorWavePeakPx: 0,
    waveLowSincePeak: Infinity,
    waveSellEmitted: false,
    waveSellPeakPx: 0,
    dayPeakPx: 0,
    dayPeakTime: '',
    lowSinceLastSell: Infinity,
    lastBelowRatio: 0,
    lastVwapResistance: false,
    lastObvDistributing: false,
  };

  const advanceWaveState = (i) => {
    const p = pts[i];
    if (!p || !(p.price > 0)) return;
    const px = p.price;
    const prevPx = i > 0 ? pts[i - 1].price : px;
    const curSlot = barSlots[i];
    const nearCeil = ceilPx > 0 && px >= ceilPx * 0.992;
    waveState.nearCeiling = nearCeil;

    if (px > waveState.dayPeakPx) {
      waveState.dayPeakPx = px;
      waveState.dayPeakTime = p.t;
    }

    // M2 修复：以锁定时点基准峰值 pullbackRefPeakPx 判断累计有效创新高，缓步新高/封涨停均正确解锁
    if (waveState.sellPullbackActive) {
      const clearedByNewHigh =
        waveState.pullbackRefPeakPx > 0 &&
        px >= waveState.pullbackRefPeakPx * 1.003 &&
        p.avg > 0 &&
        px >= p.avg * 1.002;
      if (nearCeil || clearedByNewHigh) {
        waveState.sellPullbackActive = false;
        waveState.pullbackRefPeakPx = 0;
      }
    }

    const surgeFromBasePct = baseRefLow > 0 && Number.isFinite(baseRefLow)
      ? ((px - baseRefLow) / baseRefLow) * 100
      : 0;
    const enteredSellZone = (staticSellLo > 0 && px >= staticSellLo * 0.996) || surgeFromBasePct >= pulseSurgePctThresh;

    if (!waveState.sellArmed && enteredSellZone) {
      waveState.sellArmed = true;
      waveState.waveId = 1;
      waveState.wavePeakPx = px;
      waveState.wavePeakSlot = curSlot;
      waveState.wavePeakTime = p.t;
      waveState.waveLowSincePeak = px;
      waveState.waveSellEmitted = false;
    } else if (waveState.sellArmed) {
      if (px > waveState.wavePeakPx) {
        if (waveState.waveSellEmitted && waveState.waveSellPeakPx > 0 && px >= waveState.waveSellPeakPx * 1.012) {
          waveState.priorWavePeakPx = Math.max(waveState.priorWavePeakPx, waveState.wavePeakPx);
          waveState.waveId += 1;
          waveState.waveSellEmitted = false;
          waveState.waveSellPeakPx = 0;
        }
        waveState.wavePeakPx = px;
        waveState.wavePeakSlot = curSlot;
        waveState.wavePeakTime = p.t;
        waveState.waveLowSincePeak = px;
      } else if (px < waveState.waveLowSincePeak) {
        waveState.waveLowSincePeak = px;
      }

      // 充分回撤后再度有效上攻：建立独立新波段，并留存前一波峰值 priorWavePeakPx 供二波摸高比对
      if (
        waveState.waveSellEmitted &&
        waveState.waveLowSincePeak <= waveState.wavePeakPx * (1 - waveResetDropRatio) &&
        px >= waveState.waveLowSincePeak * (1 + waveResetBounceRatio) &&
        px > prevPx &&
        px >= (staticSellLo > 0 ? staticSellLo * 0.995 : baseRefLow * 1.015)
      ) {
        waveState.priorWavePeakPx = Math.max(waveState.priorWavePeakPx, waveState.wavePeakPx);
        waveState.waveId += 1;
        waveState.wavePeakPx = px;
        waveState.wavePeakSlot = curSlot;
        waveState.wavePeakTime = p.t;
        waveState.waveLowSincePeak = px;
        waveState.waveSellEmitted = false;
        waveState.waveSellPeakPx = 0;
      }
    }

    if (px < waveState.lowSinceLastSell) {
      waveState.lowSinceLastSell = px;
    }

    const ddFromWavePeak = waveState.wavePeakPx > 0 ? (waveState.wavePeakPx - px) / waveState.wavePeakPx : 0;
    waveState.strongHoldEligible = Boolean(
      waveState.sellArmed &&
      !waveState.sellPullbackActive &&
      (nearCeil ||
        (ddFromWavePeak < pullbackDrawdownRatio * 0.7 &&
          px >= prevPx &&
          p.avg > 0 &&
          px >= p.avg * 1.002))
    );
  };

  const evalCtx = {
    pts,
    barSlots,
    safePrev,
    openGapPct,
    staticAnchor,
    staticBuyHi,
    staticSellLo,
    staticStopPx,
    ceilPx,
    effGrid,
    is20cm,
    buyBiasThresh,
    sellBiasThresh,
    highOpenSmash,
    preBear,
    preBoxBroken,
    baseRefLow,
    pulseSurgePctThresh,
    causalObv,
    causalObvEma10,
    dayLowSoFar,
    brokenStopState,
    waveState,
  };
  const evalCausalAt = (i, isLiveProbe, sigCtx) => evalCausalSignalAt(i, isLiveProbe, sigCtx, evalCtx);

  const points = [];
  const useLedger = options.useLedger !== false;
  const wasInitializedBefore = isRtLedgerSessionInitialized(sessionDate, code6);

  const ledgerRecord = useLedger ? loadRtSignalLedger(sessionDate, code6) : { anchorSnapshot: null, events: [] };
  const persistedList = (ledgerRecord.events || [])
    .filter((ev) => ev && ev.t)
    .map((ev) => ({ ...ev, _sortKey: hhmmToSortKey(ev.t) }))
    .sort((a, b) => a._sortKey - b._sortKey);
  const persistedTimeSet = new Set(persistedList.map((e) => e.t));

  const lastClosedIdx = isLiveSession ? pts.length - 2 : pts.length - 1;
  const workingConfirmed = [];
  const newlyConfirmed = [];

  if (pts.length >= 4 && lastClosedIdx >= 0) {
    let pCursor = 0;

    for (let i = 0; i <= lastClosedIdx; i++) {
      const curSortKey = pts[i]._sortKey;

      // M3 修复：主循环推进到 pts[i] 之前，实时双指针注入早于 pts[i] 的缺行已确认账本事件并同步 waveState
      while (pCursor < persistedList.length && persistedList[pCursor]._sortKey < curSortKey) {
        const missed = persistedList[pCursor];
        const injected = {
          ...missed,
          idx: -1,
          slot241: Number.isFinite(missed.slot241) ? missed.slot241 : hhmmToSlot241(missed.t),
          missingBar: true,
          confirmed: true,
          locked: true,
          isProbe: false,
        };
        delete injected._sortKey;
        workingConfirmed.push(injected);
        _applySellEventToWaveState(waveState, injected, injected.px);
        pCursor += 1;
      }

      advanceWaveState(i);
      const tCur = pts[i].t;

      // 同分钟已在账本中锁定：原样复原，绝不重算翻面
      if (pCursor < persistedList.length && persistedList[pCursor].t === tCur) {
        const matched = persistedList[pCursor];
        const restored = {
          ...matched,
          idx: i,
          slot241: barSlots[i],
          missingBar: false,
          confirmed: true,
          locked: true,
          isProbe: false,
        };
        delete restored._sortKey;
        workingConfirmed.push(restored);
        _applySellEventToWaveState(waveState, restored, pts[i].price);
        pCursor += 1;
        continue;
      }

      if (i < 3) continue;
      const sig = evalCausalAt(i, false, _buildSigCtx(workingConfirmed));
      if (sig) {
        const origin = wasInitializedBefore
          ? 'live'
          : (isLiveSession && i === lastClosedIdx ? 'live' : 'backfill');
        const stamped = {
          ...sig,
          origin,
          eventId: `${sessionDate}|${code6}|${sig.t}|${sig.type}`,
          publishedAt: options.nowTs || Date.now(),
          strategyVersion: RT_STRATEGY_VERSION,
        };
        workingConfirmed.push(stamped);
        newlyConfirmed.push(stamped);
        _applySellEventToWaveState(waveState, stamped, pts[i].price);
      }
    }

    // 尾部若存在账本事件（如新包末尾临时漏行），同步补入并保留
    while (pCursor < persistedList.length) {
      const tailEv = persistedList[pCursor];
      const injected = {
        ...tailEv,
        idx: -1,
        slot241: Number.isFinite(tailEv.slot241) ? tailEv.slot241 : hhmmToSlot241(tailEv.t),
        missingBar: true,
        confirmed: true,
        locked: true,
        isProbe: false,
      };
      delete injected._sortKey;
      workingConfirmed.push(injected);
      _applySellEventToWaveState(waveState, injected, injected.px);
      pCursor += 1;
    }

    workingConfirmed.sort((a, b) => hhmmToSortKey(a.t) - hhmmToSortKey(b.t));

    if (useLedger) {
      appendRtSignalLedger(sessionDate, code6, newlyConfirmed, {
        effGrid,
        openPx,
        safePrev,
        preBear,
        preBoxBroken,
      });
    }

    for (let k = 0; k < workingConfirmed.length; k++) {
      const ev = workingConfirmed[k];
      points.push({
        ...ev,
        slot241: Number.isFinite(ev.slot241) ? ev.slot241 : hhmmToSlot241(ev.t),
      });
    }

    // 最新未收盘 1 分钟：仅推进观察态并生成中性灰「待确认」探测点（不落账本、不覆写已确认态）
    if (isLiveSession && pts.length - 1 >= 3) {
      const liveIdx = pts.length - 1;
      advanceWaveState(liveIdx);
      const liveT = pts[liveIdx].t;
      if (!persistedTimeSet.has(liveT)) {
        const liveSig = evalCausalAt(liveIdx, true, _buildSigCtx(workingConfirmed));
        if (liveSig) {
          points.push({
            ...liveSig,
            origin: 'live_probe',
            confirmed: false,
            locked: false,
            isProbe: true,
          });
        }
      }
    }
  }

  const lastPt = pts.length ? pts[pts.length - 1] : null;
  const curPx = lastPt ? lastPt.price : (+s?.price || safePrev);
  const drawdownFromPeakPct = waveState.wavePeakPx > 0 && curPx > 0
    ? +(((waveState.wavePeakPx - curPx) / waveState.wavePeakPx) * 100).toFixed(2)
    : 0;
  const protectTriggerPx = waveState.wavePeakPx > 0
    ? +(waveState.wavePeakPx * (1 - pullbackDrawdownRatio)).toFixed(2)
    : 0;
  const latestConfirmedEvent = workingConfirmed.length
    ? workingConfirmed[workingConfirmed.length - 1]
    : null;

  return {
    anchorReady: true,
    anchorReason: '',
    points,
    allLockedEvents: workingConfirmed,
    staticAnchors: {
      openPx,
      buyHi: staticBuyHi,
      sellLo: staticSellLo,
      stopPx: staticStopPx,
    },
    buyBiasThresh: Math.round(buyBiasThresh * 100) / 100,
    sellBiasThresh: Math.round(sellBiasThresh * 100) / 100,
    sessionDate,
    isLiveSession,
    normalizedPts: pts,
    causalState: {
      anchorReady: true,
      anchorReason: '',
      sellArmed: waveState.sellArmed,
      sellPullbackActive: waveState.sellPullbackActive,
      strongHoldEligible: waveState.strongHoldEligible,
      nearCeiling: waveState.nearCeiling,
      waveId: waveState.waveId,
      wavePeakPx: waveState.wavePeakPx,
      wavePeakTime: waveState.wavePeakTime,
      priorWavePeakPx: waveState.priorWavePeakPx,
      dayPeakPx: waveState.dayPeakPx,
      dayPeakTime: waveState.dayPeakTime,
      protectTriggerPx,
      drawdownFromPeakPct,
      intradayBelowRatio: waveState.lastBelowRatio,
      vwapResistance: waveState.lastVwapResistance,
      obvDistributing: waveState.lastObvDistributing,
      deterministicChannel,
      latestConfirmedEvent,
      missingBarsCount: norm.missingCount,
    },
  };
}
