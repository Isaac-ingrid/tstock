/* ============================================================
   A股做T执行台 · 分时快照标准化、单调合并与日K锚点就绪校验 (rtMinuteSnapshot.js)
   职责：
   1. 严格交易分钟合法性校验、去重与缺口检测（11:30 / 13:00 无碰撞）
   2. 单调合并防滞后短包倒灌，补缺后按 cumVol/cumAmt 精准重算相邻差分成交量
   3. 截至昨日 >= 21 根已完成历史日K就绪校验（Fail-Closed）与盘中实时态判定
   ============================================================ */

import { todayStr } from './utils.js';

export const MIN_HISTORY_DAILY_BARS = 21;

export function normalizeSessionDate(rawDate) {
  const digits = String(rawDate || '').replace(/\D/g, '');
  if (digits.length >= 8) {
    return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  }
  return '';
}

/**
 * 校验 HHMM 是否属于 A 股合法连续竞价分钟：
 * 上午 09:30~11:30 (570..690)，下午 13:00~15:00 (780..900)，且分钟位 00..59。
 */
export function isValidTradeHHMM(hhmm) {
  const clean = String(hhmm || '').replace(':', '').trim();
  if (!/^\d{4}$/.test(clean)) return false;
  const hh = +clean.slice(0, 2);
  const mm = +clean.slice(2, 4);
  if (mm < 0 || mm > 59 || hh < 0 || hh > 23) return false;
  const mins = hh * 60 + mm;
  return (mins >= 570 && mins <= 690) || (mins >= 780 && mins <= 900);
}

/**
 * 将 HHMM 映射为 A 股全天标准 241 分钟槽位 [0..240]
 * 09:30 -> 0, 10:30 -> 60, 11:30/13:00 -> 120, 14:00 -> 180, 15:00 -> 240
 */
export function hhmmToSlot241(hhmm) {
  const clean = String(hhmm || '').replace(':', '').trim().slice(0, 4);
  if (!/^\d{4}$/.test(clean)) return NaN;
  const hh = +clean.slice(0, 2);
  const mm = +clean.slice(2, 4);
  if (mm > 59 || hh > 23) return NaN;
  const mins = hh * 60 + mm;
  if (mins <= 570) return 0;
  if (mins <= 690) return mins - 570;
  if (mins < 780) return 120;
  if (mins <= 900) return 120 + (mins - 780);
  return 240;
}

/**
 * 严格单调分钟排序键（11:30 = 690 < 13:00 = 780，避免午休首尾碰撞）
 */
export function hhmmToSortKey(hhmm) {
  const clean = String(hhmm || '').replace(':', '').trim().slice(0, 4);
  if (!/^\d{4}$/.test(clean)) return NaN;
  const hh = +clean.slice(0, 2);
  const mm = +clean.slice(2, 4);
  if (mm > 59 || hh > 23) return NaN;
  return hh * 60 + mm;
}

function _isConsecutiveTradeMinute(prevKey, curKey) {
  if (!Number.isFinite(prevKey) || !Number.isFinite(curKey)) return true;
  if (curKey - prevKey === 1) return true;
  // 11:30 (690) -> 13:00 (780) 属于正常午休衔接，不是缺行
  if (prevKey === 690 && curKey === 780) return true;
  return false;
}

/**
 * 标准化分时分钟序列：校验合法交易分钟、严格排序、同分钟去重、标记缺行缺口
 */
