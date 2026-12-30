/* ============================================================
   A股做T执行台 · 单分钟纯因果买卖点评估器 (rtCausalEvaluator.js)
   职责：
   给定截至索引 i 的纯因果分时上下文与波段状态，判定单根分钟是否触发
   low_buy / wave2_fail_sell / pulse_pullback_sell / high_sell / vwap_reject_sell / stop_sell
   （全部冷却与峰距基于 slot241 时间槽，绝不使用可能为 -1 的数组下标）
   ============================================================ */

import { f2 } from './utils.js';

export function evalCausalSignalAt(i, isLiveProbe, sigCtx, ctx) {
  const {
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
  } = ctx;

  const p = pts[i];
  const pPrev = i >= 1 ? pts[i - 1] : null;
  const pPrev2 = i >= 2 ? pts[i - 2] : null;
  const pPrev3 = i >= 3 ? pts[i - 3] : null;
  if (!p || !pPrev || !pPrev2 || !(p.price > 0) || !(pPrev.price > 0)) return null;

  // 缺行缺口紧邻分钟暂停波峰/波谷确认，杜绝数据缺失伪造拐点
  if (p.hasGapBefore || pPrev.hasGapBefore) return null;

  const curSlot = barSlots[i];
  const bCur = p.avg > 0 ? ((p.price - p.avg) / p.avg) * 100 : 0;
  const bPrev = pPrev.avg > 0 ? ((pPrev.price - pPrev.avg) / pPrev.avg) * 100 : 0;
  const minStep = Math.max(0.01, +(pPrev.price * 0.0008).toFixed(3));
  const chgFromPrev = safePrev > 0 ? ((p.price - safePrev) / safePrev) * 100 : 0;

  // 单遍扫描近 10 根窗口统计，减少临时数组分配
  const wStart10 = Math.max(0, i - 10);
  let volSum10 = 0, volCnt10 = 0, winMin = Infinity, winMax = -Infinity;
  for (let k = wStart10; k < i; k++) {
    const pk = +pts[k].price || 0;
    const vk = +pts[k].vol || 0;
    if (pk > 0) {
      if (pk < winMin) winMin = pk;
      if (pk > winMax) winMax = pk;
    }
    if (vk > 0) {
      volSum10 += vk;
      volCnt10 += 1;
    }
  }
  const avgVolWin = volCnt10 > 0 ? volSum10 / volCnt10 : 0;
  if (!Number.isFinite(winMin)) winMin = pPrev.price;
  if (!Number.isFinite(winMax)) winMax = pPrev.price;

  // 因果均线反压与 OBV 派发态
  const wStart20 = Math.max(0, i - 19);
  const vwapLen = i - wStart20 + 1;
  let belowVwapCount = 0;
  let vwapMinBias = Infinity;
  for (let k = wStart20; k <= i; k++) {
    const x = pts[k];
    if (x.avg > 0) {
      if (x.price < x.avg) belowVwapCount += 1;
      const bk = ((x.price - x.avg) / x.avg) * 100;
      if (bk < vwapMinBias) vwapMinBias = bk;
    }
  }
  if (!Number.isFinite(vwapMinBias)) vwapMinBias = 0;
  const belowRatio = vwapLen > 0 ? belowVwapCount / vwapLen : 0;
  const vwapResistance =
    (vwapLen >= 15 && belowRatio >= 0.80 && bCur < -0.5) ||
    (vwapLen >= 15 && belowRatio >= 0.85 && bCur < 0 && vwapMinBias <= -0.8);
  const weakVwapContext = vwapLen >= 12 && belowRatio >= 0.72;

  const obvCur = causalObv[i] ?? 0;
  const obvEma = causalObvEma10[i] ?? 0;
  const obv10Ago = i >= 10 ? (causalObv[i - 10] ?? 0) : 0;
  const obvDistributing = i >= 10 && obvCur < 0 && obvCur < obvEma && obvCur < obv10Ago;

  waveState.lastBelowRatio = belowRatio;
  waveState.lastVwapResistance = vwapResistance;
  waveState.lastObvDistributing = obvDistributing;

  let earlyVwapBreakdown = false;
  if (i >= 7 && i < 15) {
    let earlyBelow = 0;
    for (let k = 1; k <= i; k++) {
      if (pts[k].avg > 0 && pts[k].price < pts[k].avg) earlyBelow += 1;
    }
    const earlyBelowRatio = earlyBelow / i;
    const earlyVwapRef = pts[Math.max(1, i - 5)]?.avg || 0;
    earlyVwapBreakdown = Boolean(
      earlyBelowRatio >= 0.88 &&
      p.avg > 0 &&
      earlyVwapRef > 0 &&
      p.avg < earlyVwapRef * 0.9985 &&
      bCur < -0.65 &&
      obvCur < 0 &&
      obvCur < obvEma &&
      !(avgVolWin > 0 && (+p.vol || 0) >= avgVolWin * 1.25)
    );
  }

  const highOpenSmashGuard = Boolean(
    openGapPct >= 2.0 &&
    safePrev > 0 &&
    p.price > safePrev * 1.005 &&
    p.avg > 0 &&
    p.price < p.avg
  );

  const kStart = Math.max(1, i - 6);
  const kLen = i - kStart + 1;
  let kBelow = 0;
  for (let k = kStart; k <= i; k++) {
    if (pts[k].avg > 0 && pts[k].price < pts[k].avg) kBelow += 1;
  }
  const mostlyBelowAvg = kLen >= 4 && (kBelow / kLen) >= 0.80 && p.avg > 0 && p.price < p.avg;
  const refDropPx = pts[Math.max(0, i - 4)]?.price || pPrev2.price;
  const droppingFast = pPrev.price < refDropPx * 0.994;
  const panicVol = avgVolWin > 0 && (+pPrev.vol || 0) >= avgVolWin * 2.0 && (+p.vol || 0) >= avgVolWin * 1.6;
  const fallingKnifeGuard = mostlyBelowAvg && (droppingFast || panicVol);

  // 全部冷却间隔使用 slot241 时间槽差值，杜绝缺行 idx=-1 击穿冷却
  const { lastSig, lastSignalSlot, lastSellSlot, consecutiveBuys, lastBuyPx, hasPriorBuy, stopSellEmitted } = sigCtx;
  const gapSinceLast = curSlot - lastSignalSlot;
  const gapSinceLastSell = curSlot - lastSellSlot;

  const canEmitBuy = !lastSig
    ? true
    : lastSig.type === 'SELL'
    ? gapSinceLast >= 6
    : (
        gapSinceLast >= 20 &&
        consecutiveBuys < 2 &&
        (!(lastBuyPx > 0) || p.price <= lastBuyPx * (1 - Math.max(0.006, (effGrid * 0.45) / 100)))
      );
  const canEmitStopSell = !stopSellEmitted && (!lastSig || gapSinceLast >= 3);

  // 1) 买点检测（i >= 5，严守均线反压/派发/高开砸盘/高位回落保护锁）
  if (i >= 5 && canEmitBuy && !waveState.sellPullbackActive) {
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
    const bearBuyPass = !(preBear || preBoxBroken) || (
      bPrev <= buyBiasThresh * 1.25 && (!avgVolWin || (+p.vol || 0) <= avgVolWin * 1.25) && !obvDistributing
    );

    if (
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
      if (isLiveProbe) parts.push('待收盘确认');
      else if (isShrinkVol) parts.push('缩量止跌拐头');
      else if (isReclaimVol) parts.push('放量承接拐头');
      else parts.push('右侧企稳拐头');
      return {
        type: 'BUY',
        kind: 'low_buy',
        confirmed: !isLiveProbe,
        locked: !isLiveProbe,
        isProbe: isLiveProbe,
        idx: i,
        slot241: curSlot,
        t: p.t,
        px: p.price,
        bias: bCur,
        reason: parts.join('·'),
      };
    }
  }

  // 2) 卖点检测（五路径波段去重闭环）
  const nearCeiling = ceilPx > 0 && p.price >= ceilPx * 0.993;
  const turnedDown = p.price <= pPrev.price - minStep;
  const nearWinHigh = winMax > 0 && pPrev.price >= winMax * 0.9982;
  const hadRealBounce = winMin > 0 && pPrev.price >= winMin * 1.0035;
  const strictPeak = pPrev.price > pPrev2.price || (pPrev.price >= pPrev2.price && pPrev3 && pPrev2.price > pPrev3.price);
  const isLocalPeak = nearWinHigh && hadRealBounce && strictPeak;
  const ddFromWavePeak = waveState.wavePeakPx > 0 ? (waveState.wavePeakPx - p.price) / waveState.wavePeakPx : 0;

  let recentLow8 = Infinity;
  for (let k = Math.max(0, i - 8); k < i; k++) {
    const pk = +pts[k].price || 0;
    if (pk > 0 && pk < recentLow8) recentLow8 = pk;
  }
  if (!Number.isFinite(recentLow8)) recentLow8 = baseRefLow;
  const fastSurgePct = recentLow8 > 0 && waveState.wavePeakPx > 0
    ? ((waveState.wavePeakPx - recentLow8) / recentLow8) * 100
    : 0;
  const recentPeakDistance = waveState.wavePeakSlot >= 0 ? curSlot - waveState.wavePeakSlot : 99;

  // 2A-1) 二波冲高不及前一波峰遇阻回落（严格比对 priorWavePeakPx，真创新高突破绝不误报遇阻）
  const priorPeak = waveState.priorWavePeakPx;
  if (
    !nearCeiling &&
    waveState.sellArmed &&
    !waveState.waveSellEmitted &&
    waveState.waveId >= 2 &&
    i >= 8 &&
    priorPeak > 0 &&
    recentPeakDistance >= 1 &&
    recentPeakDistance <= 4 &&
    waveState.wavePeakPx >= priorPeak * 0.985 &&
    waveState.wavePeakPx <= priorPeak * 1.005 &&
    ddFromWavePeak >= Math.max(0.0055, (effGrid * 0.28) / 100) &&
    turnedDown &&
    gapSinceLastSell >= 6
  ) {
    return {
      type: 'SELL',
      kind: 'wave2_fail_sell',
      confirmed: !isLiveProbe,
      locked: !isLiveProbe,
      isProbe: isLiveProbe,
      idx: i,
      slot241: curSlot,
      t: p.t,
      px: p.price,
      bias: bCur,
      waveId: waveState.waveId,
      peakPx: waveState.wavePeakPx,
      reason: `二波摸高¥${f2(waveState.wavePeakPx)}(前波峰¥${f2(priorPeak)})遇阻·${isLiveProbe ? '待收盘确认' : '二次冲高回落卖点'}`,
    };
  }

  // 2A-2) 早盘/快速脉冲冲高回落
  if (
    !nearCeiling &&
    waveState.sellArmed &&
    !waveState.waveSellEmitted &&
    i >= 3 &&
    recentPeakDistance >= 1 &&
    recentPeakDistance <= 4 &&
    fastSurgePct >= pulseSurgePctThresh &&
    ddFromWavePeak >= Math.max(0.0085, (effGrid * 0.45) / 100) &&
    turnedDown &&
    (!lastSig || gapSinceLastSell >= 6)
  ) {
    return {
      type: 'SELL',
      kind: 'pulse_pullback_sell',
      confirmed: !isLiveProbe,
      locked: !isLiveProbe,
      isProbe: isLiveProbe,
      idx: i,
      slot241: curSlot,
      t: p.t,
      px: p.price,
      bias: bCur,
      waveId: waveState.waveId,
      peakPx: waveState.wavePeakPx,
      reason: `急拉冲高¥${f2(waveState.wavePeakPx)}后回撤-${(ddFromWavePeak * 100).toFixed(2)}%·${isLiveProbe ? '待收盘确认' : '脉冲回落锁盈'}`,
    };
  }

  // 2A-3) 常规强势冲高触静态卖区或高位乖离回落（要求真实回落而非 1 分钱停顿，按波段去重）
  const hitSellZone = staticSellLo > 0 && pPrev.price >= staticSellLo * 0.998;
  const hitSellBias = bPrev >= sellBiasThresh || bCur >= sellBiasThresh;
  const aboveOrNearVwap = !(pPrev.avg > 0) || pPrev.price >= pPrev.avg * 0.995;
  const localDropRatio = pPrev.price > 0 ? (pPrev.price - p.price) / pPrev.price : 0;
  const minHighSellDrop = Math.max(0.0028, (effGrid * 0.16) / 100);
  const meaningfulHighPullback = localDropRatio >= minHighSellDrop || (ddFromWavePeak >= minHighSellDrop && turnedDown);
  const canWaveNormalSell = !waveState.waveSellEmitted && gapSinceLastSell >= 10;
  if (
    i >= 5 &&
    !nearCeiling &&
    canWaveNormalSell &&
    aboveOrNearVwap &&
    (hitSellZone || hitSellBias) &&
    isLocalPeak &&
    turnedDown &&
    meaningfulHighPullback
  ) {
    const isHeavyStall = avgVolWin > 0 && (+pPrev.vol || 0) >= avgVolWin * 1.5;
    const isLightPush = avgVolWin > 0 && (+pPrev.vol || 0) <= avgVolWin * 0.85;
    const parts = [];
    if (hitSellZone) parts.push(`触静态卖区≥¥${f2(staticSellLo)}`);
    if (hitSellBias) parts.push(`偏离均价+${Math.max(bPrev, bCur).toFixed(2)}%`);
    if (highOpenSmash) parts.push('高开易回落基因');
    if (isLiveProbe) parts.push('待收盘确认');
    else if (isHeavyStall) parts.push('放量滞涨回落');
    else if (isLightPush) parts.push('缩量冲高回落');
    else parts.push('冲高回落拐头');
    return {
      type: 'SELL',
      kind: 'high_sell',
      confirmed: !isLiveProbe,
      locked: !isLiveProbe,
      isProbe: isLiveProbe,
      idx: i,
      slot241: curSlot,
      t: p.t,
      px: p.price,
      bias: bCur,
      waveId: waveState.waveId,
      peakPx: waveState.wavePeakPx || pPrev.price,
      reason: parts.join('·'),
    };
  }

  // 2B) 弱势均线反压格局：反抽均线或波峰受阻回落
  const minRejectBounce = 1 + Math.max(0.008, (effGrid * 0.42) / 100);
  const canVwapRejectSell = gapSinceLastSell >= 14 && (!lastSig || lastSig.type === 'BUY' || pPrev.price >= waveState.lowSinceLastSell * minRejectBounce);
  if (
    i >= 12 &&
    !nearCeiling &&
    canVwapRejectSell &&
    weakVwapContext &&
    isLocalPeak &&
    turnedDown &&
    p.avg > 0 &&
    p.price < p.avg
  ) {
    const lowSoFar = dayLowSoFar[i - 1] || pPrev.price;
    const dropFromAnchor = staticAnchor > 0 && lowSoFar <= staticAnchor * (1 - Math.max(0.012, (effGrid * 0.55) / 100));
    const dropFromDayPeak = waveState.dayPeakPx > 0 &&
      waveState.dayPeakPx >= staticAnchor * 1.018 &&
      lowSoFar <= waveState.dayPeakPx * (1 - Math.max(0.025, (effGrid * 1.2) / 100));
    const nearVwapResist = pPrev.avg > 0 && pPrev.price >= pPrev.avg * 0.986 && pPrev.price <= pPrev.avg * 1.008;
    let low20 = Infinity;
    for (let k = Math.max(0, i - 20); k < i; k++) {
      const pk = +pts[k].price || 0;
      if (pk > 0 && pk < low20) low20 = pk;
    }
    const validBounceOffLow = Number.isFinite(low20) && pPrev.price >= low20 * (1 + Math.max(0.006, (effGrid * 0.30) / 100));
    if ((dropFromAnchor || dropFromDayPeak) && (nearVwapResist || validBounceOffLow)) {
      const parts = ['反抽均线受阻回落'];
      if (obvDistributing) parts.push('OBV派发');
      parts.push(isLiveProbe ? '待收盘确认' : '倒T减仓');
      return {
        type: 'SELL',
        kind: 'vwap_reject_sell',
        confirmed: !isLiveProbe,
        locked: !isLiveProbe,
        isProbe: isLiveProbe,
        idx: i,
        slot241: curSlot,
        t: p.t,
        px: p.price,
        bias: bCur,
        reason: parts.join('·'),
      };
    }
  }

  // 2C) 破位止损卖点（当日至多 1 次）
  if (
    canEmitStopSell &&
    staticStopPx > 0 &&
    i >= 5 &&
    p.price < staticStopPx * 0.995 &&
    pPrev.price < staticStopPx * 0.998 &&
    p.price <= pPrev.price &&
    p.avg > 0 &&
    p.price < p.avg * 0.993 &&
    (hasPriorBuy || vwapResistance || obvDistributing || preBear || preBoxBroken)
  ) {
    return {
      type: 'SELL',
      kind: 'stop_sell',
      confirmed: !isLiveProbe,
      locked: !isLiveProbe,
      isProbe: isLiveProbe,
      idx: i,
      slot241: curSlot,
      t: p.t,
      px: p.price,
      bias: bCur,
      reason: `跌破静态止损¥${f2(staticStopPx)}${obvDistributing ? '·放量派发' : ''}·${isLiveProbe ? '待收盘确认' : '破位离场'}`,
    };
  }

  return null;
}
