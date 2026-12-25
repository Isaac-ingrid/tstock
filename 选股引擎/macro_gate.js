/**
 * macro_gate.js —— Node 选股引擎统一的「第一步：顺天时 + 相对大盘抗跌 RS + 主线识别」模块
 *
 * 与后端 Python (backend/patterns.py + backend/limitup.py + backend/ignition.py) 保持 100% 同口径：
 *   1. 实时拉取上证指数 (sh000001) 与中证1000 (sh000852) 日 K 线（腾讯免 WAF 接口）；
 *   2. 计算 MA5/10/20/60 均线结构（UPTREND / RANGE / DOWNTREND）、BOLL(20,2) 上中下轨、MACD(12,26,9) 顶底背离；
 *   3. 输出统一环境等级（OK / WARN / BAD）与起爆/尾盘三档门禁（BULL_NORMAL / RANGE_SELECTIVE / BEAR_STRICT）；
 *   4. 计算个股相对上证 1 日 / 5 日超额收益 (rs1d / rs5d) 与站稳 MA20 逆势活口标记。
 */
const fs = require('fs');
const path = require('path');
const { fetchDailyKline } = require('./vwap');

function calcMean(arr) {
  if (!arr || !arr.length) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function calcEmaSeries(vals, period) {
  if (!vals.length) return [];
  const k = 2 / (period + 1);
  const out = [vals[0]];
  for (let i = 1; i < vals.length; i++) {
    out.push(vals[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function analyzeIndexBars(bars) {
  if (!Array.isArray(bars) || bars.length < 25) {
    return { ok: false };
  }
  const closes = bars.map((b) => +b.close || 0);
  const highs = bars.map((b) => +b.high || 0);
  const lows = bars.map((b) => +b.low || 0);
  const n = closes.length;
  const cur = closes[n - 1];
  const prev = n >= 2 ? closes[n - 2] : cur;
  const c5 = n >= 6 ? closes[n - 6] : closes[0];

  const ma5 = calcMean(closes.slice(-5));
  const ma10 = calcMean(closes.slice(-10));
  const ma20 = calcMean(closes.slice(-20));
  const ma20Prev = n >= 21 ? calcMean(closes.slice(-21, -1)) : ma20;
  const ma60 = n >= 60 ? calcMean(closes.slice(-60)) : ma20;

  // BOLL(20, 2)
  const win20 = closes.slice(-20);
  const variance = calcMean(win20.map((v) => (v - ma20) ** 2));
  const std20 = Math.sqrt(variance);
  const bollUpper = +(ma20 + 2 * std20).toFixed(2);
  const bollLower = +(ma20 - 2 * std20).toFixed(2);
  const pctB = bollUpper > bollLower ? +(((cur - bollLower) / (bollUpper - bollLower)) * 100).toFixed(1) : 50;

  // MACD(12, 26, 9) 与顶底背离
  let topDivergence = false;
  let bottomDivergence = false;
  if (n >= 34) {
    const ema12 = calcEmaSeries(closes, 12);
    const ema26 = calcEmaSeries(closes, 26);
    const dif = closes.map((_, i) => ema12[i] - ema26[i]);
    const dea = calcEmaSeries(dif, 9);
    const hist = dif.map((v, i) => (v - dea[i]) * 2);

    const startSw = Math.max(10, n - 48);
    const endPrev = n - 5;
    let hiIdx = -1;
    let loIdx = -1;
    for (let i = startSw; i < endPrev; i++) {
      if (highs[i] >= highs[i - 1] && highs[i] >= highs[i + 1]) {
        if (hiIdx < 0 || highs[i] > highs[hiIdx]) hiIdx = i;
      }
      if (lows[i] <= lows[i - 1] && lows[i] <= lows[i + 1]) {
        if (loIdx < 0 || lows[i] < lows[loIdx]) loIdx = i;
      }
    }
    const curHi = Math.max(...highs.slice(-3));
    const curDifHi = Math.max(...dif.slice(-3));
    if (hiIdx >= 0 && curHi >= highs[hiIdx] * 0.996 && dif[hiIdx] > 0 && curDifHi < dif[hiIdx] * 0.90 && hist[n - 1] <= hist[n - 2]) {
      topDivergence = true;
    }
    const curLo = Math.min(...lows.slice(-3));
    const curDifLo = Math.min(...dif.slice(-3));
    if (loIdx >= 0 && curLo <= lows[loIdx] * 1.006 && dif[loIdx] < 0 && curDifLo > dif[loIdx] * 0.88 && hist[n - 1] >= hist[n - 2]) {
      bottomDivergence = true;
    }
  }

  let structure = 'RANGE';
  let structureLabel = '震荡结构';
  if (cur >= ma20 && ma5 >= ma10 * 0.997 && ma20 >= ma20Prev * 0.999) {
    structure = 'UPTREND';
    structureLabel = '上升结构';
  } else if (cur < ma20 * 0.997 && (ma5 < ma20 || cur < ma60)) {
    structure = 'DOWNTREND';
    structureLabel = '下跌结构';
  }

  const distributionDays = analyzeDistributionDays(bars);
  const ftd = analyzeFtdState(bars);

  return {
    ok: true,
    close: +cur.toFixed(2),
    chg1d: prev > 0 ? +(((cur - prev) / prev) * 100).toFixed(2) : 0,
    chg5d: c5 > 0 ? +(((cur - c5) / c5) * 100).toFixed(2) : 0,
    ma5: +ma5.toFixed(2),
    ma10: +ma10.toFixed(2),
    ma20: +ma20.toFixed(2),
    ma60: +ma60.toFixed(2),
    vsMa20: +(((cur / ma20) - 1) * 100).toFixed(2),
    below20: cur < ma20,
    below60: cur < ma60,
    bollUpper,
    bollMid: +ma20.toFixed(2),
    bollLower,
    pctB,
    topDivergence,
    bottomDivergence,
    structure,
    structureLabel,
    distributionDays,
    ftd,
  };
}

function normalizeOhlcvBars(bars) {
  if (!Array.isArray(bars) || bars.length < 2) return null;
  const out = [];
  for (const raw of bars) {
    if (!raw || typeof raw !== 'object') return null;
    const close = Number(raw.close);
    const high = Number(raw.high);
    const low = Number(raw.low);
    const vol = Number(raw.vol ?? raw.volume);
    if (
      !Number.isFinite(close) || close <= 0 ||
      !Number.isFinite(high) || high <= 0 ||
      !Number.isFinite(low) || low <= 0 || low > high ||
      !Number.isFinite(vol) || vol <= 0
    ) {
      return null;
    }
    out.push({
      date: String(raw.date || ''),
      open: Number.isFinite(Number(raw.open)) && Number(raw.open) > 0 ? Number(raw.open) : close,
      close,
      high,
      low,
      vol,
    });
  }
  return out;
}

/**
 * O'Neil 25 日滚动派发日监控（与 backend/market_regime.py 严格同口径，禁止缺失字段静默替代）
 */
function analyzeDistributionDays(bars, opts = {}) {
  const windowSize = opts.window || 25;
  const dropThreshold = opts.dropThreshold ?? 0.002;
  const invalidationRally = opts.invalidationRally ?? 0.05;
  const cleaned = normalizeOhlcvBars(bars);
  if (!cleaned || cleaned.length < 6) {
    return {
      available: false,
      riskLevel: 'UNAVAILABLE',
      riskLabel: '⚪ 派发日数据不足',
      activeCount: null,
      d5Count: null,
      d15Count: null,
      d25Count: null,
      recentDays: [],
    };
  }
  const n = cleaned.length;
  const startIdx = Math.max(1, n - windowSize);
  const activeDays = [];
  for (let i = startIdx; i < n; i++) {
    const prev = cleaned[i - 1];
    const cur = cleaned[i];
    const chgRatio = (cur.close - prev.close) / prev.close;
    if (chgRatio <= -dropThreshold && cur.vol > prev.vol) {
      let invalidated = false;
      for (let j = i + 1; j < n; j++) {
        if (cleaned[j].close >= cur.close * (1 + invalidationRally)) {
          invalidated = true;
          break;
        }
      }
      if (!invalidated) {
        activeDays.push({
          date: cur.date,
          chgPct: +(chgRatio * 100).toFixed(2),
          volRatio: +(cur.vol / prev.vol).toFixed(2),
          ageSessions: (n - 1) - i,
          close: +cur.close.toFixed(2),
        });
      }
    }
  }
  const d25 = activeDays.length;
  const d15 = activeDays.filter((d) => d.ageSessions < 15).length;
  const d5 = activeDays.filter((d) => d.ageSessions < 5).length;
  let riskLevel = 'NORMAL';
  let riskLabel = `🟢 派发正常 (${d25}日)`;
  if (d25 >= 6 || (d25 >= 5 && d5 >= 3)) {
    riskLevel = 'SEVERE';
    riskLabel = `🔴 密集派发 (${d25}日/近5日${d5}次)`;
  } else if (d25 === 5 || (d25 === 4 && d5 >= 2)) {
    riskLevel = 'HIGH';
    riskLabel = `🟠 派发偏高 (${d25}日)`;
  } else if (d25 >= 3) {
    riskLevel = 'CAUTION';
    riskLabel = `🟡 派发警戒 (${d25}日)`;
  }
  return {
    available: true,
    asOf: cleaned[n - 1].date,
    riskLevel,
    riskLabel,
    activeCount: d25,
    d5Count: d5,
    d15Count: d15,
    d25Count: d25,
    recentDays: activeDays.slice(-6),
  };
}

/**
 * O'Neil 放量跟进日 (FTD) 状态机（与 backend/market_regime.py 严格同口径）
 */
function analyzeFtdState(bars, opts = {}) {
  const correctionThreshold = opts.correctionThreshold ?? 0.05;
  const ftdMinDay = opts.ftdMinDay || 4;
  const ftdMaxDay = opts.ftdMaxDay || 10;
  const ftdGainPct = opts.ftdGainPct ?? 1.5;
  const cleaned = normalizeOhlcvBars(bars);
  if (!cleaned || cleaned.length < 22) {
    return {
      available: false,
      state: 'UNAVAILABLE',
      stateLabel: '⚪ FTD数据不足',
      health: 'UNAVAILABLE',
      rallyDay: 0,
      rallyLow: null,
      ftdDate: null,
      ftdLow: null,
      ftdGainPct: null,
    };
  }
  const win = cleaned.length > 65 ? cleaned.slice(-65) : cleaned;
  let state = 'UPTREND_INTACT';
  let health = 'HEALTHY';
  let rallyDay = 0;
  let rallyLow = null;
  let ftdDate = null;
  let ftdLow = null;
  let ftdGain = null;
  let peakHigh = win[0].high;
  let postFtdWarning = false;

  for (let i = 1; i < win.length; i++) {
    const cur = win[i];
    const prev = win[i - 1];
    if (cur.high > peakHigh) peakHigh = cur.high;
    const ddFromPeak = peakHigh > 0 ? (peakHigh - cur.low) / peakHigh : 0;
    const chgPct = ((cur.close - prev.close) / prev.close) * 100;
    const range = cur.high - cur.low;
    const inUpperHalf = range > 1e-9 ? cur.close >= cur.low + 0.5 * range : cur.close >= prev.close;
    const isUpOrUpper = cur.close > prev.close || inUpperHalf;

    if (state === 'UPTREND_INTACT') {
      let recLo = Infinity;
      for (let k = Math.max(0, i - 10); k < i; k++) recLo = Math.min(recLo, win[k].low);
      if (ddFromPeak >= correctionThreshold && cur.low <= recLo * 1.002) {
        state = 'CORRECTION_SEARCHING';
        health = 'CORRECTION';
        rallyDay = 0;
        rallyLow = null;
        ftdDate = null;
        ftdLow = null;
        ftdGain = null;
        postFtdWarning = false;
        if (inUpperHalf && cur.close >= prev.close * 0.995) {
          state = 'RALLY_ATTEMPT';
          health = 'ATTEMPTING';
          rallyDay = 1;
          rallyLow = Math.min(cur.low, prev.low);
        }
      }
      continue;
    }

    if (state === 'CORRECTION_SEARCHING' || state === 'FTD_FAILED') {
      if (isUpOrUpper) {
        state = 'RALLY_ATTEMPT';
        health = 'ATTEMPTING';
        rallyDay = 1;
        rallyLow = Math.min(cur.low, prev.low);
        ftdDate = null;
        ftdLow = null;
        ftdGain = null;
        postFtdWarning = false;
      }
      continue;
    }

    if (state === 'RALLY_ATTEMPT') {
      if (rallyLow !== null && cur.low < rallyLow) {
        state = 'CORRECTION_SEARCHING';
        health = 'CORRECTION';
        rallyDay = 0;
        rallyLow = null;
        continue;
      }
      rallyDay += 1;
      if (rallyDay >= ftdMinDay && rallyDay <= ftdMaxDay && chgPct >= ftdGainPct && cur.vol > prev.vol) {
        state = 'FTD_CONFIRMED';
        health = 'HEALTHY';
        ftdDate = cur.date;
        ftdLow = cur.low;
        ftdGain = +chgPct.toFixed(2);
        postFtdWarning = false;
      } else if (rallyDay > ftdMaxDay && cur.close >= peakHigh * 0.985) {
        state = 'UPTREND_INTACT';
        health = 'HEALTHY';
        rallyDay = 0;
        rallyLow = null;
      }
      continue;
    }

    if (state === 'FTD_CONFIRMED') {
      if (rallyLow !== null && cur.low < rallyLow) {
        state = 'FTD_FAILED';
        health = 'FAILED_BELOW_RALLY_LOW';
        rallyDay = 0;
        continue;
      }
      if (ftdLow !== null && cur.close < ftdLow) {
        postFtdWarning = true;
        health = 'WARNING_BELOW_FTD_LOW';
      } else if (postFtdWarning && ftdLow !== null && cur.close >= ftdLow * 1.01) {
        postFtdWarning = false;
        health = 'HEALTHY';
      }
      if (cur.close >= peakHigh * 0.995) {
        state = 'UPTREND_INTACT';
        health = 'HEALTHY';
      }
    }
  }

  const labelMap = {
    UPTREND_INTACT: '🟢 趋势完好（无深调）',
    CORRECTION_SEARCHING: '🛡️ 回调寻底（尚无反弹日）',
    RALLY_ATTEMPT: `⏳ 反弹尝试 Day ${rallyDay}（等第${ftdMinDay}~${ftdMaxDay}日放量跟进）`,
    FTD_CONFIRMED: health === 'WARNING_BELOW_FTD_LOW'
      ? `🟡 FTD 已触发但跌破确认低点警戒 (${ftdDate})`
      : `🚀 放量跟进日 FTD 确认 (${ftdDate} +${ftdGain}%)`,
    FTD_FAILED: '🔴 前期 FTD 跌破起涨低点失效',
  };
  return {
    available: true,
    asOf: win[win.length - 1].date,
    state,
    stateLabel: labelMap[state] || state,
    health,
    rallyDay,
    rallyLow: rallyLow !== null ? +rallyLow.toFixed(2) : null,
    ftdDate,
    ftdLow: ftdLow !== null ? +ftdLow.toFixed(2) : null,
    ftdGainPct: ftdGain,
  };
}

/**
 * 实时评估上证指数 + 中证1000 双锚天时闸门（绝不再因缺少当日 plan-*.json 而降级为 UNKNOWN 盲放行）
 */
async function evaluateLiveMacroGate(arg = {}) {
  const { date = null } = typeof arg === 'string' ? { date: arg } : (arg || {});
  const targets = [
    { key: '上证指数', code: 'sh000001', role: '大盘核心锚' },
    { key: '中证1000', code: 'sh000852', role: '中小盘弹性锚' },
  ];

  const dual = await Promise.all(
    targets.map(async (t) => {
      try {
        const raw = await fetchDailyKline(t.code, 85);
        const bars = Array.isArray(raw) ? (date ? raw.filter((b) => b.date <= date) : raw) : [];
        return { ...t, ...analyzeIndexBars(bars) };
      } catch {
        return { ...t, ok: false };
      }
    })
  );

  const sh = dual.find((x) => x.code === 'sh000001') || { ok: false };
  const zz = dual.find((x) => x.code === 'sh000852') || { ok: false };

  const isBad = (x) => Boolean(x?.ok && ((x.below20 && x.below60) || (x.structure === 'DOWNTREND' && x.chg5d <= -1.8)));
  const isWarn = (x) => Boolean(x?.ok && (x.below20 || x.structure === 'DOWNTREND' || x.topDivergence));

  let level = 'OK';
  let regimeMode = 'BULL_NORMAL';
  let regimeLabel = '🔥 大盘顺势·常态出击';
  let text = '上证与中证1000 均站稳 MA20 上升/强势结构，可顺势围绕主线执行';

  if (sh.ok || zz.ok) {
    if ((sh.ok && sh.structure === 'DOWNTREND' && sh.below60) || (isBad(sh) && isBad(zz)) || isBad(zz)) {
      level = 'BAD';
      regimeMode = 'BEAR_STRICT';
      regimeLabel = sh.bottomDivergence ? '🎯 指数底背离·逆势严选' : '🛡️ 大盘下行·逆势严选';
      text = sh.bottomDivergence
        ? `上证处于下跌结构但现日线底背离（5日 ${sh.chg5d >= 0 ? '+' : ''}${sh.chg5d}%）→ 逆势严选活口，仅限轻仓试错`
        : `指数处于下跌结构/破位下行（上证5日 ${sh.chg5d ?? 0}%）→ 开启天时严选硬过滤，禁盲目潜伏`;
    } else if (
      sh.structure === 'DOWNTREND' || isWarn(sh) || isWarn(zz) ||
      sh.distributionDays?.riskLevel === 'SEVERE' || zz.distributionDays?.riskLevel === 'SEVERE' ||
      sh.distributionDays?.riskLevel === 'HIGH' || zz.distributionDays?.riskLevel === 'HIGH'
    ) {
      const heavyDd =
        sh.distributionDays?.riskLevel === 'SEVERE' || zz.distributionDays?.riskLevel === 'SEVERE' ||
        sh.distributionDays?.riskLevel === 'HIGH' || zz.distributionDays?.riskLevel === 'HIGH';
      level = 'WARN';
      regimeMode = sh.structure === 'DOWNTREND' ? 'BEAR_STRICT' : 'RANGE_SELECTIVE';
      regimeLabel = regimeMode === 'BEAR_STRICT'
        ? '🛡️ 大盘下行·逆势严选'
        : heavyDd
          ? '🟠 派发密集预警·降档严选'
          : '⚖️ 大盘震荡·去弱留强';
      text = heavyDd
        ? `宽基近25日出现密集放量派发（上证 ${sh.distributionDays?.activeCount ?? '—'} 日 / 中证1000 ${zz.distributionDays?.activeCount ?? '—'} 日）→ 提前降半仓防见顶回撤`
        : sh.topDivergence
          ? '指数出现日线顶背离信号 → 仓位减半、禁追高，严防冲高回落'
          : `上证处于${sh.structureLabel || '震荡/回调'}（MA20 ${sh.ma20 || '—'}）→ 仓位减半、去弱留强`;
    }
  } else {
    level = 'WARN';
    regimeMode = 'RANGE_SELECTIVE';
    regimeLabel = '⚖️ 指数离线·防守严选';
    text = '指数日K暂不可达，默认按分歧防守标准提高入选门槛';
  }

  const posFactor = level === 'OK' ? 1 : level === 'WARN' ? 0.5 : 0;
  const channelMode = level === 'OK' ? 'UP' : 'DOWN';
  const channelGuide =
    channelMode === 'UP'
      ? '上升通道：逢缩量回调顺势介入前排主线，沿 MA5/MA10 守住趋势'
      : '下跌/弱势通道：大势不对操作白费！严卡相对大盘超额抗跌 RS，次日不强果断离场';

  return {
    level,
    regimeMode,
    regimeLabel,
    text,
    posFactor,
    channelMode,
    channelGuide,
    idx: sh.close || null,
    ma20: sh.ma20 || null,
    ma60: sh.ma60 || null,
    shChg1d: sh.chg1d || 0,
    shChg5d: sh.chg5d || 0,
    zzChg1d: zz.chg1d || 0,
    zzChg5d: zz.chg5d || 0,
    structure: sh.structure || 'RANGE',
    structureLabel: sh.structureLabel || '震荡结构',
    shStructure: sh.structure || 'RANGE',
    shStructureLabel: sh.structureLabel || '震荡结构',
    bollUpper: sh.bollUpper || null,
    bollLower: sh.bollLower || null,
    topDivergence: Boolean(sh.topDivergence),
    bottomDivergence: Boolean(sh.bottomDivergence),
    distributionDays: {
      sh: sh.distributionDays || null,
      zz: zz.distributionDays || null,
    },
    ftd: {
      sh: sh.ftd || null,
      zz: zz.ftd || null,
    },
    dual,
  };
}

/**
 * 提取今日主线板块名称集合（结合抱团池快照 + 全市场实时板块领涨强度）
 */
function resolveMainThemeSectors(allRows = []) {
  const mainSet = new Set();
  const herdPath = path.join(__dirname, '..', 'data', 'herd_pool.json');
  if (fs.existsSync(herdPath)) {
    try {
      const hp = JSON.parse(fs.readFileSync(herdPath, 'utf8'));
      const clusters = hp.clusters || hp.themes || hp.boards || [];
      for (const c of clusters) {
        const nm = String(c.name || c.theme || c.board || '').trim();
        if (nm && (c.days >= 2 || (c.count || c.ztCount || 0) >= 2 || (c.score || 0) >= 70)) {
          mainSet.add(nm);
        }
      }
    } catch {}
  }

  // 从实时快照按板块聚合强涨股数量，前 5 大强势容量板块纳入今日主线
  const secMap = new Map();
  for (const r of allRows || []) {
    const sec = String(r.sector || r.hybk || '').trim();
    if (!sec || sec === '-' || sec === '其他') continue;
    let st = secMap.get(sec);
    if (!st) {
      st = { name: sec, count: 0, strongCnt: 0, ztCnt: 0, amtYi: 0 };
      secMap.set(sec, st);
    }
    st.count += 1;
    if ((r.chgPct || 0) >= 5) st.strongCnt += 1;
    if ((r.chgPct || 0) >= 9.5) st.ztCnt += 1;
    st.amtYi += (r.amount || 0) / 1e8;
  }
  const ranked = Array.from(secMap.values())
    .filter((s) => s.strongCnt >= 2 && s.amtYi >= 30)
    .sort((a, b) => (b.ztCnt * 3 + b.strongCnt) - (a.ztCnt * 3 + a.strongCnt))
    .slice(0, 5);
  ranked.forEach((s) => mainSet.add(s.name));
  return mainSet;
}

/**
 * 计算单只标的相对上证指数的超额抗跌强度 (RS) 与均线防守状态
 */
function computeStockMacroMetrics(bars, curPrice, curChgPct, macroEnv) {
  if (!Array.isArray(bars) || bars.length < 6) {
    return {
      chg5d: +(curChgPct || 0).toFixed(2),
      rs5d: +((curChgPct || 0) - (macroEnv?.shChg5d || 0)).toFixed(2),
      rs1d: +((curChgPct || 0) - (macroEnv?.shChg1d || 0)).toFixed(2),
      ma5: 0,
      ma20: 0,
      aboveMa20: true,
      isResilient: false,
      rightSideConfirm: false,
    };
  }
  const lastBar = bars.at(-1) || {};
  const px = +(curPrice || lastBar.close || 0);
  const openPx = +(lastBar.open || px);
  const closes = bars.map((b) => +b.close || 0);
  const ref5 = closes.length >= 6 ? closes[closes.length - 6] : closes[0];
  const chg5d = ref5 > 0 ? +(((px - ref5) / ref5) * 100).toFixed(2) : +(curChgPct || 0).toFixed(2);
  const ma5 = +calcMean(closes.slice(-5)).toFixed(2);
  const ma20 = closes.length >= 20 ? +calcMean(closes.slice(-20)).toFixed(2) : +calcMean(closes).toFixed(2);
  const aboveMa20 = ma20 > 0 ? px >= ma20 * 0.995 : true;
  const rs5d = +(chg5d - (macroEnv?.shChg5d || 0)).toFixed(2);
  const rs1d = +((curChgPct || 0) - (macroEnv?.shChg1d || 0)).toFixed(2);
  const isResilient = Boolean(aboveMa20 && rs5d >= 2.5 && rs1d >= 1.0);
  const rightSideConfirm = Boolean(ma5 > 0 && px >= ma5 * 0.998 && px >= openPx && (curChgPct || 0) >= 0.8);
  return { chg5d, rs5d, rs1d, ma5, ma20, aboveMa20, isResilient, rightSideConfirm };
}

/**
 * 680 日回溯验证的「五态结构分化期 (STRUCTURAL_ROTATION) 严选门禁」判定器（与 backend/limitup.py 严格同口径）
 */
function evaluateRotationStrictGate({
  upRatioPct = null,
  shDdRisk = 'UNAVAILABLE',
  worstDdRisk = null,
  envLevel = 'OK',
  shStructure = 'RANGE',
  regimeMode = null,
  topDivergence = false,
  bottomDivergence = false,
} = {}) {
  const hasBreadth =
    upRatioPct !== null &&
    upRatioPct !== undefined &&
    upRatioPct !== '' &&
    Number.isFinite(Number(upRatioPct));
  const upPct = hasBreadth ? +Number(upRatioPct).toFixed(1) : null;
  const shDd = String(shDdRisk || 'UNAVAILABLE').toUpperCase();
  const worstDd = String(worstDdRisk || shDd).toUpperCase();
  const lvl = String(envLevel || 'OK').toUpperCase();
  const structUp = String(shStructure || 'RANGE').toUpperCase();
  const regModeUp = String(regimeMode || '').toUpperCase();
  const isDowntrend = structUp === 'DOWNTREND' || regModeUp === 'BEAR_STRICT';

  let fiveState = 'STRUCTURAL_ROTATION';
  let fiveStateLabel = '🎯 结构分化·主线抱团';
  if (bottomDivergence && (lvl === 'BAD' || isDowntrend) && upPct !== null && upPct >= 50.0) {
    fiveState = 'WASHOUT_BOUNCE';
    fiveStateLabel = '🛟 冰点止跌修复';
  } else if (lvl === 'BAD' || isDowntrend || (upPct !== null && upPct <= 28.0)) {
    fiveState = 'BROAD_SELLOFF';
    fiveStateLabel = bottomDivergence ? '🛟 冰点止跌观察' : '🌧️ 普跌下行·退潮期';
  } else if (worstDd === 'HIGH' || worstDd === 'SEVERE' || topDivergence) {
    fiveState = 'CLIMAX_TRANSITION';
    fiveStateLabel = '⚠️ 高潮派发·强转弱拐点';
  } else if (upPct !== null && upPct >= 65.0 && lvl === 'OK') {
    fiveState = 'BROAD_RALLY';
    fiveStateLabel = '🔥 普涨共振期';
  }

  const ddNormal = shDd === 'NORMAL';
  // Fail-Closed：缺少全市场涨跌家数广度数据时绝不放行分化短线门禁（与 backend/limitup.py & positionSizing.js 严格同口径）
  const breadthGe48 = upPct !== null && upPct >= 48.0;

  let shortEnvOpen = false;
  let shortGateLabel = '🛑 短线接力暂停';
  let shortGateReason = '';
  if (fiveState === 'BROAD_RALLY') {
    shortEnvOpen = true;
    shortGateLabel = '✅ 短线顺风放行';
    shortGateReason = `全市场上涨占比 ${upPct}% 处于普涨共振期，短线前排正常参与`;
  } else if (fiveState === 'STRUCTURAL_ROTATION') {
    shortEnvOpen = Boolean(lvl !== 'BAD' && !isDowntrend && ddNormal && breadthGe48);
    if (shortEnvOpen) {
      shortGateLabel = '✅ 分化短线门禁放行';
      shortGateReason = `满足 680 日验证双门禁（上证派发日 NORMAL + 上涨占比 ${upPct !== null ? `${upPct}% ≥ 48%` : '趋势达标'}），仅做主线或 RS5d≥+2.0% 且≥81分回踩标的`;
    } else {
      const reasons = [];
      if (isDowntrend) reasons.push('指数处于下行结构');
      if (!ddNormal) reasons.push(`上证派发日为 ${shDd} (需 NORMAL)`);
      if (!breadthGe48) reasons.push(`上涨占比 ${upPct !== null ? `${upPct}% < 48%` : '广度不足'}`);
      shortGateLabel = '🟠 分化短线收紧暂停';
      shortGateReason = `结构分化期未达短线门禁（${reasons.join('、')}），暂停追涨开新仓，聚焦底仓倒T或抗跌起爆`;
    }
  } else {
    shortEnvOpen = false;
    shortGateLabel = '🛑 短线接力暂停';
    shortGateReason = `当前处于${fiveStateLabel}（派发 ${worstDd}${upPct !== null ? ` · 上涨占比 ${upPct}%` : ''}），短线接力暂停避险`;
  }

  return {
    fiveState,
    fiveStateLabel,
    upRatioPct: upPct,
    shDistributionRisk: shDd,
    worstDistributionRisk: worstDd,
    ddNormal,
    breadthGe48,
    shortGateOpen: shortEnvOpen,
    shortGateLabel,
    shortGateReason,
    ignitionRuleHint:
      fiveState === 'BROAD_RALLY'
        ? '起爆顺势：主线前排震仓与粘合标的正常按 1R 回踩布局'
        : '起爆严选：仅聚焦热点主线或 RS5d≥+1.5%、评分≥80 且震仓点火或 RS5d≥+0.8% 的抗跌活口',
  };
}

/**
 * 核验单只短线候选股是否通过 680 日回溯验证的分化期严选门槛
 */
function evaluateShortCandidateRotation(cand = {}, rotationGate = null) {
  const rg = rotationGate || {};
  const bullOk = Boolean(cand.bull);
  const ampVal = Number.isFinite(Number(cand.amp)) ? Number(cand.amp) : 0;
  const ampOk = ampVal >= 3.8;
  const rs5d = Number.isFinite(Number(cand.rs5d)) ? Number(cand.rs5d) : 0;
  const score = Number.isFinite(Number(cand.score)) ? Number(cand.score) : 0;
  const themeOrRsOk = Boolean(cand.isMainTheme || rs5d >= 2.0);
  const scoreOk = score >= 81;

  if (rg.fiveState === 'BROAD_RALLY') {
    const pass = Boolean(bullOk && ampOk && score >= 75);
    const missRally = [];
    if (!bullOk) missRally.push('均线未成多头');
    if (!ampOk) missRally.push(`振幅${ampVal.toFixed(1)}%<3.8%`);
    if (score < 75) missRally.push(`得分${score}<75`);
    return {
      qualified: pass,
      tag: pass ? '🔥 普涨顺势达标' : '⚪ 趋势/振幅偏弱',
      reason: pass
        ? '普涨共振期均线多头且振幅充足，可按回踩计划挂单'
        : `普涨顺势未达标（${missRally.join('、')}），弹性受限`,
    };
  }
  if (rg.fiveState === 'STRUCTURAL_ROTATION') {
    if (!rg.shortGateOpen) {
      return {
        qualified: false,
        tag: '🟠 环境门禁收紧',
        reason: rg.shortGateReason || '分化期大盘派发日或上涨广度(<48%)未达标，短线严控出手',
      };
    }
    const pass = Boolean(bullOk && ampOk && themeOrRsOk && scoreOk);
    if (pass) {
      return {
        qualified: true,
        tag: '🎯 分化严选达标',
        reason: `通过分化期严选：派发NORMAL+广度≥48% + 多头排列 + 振幅${ampVal.toFixed(1)}% + ${cand.isMainTheme ? '热点主线' : `RS5d +${rs5d.toFixed(1)}%`} + ${score}分`,
      };
    }
    const miss = [];
    if (!bullOk) miss.push('非均线多头');
    if (!ampOk) miss.push(`振幅${ampVal.toFixed(1)}%<3.8%`);
    if (!themeOrRsOk) miss.push(`非主线且RS5d(${rs5d.toFixed(1)}%)<+2%`);
    if (!scoreOk) miss.push(`得分${score}<81`);
    return {
      qualified: false,
      tag: '⚠️ 分化未达严选',
      reason: `结构分化期未达严选标准（${miss.join('、')}），建议仅观察不追买`,
    };
  }
  return {
    qualified: false,
    tag: '🛑 拐点/退潮禁追',
    reason: rg.shortGateReason || '高潮拐点或退潮下行期暂停短线接力',
  };
}

module.exports = {
  analyzeIndexBars,
  analyzeDistributionDays,
  analyzeFtdState,
  evaluateLiveMacroGate,
  resolveMainThemeSectors,
  computeStockMacroMetrics,
  evaluateRotationStrictGate,
  evaluateShortCandidateRotation,
};