export function normalizeMinutePts(rawPts = []) {
  if (!Array.isArray(rawPts) || !rawPts.length) {
    return { pts: [], missingCount: 0, gapTimes: [], lastSlot: -1, lastSortKey: -1 };
  }
  const byTime = new Map();
  for (let i = 0; i < rawPts.length; i++) {
    const item = rawPts[i];
    if (!item) continue;
    const t = String(item.t || '').replace(':', '').trim().slice(0, 4);
    if (!isValidTradeHHMM(t)) continue;
    const price = +item.price;
    if (!(price > 0) || !Number.isFinite(price)) continue;
    const sortKey = hhmmToSortKey(t);
    if (!Number.isFinite(sortKey)) continue;
    const vol = Math.max(0, +item.vol || 0);
    const amt = Math.max(0, +item.amt || 0);
    const avg = +item.avg > 0 && Number.isFinite(+item.avg) ? +item.avg : price;
    const cumVol = item.cumVol != null && Number.isFinite(+item.cumVol) ? +item.cumVol : null;
    const cumAmt = item.cumAmt != null && Number.isFinite(+item.cumAmt) ? +item.cumAmt : null;

    const existing = byTime.get(t);
    if (!existing) {
      byTime.set(t, {
        ...item,
        t,
        price,
        vol,
        amt,
        avg,
        ...(cumVol != null ? { cumVol } : {}),
        ...(cumAmt != null ? { cumAmt } : {}),
        _sortKey: sortKey,
      });
    } else {
      // 同分钟重复样本：优先保留累计量更大或更新鲜的记录
      const preferIncoming =
        (cumVol != null && existing.cumVol != null && cumVol >= existing.cumVol) ||
        (cumVol == null && vol >= existing.vol) ||
        (existing.repairedFromCache && !item.repairedFromCache);
      if (preferIncoming) {
        byTime.set(t, {
          ...existing,
          ...item,
          t,
          price,
          vol,
          amt,
          avg,
          ...(cumVol != null ? { cumVol } : {}),
          ...(cumAmt != null ? { cumAmt } : {}),
          _sortKey: sortKey,
        });
      }
    }
  }

  const sorted = Array.from(byTime.values()).sort((a, b) => a._sortKey - b._sortKey);
  let missingCount = 0;
  const gapTimes = [];
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    if (i > 0) {
      const prev = sorted[i - 1];
      if (!_isConsecutiveTradeMinute(prev._sortKey, cur._sortKey)) {
        const diff = prev._sortKey <= 690 && cur._sortKey >= 780
          ? (690 - prev._sortKey) + (cur._sortKey - 780)
          : (cur._sortKey - prev._sortKey - 1);
        if (diff > 0) {
          missingCount += diff;
          gapTimes.push(`${prev.t}->${cur.t}`);
          cur.hasGapBefore = true;
        } else {
          cur.hasGapBefore = false;
        }
      } else {
        cur.hasGapBefore = false;
      }
    } else {
      cur.hasGapBefore = false;
    }
  }

  const last = sorted.length ? sorted[sorted.length - 1] : null;
  return {
    pts: sorted,
    missingCount,
    gapTimes,
    lastSlot: last ? hhmmToSlot241(last.t) : -1,
    lastSortKey: last ? last._sortKey : -1,
  };
}

/**
 * 统一分时快照单调合并层：
 * - 拒绝旧交易日或更短的过期快照覆盖已有较新分时
 * - 合并补全接口偶发漏吐的历史已收盘分钟，绝不静默丢失历史行
 * - 合并后按连续交易分钟的 cumVol/cumAmt 精准重算相邻单分钟 vol/amt，杜绝补缺后成交量双计
 */
export function mergeMinuteSnapshot(existingMin, incomingMin) {
  if (!incomingMin || !Array.isArray(incomingMin.pts)) {
    return existingMin || incomingMin || null;
  }
  const inNorm = normalizeMinutePts(incomingMin.pts);
  const inDate = normalizeSessionDate(incomingMin.date);
  const inLast = inNorm.pts.length ? inNorm.pts[inNorm.pts.length - 1] : null;

  if (!existingMin || !Array.isArray(existingMin.pts) || !existingMin.pts.length) {
    return {
      ...incomingMin,
      pts: inNorm.pts,
      missingCount: inNorm.missingCount,
      gapTimes: inNorm.gapTimes,
      repairedFromCache: false,
      _snapVersion: (incomingMin._snapVersion || 0) + 1,
    };
  }

  const exDate = normalizeSessionDate(existingMin.date);
  if (exDate && inDate && inDate < exDate) {
    return existingMin;
  }
  if (exDate && !inDate && !inNorm.pts.length) {
    // 降级空包不覆盖已有有效分时
    return existingMin;
  }
  if (exDate && inDate && inDate > exDate) {
    return {
      ...incomingMin,
      pts: inNorm.pts,
      missingCount: inNorm.missingCount,
      gapTimes: inNorm.gapTimes,
      repairedFromCache: false,
      _snapVersion: (existingMin._snapVersion || 0) + 1,
    };
  }

  const exNorm = normalizeMinutePts(existingMin.pts);
  const exLast = exNorm.pts.length ? exNorm.pts[exNorm.pts.length - 1] : null;

  // 同交易日：拒绝滞后更短快照覆盖较新进度
  if (exLast && (!inLast || inLast._sortKey < exLast._sortKey)) {
    return existingMin;
  }
  if (
    exLast &&
    inLast &&
    inLast._sortKey === exLast._sortKey &&
    inLast.cumVol != null &&
    exLast.cumVol != null &&
    inLast.cumVol < exLast.cumVol
  ) {
    return existingMin;
  }

  // 按分钟键合并：历史已收盘分钟绝不因新响应偶发缺行而消失
  const mergedMap = new Map();
  for (let i = 0; i < exNorm.pts.length; i++) {
    const p = exNorm.pts[i];
    mergedMap.set(p.t, { ...p });
  }
  const exLastClosedKey = exNorm.pts.length >= 2 ? exNorm.pts[exNorm.pts.length - 2]._sortKey : -1;
  for (let i = 0; i < inNorm.pts.length; i++) {
    const p = inNorm.pts[i];
    const prevBar = mergedMap.get(p.t);
    if (!prevBar) {
      mergedMap.set(p.t, { ...p, repairedFromCache: false });
    } else if (p._sortKey > exLastClosedKey) {
      mergedMap.set(p.t, { ...prevBar, ...p, repairedFromCache: false });
    } else {
      mergedMap.set(p.t, { ...prevBar, repairedFromCache: false });
    }
  }

  // 标记被缓存兜底救回的缺口分钟
  const inTimeSet = new Set(inNorm.pts.map((x) => x.t));
  let repairedCount = 0;
  mergedMap.forEach((val, key) => {
    if (!inTimeSet.has(key)) {
      val.repairedFromCache = true;
      repairedCount += 1;
    }
  });

  const mergedNorm = normalizeMinutePts(Array.from(mergedMap.values()));

  // 按连续分钟的单调 cumVol / cumAmt 重算单分钟差分 vol / amt，彻底消除补缺后缺口紧邻分钟成交量双计
  const pts = mergedNorm.pts;
  for (let i = 0; i < pts.length; i++) {
    const cur = pts[i];
    if (i === 0) {
      if (cur.cumVol != null && cur.cumVol >= 0 && cur.vol > cur.cumVol) {
        cur.vol = cur.cumVol;
      }
      if (cur.cumAmt != null && cur.cumAmt >= 0 && cur.amt > cur.cumAmt) {
        cur.amt = cur.cumAmt;
      }
      continue;
    }
    const prev = pts[i - 1];
    if (_isConsecutiveTradeMinute(prev._sortKey, cur._sortKey)) {
      if (cur.cumVol != null && prev.cumVol != null && cur.cumVol >= prev.cumVol) {
        cur.vol = Math.max(0, cur.cumVol - prev.cumVol);
      }
      if (cur.cumAmt != null && prev.cumAmt != null && cur.cumAmt >= prev.cumAmt) {
        cur.amt = Math.max(0, cur.cumAmt - prev.cumAmt);
      }
    }
  }

  return {
    ...existingMin,
    ...incomingMin,
    date: incomingMin.date || existingMin.date || '',
    prev: incomingMin.prev > 0 ? incomingMin.prev : existingMin.prev || 0,
    bench: incomingMin.bench || existingMin.bench || null,
    book5: incomingMin.book5 || existingMin.book5 || null,
    pts,
    missingCount: mergedNorm.missingCount,
    gapTimes: mergedNorm.gapTimes,
    repairedFromCache: repairedCount > 0,
    _snapVersion: Math.max(existingMin._snapVersion || 0, incomingMin._snapVersion || 0) + 1,
  };
}

/**
 * 提取截至目标交易日之前的已完成历史日K（严格排除今日未收盘K线与未来K线）
 */
export function extractCompletedHistoryKs(rawKs, sessionDate = '') {
  if (!Array.isArray(rawKs) || !rawKs.length) return [];
  const normSession = normalizeSessionDate(sessionDate) || todayStr();
  return rawKs.filter((k) => {
    if (!k || k._live) return false;
    const kd = normalizeSessionDate(k.date);
    if (!kd) return false;
    return kd < normSession;
  });
}

/**
 * 日K锚点就绪校验（Fail-Closed：至少 21 根截至昨日的已完成日K）
 */
export function evaluateDailyAnchorReadiness(s, sessionDate = '') {
  const rawKs = Array.isArray(s?._ks) ? s._ks : [];
  const histKs = extractCompletedHistoryKs(rawKs, sessionDate);
  if (histKs.length < MIN_HISTORY_DAILY_BARS) {
    return {
      ready: false,
      histCount: histKs.length,
      histKs,
      preBear: false,
      preBoxBroken: false,
      reason: rawKs.length === 0 ? '日K锚点校准中…' : `历史日K不足${MIN_HISTORY_DAILY_BARS}根(${histKs.length})，策略信号暂停`,
    };
  }
  const hCloses = histKs.map((k) => +k.close || 0);
  const meanTail = (arr, n) => arr.slice(-n).reduce((a, b) => a + b, 0) / n;
  const yClose = hCloses[hCloses.length - 1];
  const yMa5 = meanTail(hCloses, 5);
  const yMa10 = meanTail(hCloses, 10);
  const yMa20 = meanTail(hCloses, 20);
  const preBear = yMa5 < yMa10 && yMa10 < yMa20 && yClose < yMa5;
  const prev19Low = Math.min(...histKs.slice(-21, -1).map((k) => +k.low || Infinity));
  const preBoxBroken = Number.isFinite(prev19Low) && yClose < prev19Low;
  return {
    ready: true,
    histCount: histKs.length,
    histKs,
    preBear,
    preBoxBroken,
    reason: '',
  };
}

/**
 * 判断分时序列最后一根是否仍处于未收盘跳动状态：
 * - 精确排除午休 11:30~12:59 与 15:00 收盘
 * - 13:00 刚开盘而新分钟尚未吐出（末根仍为 11:30）时返回 false，绝不把已收盘 11:30 翻回探测态
 */
export function isRtSessionLive(sessionDate, pts, cnNow, isTradeDayFlag, explicitIsLive) {
  if (explicitIsLive !== undefined) return Boolean(explicitIsLive);
  const normSession = normalizeSessionDate(sessionDate);
  const cnDate = normalizeSessionDate(cnNow?.dateStr || cnNow?.ds || '');
  if (!isTradeDayFlag || !cnNow || !normSession || normSession !== cnDate) return false;
  if (!Array.isArray(pts) || !pts.length) return false;
  const lastT = String(pts[pts.length - 1]?.t || '').replace(':', '').trim().slice(0, 4);
  const mins = cnNow.mins;
  // 上午连续竞价 09:30~11:29，且末根属于上午盘且未到 11:30
  if (mins >= 570 && mins < 690) return lastT >= '0930' && lastT < '1130';
  // 午休 11:30~12:59：11:30 已经收盘，严禁当作未收盘探测
  if (mins >= 690 && mins < 780) return false;
  // 下午连续竞价 13:00~14:59：仅当下午新分钟已到达（>= 13:00）且未到 15:00 才处于未收盘探测态
  if (mins >= 780 && mins < 900) return lastT >= '1300' && lastT < '1500';
  return false;
}
