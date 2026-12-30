import { protectedStop } from './inventory.js';
/* ============================================================
   A股做T执行台 · 行情数据与技术分析引擎 (api.js)
   ============================================================ */

import { f2, f3, pct, money, money$, fmtIn, fvol, GRID, STOP, FLY, toast, toastOk, toastWarn, toastErr, soundChime, playAlertTone, AUTO_FIELDS, calculateAShareFees } from './utils.js';
import { ALERT_CENTER, saveAlerts, stampData, pool, LOG, SNAP } from './state.js';
import { evaluateChannelHoldingDiscipline } from './risk.js';
import { chartInd, chartEntry, chartMeta } from './chart.js';
import {
  normalizeMinutePts,
  mergeMinuteSnapshot,
  normalizeSessionDate,
  extractCompletedHistoryKs,
  evaluateDailyAnchorReadiness,
  isRtSessionLive,
  resolveCausalHysteresisChannel,
  runCausalIntradayEngine,
} from './rtSignalEngine.js';
import { APP_PAGE_TITLE } from '../data/site.js';
import { isAShareTradeDay, isAShareTradingNow as checkAShareTradingNow, isAShareAuctionNow as checkAShareAuctionNow, isAShareLiveWatchNow as checkAShareLiveWatchNow, getCNClock } from './calendar.js';

/* ===================== 数据层：全腾讯源（行情 / 检索 / 日K） =====================
   选源原则：实测本机到东财域名严重不稳（searchapi 首包 11s+，push2his 直接连不上），
   而腾讯 gtimg.cn 三个域名均为百毫秒级、且都带 Access-Control-Allow-Origin: *。
   故统一到腾讯单一家，彻底去掉东财依赖，降低链路数量。 */
const T_Q = 'https://qt.gtimg.cn/q=';                                  // 实时行情（fetch，CORS *）
const T_S = 'https://proxy.finance.qq.com/ifzqgtimg/appstock/smartbox/search/get';  // 检索（JSON，CORS *）
const T_K = 'https://ifzq.gtimg.cn/appstock/app/fqkline/get';          // 前复权日K（API 稳定节点，免 WAF 501 拦截）

import { fetchT } from './backendApi.js';
export * from './authApi.js';
export * from './backendApi.js';

/* —— 本地代码解析：0 网络请求，纯规则。输入代码这条路完全不依赖检索接口 —— */
export function tcodeFromCode(code){
  const c = String(code).trim();
  if (!/^\d{6}$/.test(c)) return null;
  if (/^(6|9)/.test(c))      return 'sh' + c;   // 沪主板 / 科创板 / 沪B
  if (/^(0|2|3)/.test(c))    return 'sz' + c;   // 深主板 / 中小板 / 创业板 / 深B
  if (/^(4|8)/.test(c))      return 'bj' + c;   // 北交所
  return null;
}
export function tcodeFromInput(v){
  const s = String(v || '').trim().toLowerCase().replace(/\s+/g, '');
  const m = s.match(/^(sh|sz|bj)?(\d{6})$/);
  if (!m) return null;
  return m[1] ? m[1] + m[2] : tcodeFromCode(m[2]);
}
const codeOf = tc => String(tc).replace(/^(sh|sz|bj)/, '');

/* 旧数据迁移：老版本存的是东财 secid，转成腾讯 tcode */
export function tencentCode(secid){
  const [mkt, code] = String(secid).split('.');
  if (mkt === '1') return 'sh' + code;
  if (mkt === '0') return (/^[48]/.test(code) ? 'bj' : 'sz') + code;
  return tcodeFromCode(code);
}

/* —— 检索：腾讯 proxy.finance.qq.com（JSON + CORS *）——
   踩坑记录：另一个常用源 smartbox.gtimg.cn 返回的 Content-Type 是 text/html，
   浏览器按严格 MIME 校验会拒绝把它当脚本执行，script 标签永不触发 onload，
   表现就是"检索一直转圈直到超时"。所以这里必须用 fetch + JSON，不能用 script 注入。
   返回：data.stock = [[市场, 代码, 名称, 备注, 类型], ...] */
export async function searchTencent(q){
  const r = await fetchT(T_S + '?q=' + encodeURIComponent(q) + '&t=all', 8000);
  if (!r.ok) throw new Error('http ' + r.status);
  const j = await r.json();
  const arr = (j && j.data && j.data.stock) || [];
  const seen = {}, out = [];
  arr.forEach(a=>{
    if (!Array.isArray(a) || a.length < 5) return;
    const mkt = a[0], code = String(a[1]), name = a[2], type = a[4];
    if (!/^(sh|sz|bj)$/.test(mkt)) return;      // 只留 A 股三个市场，滤掉港美股
    if (!/^GP-A/.test(type)) return;            // 滤掉 ETF / LOF / 可转债 / 指数 / B股
    if (!/^\d{6}$/.test(code) || seen[code]) return;
    seen[code] = 1;
    out.push({ name, code, tcode: mkt + code,
               market: type === 'GP-A-KCB' ? '科创板' : (/^3/.test(code) ? '创业板' : '主板') });
  });
  return out;
}
const todayStr = () => getCNClock().dateStr;
const nowStr = () => getCNClock().timeStr;

/* 实时行情（腾讯）：现价 / 昨收 / 开高低 / 分时均线 / 量比
   字段下标已逐项核对（88 个字段挤在一行，取错一位不报错、只静默算错） */
const _flowRing = {};
let _flowRingDay = '';

export function resetOrderFlowRing(code = null) {
  if (!code) {
    Object.keys(_flowRing).forEach((k) => delete _flowRing[k]);
    return;
  }
  const code6 = String(code).replace(/\D/g, '').padStart(6, '0');
  delete _flowRing[code6];
}

export function book5TimeNum(book5) {
  const digits = String(book5?.updatedAt || '').replace(/\D/g, '');
  if (digits.length >= 14) return Number(digits.slice(0, 14)) || 0;
  if (digits.length >= 8) return Number(digits.padEnd(14, '0')) || 0;
  return 0;
}

function _book5Changed(a, b) {
  if (!a || !b) return true;
  if (a.updatedAt !== b.updatedAt) return true;
  if (a.price !== b.price || a.outer !== b.outer || a.inner !== b.inner) return true;
  if (a.bidVolSum !== b.bidVolSum || a.askVolSum !== b.askVolSum) return true;
  for (let i = 0; i < 5; i++) {
    if ((a.bids?.[i]?.price || 0) !== (b.bids?.[i]?.price || 0) || (a.bids?.[i]?.vol || 0) !== (b.bids?.[i]?.vol || 0)) return true;
    if ((a.asks?.[i]?.price || 0) !== (b.asks?.[i]?.price || 0) || (a.asks?.[i]?.vol || 0) !== (b.asks?.[i]?.vol || 0)) return true;
  }
  return false;
}

/* 严格单调比较：拒绝比当前已持有盘口更旧的副本（杜绝 ifzq 慢缓存覆盖 qt.gtimg.cn） */
export function isBook5Fresher(candidate, current) {
  if (!candidate) return false;
  if (!current) return true;
  const candTs = book5TimeNum(candidate);
  const curTs = book5TimeNum(current);
  if (candTs > 0 && curTs > 0) {
    if (candTs < curTs) return false;
    if (candTs > curTs) return true;
  }
  // 同一秒时间戳或无时间戳时，拒绝内外盘累计倒退的旧快照
  if ((candidate.outer || 0) < (current.outer || 0) || (candidate.inner || 0) < (current.inner || 0)) {
    return false;
  }
  // 若来自同秒的次级源(min)而当前已是主源(qt)，保留主源不覆写
  if (candTs === curTs && candidate.source === 'min' && current.source === 'qt' && !_book5Changed(candidate, current)) {
    return false;
  }
  return true;
}

/* 安全写入更新鲜的五档快照，同时自动保留上一拍 _prevBook5 供盘口计算各档挂单增减 Δ手 */
export function applyFresherBook5(s, nextBook5, opts = {}) {
  if (!s || !nextBook5) return false;
  const cur = s._book5 || null;
  if (!isBook5Fresher(nextBook5, cur)) return false;
  if (cur && _book5Changed(cur, nextBook5)) {
    s._prevBook5 = cur;
  }
  s._book5 = nextBook5;
  if (opts.allowRecordFlow && s.code) {
    recordOrderFlowSample(s.code, nextBook5);
  }
  return true;
}

/* 记录每只个股盘口与内外盘增量快照环形缓冲（按 updatedAt 单调递增防护，绝不被双源乱序误清空） */
export function recordOrderFlowSample(codeRaw, book5, now = Date.now()) {
  if (!book5 || (!(book5.price > 0) && !book5.isAuction)) return;
  const code6 = String(codeRaw || '').replace(/\D/g, '').padStart(6, '0');
  if (!/^\d{6}$/.test(code6)) return;
  const today = todayStr(now);
  if (_flowRingDay !== today) {
    Object.keys(_flowRing).forEach((k) => delete _flowRing[k]);
    _flowRingDay = today;
  }
  const ring = _flowRing[code6] || (_flowRing[code6] = []);
  const tsNum = book5TimeNum(book5);
  const dayKey = tsNum > 0 ? String(tsNum).slice(0, 8) : today.replace(/-/g, '');
  const lastSnap = ring[ring.length - 1];

  if (lastSnap) {
    // 1) 真实跨日：清空重录
    if (lastSnap.dayKey && dayKey && dayKey !== lastSnap.dayKey) {
      if (dayKey < lastSnap.dayKey) return; // 拒绝历史日旧数据
      ring.length = 0;
    } else if (tsNum > 0 && lastSnap.tsNum > 0 && tsNum < lastSnap.tsNum) {
      // 2) 同日乱序旧包（例如 ifzq 延迟 3 秒返回）：直接忽略，严禁误清空环形队列
      return;
    } else if (book5.outer < lastSnap.outer || book5.inner < lastSnap.inner) {
      // 3) 仅在时间严格前进且外/内盘均归零式清零（早盘开盘重置）时才清队列，否则按乱序旧包丢弃
      const isOpenReset = tsNum > lastSnap.tsNum && (book5.outer + book5.inner) <= 50 && (lastSnap.outer + lastSnap.inner) > 500;
      if (isOpenReset) {
        ring.length = 0;
      } else {
        return;
      }
    }
  }

  const curLast = ring[ring.length - 1];
  const flowChanged = !curLast || book5.outer !== curLast.outer || book5.inner !== curLast.inner;
  if (!curLast || now - curLast.at >= 4500 || flowChanged) {
    ring.push({
      at: now,
      tsNum,
      dayKey,
      price: book5.price || book5.auctionMatchPrice || 0,
      outer: book5.outer,
      inner: book5.inner,
      bidVolSum: book5.bidVolSum,
      askVolSum: book5.askVolSum,
      weiBi: book5.weiBi,
    });
    while (ring.length > 2 && now - ring[0].at > 10 * 60 * 1000) {
      ring.shift();
    }
    if (ring.length > 48) {
      ring.splice(0, ring.length - 48);
    }
  }
}

/* 解析腾讯 qt 数组中的五档买卖盘口、集合竞价未匹配量、委比委差、内外盘、点差与涨跌停封单额 */
export function parseOrderBook5(f, opts = {}) {
  if (!Array.isArray(f) || f.length < 29) return null;
  const { recordFlow = true, source = 'qt' } = opts || {};
  const nameRaw = String(f[1] || '');
  const code6 = String(f[2] || '').replace(/\D/g, '').padStart(6, '0');
  const price = +f[3] || 0;
  const prevClose = +f[4] || 0;
  const outer = Math.max(0, Math.round(+f[7] || 0));
  const inner = Math.max(0, Math.round(+f[8] || 0));
  const ceiling = +f[47] || 0;
  const floor = +f[48] || 0;
  const CN_NUM = ['一', '二', '三', '四', '五'];

  const bids = [1, 2, 3, 4, 5].map((lv) => ({
    level: lv,
    side: 'bid',
    label: `买${CN_NUM[lv - 1]}`,
    price: +f[7 + lv * 2] || 0,
    vol: Math.max(0, Math.round(+f[8 + lv * 2] || 0)),
  }));
  const asks = [1, 2, 3, 4, 5].map((lv) => ({
    level: lv,
    side: 'ask',
    label: `卖${CN_NUM[lv - 1]}`,
    price: +f[17 + lv * 2] || 0,
    vol: Math.max(0, Math.round(+f[18 + lv * 2] || 0)),
  }));

  const bidVolSum = bids.reduce((a, x) => a + x.vol, 0);
  const askVolSum = asks.reduce((a, x) => a + x.vol, 0);
  const totalVol = bidVolSum + askVolSum;
  if (totalVol <= 0 && price <= 0) return null;

  const b1 = bids[0];
  const b2 = bids[1];
  const a1 = asks[0];
  const a2 = asks[1];

  // 集合竞价撮合态识别（09:15-09:25 / 14:57-15:00：买一价===卖一价>0，买二/卖二 price===0 为未匹配挂单量）
  const isAuction = Boolean(
    b1.price > 0 && a1.price > 0 && Math.abs(b1.price - a1.price) <= 0.001
  );
  const auctionMatchPrice = isAuction ? b1.price : 0;
  const auctionMatchVol = isAuction ? Math.min(b1.vol, a1.vol) : 0;
  const unmatchedBuy = isAuction
    ? (b2 && b2.vol > 0 && !(b2.price > 0) ? b2.vol : Math.max(0, b1.vol - a1.vol))
    : 0;
  const unmatchedSell = isAuction
    ? (a2 && a2.vol > 0 && !(a2.price > 0) ? a2.vol : Math.max(0, a1.vol - b1.vol))
    : 0;

  const effBidVol = isAuction ? unmatchedBuy : bidVolSum;
  const effAskVol = isAuction ? unmatchedSell : askVolSum;
  const effTotalVol = effBidVol + effAskVol;
  const isEmpty = !isAuction && totalVol <= 0;

  const weiCha = effBidVol - effAskVol;
  const weiBi = effTotalVol > 0 ? +(((effBidVol - effAskVol) / effTotalVol) * 100).toFixed(1) : 0;
  let bidRatio = 50;
  if (effTotalVol > 0) {
    if (effAskVol === 0 && effBidVol > 0) bidRatio = 100;
    else if (effBidVol === 0 && effAskVol > 0) bidRatio = 0;
    else bidRatio = Math.max(4, Math.min(96, Math.round((effBidVol / effTotalVol) * 100)));
  }

  const allVols = [...bids.map((x) => x.vol), ...asks.map((x) => x.vol)];
  const maxLvVol = Math.max(1, ...allVols);
  const posVolsDesc = allVols.filter((v) => v > 0).sort((x, y) => y - x);
  // 单档巨额封单/大墙超过次大档 5 倍时，用次大档×1.35 作为厚度条基准，避免其余 4 档被压成 4%
  const scaleMaxVol =
    posVolsDesc.length >= 2 && posVolsDesc[0] > posVolsDesc[1] * 5
      ? Math.max(1, Math.round(posVolsDesc[1] * 1.35))
      : maxLvVol;

  // 大单墙阈值：金额下限(≥80万元) + 五档均量×2.2 双口径，解决高低价股手数失真
  const refPx = price > 0 ? price : (prevClose > 0 ? prevClose : (b1.price || a1.price || 10));
  const minLotsByAmt = Math.max(50, Math.min(5000, Math.ceil(800000 / Math.max(1, refPx * 100))));
  const wallThreshold = Math.max(minLotsByAmt, Math.round((totalVol / 10) * 2.2));

  // 五档挂单总金额与买卖一档点差（用于做T滑点评估）
  const bidAmtSum = Math.round(bids.reduce((a, x) => a + (x.price > 0 ? x.price * x.vol * 100 : 0), 0));
  const askAmtSum = Math.round(asks.reduce((a, x) => a + (x.price > 0 ? x.price * x.vol * 100 : 0), 0));
  let spreadPx = 0;
  let spreadPct = 0;
  if (!isAuction && a1.price > 0 && b1.price > 0 && a1.price >= b1.price) {
    spreadPx = +(a1.price - b1.price).toFixed(3);
    const mid = (a1.price + b1.price) / 2;
    spreadPct = mid > 0 ? +((spreadPx / mid) * 100).toFixed(2) : 0;
  }

  // 涨跌停封单判断：有 ceiling/floor 时严格以涨跌停价为准；缺失时按 ST(5%)/北交所(30%)/20cm/主板兜底
  const isST = /st/i.test(nameRaw);
  const isBJ = /^(4|8|92)/.test(code6);
  const is20cm = /^(30|68)/.test(code6);
  const fallbackLimitPct = isST ? 0.047 : isBJ ? 0.292 : is20cm ? 0.194 : 0.094;
  const hitCeiling = ceiling > 0
    ? Math.abs(b1.price - ceiling) <= 0.015
    : (prevClose > 0 && (b1.price - prevClose) / prevClose >= fallbackLimitPct);
  const hitFloor = floor > 0
    ? Math.abs(a1.price - floor) <= 0.015
    : (prevClose > 0 && (a1.price - prevClose) / prevClose <= -fallbackLimitPct);

  let sealType = null;
  let sealVol = 0;
  let sealAmt = 0;
  if (!isAuction && askVolSum === 0 && b1.vol > 0 && b1.price > 0 && hitCeiling) {
    sealType = 'UP';
    sealVol = b1.vol;
    sealAmt = Math.round(b1.vol * 100 * b1.price);
  } else if (!isAuction && bidVolSum === 0 && a1.vol > 0 && a1.price > 0 && hitFloor) {
    sealType = 'DOWN';
    sealVol = a1.vol;
    sealAmt = Math.round(a1.vol * 100 * a1.price);
  }

  const outBook = {
    source,
    price: price || auctionMatchPrice,
    prevClose,
    outer,
    inner,
    ceiling,
    floor,
    bids,
    asks,
    bidVolSum,
    askVolSum,
    bidAmtSum,
    askAmtSum,
    weiCha,
    weiBi,
    bidRatio,
    isEmpty,
    isAuction,
    auctionMatchPrice,
    auctionMatchVol,
    unmatchedBuy,
    unmatchedSell,
    spreadPx,
    spreadPct,
    maxLvVol,
    scaleMaxVol,
    wallThreshold,
    sealType,
    sealVol,
    sealAmt,
    updatedAt: String(f[30] || ''),
  };
  if (recordFlow && f[2]) {
    recordOrderFlowSample(f[2], outBook);
  }
  return outBook;
}

export async function fetchQuotes(codes){
  const url = T_Q + codes.join(',');
  const r = await fetchT(url, 7000);
  if (!r.ok) throw new Error('http ' + r.status);
  const txt = new TextDecoder('gbk').decode(await r.arrayBuffer());
  const out = {};
  txt.split('\n').forEach(line=>{
    const m = line.match(/v_([a-z]{2}\d+)="([^"]*)"/);
    if (!m) return;
    const f = m[2].split('~');
    if (f.length < 52) return;
    const px = +f[3];
    out[m[1]] = { name:f[1], code:f[2], price:px, prevClose:+f[4], open:+f[5],
                  high:+f[33], low:+f[34], avg:+f[51], vr:+f[49],
                  ceiling:+f[47], floor:+f[48], amp:+f[43], time:f[30],
                  to:+f[38], pe:+f[39], mcap:+f[44], pb:+f[46], floatSh:+f[72],
                  outer:+f[7], inner:+f[8], vol:+f[6], amt:+f[37],
                  b1_p:+f[9], b1_v:+f[10], a1_p:+f[19], a1_v:+f[20],
                  book5: parseOrderBook5(f, { recordFlow: true, source: 'qt' }) };
  });
  return out;
}

/* 前复权日K（腾讯）—— 一次拉 120 根完整 OHLCV，供均线 / K线图 / MACD / 箱体共用
   返回结构：data[tcode].qfqday = [[日期, 开, 收, 高, 低, 成交量(手)], ...]
   ⚠️ 字段顺序是「开/收/高/低/量」，不是常见的 OHLC —— 下标 1=开 2=收 3=高 4=低 5=量，
      末根为今日（含盘中实时值）。这个顺序取错不会报错、只会静默画反，必须按此解读。 */
async function fetchJsonWithWafFallback(url, ms = 12000) {
  const tryFetchJson = async (u) => {
    const r = await fetchT(u, ms);
    if (!r.ok) throw new Error('http ' + r.status);
    const txt = await r.text();
    if (!txt || !txt.trim().startsWith('{')) throw new Error('invalid json');
    return JSON.parse(txt);
  };
  const candidates = [url];
  if (url.includes('https://ifzq.gtimg.cn/')) {
    candidates.push(url.replace('https://ifzq.gtimg.cn/', 'https://proxy.finance.qq.com/ifzqgtimg/'));
    candidates.push(url.replace('https://ifzq.gtimg.cn/', 'https://web.ifzq.gtimg.cn/'));
  } else if (url.includes('https://web.ifzq.gtimg.cn/')) {
    candidates.push(url.replace('https://web.ifzq.gtimg.cn/', 'https://proxy.finance.qq.com/ifzqgtimg/'));
    candidates.push(url.replace('https://web.ifzq.gtimg.cn/', 'https://ifzq.gtimg.cn/'));
  }
  let lastErr = null;
  for (const cand of candidates) {
    try {
      return await tryFetchJson(cand);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Failed to fetch');
}

const KLINE_N = 120;
export async function fetchKline(tcode){
  const d = await fetchJsonWithWafFallback(T_K + '?param=' + tcode + ',day,,,' + KLINE_N + ',qfq', 12000);
  const node = (d && d.data && d.data[tcode]) || null;
  const ks = (node && (node.qfqday || node.day)) || [];
  return ks.map(a => ({ date:String(a[0]), open:+a[1], close:+a[2], high:+a[3], low:+a[4], vol:+a[5] }));
}

/* ===================== 多周期K线 / 分时 / 逐笔大单 ===================== */
const T_MK  = 'https://ifzq.gtimg.cn/appstock/app/kline/mkline';          // 分钟K（CORS *）
const T_MIN = 'https://ifzq.gtimg.cn/appstock/app/minute/query';          // 当日分时（API 稳定节点）
const T_DD  = 'https://stock.gtimg.cn/data/index.php';                    // 逐笔明细（无 CORS，走 script 注入）

const PERIODS = [
  ['rt','分时'], ['m1','1分'], ['m5','5分'], ['m15','15分'], ['m30','30分'], ['m60','60分'],
  ['day','日K'], ['week','周K'], ['month','月K']
];
const PERIOD_LABEL = {}; PERIODS.forEach(([k,v])=> PERIOD_LABEL[k]=v);
/* 工具条只摆 4 个常用周期，其余收进「更多 ▾」——
   原来 9 个周期 + 5 叠加 + 2 副图 ≈ 18 个 chip，窄屏会折成 4~5 行。 */
const P_MAIN = ['rt','day','week','month'];
const P_MORE = PERIODS.filter(([k])=> P_MAIN.indexOf(k) < 0);
const VIEWS = { rt:999, m1:240, m5:64, m15:64, m30:64, m60:64, day:60, week:60, month:40 };

/* 日 / 周 / 月 前复权K线（字段：日期,开,收,高,低,量手） */
export async function fetchKlineBig(tcode, period, n){
  const key = period === 'day' ? 'qfqday' : period === 'week' ? 'qfqweek' : 'qfqmonth';
  const d = await fetchJsonWithWafFallback(T_K + '?param=' + tcode + ',' + period + ',,,' + (n||140) + ',qfq', 12000);
  const node = (d && d.data && d.data[tcode]) || null;
  const ks = (node && (node[key] || node[period])) || [];
  return ks.map(a => ({ date:String(a[0]), open:+a[1], close:+a[2], high:+a[3], low:+a[4], vol:+a[5] }));
}
/* 分钟K线 m1/m5/m15/m30/m60（字段：时间YYYYMMDDHHmm,开,收,高,低,量手,{},换手%） */
export async function fetchKlineMin(tcode, period, n){
  const r = await fetchT(T_MK + '?param=' + tcode + ',' + period + ',,,' + (n||320), 12000);
  if (!r.ok) throw new Error('http ' + r.status);
  const d = await r.json();
  const node = (d && d.data && d.data[tcode]) || null;
  const ks = (node && node[period]) || [];
  return ks.map(a => ({ date:String(a[0]), open:+a[1], close:+a[2], high:+a[3], low:+a[4],
                        vol:+a[5], to:(a[7]!==undefined ? +a[7] : null) }));
}

/* 当日分时：原始串为 "HHMM 价格 累计量(手) 累计额(元)"，需自己差分出每分钟量。
   累计额 / (累计量×100) 就是权威的分时均价，不用另算。 */
export async function fetchMinute(tcode){
  const r = await fetchT(T_MIN + '?code=' + tcode, 12000);
  if (!r.ok) throw new Error('http ' + r.status);
  const d = await r.json();
  const node = (d && d.data && d.data[tcode]) || null;
  const dd = node && node.data;
  const raw = (dd && dd.data) || [];
  const qt = (node && node.qt && node.qt[tcode]) || [];
  const prev = +qt[4] || 0;
  const book5 = parseOrderBook5(qt, { recordFlow: false, source: 'min' });
  const pts = [];
  let lv = 0, la = 0;
  raw.forEach(s=>{
    const f = String(s).split(' ');
    const t = f[0], px = +f[1], cv = +f[2], ca = +f[3];
    if (!/^\d{4}$/.test(t) || t > '1500') return;      // 丢掉 15:00 之后的盘后重复推送
    if (!(px > 0)) return;
    const vol = Math.max(0, cv - lv), amt = Math.max(0, ca - la);
    lv = cv; la = ca;
    pts.push({ t, price:px, vol, amt, avg: cv > 0 ? ca/(cv*100) : px, cumVol: cv, cumAmt: ca });
  });
  const norm = normalizeMinutePts(pts);
  return { date:(dd && dd.date) || '', prev, pts: norm.pts, missingCount: norm.missingCount, gapTimes: norm.gapTimes, book5 };
}

/**
 * 统一分时快照落盘入口：所有异步分时源（loadChart / refreshSingleFastRt / loadVolMin）共用单调合并，
 * 拒绝滞后短快照倒灌，并在接口偶发缺行时保留历史已收盘分钟。
 */
export function applyMergedMinuteData(s, incomingMin, opts = {}) {
  if (!s || !incomingMin || !Array.isArray(incomingMin.pts)) return null;
  s._k = s._k || {};
  // M4 修复：默认日K视图尚未建立 s._k.rt 时也读取/回写 s._rtMin，保证单调合并永不退化
  const existingMin = (s._k.rt && s._k.rt.min) || s._rtMin || null;
  const merged = mergeMinuteSnapshot(existingMin, incomingMin);
  if (!merged) return null;
  if (opts.benchData) {
    merged.bench = opts.benchData;
    s._benchData = opts.benchData;
  }
  if (merged.book5 && opts.applyBook5 !== false) {
    applyFresherBook5(s, merged.book5, { allowRecordFlow: true });
  }
  s._rtMin = merged;
  if (Array.isArray(merged.pts) && merged.pts.length) {
    s._lastSessionPts = merged.pts;
  }
  const mnDate = normalizeSessionDate(merged.date);
  if (mnDate === todayStr() && merged.pts.length) {
    s._rtPts = merged.pts;
  } else if (opts.clearRtOnOtherDay && mnDate && mnDate !== todayStr()) {
    s._rtPts = [];
  }
  // 若用户已打开 rt 图表视图或显式要求写入，同步更新 s._k['rt']，防止图/卡分时错位
  if (opts.writeChartEntry !== false || s._k.rt) {
    s._k['rt'] = chartEntry('line', { min: merged });
  }
  return merged;
}

/* 逐笔明细由独立后端代取，前端只解析腾讯返回的赋值文本，不再动态注入第三方脚本。 */
async function ddPage(tcode, p){
  try{
    const url = T_DD + '?appn=detail&action=data&c=' + tcode + '&p=' + p;
    const r = await fetchT(url, 6000);
    if (!r.ok) return null;
    const txt = new TextDecoder('gbk').decode(await r.arrayBuffer());
    const m = txt.match(/=\s*(\[[\s\S]*\])\s*;?\s*$/);
    if (!m) return null;
    const data = JSON.parse(m[1]);
    return data && data[1] !== undefined ? { page:+data[0], rows:data[1] } : null;
  }catch(_){
    return null;
  }
}
/* 拉全当天逐笔：分波并行（8 个一波），某一波一页都没回来就说明全天已取完，立即停。
   上限 60 页（≈4200 笔）是"防呆"用的：交投极活跃的票逐笔可能上万笔，
   再往上打请求会把界面拖慢，所以到顶就停，并在卡片上标注"样本覆盖率"。 */
export async function fetchDetail(tcode, maxPage){
  maxPage = maxPage || 60;
  const bag = {}, W = 8;
  for (let base = 0; base < maxPage; base += W){
    const ps = [];
    for (let p = base; p < Math.min(base + W, maxPage); p++) ps.push(ddPage(tcode, p));
    const batch = await Promise.all(ps);
    batch.forEach(item=>{ if (item) bag[item.page] = item.rows; });
    if (!batch.some(Boolean)) break;                         // 本波一页都没回来 → 全天已取完
  }
  const pages = Object.keys(bag).map(Number).sort((a,b)=>a-b);
  const recs = [];
  pages.forEach(pg=>{
    String(bag[pg]).split('|').forEach(rec=>{
      const f = rec.split('/');
      if (f.length < 7) return;
      recs.push({ t:f[1], price:+f[2], chg:+f[3], vol:+f[4], amt:+f[5], dir:f[6] });
    });
  });
  return { pages:pages.length, recs };
}

/* 大单分档（口径与东财一致）：按单笔成交金额分档，净额 = 主动买 − 主动卖，M(中性)不计方向。
   特大单 ≥100万 ｜ 大单 20万–100万 ｜ 中单 4万–20万 ｜ 小单 <4万；主力 = 特大单 + 大单。 */
export function calcDD(recs){
  const T = { xl:{buy:0,sell:0,bv:0,sv:0,n:0}, l:{buy:0,sell:0,bv:0,sv:0,n:0},
              m:{buy:0,sell:0,bv:0,sv:0,n:0},  s:{buy:0,sell:0,bv:0,sv:0,n:0} };
  let amt = 0, vol = 0;
  recs.forEach(r=>{
    amt += r.amt; vol += r.vol;
    const k = r.amt >= 1000000 ? 'xl' : r.amt >= 200000 ? 'l' : r.amt >= 40000 ? 'm' : 's';
    const g = T[k]; g.n++;
    if (r.dir === 'B'){ g.buy += r.amt; g.bv += r.vol; }
    else if (r.dir === 'S'){ g.sell += r.amt; g.sv += r.vol; }
  });
  const net  = k => T[k].buy - T[k].sell;
  const netv = k => T[k].bv  - T[k].sv;
  const main = {
    buy:  T.xl.buy  + T.l.buy,  sell: T.xl.sell + T.l.sell,
    bv:   T.xl.bv   + T.l.bv,   sv:   T.xl.sv   + T.l.sv,
    n:    T.xl.n    + T.l.n,
    net:  net('xl')  + net('l'),
    netv: netv('xl') + netv('l')
  };
  // 大单流入/流出占比（分母用全天成交额，比"占大单自身的比"更能说明主力控盘度）
  const tot = (T.xl.buy+T.xl.sell+T.l.buy+T.l.sell) || 1;
  return { T, net, netv, main, total:{amt, vol, n:recs.length},
           mainIn:(main.buy/tot*100), mainShare:(tot/(amt||1)*100),
           xlNet:net('xl'), lNet:net('l'), mNet:net('m'), sNet:net('s'),
           xlNetv:netv('xl'), lNetv:netv('l'), mNetv:netv('m'), sNetv:netv('s') };
}

/* 按股票代码匹配对应同期基准指数（科创50 / 创业板指 / 深证成指 / 上证指数） */
export function benchmarkIndexForStock(sOrCode){
  const raw = typeof sOrCode === 'object' ? (sOrCode?.code || '') : String(sOrCode || '');
  const code6 = String(raw).replace(/\D/g, '').padStart(6, '0');
  if (code6.startsWith('68')) return { tcode: 'sh000688', name: '科创50' };
  if (code6.startsWith('30')) return { tcode: 'sz399006', name: '创业板' };
  if (code6.startsWith('00')) return { tcode: 'sz399001', name: '深成指' };
  return { tcode: 'sh000001', name: '上证' };
}

const _benchMinCache = {};
const _benchInflight = {};
const BENCH_MIN_TTL = 25000;

export async function fetchBenchMinute(sOrCode, force = false){
  const bm = benchmarkIndexForStock(sOrCode);
  const now = Date.now();
  const cached = _benchMinCache[bm.tcode];
  if (!force && cached && now - cached.at < BENCH_MIN_TTL) {
    return cached.data;
  }
  if (_benchInflight[bm.tcode]) {
    return _benchInflight[bm.tcode];
  }
  const job = fetchMinute(bm.tcode)
    .then((mn) => {
      if (mn && Array.isArray(mn.pts) && mn.pts.length > 0 && mn.prev > 0) {
        const data = { tcode: bm.tcode, name: bm.name, date: mn.date || '', prev: mn.prev, pts: mn.pts };
        _benchMinCache[bm.tcode] = { at: Date.now(), data };
        return data;
      }
      return cached ? cached.data : null;
    })
    .catch(() => (cached ? cached.data : null))
    .finally(() => {
      delete _benchInflight[bm.tcode];
    });
  _benchInflight[bm.tcode] = job;
  return job;
}

/* 图表数据装载：按当前周期取数并缓存。日K 直接复用 loadStock 已维护的 s._ks。 */
const CK_TTL = 45000;
export async function loadChart(s, force){
  const p = s.p || 'day';
  s._k = s._k || {};
  if (!s.tcode && s.code) {
    s.tcode = tcodeFromCode(s.code);
  }
  const c = s._k[p], now = Date.now();
  const ttl = p === 'rt' ? 20000 : CK_TTL;
  if (!force && c && now - c.at < ttl) return c;
  if (p === 'rt'){
    const [minData, benchData] = await Promise.all([
      fetchMinute(s.tcode),
      fetchBenchMinute(s, false),
    ]);
    if (benchData) {
      s._benchData = benchData;
    }
    if (minData) {
      applyMergedMinuteData(s, minData, { benchData });
    } else if (!s._k[p]) {
      s._k[p] = chartEntry('line', { min: minData });
    }
  } else if (p === 'day'){
    if (!s._ks || !s._ks.length){
      try { s._ks = await fetchKline(s.tcode); } catch(_) { s._ks = []; }
    }
    s._k[p] = chartEntry('bar', { ks: s._ks || [] });
  } else if (p === 'week' || p === 'month'){
    s._k[p] = chartEntry('bar', { ks: await fetchKlineBig(s.tcode, p, p === 'month' ? 80 : 140) });
  } else {
    s._k[p] = chartEntry('bar', { ks: await fetchKlineMin(s.tcode, p, p === 'm1' ? 320 : 240) });
  }
  return s._k[p];
}
/* 极速单票刷新（供 8 秒盯盘聚焦使用）：仅并发拉取实时行情 + 分时分钟线 + 同期指数基准，不重拉全量日K */
export async function refreshSingleFastRt(s){
  if (!s) return s;
  if (!s.tcode && s.code) s.tcode = s.secid ? tencentCode(s.secid) : tcodeFromCode(s.code);
  if (!s.tcode) return s;
  const tc = s.tcode;
  const [qRes, minRes, benchRes] = await Promise.allSettled([
    fetchQuotes([tc]),
    fetchMinute(tc),
    fetchBenchMinute(s, false),
  ]);
  if (qRes.status === 'fulfilled' && qRes.value && qRes.value[tc] && qRes.value[tc].prevClose) {
    const q = qRes.value[tc];
    const px = q.price > 0 ? q.price : q.prevClose;
    const hi = q.high > 0 ? q.high : px;
    const lo = q.low > 0 ? q.low : px;
    const man = s.manual || {};
    const upd = {
      name: q.name || s.name,
      code: q.code || s.code,
      prevClose: q.prevClose,
      open: q.open || q.prevClose,
      high: hi,
      low: lo,
      price: px,
      avg: q.avg || px,
      vr: q.vr || 1,
      ceiling: q.ceiling || s.ceiling || 0,
      floor: q.floor || s.floor || 0,
      outer: q.outer || s.outer || 0,
      inner: q.inner || s.inner || 0,
      vol: q.vol || s.vol || 0,
      amt: q.amt || s.amt || 0,
      _t: nowStr(),
    };
    AUTO_FIELDS.forEach((k) => { if (man[k]) delete upd[k]; });
    Object.assign(s, upd);
    if (q.book5) applyFresherBook5(s, q.book5);
    // 同步当日日K末根实时价与成交量，并强制失效旧 _ta 缓存，防止早盘 ignition 僵死
    if (Array.isArray(s._ks) && s._ks.length > 0 && s._ks[s._ks.length - 1]?.date === todayStr()) {
      const lastK = s._ks[s._ks.length - 1];
      lastK.close = px;
      lastK.high = Math.max(+lastK.high || hi, hi);
      lastK.low = Math.min(+lastK.low || lo, lo);
      if (q.vol > 0) lastK.vol = q.vol;
    }
    s._ta = null;
    s._taKey = '';
  }
  if (minRes.status === 'fulfilled' && minRes.value && Array.isArray(minRes.value.pts)) {
    const benchVal = benchRes.status === 'fulfilled' ? benchRes.value : null;
    applyMergedMinuteData(s, minRes.value, { benchData: benchVal, clearRtOnOtherDay: true });
  }
  return s;
}
/* 大单资金装载（偏重：一次要打二十来个请求，所以单独控制、带 90 秒节流） */
export async function loadDD(s, force){
  const now = Date.now();
  if (!force && s._dd && now - s._dd.at < 90000) return s._dd;
  const r = await fetchDetail(s.tcode);
  s._dd = { raw:r, dd:calcDD(r.recs), at:now };
  return s._dd;
}

/* ===================== 市场环境 · 估值分位 · 板块归属 =====================
   ⚠️ 数据源边界（2026-09-17 本机 curl + 无头 Chrome 双轮实测，不要再凭猜测试接口）
   ✅ 可用（带 Access-Control-Allow-Origin: *，file:// 页面可直连）
      · qt.gtimg.cn          指数行情 —— 字段与个股同构，37=成交额(万元) 43=振幅%
      · ifzq.gtimg.cn        指数日/周/月K、分钟K（sh000001 已验证通）
      · datacenter-web.eastmoney.com   历史估值序列 + 个股板块归属（0.5s，稳）
   ❌ 已排除，不要再试
      · 东财 push2 / push2his   连续 8 次请求全部超时（约十分之一概率偶通，不可依赖）
      · 同花顺 d.10jqka.com.cn  限速，连续 5 次全部超时（首次偶通，不可依赖）
      · 选股宝 flash-api、新浪 hq 系：响应无 CORS 头，fetch 必被拦且非 JSONP
      · 腾讯申万指数 sh801010：行情返回 none_match，腾讯没有申万行业指数
   由此产生两个**无法实现**的功能，本系统如实标注、不假装有：
      · 涨跌家数（市场宽度）—— 无稳定源
      · 板块指数涨跌     —— 无稳定源（同花顺被限速、东财板块行情走 push2 已废）
   板块联动改用「参照指数相对强弱(RS)」替代：RS = 个股收盘/参照指数收盘，
   它直接回答"今天是个股自己的问题，还是整个市场的问题"——这才是做T真正要剥掉的 β。 */
const T_DCW = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const MKT_IDX = [ ['sh000001','上证指数'], ['sz399001','深证成指'], ['sz399006','创业板指'], ['sh000688','科创50'] ];

/* 是否交易日：统一接入 calendar.js（覆盖沪深北法定节假日休市表、周末恒休市与北京时间归一） */
function isTradeDay(d){
  return isAShareTradeDay(d || new Date());
}

/* ===================== 日内成交量分布（U 型） =====================
   原来这段是「按时间线性折算」，那是个系统性偏差，而且偏差方向不对称：
   A 股成交量是 U 型的 —— 9:30-10:00 半小时吃掉全天约 20%，10:30-11:00 只有 9%，尾盘半小时又回到 20%。
   拿线性进度去折算（9:45 认为该完成 6.3%、10:00 认为该完成 12.5%），与 U 型实际（10.0% / 20.0%）比：
     09:35–10:00　旧口径把量能放大 1.60 倍（高估 60%）
     10:30　　　　放大 1.24 倍
     11:00　　　　放大 1.07 倍
     11:30 之后　　反而低估 4%–9%，影响有限
   也就是说：开盘一小时的「放量」读数是虚的，量比 3 可能只是早盘本该有的量；
   而午后那点低估幅度小，不足以改变结论。误差集中在早盘，正是做T最需要看盘的时候。

   下表是各时段的成交量占比（经验值，不是本机回测得出；四舍五入到 1%，合计 100%）：
     09:30-10:00 20% ｜ 10:00-10:30 11% ｜ 10:30-11:00 9% ｜ 11:00-11:30 8%
     13:00-13:30 10% ｜ 13:30-14:00 10% ｜ 14:00-14:30 12% ｜ 14:30-15:00 20%
   要更准只能靠每天归档当日分时量、攒出这个账户自己的 U 型曲线，那是后话。 */
const VOL_CUM = [
  // [当日第几分钟, 到该时刻为止应完成的成交量占比]
  [570, 0.00], [600, 0.20], [630, 0.31], [660, 0.40], [690, 0.48],
  [780, 0.48], [810, 0.58], [840, 0.68], [870, 0.80], [900, 1.00],
];
function volShareAt(m){
  if (m <= 570) return 0;
  if (m >= 900) return 1;
  for (let i = 1; i < VOL_CUM.length; i++){
    const t0 = VOL_CUM[i-1][0], v0 = VOL_CUM[i-1][1];
    const t1 = VOL_CUM[i][0],   v1 = VOL_CUM[i][1];
    if (m <= t1){
      if (t1 === t0) return v1;
      return v0 + (v1 - v0) * (m - t0) / (t1 - t0);
    }
  }
  return 1;
}
/* 当前时点「应完成」的成交量占比（0~1）。盘中量能必须折算到这个口径才可比。 */
function sessionProgress(){
  const d = new Date(), m = getCNClock(d).mins;
  if (!isTradeDay(d)) return 1;      // 非交易日不折算：否则周六下午打开，会把周五的成交量按"今日已过半"折，量比直接失真
  return Math.max(0.005, volShareAt(m));
}

/* ============ 分时量能（第二层：定「这一笔现在做不做」）============
   上面两条（量比 / 时段达成率）都是「日级量能投影到时间轴」，只能定今天仓位几成；
   决定做T进出点的是分钟级量能，而分钟级量能必须先解决「跨时点可比」这个前提。

   实测（上海沿浦 605128，最近 5 个交易日 m5，每根除以「全天 48 根均值」）：
     09:35 = 4.28×（含集合竞价量）｜10:30 = 1.48×｜11:15 = 0.99×｜14:55 = 1.43×
   也就是说，拿「当日均量」当分母时，同一个显示 2× 的柱子：
     在 09:35 其实只有该时段常态的 0.47 倍（是缩量，不是放量）；
     在 11:15 却是 2.02 倍（才是真放量）。
   同一根柱子被读成"缩量"还是"放量"，差 4.3 倍 —— 这就是原副图不能设阈值的原因。
   分母换成「前 5 个交易日同一时段的平均量」后，1.0 恒等于「这个时点的常态」。

   取数：腾讯 m5 单次硬上限 482 根 ≈ 10 个交易日，够算 5 日基准；
   m1 同样只有 482 根 = 2 天，不够用，所以基准只能走 m5 及以上。
   基准一天建一次落 localStorage（派生数据，不进导出备份），当日各根每 2 分钟刷一次。 */
const VM_LS = 't-system-volbase', VM_TTL = 120000, VM_MIN_BARS = 3;

export const pad4 = mins => { const h = Math.floor(mins/60), m = mins % 60;
  return (h<10?'0':'')+h + (m<10?'0':'')+m; };
/* 分钟数 → 所属 5 分钟槽标签。腾讯 m5 的标签是区间末端（0935 / 1130 / 1305 / 1500），
   午休后第一根是 1305（13:00 那分钟归它），所以下午必须强制从 +5 起算。 */
export function m5Slot(mins){
  if (mins <= 575) return '0935';
  if (mins <= 690) return pad4(570 + Math.ceil((mins - 570)/5)*5);
  return pad4(780 + Math.max(1, Math.ceil((mins - 780)/5))*5);
}
function volBaseAll(){
  try{ const o = JSON.parse(localStorage.getItem(VM_LS) || '{}'); return (o && typeof o === 'object') ? o : {}; }
  catch(_){ return {}; }
}
function volBaseGet(code){
  const e = volBaseAll()[code], d = todayStr().replace(/-/g,'');
  return (e && e.forDate === d && e.slots) ? e : null;
}
function volBaseSet(code, entry){
  const all = volBaseAll(), d = todayStr().replace(/-/g,'');
  Object.keys(all).forEach(k => { if (!all[k] || all[k].forDate !== d) delete all[k]; });  // 只留当天，防配额
  all[code] = entry;
  try{ localStorage.setItem(VM_LS, JSON.stringify(all)); }catch(_){}
}

/* 拉 m5 → 建 5 日同时段基准 → 判读今日量价关系。失败只降级，不抛出。 */
export async function loadVolMin(s, force){
  const now = Date.now();
  if (!force && s._vm && now - s._vm.at < VM_TTL) return s._vm;
  const tcode = s.tcode || (s.secid ? tencentCode(s.secid) : tcodeFromCode(s.code));
  if (!tcode){ s._vm = { at:now, ok:false, err:'缺少股票代码' }; return s._vm; }

  let ks;
  try{ ks = await fetchKlineMin(tcode, 'm5', 482); }
  catch(e){ s._vm = { at:now, ok:false, err:'m5 取数失败：' + e.message }; return s._vm; }
  if (!ks || ks.length < 60){
    s._vm = { at:now, ok:false, err:'m5 样本不足（' + (ks ? ks.length : 0) + ' 根，5 日基准建不起来）' };
    return s._vm;
  }

  const today = todayStr().replace(/-/g,'');
  const byDay = {};
  ks.forEach(k=>{
    const dt = String(k.date), d = dt.slice(0,8), t = dt.slice(8,12);
    if (!/^\d{8}$/.test(d) || !/^\d{4}$/.test(t)) return;
    (byDay[d] = byDay[d] || []).push({ t, vol:+k.vol||0, close:+k.close, high:+k.high, low:+k.low });
  });

  let base = volBaseGet(s.code);
  if (!base){
    const hist = Object.keys(byDay).filter(d => d !== today).sort().slice(-5);
    if (!hist.length){ s._vm = { at:now, ok:false, err:'只有今日分时，缺前 5 日基准' }; return s._vm; }
    const sum = {};
    hist.forEach(d => byDay[d].forEach(b => { sum[b.t] = (sum[b.t] || 0) + b.vol; }));
    const slots = {};
    Object.keys(sum).forEach(t => { slots[t] = sum[t] / hist.length; });
    base = { forDate: today, slots, days: hist.length, builtAt: now };
    volBaseSet(s.code, base);
  }

  /* ---- 今日各根：不能用 m5 ----
     实测：腾讯 kline/mkline 的 m5 在盘中不含当日（09:42 时最后一根仍是昨天 15:00），
     所以基准用 m5、当日用「当日分时」自己聚合成 5 分钟桶。
     额外好处是能知道当前这根走到第几分钟 —— 没走完的桶必须按已走分钟数折算回满桶，
     否则最后一根会被系统性低估，把"放量"读成"缩量"。 */
  let bars = (byDay[today] || []).map(b => ({ t:b.t, vol:b.vol, high:b.high, low:b.low, close:b.close, elapsed:5 }));
  try{
    const [mn, benchMn] = await Promise.all([
      fetchMinute(tcode),
      fetchBenchMinute(s, false),
    ]);
    const mergedMn = mn
      ? applyMergedMinuteData(s, mn, { benchData: benchMn || null, writeChartEntry: false })
      : null;
    /* 关键守卫：开盘前 / 非交易日，分时接口会把「上一个交易日」的完整分时原样吐回来。
       不判日期就会拿昨天的量去比一个已经包含昨天的基准 —— r 恒等于 1，显示"量能常态"，
       完全是假象。同时降级空包绝不清空此前已落盘的有效当日 _rtPts。 */
    const mnDate = String((mergedMn && mergedMn.date) || '').replace(/\D/g,'').slice(0,8);
    const pts = (mnDate === today) ? ((mergedMn && mergedMn.pts) || []) : [];
    if (mnDate === today && pts.length) {
      s._rtPts = pts;
    } else if (mnDate && mnDate !== today) {
      s._rtPts = [];
    }
    if (pts.length){
      const acc = {};
      pts.forEach(p=>{
        if (!(p.price > 0)) return;
        const mm = (+p.t.slice(0,2))*60 + (+p.t.slice(2,4));
        const sl = m5Slot(mm);
        const b = acc[sl] || (acc[sl] = { t:sl, vol:0, high:0, low:1e9, close:p.price, lastMin:mm });
        b.vol += (+p.vol) || 0;
        b.close = p.price;
        if (p.price > b.high) b.high = p.price;
        if (p.price < b.low)  b.low  = p.price;
        if (mm > b.lastMin) b.lastMin = mm;
      });
      bars = Object.keys(acc).sort().map(k=>{
        const b = acc[k], lmin = (+k.slice(0,2))*60 + (+k.slice(2,4));
        const el = Math.max(1, Math.min(5, b.lastMin - (lmin - 5)));
        return { t:k, vol:b.vol, high:b.high, low:(b.low === 1e9 ? b.close : b.low), close:b.close, elapsed:el };
      });
    }
  }catch(_){ /* 分时挂了就退回 m5 的当日（通常是空数组 → 走"样本不足"分支） */ }

  // ---- 今日各根 ÷ 同一时段基准（未走完的桶按进度折算回满桶）----
  const rs = bars.map(b => {
    const bv = base.slots[b.t];
    if (!(bv > 0)) return null;
    const el = b.elapsed || 5;
    return (b.vol * (5 / el)) / bv;
  });
  const R  = rs.filter(v => v != null && isFinite(v) && v > 0);
  const avg = arr => arr.reduce((a,b)=>a+b,0) / arr.length;

  const px   = +s.price || (bars.length ? bars[bars.length-1].close : 0);
  const pcl  = +s.prevClose || px;
  const avgL = +s.avg || px;                                   // 分时均价线
  const HI   = bars.length ? Math.max.apply(null, bars.map(b=>b.high)) : 0;
  const LO   = bars.length ? Math.min.apply(null, bars.map(b=>b.low))  : 0;

  const curR  = R.length ? R[R.length-1] : null;
  const r3    = R.length ? (R.length >= 3 ? avg(R.slice(-3)) : avg(R)) : null;
  const peakR = R.length ? Math.max.apply(null, R) : null;
  const offHi = (HI > 0 && px > 0) ? (px/HI - 1)*100 : null;   // ≤0，距当日高点的百分比
  const distA = (avgL > 0 && px > 0) ? Math.abs(px/avgL - 1)*100 : null;

  let state, label, cls, sc, text;
  if (bars.length < VM_MIN_BARS || r3 == null){
    state='na'; label='样本不足'; cls='t-nt'; sc='s-nt';
    text = `今日 5 分钟K 只有 ${bars.length} 根（至少 ${VM_MIN_BARS} 根才做判定）。开盘头 15 分钟量能最乱，这一段本来也不该下手。`;
  } else if (curR >= 2 && LO > 0 && px <= LO*1.002 && px < pcl){
    state='breakdown'; label='放量破位'; cls='t-no'; sc='s-no';
    text = `现价 ${f2(px)} 贴着当日低点 ${f2(LO)}，最新一根量能是同时段常态的 <b>${curR.toFixed(2)} 倍</b>（近三根均值 ${r3.toFixed(2)}×）。放量下跌是真抛压在出逃、不是情绪，这时<b>不接</b>——要等量能萎缩、分时线不再创新低。`;
  } else if (offHi != null && offHi >= -0.3 && r3 < 0.85 && peakR != null && peakR >= 1.5){
    state='diverge'; label='量价顶背离'; cls='t-wn'; sc='s-wn';
    text = `价格在当日高点 ${f2(HI)} 附近（距高点 ${offHi.toFixed(2)}%），但近三根量能只有同时段常态的 <b>${r3.toFixed(2)} 倍</b>，而当日最高曾放到 ${peakR.toFixed(2)} 倍 —— 拉上去没人跟。日内高点大概率已出，<b>倒T 先卖</b>：在 ${f2(px)} 附近减第一份，回落到均价 ${f2(avgL)} 再看接不接得回。`;
  } else if (offHi != null && offHi <= -0.8 && distA != null && distA <= 0.4 && r3 < 0.7){
    state='pullback'; label='缩量回踩'; cls='t-ok'; sc='s-ok';
    text = `自当日高点 ${f2(HI)} 回落 ${Math.abs(offHi).toFixed(2)}%，现价 ${f2(px)} 距分时均价 ${f2(avgL)} 仅 ${distA.toFixed(2)}%，近三根量能萎缩到常态的 <b>${r3.toFixed(2)} 倍</b> —— 抛压正在衰减，这是回踩有效性最高的组合。<b>正T 第一份可挂</b>，止损放 ${f2(avgL*0.994)}（均价线失守 0.6%）。`;
  } else if (offHi != null && offHi >= -0.15 && r3 >= 1.5){
    state='surge'; label='量价配合'; cls='t-ok'; sc='s-ok';
    text = `现价在当日高点附近，量能放大到同时段常态的 <b>${r3.toFixed(2)} 倍</b> —— 有真金白银在推。但放量拉升后往往要消化，<b>不在这一根追</b>，等回踩均价线不破再上。`;
  } else if (r3 < 0.6){
    state='dry'; label='整体缩量'; cls='t-nt'; sc='s-nt';
    text = `近三根量能只有同时段常态的 <b>${r3.toFixed(2)} 倍</b>，属无风状态。双边都走不远，价差还不够手续费，<b>宁可不动</b>。`;
  } else {
    state='normal'; label='量能常态'; cls='t-nt'; sc='s-nt';
    text = `近三根量能是同时段常态的 <b>${r3.toFixed(2)} 倍</b>，属正常换手。方向仍按均价线判：站上偏多、跌破偏空。`;
  }

  s._vm = { at:now, ok:true, state, label, cls, sc, text,
            curR, r3, peakR, offHi, distA, dayHi:HI, dayLo:LO,
            nBars:bars.length, baseDays:base.days, slots:base.slots };
  return s._vm;
}

export let MKT = null;                       // 市场环境对象
const MKT_TTL = 30000;                // 指数行情 30 秒
let _idxK = {}, _idxKAt = 0;          // 4 个指数的日K缓存（盘中末根在变，缓存 10 分钟足够）

export async function loadMarket(force){
  const now = Date.now();
  if (!force && MKT && now - MKT.at < MKT_TTL) return MKT;
  const q = await fetchQuotes(MKT_IDX.map(x=>x[0]));
  if (force || !_idxK['sh000001'] || now - _idxKAt > 600000){
    const arr = await Promise.all(MKT_IDX.map(([tc])=> fetchKlineBig(tc,'day',140).catch(()=>null)));
    MKT_IDX.forEach(([tc],i)=>{ if (arr[i] && arr[i].length) _idxK[tc] = arr[i]; });
    _idxKAt = now;
  }
  const idx = MKT_IDX.map(([tc,label])=>{
    const o = q[tc] || {};
    const chg = o.prevClose ? (o.price - o.prevClose)/o.prevClose*100 : 0;
    return { tc, label, price:+o.price||0, chg, amp:+o.amp||0, amt:+o.amt||0, time:o.time||'' };
  });
  const amtTotal = ((+((q['sh000001']||{}).amt)||0) + (+((q['sz399001']||{}).amt)||0)) / 10000;  // 万元 → 亿元
  MKT = { at: now, idx, amtTotal, ks:_idxK['sh000001'] || [] };
  MKT.gate = marketGate(MKT);
  return MKT;
}

/* ---- 第四条闸门：市场环境 ----
   前三闸门（格位/趋势/量能）全部只看个股内部，缺一条外生的。
   同一个个股信号，在指数放量破位那天和缩量整理那天，胜率根本不是一个量级。 */
export function marketGate(m){
  const ks = m.ks || [];
  if (ks.length < 30)
    return { level:'NA', cls:'g-wn', title:'市场环境数据不足', detail:'指数日K未取到，本闸门暂不参与决策，请按三闸门执行。' };
  const closes = ks.map(k=>k.close), vols = ks.map(k=>k.vol||0);
  const ma20 = maArr(closes,20), ma60 = maArr(closes,60);
  const v20 = ma20.length ? ma20[ma20.length-1] : null;
  const v60 = ma60.length ? ma60[ma60.length-1] : null;
  const px  = (m.idx[0]||{}).price || 0;
  const hi20 = Math.max.apply(null, ks.slice(-20).map(k=>k.high));
  const lo20 = Math.min.apply(null, ks.slice(-20).map(k=>k.low));
  const pos20 = hi20 > lo20 ? (px-lo20)/(hi20-lo20)*100 : null;
  const vma20 = maArr(vols,20), vv20 = vma20.length ? vma20[vma20.length-1] : null;
  const prog = sessionProgress();
  const volRatio = (vv20 && prog > 0.05) ? (vols[vols.length-1]/vv20)/prog : null;
  const below20 = v20!=null && px < v20, below60 = v60!=null && px < v60;
  const heavy = volRatio!=null && volRatio >= 1.10, dry = volRatio!=null && volRatio <= 0.80;
  const vrTxt = volRatio!=null ? `成交达20日均量的<b>${volRatio.toFixed(2)}倍</b>（该时点按U型分布应完成全天 ${(prog*100).toFixed(0)}% 的成交量，此为折算后）` : '量能数据不足';
  const posTxt = pos20!=null ? `，处于近20日区间 <b>${pos20.toFixed(0)}%</b> 位置（${f2(lo20)} ~ ${f2(hi20)}）` : '';
  const base = `上证指数 <b>${f2(px)}</b>（${pct((m.idx[0]||{}).chg||0)}），MA20 ${v20!=null?f2(v20):'—'}、MA60 ${v60!=null?f2(v60):'—'}${posTxt}，${vrTxt}。`;

  if (below20 && below60){
    return { level:'BAD', cls:'g-bd', pos20, volRatio,
      title:'⛔ 市场环境偏空 —— 只允许倒T，禁止新开正T',
      detail: base + (heavy
        ? ' 指数同时跌破 MA20 与 MA60 且<b>放量</b>，属系统性走弱而非情绪回踩。这种日子里个股技术信号会被整体打折，正T低吸极容易接在半山腰。今天只做一件事：倒T（反弹到压力位先减T仓、回落再接回），或直接空仓等指数收回 MA20。'
        : ' 指数同时跌破 MA20 与 MA60，属系统性走弱。今天只做倒T（反弹到压力位先减T仓、回落再接回），或直接空仓等指数收回 MA20。') };
  }
  if (below20){
    return { level:'WARN', cls:'g-wn', pos20, volRatio,
      title:'⚠️ 指数跌回 MA20 下方 —— 做T仓位减半、止损从紧',
      detail: base + ' 指数丢了短期均线，但仍在 MA60 上方，属可修复的回调。个股方案仍可执行，但建议：T仓只用计划的 <b>一半</b>、正T止损从 −1.5% 收紧到 <b>−1.0%</b>、优先做倒T。' };
  }
  if (dry && !heavy){
    return { level:'WARN', cls:'g-wn', pos20, volRatio,
      title:'⚠️ 指数缩量整理 —— 环境许可，但个股需要更明确的信号',
      detail: base + ' 指数在 MA20 上方且量能萎缩，属"无风"状态。此时个股若无量价共振，做T容易两头挨打——建议只在个股同时满足"缩量回踩均线"或"放量突破压力"时才动手。' };
  }
  return { level:'OK', cls:'g-ok', pos20, volRatio,
    title:'✅ 市场环境中性偏多 —— 三闸门方案可正常执行',
    detail: base + (heavy ? ' 放量上行说明有增量资金进场，个股正T的成功率相对更高。' : ' 环境不构成额外约束，按个股自身信号执行即可。') };
}
/* 大盘环境对个股方案的影响：返回 null 表示无额外约束，否则返回需要追加的提示与扣分 */
export function marketEffect(g){
  if (!g) return null;
  if (g.level === 'BAD')  return { cls:'g-bd', pen:12, txt:'市场环境偏空：指数破 MA20/MA60，正T低吸风险显著上升' };
  if (g.level === 'WARN') return { cls:'g-wn', pen:5,  txt:'市场环境转弱：指数在 MA20 下方，做T仓位宜减半、止损从紧' };
  if (g.level === 'OK')   return { cls:'g-ok', pen:0,  txt:'市场环境中性偏多，不构成额外约束' };
  return null;
}

/* ---- 历史估值序列（东财 datacenter-web，CORS *）----
   这是本系统唯一能拿到的"真历史估值"来源：直接返回每日 PE_TTM / PE_LAR / PB_MRQ / PS_TTM，
   不是用「现价 ÷ 当前EPS」反推的伪分位（那样算出来的分位在数学上恒等于股价分位，没有信息量）。
   体积控制：只取需要的列并限制行数，1250 行 ≈ 173KB（取全列是 431KB）。
   缓存按自然日——估值一日只更新一次，同一天内不重复请求。 */
/* 东财 datacenter-web 的取数封装：偶发 "Failed to fetch"。
   实测同一会话内出现过"第一只票失败、第二只票成功"，属网络抖动而非接口不可用，
   所以内部重试一次（间隔 900ms）——不要因为一次抖动就把整块估值/板块标成失败。 */
async function fetchDCW(url, ms){
  let last;
  for (let k=0;k<2;k++){
    try{
      const r = await fetchT(url, ms || 15000);
      if (!r.ok) throw new Error('http ' + r.status);
      return await r.json();
    }catch(e){
      last = e;
      if (k === 0) await new Promise(res=> setTimeout(res, 900));
    }
  }
  throw last;
}
async function fetchValSeries(code, n){
  const cols = 'TRADE_DATE,PE_TTM,PE_LAR,PB_MRQ,PS_TTM,CLOSE_PRICE';
  const url = T_DCW + '?reportName=RPT_VALUEANALYSIS_DET'
    + '&columns=' + encodeURIComponent(cols)
    + '&filter='  + encodeURIComponent('(SECURITY_CODE="' + code + '")')
    + '&pageSize=' + (n||1250) + '&pageNumber=1&sortColumns=TRADE_DATE&sortTypes=-1';
  const j = await fetchDCW(url, 15000);
  const rows = ((j.result || {}).data) || [];
  return rows.map(x=>({
    d: String(x.TRADE_DATE || '').slice(0,10),
    pe: x.PE_TTM==null?null:+x.PE_TTM, pel: x.PE_LAR==null?null:+x.PE_LAR,
    pb: x.PB_MRQ==null?null:+x.PB_MRQ, ps: x.PS_TTM==null?null:+x.PS_TTM,
    close: x.CLOSE_PRICE==null?null:+x.CLOSE_PRICE
  })).reverse();                                   // 接口按日期倒序，翻成升序好做分位
}
/* 分位：历史上有多少比例的交易日 ≤ 当前值（0~100）。同比口径，含当前月。 */
function pctile(arr, x){
  const a = arr.filter(v=>v!=null && isFinite(v));
  if (!a.length || x==null || !isFinite(x)) return null;
  let c = 0; for (let i=0;i<a.length;i++) if (a[i] <= x) c++;
  return c/a.length*100;
}
function medOf(arr){ const a = arr.filter(v=>v!=null&&isFinite(v)).sort((x,y)=>x-y);
  if (!a.length) return null; const m = a.length>>1; return a.length%2 ? a[m] : (a[m-1]+a[m])/2; }
function minOf(arr){ const a = arr.filter(v=>v!=null&&isFinite(v)); return a.length ? Math.min.apply(null,a) : null; }
function maxOf(arr){ const a = arr.filter(v=>v!=null&&isFinite(v)); return a.length ? Math.max.apply(null,a) : null; }
/* 三个窗口的分位统计。窗口用交易日数近似：1年≈250、3年≈750、5年≈1250。 */
const VAL_WIN = [['1y','1年',250], ['3y','3年',750], ['5y','5年',1250]];
function valStat(all, cur){
  const o = {};
  VAL_WIN.forEach(([k,label,n])=>{
    const seg = all.slice(-n);
    o[k] = { label, pct:pctile(seg,cur), med:medOf(seg), min:minOf(seg), max:maxOf(seg),
             n:seg.filter(v=>v!=null&&isFinite(v)).length };
  });
  return o;
}
export async function loadVal(s, force){
  const today = todayStr();
  if (!force && s._val && s._val.day === today) return s._val;
  const code = codeOf(s.tcode);
  const rows = await fetchValSeries(code, 1250);
  if (!rows.length) throw new Error('该标的没有估值序列（可能上市不满一年）');
  /* ⚠️ 当前值必须取**同一序列的末行**，不能拿腾讯行情里的 PE 来配东财的历史序列。
     两家口径不同（腾讯字段39与东财 PE_TTM 未必同值），混用会出现
     "显示 PE=32 但分位按 35 算"的对不上现象。全链路统一用东财口径，并在卡片上标注数据日期。 */
  const peArr = rows.map(r=>r.pe), pbArr = rows.map(r=>r.pb), psArr = rows.map(r=>r.ps);
  const lastRow = rows[rows.length-1] || {};
  const curPe = peArr.length ? peArr[peArr.length-1] : null;
  const curPb = pbArr.length ? pbArr[pbArr.length-1] : null;
  const curPs = psArr.length ? psArr[psArr.length-1] : null;
  s._val = { day:today, at:Date.now(), rows, bars:rows.length,
    start: rows[0] ? rows[0].d : null, end: lastRow.d || null, px: lastRow.close,
    cur: { pe:curPe, pb:curPb, ps:curPs, px:lastRow.close },
    pe: valStat(peArr, curPe),
    pb: valStat(pbArr, curPb),
    ps: valStat(psArr, curPs) };
  return s._val;
}

/* ---- 个股板块归属（东财 datacenter-web：行业层级 + 概念 + 板块）----
   BOARD_TYPE 只有「行业」「板块」两种取值，概念题材的 BOARD_TYPE 为 null，
   要靠 IS_PRECISE=1（该股被精确归入）来区分。BOARD_RANK 越小越核心（1 为最核心）。 */
function secucodeOf(tcode){
  const c = codeOf(tcode);
  if (/^(6|9)/.test(c)) return c + '.SH';
  if (/^(4|8)/.test(c)) return c + '.BJ';
  return c + '.SZ';
}
async function fetchBoards(secucode){
  const cols = 'SECUCODE,SECURITY_NAME_ABBR,BOARD_CODE,BOARD_NAME,BOARD_TYPE,BOARD_RANK,IS_PRECISE';
  const url = T_DCW + '?reportName=RPT_F10_CORETHEME_BOARDTYPE'
    + '&columns=' + encodeURIComponent(cols)
    + '&filter='  + encodeURIComponent('(SECUCODE="' + secucode + '")')
    + '&pageSize=40&pageNumber=1&sortColumns=BOARD_RANK&sortTypes=1';
  const j = await fetchDCW(url, 12000);
  const rows = ((j.result || {}).data) || [];
  return rows.map(x=>({ name:x.BOARD_NAME, type:x.BOARD_TYPE, rank:+x.BOARD_RANK||99, precise:String(x.IS_PRECISE)==='1' }))
             .filter(x=>x.name);
}
export async function loadBoards(s, force){
  const today = todayStr();
  if (!force && s._bd && s._bd.day === today) return s._bd;
  const list = await fetchBoards(secucodeOf(s.tcode));
  s._bd = { day:today, at:Date.now(), list };
  return s._bd;
}

/* ---- 参照指数相对强弱（RS）----
   零额外请求：个股日K 用 s._ks（loadStock 已维护），指数日K 用 _idxK 缓存。
   参照指数的选择策略：科创板→科创50，创业板→创业板指，深市→深证成指，沪市→上证指数。 */
function refIndexFor(tcode){
  const c = codeOf(tcode);
  if (/^688/.test(c)) return 'sh000688';
  if (/^3/.test(c))   return 'sz399006';
  if (/^(0|2)/.test(c)) return 'sz399001';
  return 'sh000001';
}
export function rsCalc(s){
  const tc = refIndexFor(s.tcode), iks = _idxK[tc] || [];
  const sk = s._ks || [];
  if (sk.length < 25 || iks.length < 25) return null;
  const map = {}; iks.forEach(k=> map[k.date] = k.close);
  const pts = [];
  sk.forEach(k=>{ const ic = map[k.date]; if (ic && ic>0) pts.push({ date:k.date, rs:k.close/ic, sc:k.close, ic }); });
  if (pts.length < 22) return null;
  const vals = pts.map(p=>p.rs);
  const ma5 = maArr(vals,5);
  const cur = vals[vals.length-1];
  const r20 = vals.length>20 ? (cur/vals[vals.length-21]-1)*100 : null;
  const r60 = vals.length>60 ? (cur/vals[vals.length-61]-1)*100 : null;
  return { tc, ref:(MKT_IDX.find(x=>x[0]===tc)||[,'指数'])[1], pts, ma5, cur,
           pct:pctile(vals, cur), r20, r60, n:pts.length };
}

/* 相对强弱迷你图：RS 曲线 + MA5，基准线取区间中位数 */
export function drawRS(cv, rs){
  if (!cv || !rs) return;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth || 480, H = 64;
  cv.width = W*dpr; cv.height = H*dpr;
  const g = cv.getContext('2d'); g.setTransform(dpr,0,0,dpr,0,0);
  g.clearRect(0,0,W,H);
  const PL=6, PR=6, PT=4, PB=12, iw=W-PL-PR, ih=H-PT-PB;
  const vals = rs.pts.map(p=>p.rs).concat(rs.ma5.filter(v=>v!=null));
  let lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
  if (!(hi>lo)) { hi=lo+1; lo=lo-1; }
  const pad = (hi-lo)*0.12; hi+=pad; lo-=pad;
  const X = i => PL + (rs.pts.length<2?iw/2:i/(rs.pts.length-1)*iw);
  const Y = v => PT + (hi-v)/(hi-lo)*ih;
  // 中位基准线
  const med = medOf(rs.pts.map(p=>p.rs));
  if (med!=null){ g.strokeStyle=(typeof document!=='undefined'&&document.documentElement?.dataset?.theme!=='light')?'rgba(255,255,255,0.14)':'#e5e7eb'; g.setLineDash([3,3]); g.lineWidth=1;
    g.beginPath(); g.moveTo(PL, Y(med)); g.lineTo(PL+iw, Y(med)); g.stroke(); g.setLineDash([]); }
  // RS 线
  g.strokeStyle='#38bdf8'; g.lineWidth=1.6; g.beginPath();
  rs.pts.forEach((p,i)=>{ const x=X(i), y=Y(p.rs); i?g.lineTo(x,y):g.moveTo(x,y); }); g.stroke();
  // MA5
  g.strokeStyle='#c2185b'; g.lineWidth=1.1; g.beginPath();
  let started=false;
  rs.ma5.forEach((v,i)=>{ if (v==null||i>=rs.pts.length) return; const x=X(i), y=Y(v);
    if (!started){ g.moveTo(x,y); started=true; } else g.lineTo(x,y); });
  g.stroke();
  // 末端高亮
  const lx = X(rs.pts.length-1), ly = Y(rs.cur);
  g.fillStyle = rs.r20!=null && rs.r20<0 ? '#0a7f42' : '#d32f2f';
  g.beginPath(); g.arc(lx, ly, 3, 0, Math.PI*2); g.fill();
  // 标签
  g.font='10px ui-monospace,Consolas,monospace'; g.textBaseline='alphabetic';
  g.fillStyle='#66707c'; g.fillText(f3(lo), PL, H-2); g.textAlign='right';
  g.fillText(f3(hi), PL+iw, H-2); g.textAlign='left';
}

const meanN = (a,n)=> a.length < n ? null : a.slice(-n).reduce((x,y)=>x+y,0)/n;

/* ===================== 技术指标（纯函数，可单测） ===================== */
/* EMA 平滑移动平均，MACD 的基础 */
export function emaArr(vals, n){
  if (!vals.length) return [];
  const k = 2/(n+1), out = [vals[0]];
  for (let i=1;i<vals.length;i++) out.push(vals[i]*k + out[i-1]*(1-k));
  return out;
}
/* MACD(12,26,9)：DIF=EMA12-EMA26，DEA=DIF 的 EMA9，柱=2×(DIF-DEA) */
export function macdArr(closes, fast, slow, sig){
  fast = fast||12; slow = slow||26; sig = sig||9;
  if (closes.length < slow + sig) return null;
  const e1 = emaArr(closes, fast), e2 = emaArr(closes, slow);
  const dif = closes.map((_,i)=> e1[i] - e2[i]);
  const dea = emaArr(dif, sig);
  return { dif, dea, bar: dif.map((v,i)=> (v - dea[i]) * 2) };
}
/* 均线序列（用于画线，返回与 closes 等长的数组，不足处为 null） */
export function maArr(closes, n){
  const out = new Array(closes.length).fill(null);
  let sum = 0;
  for (let i=0;i<closes.length;i++){
    sum += closes[i];
    if (i >= n) sum -= closes[i-n];
    if (i >= n-1) out[i] = sum/n;
  }
  return out;
}
/* 布林线 BOLL(20,2)：中轨=MA20，上下轨=中轨±2 倍标准差（总体标准差，与行情软件一致） */
export function bollArr(closes, n, k){
  n = n || 20; k = k || 2;
  const mid = maArr(closes, n);
  const up = new Array(closes.length).fill(null), dn = new Array(closes.length).fill(null);
  for (let i = n-1; i < closes.length; i++){
    let s = 0;
    for (let j = i-n+1; j <= i; j++) s += Math.pow(closes[j]-mid[i], 2);
    const sd = Math.sqrt(s/n);
    up[i] = mid[i] + k*sd; dn[i] = mid[i] - k*sd;
  }
  // 带宽 BW%：(上轨−下轨)/中轨 —— 判断"挤压/扩张"的常用标尺
  const bw = mid.map((m,i)=> (m && up[i]!=null) ? (up[i]-dn[i])/m*100 : null);
  return { mid, up, dn, bw };
}
/* RSI（Wilder 平滑）：RSI = 100 − 100/(1+平均涨幅/平均跌幅) */
export function rsiArr(closes, n){
  n = n || 14;
  const out = new Array(closes.length).fill(null);
  if (closes.length <= n) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++){ const d = closes[i]-closes[i-1]; if (d >= 0) g += d; else l -= d; }
  let ag = g/n, al = l/n;
  out[n] = al === 0 ? 100 : 100 - 100/(1 + ag/al);
  for (let i = n+1; i < closes.length; i++){
    const d = closes[i]-closes[i-1];
    ag = (ag*(n-1) + (d > 0 ? d : 0))/n;
    al = (al*(n-1) + (d < 0 ? -d : 0))/n;
    out[i] = al === 0 ? 100 : 100 - 100/(1 + ag/al);
  }
  return out;
}
/* 真实波幅 ATR —— 衡量"这个票一天能走多大"，是做T空间的客观度量 */
function atrArr(ks, n){
  n = n || 14;
  if (ks.length < n+1) return null;
  const tr = [];
  for (let i=1;i<ks.length;i++){
    const h=ks[i].high, l=ks[i].low, pc=ks[i-1].close;
    tr.push(Math.max(h-l, Math.abs(h-pc), Math.abs(l-pc)));
  }
  // Wilder 平滑
  let a = tr.slice(0,n).reduce((x,y)=>x+y,0)/n;
  const out = [a];
  for (let i=n;i<tr.length;i++){ a = (a*(n-1) + tr[i])/n; out.push(a); }
  return out;
}
/* 取"历史"部分：只有末根确实是今天时才排除它（否则周末打开会把最近一个交易日漏掉） */
function histOf(ks){
  if (!ks || !ks.length) return [];
  return (ks[ks.length-1].date === todayStr()) ? ks.slice(0, -1) : ks;
}
/* 箱体识别：取最近 n 根（不含今日）的高低点作箱顶箱底
   返回箱顶/箱底/箱高%/现价在箱内的位置(0=箱底,100=箱顶)/是否向上突破/是否向下破位 */
function boxOf(ks, n, price){
  n = n || 20;
  const hist = histOf(ks);                         // 不含今日，避免把今天的波动算进箱体
  if (hist.length < n) return null;
  const seg = hist.slice(-n);
  const top = Math.max(...seg.map(k=>k.high));
  const bot = Math.min(...seg.map(k=>k.low));
  if (!(top > bot)) return null;
  const pos  = (price - bot) / (top - bot) * 100;  // 位置%
  const up   = price > top * 1.005;                // 上破（留 0.5% 容错，避免假突破误判）
  const down = price < bot * 0.995;                // 下破
  // 箱体是否收敛：最近 5 根的振幅 vs 前 15 根
  const rec = seg.slice(-5), ear = seg.slice(0, -5);
  const amp = arr => { const t=Math.max(...arr.map(k=>k.high)), b=Math.min(...arr.map(k=>k.low)); return (t-b)/b; };
  const shrink = ear.length >= 5 && amp(rec) < amp(ear) * 0.8;
  return { n, top, bot, pos, up, down, shrink, height:(top-bot)/bot*100 };
}
const last = (a)=>{ for (let i=a.length-1;i>=0;i--) if (a[i]!==null && a[i]!==undefined && !Number.isNaN(a[i])) return a[i]; return null; };

/* 支撑位 / 压力位：把"可能有人接盘 / 有人抛压"的价位全部列出来，按权重排序取最近三档。
   候选来源：20/60日箱体上下沿、布林上中下轨、MA5/10/20/60、20/60日极值、持仓成本。
   合并规则：相邻 0.6% 以内的价位视为同一档（避免 MA10 与 20日高点挤在一起刷屏）。 */
function levelsOf(ks, ta, price, cost){
  const hist = histOf(ks || []);
  if (hist.length < 20 || !(price > 0)) return { res:[], sup:[], all:[] };
  const closes = hist.map(k=>k.close);
  const boll = bollArr(closes, 20, 2);
  const bi = closes.length - 1;
  const seg20 = hist.slice(-20), seg60 = hist.slice(-Math.min(60, hist.length));
  const raw = [];
  const push = (p, label, w)=>{ if (p > 0 && isFinite(p)) raw.push({ p:+p, label, w, bw:w }); };

  if (ta && ta.box20){ push(ta.box20.top,'20日箱顶',3); push(ta.box20.bot,'20日箱底',3); }
  if (ta && ta.box60){ push(ta.box60.top,'60日箱顶',4); push(ta.box60.bot,'60日箱底',4); }
  if (boll.up[bi] != null){
    push(boll.up[bi],'布林上轨',2);
    push(boll.mid[bi],'布林中轨',3);
    push(boll.dn[bi],'布林下轨',2);
  }
  if (ta){
    push(ta.v5,'MA5',2); push(ta.v10,'MA10',2); push(ta.v20,'MA20',3); push(ta.v60,'MA60',4);
  }
  push(Math.max(...seg20.map(k=>k.high)), '20日高点', 3);
  push(Math.min(...seg20.map(k=>k.low )), '20日低点', 3);
  if (seg60.length >= 40){
    push(Math.max(...seg60.map(k=>k.high)), '60日高点', 5);
    push(Math.min(...seg60.map(k=>k.low )), '60日低点', 5);
  }
  if (+cost > 0) push(+cost, '持仓成本', 3);

  raw.sort((a,b)=> a.p - b.p);
  const merged = [];
  raw.forEach(r=>{
    const m = merged[merged.length-1];
    if (m && Math.abs(r.p - m.p)/price < 0.006){
      m.w += r.w;
      if (r.bw > m.bw){ m.bw = r.bw; m.label = r.label; }
      m.p = (m.p + r.p)/2;
    } else merged.push({ p:r.p, w:r.w, bw:r.bw, label:r.label });
  });
  const deco = l => ({ p:l.p, label:l.label, w:l.w, strength: l.w >= 6 ? '强' : l.w >= 4 ? '中' : '弱',
                       dist:(l.p - price)/price*100 });
  const res = merged.filter(l=> l.p >  price*1.001).sort((a,b)=> a.p - b.p).slice(0,3).map(deco);
  const sup = merged.filter(l=> l.p <  price*0.999).sort((a,b)=> b.p - a.p).slice(0,3).map(deco);
  return { res, sup, all: merged.map(deco) };
}

/* 拉取并写入某只股票（行情与均线互不牵连：均线失败不影响行情落地） */
export async function loadStock(s){
  if (!s.tcode) s.tcode = s.secid ? tencentCode(s.secid) : tcodeFromCode(s.code);
  if (!s.tcode) throw new Error('缺少股票代码，请删掉重新添加');
  const tc = s.tcode;

  let q = null, lastErr = null;
  for (let attempt = 0; attempt < 3 && !q; attempt++){
    if (attempt) await new Promise(r => setTimeout(r, 700 * attempt));
    try{
      const r = await fetchQuotes([tc]);
      if (r[tc] && r[tc].prevClose) q = r[tc];
      else lastErr = new Error('未取到行情（可能停牌或代码有误）');
    }catch(e){ lastErr = e; }
  }
  if (!q) throw lastErr || new Error('行情接口不可达');

  const px = q.price > 0 ? q.price : q.prevClose;        // 停牌 / 未开盘兜底
  const hi = q.high > 0 ? q.high : px, lo = q.low > 0 ? q.low : px;

  /* 手改保护：用户手填过价格（断网、或试算"如果涨到 24 我怎么操作"），
     60 秒后的自动刷新原本会静默盖掉它。这里跳过被标记为手动的字段，
     并在输入框上打黄色标记 + 提供「⟲ 恢复行情值」按钮，让状态始终可见。 */
  const man = s.manual || {};
  const upd = {
    name: q.name || s.name, code: q.code || s.code,
    prevClose:q.prevClose, open:q.open || q.prevClose, high:hi, low:lo,
    price:px, avg:q.avg || px, vr:q.vr || 1,
    to:q.to || 0, pe:q.pe || 0, pb:q.pb || 0, mcap:q.mcap || 0, floatSh:q.floatSh || 0,
    vol:q.vol || 0, amt:q.amt || 0, outer:q.outer || 0, inner:q.inner || 0,
    ceiling:q.ceiling || 0, floor:q.floor || 0,
    b1_p:q.b1_p || 0, b1_v:q.b1_v || 0, a1_p:q.a1_p || 0, a1_v:q.a1_v || 0,
    _t: nowStr()
  };
  AUTO_FIELDS.forEach(k=>{ if (man[k]) delete upd[k]; });   // 代码/名称始终同步
  Object.assign(s, upd);
  if (q.book5) applyFresherBook5(s, q.book5);

  // 日K 单独取，失败只标记不报错（均线 / K线图 / 指标 全部共用这一份数据）
  let maOk = false;
  try{
    const kl = await fetchKline(tc);
    if (kl.length >= 5){
      const closes = kl.map(k => k.close);
      /* 只有"今天确实有交易"时才把今日并入 K 线序列。
         判据用行情返回的时间戳（f[30]，形如 20260917161242）而不是"今天是几号"——
         否则周六打开页面会凭空插出一根日期为周六、价格等于周五收盘的假 K 线，
         既污染均线也污染箱子图。 */
      const hasToday = String(q.time || '').slice(0,8) === todayStr().replace(/-/g,'');
      // S5 并发修复：await fetchKline 期间 refreshSingleFastRt 可能已推进最新价/量，取 s 上更新鲜的报价
      const livePx = (+s.price > 0 && !man.price) ? +s.price : px;
      const liveHi = Math.max(+s.high || hi, hi, livePx);
      const liveLo = (+s.low > 0 && lo > 0) ? Math.min(+s.low, lo, livePx) : Math.min(lo, livePx);
      const liveVol = +s.vol || q.vol || 0;
      if (kl[kl.length-1].date === todayStr()){
        closes[closes.length-1] = livePx;                  // 末根已是今天 → 用最新实时价覆盖收盘
        kl[kl.length-1].close = livePx;
        kl[kl.length-1].high = Math.max(kl[kl.length-1].high, liveHi);
        kl[kl.length-1].low  = Math.min(kl[kl.length-1].low, liveLo);
        if (liveVol > 0) kl[kl.length-1].vol = Math.max(+kl[kl.length-1].vol || 0, liveVol);
      } else if (hasToday){
        kl.push({ date:todayStr(), open:s.open, close:livePx, high:liveHi, low:liveLo, vol:liveVol, _live:true });
        closes.push(livePx);                               // K线源尚未更新，用最新实时价补一根
      }
      // 非交易日：K线末根本就是最近交易日，原样使用，不补不改
      s._ks = kl;                                         // 完整 K 线，供绘图与指标计算
      s._ta = null;
      s._taKey = '';
      s._k = s._k || {};
      s._k['day'] = chartEntry('bar', { ks: s._ks });
      const m5 = meanN(closes,5), m10 = meanN(closes,10), m20 = meanN(closes,20), m60 = meanN(closes,60);
      /* 写回前必须四舍五入到 2 位：均线是若干个浮点收盘价的平均，
         原样落盘会得到 22.997999999999998 这种 17 位尾巴，再通过
         value="${s[k]}" 直接进可编辑输入框 —— 而用户是要从这里复制数字去挂单的。
         一个被券商拒单、或成交在自己都没算清位置的挂单价，足以让整套系统失去价值。 */
      const fx = v => (v == null || !isFinite(v)) ? v : +(+v).toFixed(2);
      if (m5  !== null && !man.ma5)  s.ma5  = fx(m5);
      if (m10 !== null && !man.ma10) s.ma10 = fx(m10);
      if (m20 !== null && !man.ma20) s.ma20 = fx(m20);
      if (!man.ma20) s.ma60 = fx(m60);
      maOk = (m5 !== null && m10 !== null && m20 !== null);

      // 提取昨日真实涨跌幅、昨日是否涨停(连板打板基因)、昨日是否炸板烂板(弱转强前置条件)
      const hist = histOf(kl);
      if (hist.length >= 2) {
        const y1 = hist[hist.length - 1]; // 昨日
        const y2 = hist[hist.length - 2]; // 前日
        if (y2.close > 0) {
          const yChg = ((y1.close - y2.close) / y2.close) * 100;
          const is20 = String(s.code).startsWith('30') || String(s.code).startsWith('68');
          const limitPct = is20 ? 19.5 : 9.5;
          s.prevChg = +yChg.toFixed(2);
          s.hadPrevLimitUp = yChg >= limitPct; // 昨日涨停 (连板接力打板候选)
          s.hadPrevBroken = (y1.high >= y2.close * (1 + limitPct / 100) * 0.995) && (y1.close < y1.high * 0.985); // 昨日冲板被砸 (烂板/炸板分歧)
        }
      }
    }
  }catch(_){}
  s._maOk = maOk;
  /* 分时量能（第二层）：m5 同时段基准。单独取数、失败只降级，
     不能因为"量能基准挂了"就把整只票的行情和均线一起判为取数失败。 */
  try{ await loadVolMin(s, false); }catch(_){}
  return s;
}

/* ===================== 技术面体检（从 K 线算出全部指标 + 可操作结论） =====================
   设计原则：每个指标都必须落到"所以呢"——不只是报数值，而是给出多空倾向和具体价位。 */
export function computeTA(s){
  const ks = s._ks;
  if (!ks || ks.length < 30) return null;
  const tailK = ks[ks.length - 1];
  const price = +s.price || tailK.close;
  const taKey = `${s.code || ''}|${ks.length}|${tailK?.date || ''}|${f2(price)}|${+tailK?.high || 0}|${+tailK?.low || 0}|${+s.vol || 0}|${+s.cost || 0}|${+s.to || 0}`;
  if (s._ta && s._taKey === taKey) return s._ta;
  const closes = ks.map(k=>k.close);
  const n = closes.length;

  // ---- 均线 ----
  const mA = { ma5:maArr(closes,5), ma10:maArr(closes,10), ma20:maArr(closes,20), ma60:maArr(closes,60) };
  const v5 = mA.ma5[n-1], v10 = mA.ma10[n-1], v20 = mA.ma20[n-1], v60 = mA.ma60[n-1];
  const v20p = mA.ma20[n-2];
  const ma20Rising = (v20!=null && v20p!=null) ? v20 > v20p : null;      // MA20 方向
  let arrange = '未知';
  if (v5!=null && v10!=null && v20!=null){
    if (v5>v10 && v10>v20 && (v60==null || v20>v60)) arrange = '多头排列';
    else if (v5<v10 && v10<v20 && (v60==null || v20<v60)) arrange = '空头排列';
    else arrange = '均线纠缠';
  }

  // ---- MACD ----
  const macd = macdArr(closes);
  let macdSig = null;
  if (macd){
    const i = n-1;
    const dif = macd.dif[i], dea = macd.dea[i], bar = macd.bar[i];
    const difP = macd.dif[i-1], deaP = macd.dea[i-1], barP = macd.bar[i-1];
    const golden = difP <= deaP && dif > dea;     // 金叉
    const dead   = difP >= deaP && dif < dea;     // 死叉
    // 柱状体连续放大/缩小
    let grow = 0;
    for (let k=i; k>0 && Math.sign(macd.bar[k])===Math.sign(macd.bar[i]) && Math.abs(macd.bar[k])>Math.abs(macd.bar[k-1]); k--) grow++;
    macdSig = { dif, dea, bar, golden, dead, above0: dif>0, grow,
                // 顶背驰：价创新高但 DIF 未创新高（近 20 根内）
                diverge: (()=>{
                  const w = 20, s0 = Math.max(0, n-w);
                  let hiI = s0; for (let k=s0;k<n;k++) if (closes[k] > closes[hiI]) hiI = k;
                  let difMax = -Infinity, difMaxI = s0;
                  for (let k=s0;k<n;k++) if (macd.dif[k] > difMax){ difMax = macd.dif[k]; difMaxI = k; }
                  return (hiI > difMaxI + 2) && (closes[hiI] > closes[s0]*1.02);
                })() };
  }

  // ---- 箱体 ----
  const box20 = boxOf(ks, 20, price);
  const box60 = boxOf(ks, 60, price);

  // ---- 波动率 ATR ----
  const atr = atrArr(ks, 14);
  const atrV = atr ? last(atr) : null;
  const atrPct = atrV ? atrV/price*100 : null;

  // ---- 量能：今日量 vs 5日均量 ----
  const vols = ks.map(k=>k.vol||0);
  const todayVol = vols[n-1], avg5 = meanN(vols.slice(0,-1), 5);
  const volRatio = (avg5 && todayVol) ? todayVol/avg5 : null;
  /* 时段量能达成率 = 今日累计量 ÷（5日均量 × 当前时点应完成占比）—— 这才是「及不及预期」。
     量比做的是「每分钟均量」归一，达成率做的是「日内真实分布」归一，两者不是一回事，
     差一个系数（线性进度 ÷ U型进度），而且这个系数随时点变化。
     具体到 10:00：若今日累计量已达 5 日均量的 25%，
       旧口径（线性 12.5%）给出 2.00 倍 → 看起来像爆量；
       新口径（U 型 20.0%）给出 1.25 倍 → 实际只是「略超预期」。
     所以量能这一项不能只看量比，也不能只看达成率，两个并排看才不会有错觉。 */
  const volShare = sessionProgress();
  const volProgress = (volRatio != null && volShare > 0.03) ? volRatio / volShare : null;
  const volState = volProgress == null ? null
    : volProgress >= 1.5 ? 'heavy'
    : volProgress >= 1.2 ? 'above'
    : volProgress >= 0.8 ? 'normal'
    : volProgress >= 0.6 ? 'below' : 'light';

  // ---- 布林线 BOLL(20,2) ----
  const boll = bollArr(closes, 20, 2);
  const bl = { up:boll.up[n-1], mid:boll.mid[n-1], dn:boll.dn[n-1], bw:boll.bw[n-1] };
  const bwPrev = boll.bw[n-6];
  // %B：现价在布林通道中的位置（0=下轨 1=上轨），比单看上下轨更直观
  const pctB = (bl.up != null && bl.up > bl.dn) ? (price - bl.dn)/(bl.up - bl.dn) : null;
  // 开口/收口：近 5 日带宽相对 5 日前的变化
  const bwDelta = (bl.bw != null && bwPrev) ? (bl.bw - bwPrev)/bwPrev*100 : null;

  // ---- RSI(6/12/24) ----
  const rsi6 = rsiArr(closes,6), rsi12 = rsiArr(closes,12), rsi24 = rsiArr(closes,24);
  const r = { r6:last(rsi6), r12:last(rsi12), r24:last(rsi24) };

  // ---- 换手率：优先用行情给的官方值，缺失时用「成交量/流通股本」自己算 ----
  const floatSh = +s.floatSh || 0;
  const toCalc = floatSh > 0 ? todayVol*100/floatSh*100 : null;

  // ---- 支撑位 / 压力位 ----
  const lv = levelsOf(ks, { box20, box60, v5, v10, v20, v60 }, price, s.cost);

  // ---- 破位判定（三档，权重不同）----
  const breaks = [];
  if (box20 && box20.down)  breaks.push({ lv:'严重', t:`跌破20日箱底 ${f2(box20.bot)}`, d:'箱体结构破坏，做T立即停止，等重新站回箱内再谈' });
  if (v20!=null && price < v20 && ma20Rising===false) breaks.push({ lv:'严重', t:`失守 MA20(${f2(v20)}) 且 MA20 转头向下`, d:'中期趋势转弱，禁止低吸，只允许反弹减仓' });
  if (v60!=null && price < v60) breaks.push({ lv:'中等', t:`跌破 MA60(${f2(v60)})`, d:'生命线失守，仓位应主动降低' });
  if (s.cost > 0 && price < +s.cost) breaks.push({ lv:'中等', t:`跌破持仓成本 ${f2(+s.cost)}`, d:'做T只为摊薄成本，此时"接回"等于逆势加仓，要格外克制' });
  const ma20Slope = (v20!=null && v20p!=null) ? (v20-v20p)/v20p*100 : null;
  // 假破位：盘中最低跌破箱底但收盘收回箱内
  const lastK = ks[n-1];
  if (box20 && lastK.low < box20.bot && price > box20.bot) breaks.push({ lv:'提示', t:'盘中破位、收盘收回', d:'典型的"假破位诱空"，若次日不再跌破，反而是短线机会' });
  // 布林 / RSI 补充提示
  if (bl.dn != null && price < bl.dn) breaks.push({ lv:'中等', t:'跌破布林下轨 ' + f2(bl.dn), d:'短线已进入超卖区，但“超卖”不等于“见底”——要等出现缩量止跌K线再谈低吸' });
  if (bl.up != null && price > bl.up) breaks.push({ lv:'提示', t:'上冲布林上轨 ' + f2(bl.up), d:'短线进入超买区，正T不宜在此追买，反而是倒T减仓的位置' });
  if (r.r6 != null && r.r6 < 20) breaks.push({ lv:'提示', t:'RSI6 = ' + r.r6.toFixed(1) + ' 进入超卖', d:'超卖后反弹概率上升；但趋势向下时“超卖可以更超卖”，只宜小仓快进快出' });
  if (r.r6 != null && r.r6 > 85) breaks.push({ lv:'提示', t:'RSI6 = ' + r.r6.toFixed(1) + ' 进入超买', d:'短线情绪过热，优先兑现浮盈，不追高' });

  // ---- 阴跌止跌十字星与主升爆发点判定 ----
  let reversal = null;
  let ignition = null;
  if (ks.length >= 5) {
    const kNow = ks[n-1], kPrev = ks[n-2], kPrev2 = ks[n-3];
    const op = +kNow.open || price, cl = +kNow.close || price;
    const hi = +kNow.high || price, lo = +kNow.low || price;
    const body = Math.abs(cl - op), rng = Math.max(0.001, hi - lo);
    const bodyRatio = body / rng;
    const lowerShadow = (Math.min(op, cl) - lo) / rng;

    // 前期是否有阴跌回撤（近 3~5 日高点持续下移或累计回撤 > 3.5%）
    const prevHigh3 = Math.max(+kPrev.high, +kPrev2.high, ks[n-4] ? +ks[n-4].high : 0);
    const declineDepth = prevHigh3 > 0 ? (price - prevHigh3) / prevHigh3 * 100 : 0;
    const hadDecline = declineDepth < -3.5 || (kPrev.close < kPrev.open && kPrev2.close < kPrev2.open);

    // 1) 止跌十字星 / 金针探底 / 极致地量
    const isDoji = bodyRatio <= 0.25;
    const isHammer = lowerShadow >= 0.50 && bodyRatio <= 0.35;
    const isVolShrink = volRatio != null && volRatio <= 0.65;
    if (hadDecline && (isDoji || isHammer || isVolShrink)) {
      let t = '止跌十字星 · 地量蓄势';
      if (isHammer) t = '金针探底 · 多头下影承接';
      else if (isVolShrink && !isDoji) t = '地量枯竭 · 抛压耗尽';
      reversal = {
        type: isHammer ? 'hammer' : (isDoji ? 'doji' : 'shrink'),
        tag: t,
        desc: `前期阴跌回撤 ${Math.abs(declineDepth).toFixed(1)}% 后出现【${t}】，卖盘接近枯竭，多空达成微弱平衡，是探底企稳拐点前兆`,
        support: lo
      };
    }

    // 2) 主升爆发点（放量长阳突破 / 均线反包：必须站稳 MA20、非空头排列且未跌破20日箱底，严防空头死猫跳误判）
    const isBigYang = kPrev.close > 0 ? (cl - kPrev.close) / kPrev.close * 100 >= 2.0 && cl > op : false;
    const isHeavyVol = (volRatio != null && volRatio >= 1.4) || (+s.vr >= 1.4);
    const reclaimMA = v5 != null && price > v5 && (v10 == null || price >= v10 * 0.995);
    const aboveMA20 = v20 == null || price >= v20 * 0.995;
    const notBrokenBox = !(box20 && box20.down);
    if (isBigYang && isHeavyVol && reclaimMA && aboveMA20 && notBrokenBox && arrange !== '空头排列') {
      ignition = {
        tag: '🚀 放量爆发点 · 主升拐点',
        desc: `放量长阳站稳 MA20 并突破 5日/10日均线，成交量达 5日均量 ${(volRatio||+s.vr).toFixed(1)} 倍，多头做多确立！`,
        breakthroughPrice: cl
      };
    }
  }

  // ---- 日线级别 MACD 波峰/波谷顶底背离 + 布林共振检测 ----
  let divergence = { topDiv: false, botDiv: false, topLabel: '', topDesc: '', botLabel: '', botDesc: '' };
  if (macd && n >= 32) {
    const startSw = Math.max(12, n - 52);
    const endPrev = n - 5;
    let bestHiIdx = -1, bestLoIdx = -1;
    for (let i = startSw; i < endPrev; i++) {
      const hiI = ks[i].high, loI = ks[i].low;
      if (hiI >= ks[i-1].high && hiI >= ks[i-2].high && hiI >= ks[i+1].high && hiI >= ks[i+2].high) {
        if (bestHiIdx < 0 || hiI > ks[bestHiIdx].high) bestHiIdx = i;
      }
      if (loI <= ks[i-1].low && loI <= ks[i-2].low && loI <= ks[i+1].low && loI <= ks[i+2].low) {
        if (bestLoIdx < 0 || loI < ks[bestLoIdx].low) bestLoIdx = i;
      }
    }
    const curHi = Math.max(ks[n-1].high, ks[n-2].high, ks[n-3].high, price);
    const curDifHi = Math.max(macd.dif[n-1] || 0, macd.dif[n-2] || 0, macd.dif[n-3] || 0);
    const curBarHi = Math.max(macd.bar[n-1] || 0, macd.bar[n-2] || 0, macd.bar[n-3] || 0);
    const nearBollUp = pctB != null && pctB >= 0.82;
    if (bestHiIdx >= 0 && ((macd.bar[n-1] || 0) < (macd.bar[n-2] || 0) || nearBollUp || ks[n-1].close < ks[n-1].open)) {
      const prevHi = ks[bestHiIdx].high;
      const prevDifHi = Math.max(macd.dif[bestHiIdx] || 0, macd.dif[bestHiIdx-1] || 0, macd.dif[bestHiIdx+1] || 0);
      const prevBarHi = Math.max(macd.bar[bestHiIdx] || 0, macd.bar[bestHiIdx-1] || 0, macd.bar[bestHiIdx+1] || 0);
      if (curHi >= prevHi * 0.996 && prevDifHi > 0 && (curDifHi < prevDifHi * 0.90 || (prevBarHi > 0 && curBarHi < prevBarHi * 0.72))) {
        divergence.topDiv = true;
        divergence.topLabel = nearBollUp ? '⚠️ 日线顶背离+触布林上轨' : '⚠️ 日线MACD顶背离';
        divergence.topDesc = `股价创/逼近阶段新高 ¥${f2(curHi)}，但 MACD 动能峰值走低${nearBollUp ? `且顶到布林上轨 ¥${f2(bl.up)}` : ''}，宜分批高抛锁盈卖出`;
      }
    }
    const curLo = Math.min(ks[n-1].low, ks[n-2].low, ks[n-3].low, price > 0 ? price : ks[n-1].low);
    const curDifLo = Math.min(macd.dif[n-1] || 0, macd.dif[n-2] || 0, macd.dif[n-3] || 0);
    const curBarLo = Math.min(macd.bar[n-1] || 0, macd.bar[n-2] || 0, macd.bar[n-3] || 0);
    const nearBollDn = pctB != null && pctB <= 0.20;
    if (bestLoIdx >= 0 && ((macd.bar[n-1] || 0) > (macd.bar[n-2] || 0) || nearBollDn || ks[n-1].close >= ks[n-1].open)) {
      const prevLo = ks[bestLoIdx].low;
      const prevDifLo = Math.min(macd.dif[bestLoIdx] || 0, macd.dif[bestLoIdx-1] || 0, macd.dif[bestLoIdx+1] || 0);
      const prevBarLo = Math.min(macd.bar[bestLoIdx] || 0, macd.bar[bestLoIdx-1] || 0, macd.bar[bestLoIdx+1] || 0);
      if (curLo <= prevLo * 1.006 && prevDifLo < 0 && (curDifLo > prevDifLo * 0.88 || (prevBarLo < 0 && curBarLo > prevBarLo * 0.72))) {
        divergence.botDiv = true;
        divergence.botLabel = nearBollDn ? '🎯 日线底背离+布林下轨支撑' : '🎯 日线MACD底背离';
        divergence.botDesc = `回踩前低 ¥${f2(curLo)} 但绿柱收敛、DIF 抬升${nearBollDn ? `且获布林下轨 ¥${f2(bl.dn)} 支撑` : ''}，杀跌衰竭关注右侧止跌买点`;
      }
    }
  }

  // ---- 技术面评分（0~100，只做多空参考，不替代三闸门）----
  let sc = 50;
  if (arrange==='多头排列') sc += 15; else if (arrange==='空头排列') sc -= 18;
  if (macdSig){ if (macdSig.golden) sc += 12; if (macdSig.dead) sc -= 12;
                sc += macdSig.above0 ? 6 : -6; }
  if (divergence.topDiv) sc -= 8;
  if (divergence.botDiv) sc += 6;
  if (box20){ if (box20.up) sc += 10; else if (box20.down) sc -= 15;
              else sc += Math.round((box20.pos - 50) * 0.12); }
  if (ma20Rising===true) sc += 7; else if (ma20Rising===false) sc -= 7;
  if (volRatio!=null) sc += (volRatio > 1.5 && price > (+s.prevClose)) ? 6 : (volRatio<0.8 ? 2 : 0);
  if (pctB != null) sc += (pctB > 1.02 ? 5 : (pctB < 0.05 ? 4 : Math.round((pctB - 0.5)*6)));
  if (r.r6 != null) sc += (r.r6 >= 85 ? -6 : (r.r6 > 55 ? 5 : (r.r6 < 25 ? -2 : 0)));
  sc = Math.max(0, Math.min(100, sc));

  const taRes = { v5,v10,v20,v60, mA, ma20Rising, ma20Slope, arrange, macd:macdSig,
           /* 绘图用的完整序列（macdSig.dif 是"当前值"，这里是"整条线"，两者不能混用） */
           macdSeries: macd ? { dif:macd.dif, dea:macd.dea, bar:macd.bar } : null,
           bollSeries: boll, bl, pctB, bwDelta, divergence,
           rsiSeries:{ r6:rsi6, r12:rsi12, r24:rsi24 }, r,
           turnover:(+s.to || toCalc), toCalc, floatSh,
           levels: lv,
           box20, box60, atrV, atrPct, volRatio, volProgress, volState, volShare, breaks, score:sc,
           reversal, ignition };
  s._ta = taRes;
  s._taKey = taKey;
  return taRes;
}

/* 落盘：只存"人填的"和"选择的"，绘图用的 K 线 / 指标 / 分时 / 逐笔缓存一律不存
   —— 它们体积大（单只四个周期就可能上万字符），存进去会撑爆 localStorage 配额。 */
function savePool(){
  try{
    const slim = pool.map(s=>{
      const o = {};
      Object.keys(s).forEach(k=>{ if (k.charAt(0) !== '_') o[k] = s[k]; });
      return o;
    });
    localStorage.setItem('t-system-pool', JSON.stringify(slim));
  }catch(_){}
}

/* 刷新全部 */
async function refreshAll(silent){
  const st = document.getElementById('dbStatus');
  if (!pool.length){ st.className='db-status'; st.textContent='自选池是空的 —— 在上面输入代码或名称添加。'; return; }
  if (!silent){ st.className='db-status'; st.textContent='正在获取行情…'; }
  const errs = [];
  // 市场环境（第四条闸门）：2 个请求（指数行情 + 指数日K组）。失败不阻塞个股，闸门会显示"数据不足"
  const mktTask = (async ()=>{ try{ await loadMarket(false); renderMarket(); }catch(e){ console.warn('[市场环境] ' + e.message); } })();
  // 每只票一组请求，票与票之间并发：原来是 i 只票 × 3~4 个请求依次排队，
  // 票一多总耗时线性叠加；并发后总耗时≈最慢的那只。每只票内部仍保持 行情→图表→研究 的顺序。
  const stockTasks = pool.map(async s=>{
    try{
      await loadStock(s);
      await loadChart(s, true);                       // 只取"当前所选周期"的图表数据，不预取全部周期
      await loadResearch(s, false);                   // 估值序列(按日缓存) + 板块归属(按日缓存)
      if (s.ddOn){ try{ await loadDD(s); }catch(_){} }  // 大单资金：已开启才刷，且自带 90 秒节流
      return null;
    }catch(e){ return (s.name||s.code) + '（' + e.message + '）'; }
  });
  const results = await Promise.all([mktTask, ...stockTasks]);
  results.slice(1).forEach(x=>{ if (x) errs.push(x); });
  if (typeof render === 'function') render(pool);
  else if (typeof window !== 'undefined' && window.render) window.render(pool);
  savePool();
  // 时效戳：只要有一只票取到了就推进。全军覆没则不动 —— 顶部会转黄，明示"你看到的是旧数据"。
  if (errs.length < pool.length) stampData();
  if (errs.length){ st.className='db-status err'; st.textContent='部分未更新 → ' + errs.join('；'); }
  else { st.className='db-status'; st.textContent = '行情已更新 ' + nowStr() + ' · 来源：腾讯实时行情 + 腾讯前复权K线（日/周/月/分钟）+ 腾讯逐笔明细'; }
  checkPriceAlerts();      // 到价提醒：标题栏永远生效，桌面通知需授权
  checkIntradayAnomalies();// 分时异动 + 3维及以上主力先导强共振 P1 流水
  checkMarketAlerts();     // 大盘异动：5 分钟窗口 + 按振幅标准化
  autoSnapshot();      // 收盘后自动落一条快照，省得忘记点
}

/* 收盘自动快照：交易日 15:05 之后、当天还没记录时自动补一条。
   只在有持仓时记录；记录的是当时行情，收盘后取到的即为收盘价。 */
function autoSnapshot(){
  const d = new Date(), ck = getCNClock(d);
  if (!isAShareTradeDay(d) || ck.mins < 15*60+5) return;
  const today = todayStr();
  if ((SNAP||[]).some(x => x.date === today)) return;
  if (!pool.some(s => Math.round(+s.shares||0) > 0)) return;
  const r = typeof window !== 'undefined' && typeof window.takeSnapshot === 'function' ? window.takeSnapshot() : null;
  if (r){
    if (typeof window !== 'undefined' && typeof window.renderAccount === 'function') window.renderAccount();
    if (typeof window !== 'undefined' && typeof window.renderTailBuySection === 'function') window.renderTailBuySection();
    console.log('[自动快照] 已记录 ' + r.date + '：总资产 ' + r.total);
  }
}

/* 网络自检：十三条核心链路分别探测，同时支持 React 状态回显与原生 DOM 兜底 */
export async function selfTest(){
  const st = typeof document !== 'undefined' ? document.getElementById('dbStatus') : null;
  if (st) {
    st.style.display = 'block';
    st.className = 'db-status';
    st.textContent = '正在自检十三条数据链路…';
  }
  const rows = [];
  const probe = async (label, fn)=>{
    const t0 = Date.now();
    try{ const n = await fn(); rows.push([label, n > 0, Date.now()-t0, n > 0 ? '' : '返回空数据']); }
    catch(e){ rows.push([label, false, Date.now()-t0, e.message]); }
  };
  await probe('行情　qt.gtimg.cn',       async ()=> (await fetchQuotes(['sh605128'])).sh605128 ? 1 : 0);
  await probe('检索　proxy.finance.qq.com', async ()=> (await searchTencent('上海沿浦')).length);
  await probe('日K　腾讯前复权源',        async ()=> (await fetchKline('sh605128')).length);
  await probe('周K　腾讯前复权源',        async ()=> (await fetchKlineBig('sh605128','week',20)).length);
  await probe('月K　腾讯前复权源',        async ()=> (await fetchKlineBig('sh605128','month',20)).length);
  await probe('分钟K 15分',               async ()=> (await fetchKlineMin('sh605128','m15',20)).length);
  await probe('分钟K 5分（量能基准）',     async ()=> (await fetchKlineMin('sh605128','m5',482)).length);
  await probe('分时　ifzq.gtimg.cn',      async ()=> (await fetchMinute('sh605128')).pts.length);
  await probe('逐笔　stock.gtimg.cn',     async ()=> (await fetchDetail('sh605128', 8)).recs.length);
  await probe('指数　qt.gtimg.cn',        async ()=> (await fetchQuotes(['sh000001'])).sh000001 ? 1 : 0);
  await probe('指数日K 前复权源',         async ()=> (await fetchKlineBig('sh000001','day',30)).length);
  await probe('估值　datacenter-web',     async ()=> (await fetchValSeries('605128', 60)).length);
  await probe('板块　datacenter-web',     async ()=> (await fetchBoards('605128.SH')).length);
  const ok = rows.every(r => r[1]);
  const items = rows.map(r => ({
    label: String(r[0] || ''),
    ok: Boolean(r[1]),
    ms: Number(r[2]) || 0,
    err: r[3] ? String(r[3]) : '',
  }));
  const summaryLines = ok
    ? ['十三条链路全通：行情 / 检索 / 日周月K / 分钟K / 分时 / 分时量能基准 / 逐笔大单 / 指数 / 指数日K / 历史估值 / 板块归属 全部可用。']
    : [
        '结论：检索挂了不影响使用 —— 直接输 6 位代码（如 605128）添加即可，这条路在本地换算，不走检索接口。',
        '指数/估值/板块三条是新链路，若失败则第四条闸门、估值分位、板块归属会显示"数据不足"，不影响三闸门与做T价位计算。',
      ];
  const text = [
    ...items.map(r => `${r.ok ? '✅' : '❌'} ${r.label}　${r.ok ? '正常' : '失败'}　${r.ms}ms${r.err ? '　' + r.err : ''}`),
    ...summaryLines,
  ].join('\n');
  if (st) {
    st.style.display = 'block';
    st.className = ok ? 'db-status' : 'db-status err';
    st.textContent = text;
  }
  return { ok, rows, items, summaryLines, text };
}

/* 解析用户输入为标准股票候选（纯函数无全局数组竞争）：6 位代码 0 网络直出，名称/拼音走检索 */
export async function resolveStockInput(q){
  const trimmed = String(q || '').trim();
  if (!trimmed) throw new Error('请输入股票代码或名称');
  const direct = tcodeFromInput(trimmed);
  if (direct) {
    const code = String(codeOf(direct)).padStart(6, '0');
    return { status: 'single', candidate: { name: '', code, tcode: direct } };
  }
  let list;
  try {
    list = await searchTencent(trimmed);
  } catch (e) {
    throw new Error('检索接口不可用（' + e.message + '），请直接输入 6 位股票代码');
  }
  if (!list.length) {
    throw new Error('未找到匹配的 A 股「' + trimmed + '」，可换名称、拼音首字母或直接输 6 位代码');
  }
  if (list.length > 1) {
    const exact = list.find(x => x.name === trimmed || String(x.code).padStart(6, '0') === trimmed);
    if (exact) {
      return { status: 'single', candidate: exact };
    }
    return { status: 'multiple', candidates: list };
  }
  return { status: 'single', candidate: list[0] };
}

/* 添加自选（兼容旧调用路径，彻底消除异步取数期间被 React 每秒时钟重绘 syncRuntimeState 冲掉新股的竞态） */
export async function addByQuery(q, currentPool = null){
  const basePool = Array.isArray(currentPool) ? [...currentPool] : [...pool];
  const resolved = await resolveStockInput(q);
  if (resolved.status === 'multiple') {
    return { status: 'multiple', candidates: resolved.candidates };
  }
  const cand = resolved.candidate;
  const code6 = String(cand.code).padStart(6, '0');
  if (basePool.some(s => String(s.code).padStart(6, '0') === code6)) {
    toastWarn((cand.name || code6) + ' 已经在自选池里了');
    return { status: 'exists', code: code6 };
  }
  const added = await adoptCandidate(cand, basePool);
  return { status: added ? 'added' : 'exists', stock: added, code: code6 };
}

export async function adoptCandidate(c, currentPool = null){
  const code6 = String(c.code).padStart(6, '0');
  const basePool = Array.isArray(currentPool) ? [...currentPool] : [...pool];
  if (basePool.some(s => String(s.code).padStart(6, '0') === code6)){
    return null;
  }
  const newStock = {
    name: c.name || code6,
    code: code6,
    tcode: c.tcode || tcodeFromCode(code6),
    prevClose: 0, open: 0, high: 0, low: 0, price: 0, avg: 0, vr: 1,
    ma5: null, ma10: null, ma20: null, shares: 0, cost: 0, cap: 0,
    tier: 'short', p: 'day'
  };
  try {
    await loadStock(newStock);
  } catch (_) {}
  const latestPool = Array.isArray(pool) ? [...pool] : basePool;
  if (!latestPool.some(s => String(s.code).padStart(6, '0') === code6)) {
    latestPool.push(newStock);
  }
  pool.splice(0, pool.length, ...latestPool);
  if (typeof window !== 'undefined' && window.render) window.render(pool);
  savePool();
  return newStock;
}

/* 交易时段自动刷新 */
let _timer = null;
export function setupTimer(){
  if (_timer){ clearInterval(_timer); _timer = null; }
  const autoEl = document.getElementById('dbAuto');
  if (!autoEl || !autoEl.checked) return;
  _timer = setInterval(()=>{
    const d = new Date(), ck = getCNClock(d);
    if (!isAShareTradeDay(d) || ck.mins < 9*60+15 || ck.mins > 15*60+5) return;
    const ae = document.activeElement;                        // 正在输入时不打断
    // 守卫补上 #dbInput：正在检索框里打字时同样不能被整页重绘打断
    if (ae && ae.closest && (ae.closest('#pool') || ae.closest('#logTable') || ae.closest('#dbInput') || ae.closest('#quickTModal'))) return;
    refreshAll(true);
  }, 60000);
}

/* ===================== 核心计算 ===================== */
const _calcGridHysteresis = {};
const GRID_HYSTERESIS_BAND = 0.35; // 触及格位并小幅毛刺穿越 0.35 格内锁定原买卖格，杜绝「到价即逃逸」

export function resetCalcGridHysteresis(code = null) {
  if (!code) {
    Object.keys(_calcGridHysteresis).forEach((k) => delete _calcGridHysteresis[k]);
    return;
  }
  const code6 = String(code).replace(/\D/g, '').padStart(6, '0');
  Object.keys(_calcGridHysteresis).forEach((k) => {
    if (k.includes(`|${code6}|`)) delete _calcGridHysteresis[k];
  });
}

function _resolveHysteresisGrid(codeStr, pc, effGrid, gNow, openG) {
  const day = todayStr();
  const code6 = String(codeStr || '').replace(/\D/g, '').padStart(6, '0');
  const key = `${day}|${code6}|${f2(pc)}|${effGrid.toFixed(2)}`;
  // 清理非当日旧键
  Object.keys(_calcGridHysteresis).forEach((k) => {
    if (!k.startsWith(`${day}|`)) delete _calcGridHysteresis[k];
  });

  let state = _calcGridHysteresis[key];
  if (!state) {
    const seed = Number.isFinite(openG) ? openG : gNow;
    const nearInt = Math.round(seed);
    if (Math.abs(seed - nearInt) <= 0.25) {
      state = { kDn1: nearInt - 1, kUp1: nearInt + 1 };
    } else {
      state = { kDn1: Math.floor(seed), kUp1: Math.ceil(seed) };
    }
    // 若盘中首次打开页面时现价已远离开盘格区，先对齐到当前价所属通道
    if (gNow < state.kDn1 - GRID_HYSTERESIS_BAND) {
      const dn = Math.floor(gNow - 0.15);
      state = { kDn1: dn, kUp1: dn + 1 };
    } else if (gNow > state.kUp1 + GRID_HYSTERESIS_BAND) {
      const up = Math.ceil(gNow + 0.15);
      state = { kDn1: up - 1, kUp1: up };
    }
    _calcGridHysteresis[key] = state;
    return state;
  }

  // 在 [kDn1 - 0.35, kUp1 + 0.35] 滞回区内保持原买点/卖点不动，确保触价并拐头时不会跳格逃逸
  if (gNow < state.kDn1 - GRID_HYSTERESIS_BAND) {
    const dn = Math.floor(gNow - 0.15);
    state = { kDn1: dn, kUp1: dn + 1 };
    _calcGridHysteresis[key] = state;
  } else if (gNow > state.kUp1 + GRID_HYSTERESIS_BAND) {
    const up = Math.ceil(gNow + 0.15);
    state = { kDn1: up - 1, kUp1: up };
    _calcGridHysteresis[key] = state;
  }
  return state;
}

export function calc(s, calcOpts = {}){
  const pc   = +s.prevClose;
  const amp  = pc ? (+s.high - +s.low) / pc * 100 : 0;   // 日内振幅%
  const codeStr = String(s.code || '');
  const is20cm = codeStr.startsWith('30') || codeStr.startsWith('68');
  const precomp = calcOpts && calcOpts.precomputed ? calcOpts.precomputed : null;
  // 动态格距与止损：优先采用近14日ATR适配步长；复用 precomputed 避免重复扫描
  const sessionDatePre = normalizeSessionDate(precomp?.sessionDate || s._k?.rt?.min?.date || s._rtMin?.date || '') || todayStr();
  const atrGridInfo = precomp?.atrGrid !== undefined ? precomp.atrGrid : computeExperimentalATRGrid(s, sessionDatePre);
  const effGrid = atrGridInfo ? atrGridInfo.adaptiveGrid : (is20cm ? +(GRID * 1.45).toFixed(2) : GRID);
  const effStop = Math.max(STOP, Math.min(0.035, (effGrid * 1.15) / 100));

  const grid = amp / effGrid;                             // 折合格数
  const chg  = pc ? (+s.price - pc) / pc * 100 : 0;       // 现价涨跌幅%
  const vsAvg= (+s.avg) ? (+s.price - +s.avg) / +s.avg * 100 : null;
  const vr   = +s.vr || 0;

  // 5 分钟同时段精准量能（优先于粗粒度全天累计量比 vr，解决早盘量比失真问题）
  const vm = (s._vm && s._vm.ok && s._vm.nBars >= 3) ? s._vm : null;

  // 日线趋势
  const ma5=+s.ma5||0, ma10=+s.ma10||0, ma20=+s.ma20||0;
  const hasMA = ma5>0 && ma10>0 && ma20>0;
  const bear  = hasMA && ma5<ma10 && ma10<ma20 && +s.price<ma5;   // 空头排列且价在均线下
  const bull  = hasMA && ma5>ma10 && ma10>ma20 && +s.price>ma5;   // 多头排列
  const trend = !hasMA ? '未知' : (bull ? '多头' : (bear ? '空头' : '震荡'));

  // 涨跌停边界钳位，防止算出的挂单/止盈价越过当日涨跌停板
  const ceilPx = +s.ceiling > 0 ? +s.ceiling : 0;
  const floorPx = +s.floor > 0 ? +s.floor : 0;
  const clampPx = (v) => {
    let x = v;
    if (ceilPx > 0 && x > ceilPx) x = ceilPx;
    if (floorPx > 0 && x < floorPx) x = floorPx;
    return x;
  };

  // 七格价格阶梯（以昨收与动态格距为基准）
  const L = k => clampPx(pc * (1 + k * effGrid / 100));

  // ---- 闸门1：格位 ----
  let gate1, g1cls;
  if (grid < 3)       { gate1 = `振幅 ${amp.toFixed(2)}%（${grid.toFixed(1)}格，步长${effGrid.toFixed(2)}%）不足3格 → 波段空间不够，扣手续费后无利润`; g1cls='wait'; }
  else if (grid < 6)  { gate1 = `振幅 ${amp.toFixed(2)}%（${grid.toFixed(1)}格，步长${effGrid.toFixed(2)}%）落在黄金做T区间 3–6格`; g1cls='ok'; }
  else                { gate1 = `振幅 ${amp.toFixed(2)}%（${grid.toFixed(1)}格，步长${effGrid.toFixed(2)}%）超过6格 → 情绪透支，只减不新开`; g1cls='warn'; }

  // ---- 闸门2：趋势 ----
  let gate2 = `日线${trend}（MA5 ${f2(ma5)} / MA10 ${f2(ma10)} / MA20 ${f2(ma20)}）`;

  // ---- 闸门3：量能（融合 5 分钟同时段基准） ----
  const heavy = vr >= 1.5, light = vr < 1.0;
  let gate3 = `量比 ${f2(vr)} → ` + (heavy ? '放量' : (light ? '缩量' : '中性'));
  if (vm) {
    gate3 += ` · 5分${vm.label}(${vm.r3 != null ? vm.r3.toFixed(2) : '—'}×)`;
  }

  // ---- 确定价位：融合大盘双通道与龙头身位动态偏移 + 真实税费有效止盈垫 ----
  const me = (MKT && MKT.gate) ? MKT.gate : null;
  const mktLevelPre = me ? me.level : 'NA';
  const isUpChannel = mktLevelPre === 'OK';
  const isDownChannel = mktLevelPre === 'BAD' || mktLevelPre === 'WARN';
  const isFrontLeader = bull && (
    s.leaderRole === 'DRAGON' ||
    s.leaderRole === 'FRONT_CORE' ||
    String(s.strategyTag || '').includes('龙') ||
    String(s.memo || '').includes('龙') ||
    (chg >= 2.0 && +s.avg > 0 && +s.price >= +s.avg * 0.996)
  );

  // 先获取标准化分时序列，用于纯因果网格通道递推与统一 SELL_ARMED 状态机
  // S5 跨日防污染：仅接受当日分时（或调用方显式传入的回放序列），杜绝昨平盘分时混入 09:30~09:33
  let rawRtPts = Array.isArray(precomp?.engineRes?.normalizedPts) && precomp.engineRes.normalizedPts.length >= 4
    ? precomp.engineRes.normalizedPts
    : (Array.isArray(s._rtPts) && s._rtPts.length >= 4 ? s._rtPts : null);
  if (!rawRtPts) {
    const fallbackMin = (s._k?.rt?.min && Array.isArray(s._k.rt.min.pts) && s._k.rt.min.pts.length >= 4)
      ? s._k.rt.min
      : (s._rtMin && Array.isArray(s._rtMin.pts) && s._rtMin.pts.length >= 4 ? s._rtMin : null);
    if (fallbackMin) {
      const fbDate = normalizeSessionDate(fallbackMin.date);
      const minPrev = +fallbackMin.prev || 0;
      const dateOk = !fbDate || fbDate === todayStr() || Boolean(precomp?.sessionDate);
      const prevOk = !(minPrev > 0 && pc > 0) || Math.abs(minPrev - pc) / pc <= 0.005;
      if (dateOk && prevOk) rawRtPts = fallbackMin.pts;
    }
  }
  const rtPts = precomp?.engineRes?.normalizedPts
    ? (precomp.engineRes.normalizedPts.length >= 4 ? precomp.engineRes.normalizedPts : null)
    : (rawRtPts ? normalizeMinutePts(rawRtPts).pts : null);

  const gNow = chg / effGrid;
  const openG = (pc > 0 && +s.open > 0) ? ((((+s.open - pc) / pc) * 100) / effGrid) : gNow;
  const { kDn1, kUp1 } = (rtPts && rtPts.length >= 4 && pc > 0)
    ? resolveCausalHysteresisChannel(rtPts, pc, effGrid, +s.open || pc)
    : _resolveHysteresisGrid(codeStr, pc, effGrid, gNow, openG);
  const kUp2 = kUp1 + 1;                                // 现价上方两格 = 压力位（带滞回防逃逸）
  const kDn2 = kDn1 - 1;                                // 现价下方两格 = 支撑位（带滞回防逃逸）
  let inA  = L(kDn1), inB = L(kDn2);                    // 正T买入区
  let outA = L(kUp1), outB = L(kUp2);                   // 倒T卖出区
  let channelShiftTag = '';

  if (isUpChannel && (isFrontLeader || bull) && +s.avg > 0 && +s.price > 0) {
    // 上升通道前排核心票往往回踩分时均价线即企稳拉起，适度上移第一买点贴近均价线（不再随现价下逃）
    const vwapAnchor = clampPx(+s.avg * 0.9965);
    if (vwapAnchor > inA && vwapAnchor < outA * 0.995 && (!floorPx || vwapAnchor >= floorPx)) {
      inB = clampPx(Math.min(vwapAnchor * (1 - effGrid / 120), inA));
      inA = vwapAnchor;
      channelShiftTag = '📈 上升前排·买点贴均线';
    }
  } else if (isDownChannel && pc > 0) {
    // 弱势/下跌通道：买点下移只接极端分歧，卖点前移见好就收（锚定网格而非跟随现价逃逸）
    inA = clampPx(inA * (1 - (effGrid * 0.35) / 100));
    inB = clampPx(inB * (1 - (effGrid * 0.35) / 100));
    outA = clampPx(Math.max(inA * (1 + (effGrid * 0.75) / 100), outA * (1 - (effGrid * 0.25) / 100)));
    channelShiftTag = '🛡️ 弱势通道·严进快出';
  }

  const bkA  = inA, bkB = inB;                          // 倒T接回位
  const shPre = Math.round(+s.shares || 0);
  const tPreLots = Math.floor((shPre - Math.round(shPre * 0.7)) / 100) * 100;
  const calcLot = Math.max(100, tPreLots >= 300 ? Math.floor(tPreLots / 300) * 100 : (tPreLots >= 100 ? 100 : 500));
  const refBuyPx = (+s.cost > 0 && +s.price > 0 && Math.abs(+s.cost - +s.price) / +s.price <= 0.08)
    ? +s.cost
    : (inA > 0 ? inA : (+s.price || pc || 10));
  const buyCommEst = Math.max(5, refBuyPx * calcLot * 0.00025);
  const netTargetAmt = refBuyPx * calcLot * 0.008;      // 扣双向佣金+印花税后净赚 ≥0.8% 有效止盈垫
  const tValidOutPx = refBuyPx > 0
    ? clampPx(Math.ceil(((refBuyPx * calcLot + buyCommEst + netTargetAmt + 5) / (calcLot * (1 - 0.0005))) * 100) / 100)
    : 0;

  const tp1Pct = Math.max(0.025, (effGrid * 2.0) / 100);
  const tp2Pct = Math.max(0.045, (effGrid * 3.5) / 100);
  const tp1  = clampPx(Math.max(inA * (1 + tp1Pct), tValidOutPx)); // 正T第一止盈（保底覆盖税费+0.8%净利）
  const tp2  = clampPx(Math.max(tp1 * 1.012, inA * (1 + tp2Pct))); // 正T第二止盈（恒高于 tp1）
  const customStopPx = protectedStop(s, +s.stopPrice > 0 ? +s.stopPrice : 0);
  const slA  = customStopPx > 0 ? customStopPx : clampPx(inA * (1 - effStop));
  const slB  = clampPx(inB * (1 - effStop));
  const fly  = clampPx(outA * (1 + FLY));               // 卖飞线
  const gain1 = inA > 0 ? (tp1 - inA) / inA * 100 : 0;
  const gain2 = inA > 0 ? (tp2 - inA) / inA * 100 : 0;

  // ---- 分时均线反压、OBV 派发与统一纯因果 SELL_ARMED 状态机（M6/S3：与分时图单源共口径） ----
  const below = vsAvg !== null && vsAvg < 0;
  let intradayBelowRatio = 0;
  let intradayVwapResistance = false;
  let intradayObvBear = false;
  const openPxCalc = rtPts && rtPts[0]?.price > 0 ? +rtPts[0].price : (+s.open || pc);
  let obvInfoCalc = precomp?.obvInfo || null;
  if (!obvInfoCalc && rtPts && rtPts.length >= 4) {
    try {
      obvInfoCalc = buildIntradayObvSeries(rtPts, pc, openPxCalc, is20cm);
    } catch (_) {}
  }
  const dailyReadiness = precomp?.engineRes
    ? { ready: Boolean(precomp.engineRes.anchorReady), reason: precomp.engineRes.anchorReason || '' }
    : evaluateDailyAnchorReadiness(s, sessionDatePre);
  const dnaCalc = precomp?.dna !== undefined ? precomp.dna : computeExperimentalStockDNA(s, sessionDatePre);
  const cnNowCalc = getCNClock();
  const isTradeDayCalc = isAShareTradeDay();
  const isLiveCalc = precomp?.engineRes
    ? Boolean(precomp.engineRes.isLiveSession)
    : isRtSessionLive(sessionDatePre, rtPts, cnNowCalc, isTradeDayCalc, calcOpts.isLive);
  const causalRun = precomp?.engineRes
    ? precomp.engineRes
    : ((rtPts && rtPts.length >= 4)
        ? runCausalIntradayEngine(s, rtPts, pc, {
            useLedger: false,
            isLive: isLiveCalc,
            cnNow: cnNowCalc,
            isTradeDay: isTradeDayCalc,
            atrGrid: atrGridInfo,
            dna: dnaCalc,
            obvInfo: obvInfoCalc,
            sessionDate: sessionDatePre,
          })
        : null);
  const causalState = causalRun
    ? { ...causalRun.causalState, anchorReady: dailyReadiness.ready, anchorReason: dailyReadiness.reason }
    : null;
  const anchorFailClosed = Boolean(rtPts && rtPts.length >= 4 && !dailyReadiness.ready);

  // 未收盘实盘最后 1 分钟不参与确认买卖门禁判定（与分时图灰虚线「待确认」严格对齐）
  const closedRtPts = (rtPts && isLiveCalc && rtPts.length >= 5) ? rtPts.slice(0, -1) : rtPts;

  if (closedRtPts && closedRtPts.length >= 8) {
    const wLen = Math.min(closedRtPts.length, 20);
    const wPts = closedRtPts.slice(-wLen);
    const bCnt = wPts.filter((p) => p.avg > 0 && p.price < p.avg).length;
    intradayBelowRatio = causalRun && dailyReadiness.ready && causalState?.intradayBelowRatio > 0
      ? causalState.intradayBelowRatio
      : bCnt / wLen;
    const lastRt = closedRtPts[closedRtPts.length - 1];
    const lastRtBias = lastRt.avg > 0 ? ((lastRt.price - lastRt.avg) / lastRt.avg) * 100 : (vsAvg ?? 0);
    const minRecentBias = wPts.length
      ? Math.min(...wPts.map((p) => (p.avg > 0 ? ((p.price - p.avg) / p.avg) * 100 : 0)))
      : 0;
    if (causalRun && dailyReadiness.ready) {
      intradayObvBear = Boolean(causalState?.obvDistributing);
    } else if (obvInfoCalc) {
      const obvArr = obvInfoCalc.obv || [];
      const emaArr10 = obvInfoCalc.ema10 || [];
      const obvLen = isLiveCalc && obvArr.length > 1 ? obvArr.length - 1 : obvArr.length;
      if (obvLen >= 8) {
        const cObv = obvArr[obvLen - 1];
        const cEma = emaArr10[obvLen - 1];
        const oRef = obvArr[Math.max(0, obvLen - 11)];
        intradayObvBear = cObv < 0 && cObv < cEma && (obvLen < 15 || cObv < oRef);
      }
    }
    if (closedRtPts.length >= 15) {
      intradayVwapResistance =
        (causalRun && dailyReadiness.ready && Boolean(causalState?.vwapResistance)) ||
        (intradayBelowRatio >= 0.80 && lastRtBias < -0.5) ||
        (wLen >= 15 && intradayBelowRatio >= 0.85 && lastRtBias < 0 && minRecentBias <= -0.8);
    } else {
      const earlySlice = closedRtPts.slice(1);
      const earlyBelowRatio = earlySlice.length
        ? earlySlice.filter((p) => p.avg > 0 && p.price < p.avg).length / earlySlice.length
        : 0;
      const earlyAvgRef = closedRtPts[Math.max(1, closedRtPts.length - 6)]?.avg || 0;
      intradayVwapResistance = Boolean(
        earlySlice.length >= 7 &&
        earlyBelowRatio >= 0.88 &&
        lastRt.avg > 0 &&
        earlyAvgRef > 0 &&
        lastRt.avg < earlyAvgRef * 0.9985 &&
        lastRtBias < -0.65 &&
        intradayObvBear
      );
    }
  }
  const openGapPct = pc > 0 && +s.open > 0 ? ((+s.open - pc) / pc) * 100 : 0;
  const highOpenDump = openGapPct >= 2.0 && below && chg > 0.5 && (+s.price < +s.open * 0.992);
  const deepDropGuard = chg <= (is20cm ? -9.0 : -5.0) && below;
  const intradayDistLock = Boolean(
    intradayVwapResistance ||
    deepDropGuard ||
    highOpenDump ||
    (below && intradayObvBear && vsAvg !== null && vsAvg <= -1.0 && intradayBelowRatio >= 0.72)
  );

  // ---- 综合结论（最高风控优先：均线破位反压/OBV派发优先于振幅格数，随后融合 5 分钟精准量能状态 vm.state） ----
  let mode, vcls, title, detail;
  if (intradayDistLock){
    mode='REV'; vcls='v-warn';
    title = intradayVwapResistance
      ? '🚨 分时均线破位反压（主力派发）—— 严禁正T抄底，逢反抽倒T减仓'
      : deepDropGuard
      ? `🚨 日内深跌 ${chg.toFixed(1)}% 且受均线压制 —— 严禁接飞刀，逢反抽降仓`
      : '🚨 分时OBV持续派发且受均线压制 —— 禁正T低吸，逢反抽倒T';
    detail = `现价持续运行在分时均线 <b>¥${f2(+s.avg || pc)}</b> 下方（偏离 ${vsAvg != null ? vsAvg.toFixed(2) : '—'}%${intradayObvBear ? '，分时OBV同步走低派发' : ''}），属弱势派发格局而非缩量良性回踩，<b>已锁定正T买入建议，严禁盲目接飞刀</b>！仅允许反抽至分时均线 <b>¥${f2(+s.avg || outA)}</b> 或压力带 <b>${f2(outA)} ~ ${f2(outB)}</b> 受阻时先倒T减仓避险。`;
  } else if (grid < 3){
    mode='WAIT'; vcls='v-wait';
    title = '⛔ 今日不做T —— 观望';
    detail = `日内振幅只有 ${amp.toFixed(2)}%，不够 ${(3 * effGrid).toFixed(1)}%（3格）的门槛。这个波动里做T赚的差价还不够手续费，强行操作只会踏错节奏。`;
  } else if (bear){
    mode='REV'; vcls='v-warn';
    title = '⚠️ 日线空头，只允许「倒T」（反弹减仓），禁止低吸接飞刀';
    detail = `价格 ${f2(+s.price)} 位于 MA5(${f2(ma5)}) / MA10(${f2(ma10)}) / MA20(${f2(ma20)}) 之下且均线空头发散，正踩在铁律第一条「趋势优先，逆势不伸手」上。今天唯一可做：反弹到 <b>${f2(outA)} ~ ${f2(outB)}</b> 无量滞涨时先减T仓，回落到 <b>${f2(bkA)} / ${f2(bkB)}</b> 缩量企稳再接回；<b>不主动在下跌途中低吸</b>。`;
  } else if (vm && vm.state === 'breakdown'){
    mode='WAIT'; vcls='v-warn';
    title = '⛔ 5分钟放量破位，严禁接飞刀 —— 等缩量企稳';
    detail = `分时 5 分钟量能放大至同时段常态的 <b>${vm.curR ? vm.curR.toFixed(2) : '2.0'} 倍</b>且贴着日内低点下破，属真抛压出逃，严禁盲目低吸！等 5 分钟量能萎缩、分时不再创新低再看 <b>${f2(inA)}</b>。`;
  } else if (vm && vm.state === 'diverge'){
    mode='REV'; vcls='v-go';
    title = '✅ 倒T信号 —— 5分钟高位量价顶背离，先卖后买';
    detail = `价格贴近当日高点但近 3 根 5 分钟量能萎缩至常态 <b>${vm.r3 ? vm.r3.toFixed(2) : '0.8'} 倍</b>，拉高无人跟风。建议在 <b>${f2(outA)}</b> 附近先倒T减仓，回落均价线 <b>${f2(+s.avg || bkA)}</b> 再看接回。`;
  } else if (vm && vm.state === 'pullback'){
    mode='BUY'; vcls='v-buy';
    title = '✅ 正T信号 —— 5分钟缩量回踩均价线，分批低吸';
    detail = `虽全天量比 ${f2(vr)}，但近 3 根 5 分钟量能已萎缩至同时段常态的 <b>${vm.r3 ? vm.r3.toFixed(2) : '0.6'} 倍</b>且回踩分时均线附近，抛压衰减明显。第一份挂 <b>${f2(inA)}</b>、第二份挂 <b>${f2(inB)}</b>，目标 <b>${f2(tp1)}</b>（+${gain1.toFixed(1)}%），跌破 ${f2(slA)} 止损。`;
  } else if (below && heavy){
    mode='WAIT'; vcls='v-warn';
    title = '⛔ 放量下行，暂不接 —— 等缩量企稳';
    detail = `现价在分时均线 ${f2(+s.avg)} 下方 ${Math.abs(vsAvg).toFixed(2)}%，同时量比 ${f2(vr)} 属于放量。按口诀「放量急跌是陷阱」，这波下跌是真抛压在出逃，不是情绪。等量能萎缩、分时白线走平，再在 <b>${f2(inA)}</b> 挂第一份。`;
  } else if (below && !heavy){
    mode='BUY'; vcls='v-buy';
    title = '✅ 正T信号 —— 缩量回踩，分三份低吸';
    detail = `现价在分时均线 ${f2(+s.avg)} 下方且量比 ${f2(vr)} 未放大，符合「缩量急跌是机会」。第一份挂 <b>${f2(inA)}</b>、第二份挂 <b>${f2(inB)}</b>、第三份留给尾盘企稳；到位后目标 <b>${f2(tp1)}</b>（${gain1.toFixed(1)}%）T出，跌破 ${f2(slA)} 无条件砍。`;
  } else if (!below && light){
    mode='REV'; vcls='v-go';
    title = '✅ 倒T信号 —— 无量拉升，先卖后买';
    detail = `现价站在分时均线 ${f2(+s.avg)} 上方，量比仅 ${f2(vr)}，「无量拉升全是耍流氓」。在 <b>${f2(outA)}</b> 减第一份、<b>${f2(outB)}</b> 减第二份，回落 <b>${f2(bkA)}</b> 分批接回；若放量突破 ${f2(fly)} 即认卖飞，不追。`;
  } else if (chg >= 6 * effGrid){
    mode='CUT'; vcls='v-go';
    title = '🔻 已进入6格以上亢奋区 —— 只减不接';
    detail = `涨幅已达 ${chg.toFixed(2)}%，多头力量透支，随时可能冲高回落。这个位置只做减仓，<b>不新开正T</b>，避免接在日内最高点。`;
  } else {
    mode='WAIT'; vcls='v-wait';
    title = '⛔ 信号模糊 —— 观望';
    detail = `波动够（${grid.toFixed(1)}格），但量价关系不清晰（量比 ${f2(vr)}，价在均价${below?'下':'上'}方）。按铁律「宁缺毋滥，无信号不交易」，空着。若一定要动，只在 <b>${f2(inA)}</b> 轻仓试第一份。`;
  }

  // ---- 闸门4：市场环境（外生约束，可一票否决正T） ----
  let gate4 = '数据未加载（点上方「刷新全部」或等待自动取数）';
  let g4cls = 'wait', mktLevel = mktLevelPre;
  if (me){
    if (me.level === 'OK')        { gate4 = '市场环境中性偏多，不构成额外约束'; g4cls='ok'; }
    else if (me.level === 'WARN') { gate4 = '指数在 MA20 下方 → 做T仓位减半、止损从紧'; g4cls='warn'; }
    else if (me.level === 'BAD')  { gate4 = '指数破 MA20/MA60 → 禁止新开正T（一票否决）'; g4cls='bad'; }
    else                          { gate4 = '指数日K数据不足，本闸门不参与决策'; g4cls='wait'; }
  }
  if (me && me.level === 'BAD' && mode === 'BUY'){
    mode = 'WAIT'; vcls = 'v-warn';
    title = '⛔ 正T信号被「市场环境」一票否决 —— 指数破位日不低吸';
    detail = `个股层面本已满足正T条件，但指数已同时跌破 MA20 与 MA60，属系统性走弱而非情绪回踩。今天只保留倒T：反弹到 <b>${f2(outA)} ~ ${f2(outB)}</b> 无量滞涨时减T仓，回落到 <b>${f2(bkA)}</b> 缩量再接回；<b>空仓等指数收回 MA20 更稳</b>。`;
  }

  // ---- 闸门5：技术破位硬熔断（最高风控优先级） vs 止跌十字星 & 主升趋势背景 ----
  // 必须直接调用 computeTA(s) 走 taKey 缓存校验，严禁 s._ta || computeTA(s) 绕过失效检查
  const ta = computeTA(s);
  let brokenLock = false, breakDesc = '';
  let reversalActive = false, reversalTag = '';
  let ignitionActive = false, ignitionTag = '';

  if (ta) {
    const isSevereBreak = (ta.box20 && ta.box20.down) ||
      (ta.v20 != null && +s.price < ta.v20 && ta.ma20Rising === false && ta.arrange === '空头排列') ||
      (ta.breaks && ta.breaks.some(b => b.lv === '严重' && b.t.includes('跌破20日箱底')));

    if (isSevereBreak) {
      brokenLock = true;
      breakDesc = (ta.breaks && ta.breaks.find(b => b.lv === '严重')?.t) || '跌破20日箱底或MA20生命线';
      if (mode === 'BUY') {
        mode = 'REV';
        vcls = 'v-warn';
        title = '⛔ 技术形态破位走坏 —— 触发防套锁，严禁正T低吸！';
        detail = `现价已【${breakDesc}】，下方支撑彻底失效并转化为上方沉重阻力。在此单边阴跌途中严禁盲目接飞刀做正T！已锁定买入建议，仅允许反弹抽到 <b>${f2(outA)} ~ ${f2(outB)}</b> 时倒T减仓避险。`;
      }
    } else if (ta.ignition && mktLevel !== 'BAD' && !intradayDistLock && grid >= 3) {
      // ta.ignition 严格降级为趋势背景标签：绝不覆盖破位、顶背离、冲高回落、高位只减或派发锁，不再强制覆写 mode='BUY'
      ignitionActive = true;
      ignitionTag = ta.ignition.tag;
    } else if (ta.reversal && mktLevel !== 'BAD' && !intradayDistLock) {
      reversalActive = true;
      reversalTag = ta.reversal.tag;
      if (mode === 'BUY' || mode === 'WAIT') {
        title = `👀 ${reversalTag} —— 空头抛压竭尽，准备试T`;
        detail = `${ta.reversal.desc}。允许在止跌支撑 ¥${f2(ta.reversal.support)} 附近以极轻仓（10%）试探性做正T，跌破该低点严格执行止损。`;
      }
    }
  }

  // ---- 闸门6：「SELL_ARMED 跨分钟卖区保护 + 价格到位预备 + 分时拐头右侧确认」统一双门禁 ----
  const pxCur = +s.price || 0;
  const nearBuy = pxCur > 0 && inA > 0 && pxCur <= inA * 1.006 && pxCur >= (slA > 0 ? slA * 0.992 : 0);
  const approachingBuy = !nearBuy && pxCur > 0 && inA > 0 && ((pxCur - inA) / inA) <= 0.012 && pxCur >= inA;

  const fallingFast = Boolean(
    (s._anomaly && s._anomaly.type === 'waterfall_down') ||
    (vm && vm.state === 'breakdown') ||
    (closedRtPts && closedRtPts.length >= 4 &&
      closedRtPts[closedRtPts.length - 1].price < closedRtPts[closedRtPts.length - 2].price &&
      closedRtPts[closedRtPts.length - 2].price <= closedRtPts[closedRtPts.length - 3].price &&
      closedRtPts[closedRtPts.length - 1].price < closedRtPts[closedRtPts.length - 4].price * 0.9965)
  );

  // 先评估卖出与 SELL_ARMED 保护（高优先级，严格基于已收盘分钟防盘中未收盘误确认）
  const nearSell = pxCur > 0 && outA > 0 && pxCur >= outA * 0.995;
  const nearVwapSell = intradayDistLock && +s.avg > 0 && pxCur > 0 && pxCur >= +s.avg * 0.986 && pxCur <= +s.avg * 1.008;
  const approachingSell = !nearSell && pxCur > 0 && outA > 0 && ((outA - pxCur) / outA) <= 0.010 && pxCur <= outA;
  const limitBrokenOrRoll = Boolean(
    (s._anomaly && s._anomaly.type === 'limit_broken') ||
    (vm && vm.state === 'diverge') ||
    (closedRtPts && closedRtPts.length >= 4 && (() => {
      const tail = closedRtPts.slice(-6);
      const maxP = Math.max(...tail.map((x) => x.price));
      const lastP = closedRtPts[closedRtPts.length - 1];
      const prev1P = closedRtPts[closedRtPts.length - 2];
      return (lastP.price <= maxP * 0.9972 && lastP.price <= prev1P.price) ||
        (lastP.avg > 0 && lastP.price < lastP.avg * 0.999);
    })())
  );

  // M2 修复：涨停/强势推升高于保护线且未转弱时绝不误锁 CONFIRMED_SELL
  const nearCeilNow = Boolean(ceilPx > 0 && pxCur >= ceilPx * 0.992);
  const armedPeakPx = causalState?.wavePeakPx || causalState?.dayPeakPx || 0;
  const armedProtectPx = causalState?.protectTriggerPx || 0;
  const armedDrawdownSell = Boolean(
    !anchorFailClosed &&
    !nearCeilNow &&
    causalState?.sellArmed &&
    ((causalState.sellPullbackActive && (armedProtectPx <= 0 || pxCur <= armedProtectPx || limitBrokenOrRoll)) ||
      (armedProtectPx > 0 && pxCur > 0 && pxCur <= armedProtectPx && limitBrokenOrRoll))
  );

  const strongSurgeHold = Boolean(
    !anchorFailClosed &&
    (nearSell || causalState?.sellArmed) &&
    !limitBrokenOrRoll &&
    !armedDrawdownSell &&
    !intradayDistLock &&
    !causalState?.sellPullbackActive &&
    (nearCeilNow ||
      ((causalState ? causalState.strongHoldEligible : true) &&
        closedRtPts && closedRtPts.length >= 4 &&
        closedRtPts[closedRtPts.length - 1].price >= closedRtPts[closedRtPts.length - 2].price &&
        closedRtPts[closedRtPts.length - 1].price >= (closedRtPts[closedRtPts.length - 1].avg || 0) * 1.003 &&
        vr >= 1.2))
  );

  let sellGate = { stage: 'IDLE', confirmed: false, label: '', desc: '', peakPx: armedPeakPx, protectPx: armedProtectPx };
  if (
    armedDrawdownSell ||
    (nearSell && limitBrokenOrRoll) ||
    (nearVwapSell && limitBrokenOrRoll) ||
    (s._anomaly && s._anomaly.type === 'limit_broken')
  ) {
    const isWavePullback = armedDrawdownSell && !nearVwapSell;
    sellGate = {
      stage: 'CONFIRMED_SELL',
      confirmed: true,
      peakPx: armedPeakPx,
      protectPx: armedProtectPx,
      label: nearVwapSell && !nearSell
        ? '▼ 反抽均线受阻·确认卖点'
        : isWavePullback
        ? '▼ 冲高回落·确认卖点'
        : '▼ 右侧确认卖点',
      desc: nearVwapSell && !nearSell
        ? `反抽逼近分时均线 ¥${f2(+s.avg)} 受阻回落，果断倒T减仓避险`
        : isWavePullback && armedPeakPx > 0
        ? `本轮冲高峰值 ¥${f2(armedPeakPx)} 后已回撤 -${(causalState?.drawdownFromPeakPct || 0).toFixed(2)}%（破保护线 ¥${f2(armedProtectPx || pxCur)}），优先分批高抛锁盈`
        : '已触及压力卖区且分时冲高滞涨回落，果断分批高抛锁盈',
    };
  } else if (strongSurgeHold) {
    sellGate = {
      stage: 'STRONG_HOLD_RUN',
      confirmed: false,
      peakPx: armedPeakPx || pxCur,
      protectPx: armedProtectPx || +(pxCur * (1 - Math.max(0.0065, (effGrid * 0.38) / 100))).toFixed(2),
      label: '◆ 强势持有观察·守回撤',
      desc: `已入卖区但走势强攻，本轮峰值 ¥${f2(armedPeakPx || pxCur)}，若回撤跌破 ¥${f2(armedProtectPx || pxCur * 0.992)} 或失守均线立即锁盈（暂不新增买入）`,
    };
  } else if (nearSell) {
    sellGate = {
      stage: 'AT_SELL_WATCH',
      confirmed: false,
      peakPx: armedPeakPx || pxCur,
      protectPx: armedProtectPx,
      label: '⚠️ 已入卖区·盯滞涨',
      desc: '现价已进入卖区，若冲高无量或跌破分时均线立即分批高抛',
    };
  } else if (approachingSell) {
    sellGate = {
      stage: 'APPROACHING_SELL',
      confirmed: false,
      peakPx: armedPeakPx,
      protectPx: armedProtectPx,
      label: '⚠️ 临近卖区·预备',
      desc: `距第一卖点 ¥${f2(outA)} 仅差 ${(((outA - pxCur) / outA) * 100).toFixed(2)}%，预备锁盈`,
    };
  }

  // ---- 日线 + 分时顶底背离合并信号（二波不及前高 1.5% 内缩量回落亦纳入分时顶背离） ----
  let intradayTopDiv = false, intradayBotDiv = false;
  if (rtPts && rtPts.length >= 16) {
    const splitIdx = rtPts.length - 5;
    const earlySlice = rtPts.slice(3, splitIdx);
    const lateSlice = rtPts.slice(splitIdx);
    const earlyMaxP = Math.max(...earlySlice.map((p) => p.price || 0));
    const lateMaxP = Math.max(...lateSlice.map((p) => p.price || 0));
    const earlyPeakVol = Math.max(...earlySlice.filter((p) => p.price >= earlyMaxP * 0.996).map((p) => p.vol || 0), 1);
    const latePeakVol = Math.max(...lateSlice.map((p) => p.vol || 0), 0);
    if (pc > 0 && ((lateMaxP - pc) / pc) >= 0.018 && lateMaxP >= earlyMaxP * 0.985 && latePeakVol < earlyPeakVol * 0.80 && rtPts[rtPts.length - 1].price <= lateMaxP * 0.996) {
      intradayTopDiv = true;
    }
    const earlyMinP = Math.min(...earlySlice.map((p) => p.price || 999999));
    const lateMinP = Math.min(...lateSlice.map((p) => p.price || 999999));
    const earlyDipVol = Math.max(...earlySlice.filter((p) => p.price <= earlyMinP * 1.004).map((p) => p.vol || 0), 1);
    const lateDipVol = Math.max(...lateSlice.map((p) => p.vol || 0), 0);
    if (!intradayDistLock && !armedDrawdownSell && pc > 0 && ((pc - lateMinP) / pc) >= 0.015 && lateMinP <= earlyMinP * 1.0015 && lateDipVol < earlyDipVol * 0.72 && rtPts[rtPts.length - 1].price >= lateMinP * 1.0015) {
      intradayBotDiv = true;
    }
  }
  let divSignal = null;
  if (ta?.divergence?.topDiv || intradayTopDiv || (vm && vm.state === 'diverge')) {
    divSignal = {
      type: 'top',
      badge: ta?.divergence?.topDiv ? ta.divergence.topLabel : '⚠️ 分时量价顶背离·卖出提示',
      desc: ta?.divergence?.topDiv
        ? ta.divergence.topDesc
        : `分时再摸高点但跟风量能萎缩背离，建议在 ¥${f2(outA)} 附近分批高抛锁盈`,
    };
    // S5 修复：日线历史顶背离仅作为风险提示，须叠加分时背离或拐头回落才升级为 CONFIRMED_SELL（且涨停板不误报）
    const hasIntradayDivOrRoll = Boolean(!nearCeilNow && (intradayTopDiv || (vm && vm.state === 'diverge') || limitBrokenOrRoll));
    if (!anchorFailClosed && !sellGate.confirmed && hasIntradayDivOrRoll && (pxCur >= outA * 0.988 || causalState?.sellArmed)) {
      sellGate = {
        stage: 'CONFIRMED_SELL',
        confirmed: true,
        peakPx: armedPeakPx,
        protectPx: armedProtectPx,
        label: '▼ 顶背离确认卖点',
        desc: divSignal.desc,
      };
    }
  } else if (!intradayDistLock && !armedDrawdownSell && (ta?.divergence?.botDiv || intradayBotDiv)) {
    divSignal = {
      type: 'bottom',
      badge: ta?.divergence?.botDiv ? ta.divergence.botLabel : '🎯 分时缩量底背离·止跌提示',
      desc: ta?.divergence?.botDiv
        ? ta.divergence.botDesc
        : `分时二次回踩低点但抛压显著衰竭拐头，可关注 ¥${f2(inA)} 右侧低吸试错（严守止损 ¥${f2(slA)}）`,
    };
  }

  // 若卖出保护或确认卖点已触发，统一将矛盾的 BUY 模式切回 REV，保证主动作唯一不打架
  if ((sellGate.confirmed || armedDrawdownSell) && mode === 'BUY') {
    mode = 'REV';
    vcls = 'v-go';
    title = `▼ 冲高回落卖区保护触发 —— 优先高抛减仓，暂禁追买`;
    detail = sellGate.desc;
  }

  let rightTurnUp = false;
  if (!anchorFailClosed && !fallingFast && !intradayDistLock && !sellGate.confirmed && !armedDrawdownSell) {
    if (closedRtPts && closedRtPts.length >= 4) {
      const tail = closedRtPts.slice(-5);
      const minP = Math.min(...tail.map((x) => x.price));
      const lastP = closedRtPts[closedRtPts.length - 1];
      const prev1P = closedRtPts[closedRtPts.length - 2];
      rightTurnUp =
        lastP.price >= prev1P.price &&
        lastP.price >= minP * 1.0012 &&
        (lastP.vol <= (closedRtPts[closedRtPts.length - 3]?.vol || lastP.vol) * 1.4 ||
          (lastP.avg > 0 && lastP.price >= lastP.avg * 0.999));
    } else if (vm && vm.state === 'pullback' && vsAvg != null && vsAvg >= -1.2) {
      rightTurnUp = true;
    }
  }

  let buyGate = { stage: 'IDLE', confirmed: false, label: '', desc: '' };
  if (anchorFailClosed) {
    // M6 修复：历史日K不足 21 根时，主决策卡片与分时图统一 Fail-Closed，严禁输出默认步长假买卖点
    mode = 'WAIT';
    vcls = 'v-wait';
    title = `⏳ ${dailyReadiness.reason || '日K锚点校准中…'} —— 策略买卖点暂挂起`;
    detail = '截至昨日已完成历史日K不足 21 根，分时买卖点与计划区带已按 Fail-Closed 纪律暂停（实时报价与独立硬止损仍正常工作）。';
    buyGate = { stage: 'ANCHOR_PENDING', confirmed: false, label: '⏳ 日K锚点校准中', desc: dailyReadiness.reason || '等待历史日K加载完成' };
    sellGate = { stage: 'ANCHOR_PENDING', confirmed: false, peakPx: 0, protectPx: 0, label: '⏳ 日K锚点校准中', desc: dailyReadiness.reason || '等待历史日K加载完成' };
  } else if (intradayDistLock) {
    buyGate = {
      stage: 'DIST_LOCKED',
      confirmed: false,
      label: '🚫 均线反压·禁正T抄底',
      desc: '分时持续受均线反压或OBV派发，已锁定正T买点，严禁盲目接飞刀',
    };
  } else if (sellGate.confirmed || armedDrawdownSell) {
    buyGate = {
      stage: 'SELL_PROTECT_LOCK',
      confirmed: false,
      label: '🚫 冲高回落保护·暂禁追买',
      desc: `本轮冲高峰值 ¥${f2(armedPeakPx || pxCur)} 后正处于回落保护期，优先兑现减仓，暂不新开买单`,
    };
  } else if (mode === 'BUY' && nearBuy && rightTurnUp && !brokenLock && !bear && mktLevel !== 'BAD') {
    buyGate = {
      stage: 'CONFIRMED_BUY',
      confirmed: true,
      label: '▲ 右侧确认买点',
      desc: '已触及买区且分时缩量止跌拐头，可执行分批挂买',
    };
  } else if (nearBuy && fallingFast) {
    buyGate = {
      stage: 'FALLING_HOLD',
      confirmed: false,
      label: '⚠️ 到价急跌·禁急接',
      desc: '虽已跌入买区但分时仍在顺势下杀，等走平拐头再接',
    };
  } else if (nearBuy && mode === 'BUY') {
    buyGate = {
      stage: 'AT_ZONE_WATCH',
      confirmed: false,
      label: '⏳ 已入买区·等拐头',
      desc: '现价已进入买点带，盯紧下一分钟止跌抬升或收回均价线',
    };
  } else if (approachingBuy && mode === 'BUY') {
    buyGate = {
      stage: 'APPROACHING_BUY',
      confirmed: false,
      label: '🎯 临近买区·预备',
      desc: `距第一买点 ¥${f2(inA)} 仅差 ${(((pxCur - inA) / inA) * 100).toFixed(2)}%，准备盯盘`,
    };
  }

  // ---- 仓位（七底三仓 · A股整百股/手实盘约束） ----
  const sh = Math.round(+s.shares||0);
  const base = Math.round(sh*0.7);
  const t = sh - base;
  const t1 = Math.round(t/3);
  const tLots = Math.floor(t / 100) * 100;
  const t1Lots = tLots >= 300 ? Math.floor(tLots / 300) * 100 : (tLots >= 100 ? 100 : 0);
  const cap = Math.round(+s.cap||0);

  // 倒T卖飞熔断保护：现价放量超过倒T卖出区 +2.0% 且逼近卖飞线
  const sellFlyTriggered = (+s.price > 0 && outA > 0 && +s.price >= outA * 1.02);
  const bollInfo = ta?.bl ? { up: ta.bl.up, mid: ta.bl.mid, dn: ta.bl.dn, pctB: ta.pctB } : null;

  return { pc, amp, grid, effGrid, effStop, chg, vr, vsAvg, vm, trend, bull, bear, heavy, light,
           gate1, g1cls, gate2, gate3, gate4, g4cls, mktLevel, mode, vcls, title, detail,
           inA, inB, tp1, tp2, slA, slB, customStopPx, outA, outB, bkA, bkB, fly,
           tValidOutPx, channelShiftTag, buyGate, sellGate, divSignal, bollInfo, isFrontLeader,
           gain1, gain2, sh, base, t, t1, tLots, t1Lots, cap, sellFlyTriggered,
           brokenLock, breakDesc, reversalActive, reversalTag, ignitionActive, ignitionTag,
           intradayDistLock, intradayVwapResistance, intradayObvBear,
           causalState, anchorReady: dailyReadiness.ready, anchorReason: dailyReadiness.reason };
}

/**
 * 【实验性 · 弱参考】ATR(14) 动态自适应做T网格模型
 * 注意：仅作为个股波动率特征与网格弹性对照（弱参考），绝不替代系统默认 1.33% 七格主决策！
 */
export function computeExperimentalATRGrid(s, sessionDate = ''){
  const rawKs = s && s._ks;
  const pc = +(s && s.prevClose) || 0;
  if (!rawKs || rawKs.length < 16 || pc <= 0) return null;

  // 仅取截至目标交易日前一日的已完成交易日（防盘中半截走势与历史回放泄露未来日K）
  const ks = extractCompletedHistoryKs(rawKs, sessionDate);

  if (ks.length < 15) return null;
  const startIdx = Math.max(1, ks.length - 14);

  let trSum = 0;
  let intraAmpSum = 0;
  let count = 0;

  for (let i = startIdx; i < ks.length; i++){
    const cur = ks[i];
    const prev = ks[i - 1];
    if (!cur || !prev || !(prev.close > 0)) continue;
    const h = +cur.high || 0;
    const l = +cur.low || 0;
    const pcDay = +prev.close;

    const tr = Math.max(h - l, Math.abs(h - pcDay), Math.abs(l - pcDay));
    const intraAmp = ((h - l) / pcDay) * 100;
    trSum += tr;
    intraAmpSum += intraAmp;
    count++;
  }

  if (count < 5) return null;

  const atr14 = trSum / count;
  const atrPct = (atr14 / pc) * 100;
  const avgIntraAmp14 = intraAmpSum / count;

  // 以近14日日内平均振幅的 ~34% 映射单格步长，并限制在 [0.80%, 2.60%]
  const adaptiveGrid = Math.round(Math.max(0.80, Math.min(2.60, avgIntraAmp14 * 0.34)) * 100) / 100;

  let volType = '⚖️ 标准均衡型';
  let volColor = '#0284c7';
  let volBg = '#f0f9ff';
  let volDesc = `近14日日均振幅 ${avgIntraAmp14.toFixed(2)}%（ATR ${atrPct.toFixed(2)}%），股性与系统标准 1.33% 网格高度契合。`;

  if (adaptiveGrid < 1.05){
    volType = '🐢 低波窄幅型';
    volColor = '#64748b';
    volBg = '#f8fafc';
    volDesc = `近14日日均振幅仅 ${avgIntraAmp14.toFixed(2)}%（ATR ${atrPct.toFixed(2)}%），标准 1.33% 网格偏宽易踏空；实验步长缩至 ${adaptiveGrid.toFixed(2)}%（需留意能否覆盖规费）。`;
  } else if (adaptiveGrid > 1.60){
    volType = '⚡ 高波活跃型';
    volColor = '#d97706';
    volBg = '#fffbeb';
    volDesc = `近14日日均振幅达 ${avgIntraAmp14.toFixed(2)}%（ATR ${atrPct.toFixed(2)}%），股性弹性猛；标准 1.33% 格位偏密，实验步长放宽至 ${adaptiveGrid.toFixed(2)}% 拉开梯度。`;
  }

  const pxNow = +s.price || pc;
  const chg = pc > 0 ? ((pxNow - pc) / pc) * 100 : 0;
  const gNow = chg / adaptiveGrid;
  const kUp1 = Math.floor(gNow) + 1;
  const kUp2 = kUp1 + 1;
  const kDn1 = Math.ceil(gNow) - 1;
  const kDn2 = kDn1 - 1;
  const L_atr = k => Math.round(pc * (1 + (k * adaptiveGrid) / 100) * 100) / 100;

  return {
    atr14: Math.round(atr14 * 100) / 100,
    atrPct: Math.round(atrPct * 100) / 100,
    avgIntraAmp14: Math.round(avgIntraAmp14 * 100) / 100,
    adaptiveGrid,
    standardGrid: Math.round(GRID * 100) / 100,
    volType,
    volColor,
    volBg,
    volDesc,
    expIn1: L_atr(kDn1),
    expIn2: L_atr(kDn2),
    expOut1: L_atr(kUp1),
    expOut2: L_atr(kUp2),
    sampleDays: count,
  };
}

/**
 * 【实验性 · 弱参考】个股历史基因概率统计引擎（纯统计学回顾，不作强参考，绝不替代风控规则）
 * 回溯近 120 日已完成交易日 K 线：计算有效振幅达标率、深水低吸反抽胜率、高开砸盘率、与今日同开盘历史胜率
 */
export function computeExperimentalStockDNA(s, sessionDate = ''){
  const rawKs = s && s._ks;
  if (!rawKs || rawKs.length < 25) return null;

  // 仅统计截至目标交易日前一日的已完成日K
  const ks = extractCompletedHistoryKs(rawKs, sessionDate);

  if (ks.length < 20) return null;

  const curOpen = +(s && s.open) || 0;
  const curPrev = +(s && s.prevClose) || 0;
  const curGap = (curOpen > 0 && curPrev > 0) ? ((curOpen - curPrev) / curPrev) * 100 : 0;
  const curBucket = curGap >= 0.8 ? 'HIGH' : (curGap <= -0.8 ? 'LOW' : 'FLAT');
  const curBucketLabel = curBucket === 'HIGH' ? '高开(≥+0.8%)' : (curBucket === 'LOW' ? '低开(≤-0.8%)' : '平开(-0.8%~+0.8%)');

  let totalDays = 0;
  let amp3Days = 0;
  let amp4Days = 0;
  let greenCloseDays = 0; // 收盘 >= 开盘 (真阳)

  let dipTotal = 0;
  let dipWin = 0;
  let dipReboundSum = 0;

  let gapUpTotal = 0;
  let gapUpSmash = 0;

  let matchTotal = 0;
  let matchUpClose = 0;
  let matchSurgeSum = 0;
  let matchDipSum = 0;

  for (let i = 1; i < ks.length; i++){
    const prev = ks[i - 1];
    const cur = ks[i];
    if (!prev || !cur || !(prev.close > 0) || !(cur.open > 0) || !(cur.low > 0)) continue;

    const pc = +prev.close, o = +cur.open, h = +cur.high, l = +cur.low, c = +cur.close;
    totalDays++;

    const amp = ((h - l) / pc) * 100;
    const gap = ((o - pc) / pc) * 100;
    const dipFromOpen = ((l - o) / o) * 100;
    const dipFromPc = ((l - pc) / pc) * 100;
    const surgeFromOpen = ((h - o) / o) * 100;
    const reboundFromLow = ((c - l) / l) * 100;

    if (amp >= 3.0) amp3Days++;
    if (amp >= 4.0) amp4Days++;
    if (c >= o) greenCloseDays++;

    // 深水低吸样本：盘中较昨收或开盘下探 <= -1.8%
    if (dipFromOpen <= -1.8 || dipFromPc <= -1.8){
      dipTotal++;
      dipReboundSum += reboundFromLow;
      if (reboundFromLow >= 1.2) dipWin++;
    }

    // 高开砸盘基因：高开 >= +0.8% 后收盘低于开盘 (高开低走) 或上影回撤超过 2.5%
    if (gap >= 0.8){
      gapUpTotal++;
      if (c < o) gapUpSmash++;
    }

    // 匹配今日开盘档位
    const b = gap >= 0.8 ? 'HIGH' : (gap <= -0.8 ? 'LOW' : 'FLAT');
    if (b === curBucket){
      matchTotal++;
      if (c > pc) matchUpClose++;
      matchSurgeSum += surgeFromOpen;
      matchDipSum += dipFromOpen;
    }
  }

  if (totalDays < 15) return null;

  const tFriendly3Pct = Math.round((amp3Days / totalDays) * 100);
  const tFriendly4Pct = Math.round((amp4Days / totalDays) * 100);
  const dipWinRate = dipTotal > 0 ? Math.round((dipWin / dipTotal) * 100) : 0;
  const dipAvgRebound = dipTotal > 0 ? Math.round((dipReboundSum / dipTotal) * 100) / 100 : 0;
  const gapUpSmashRate = gapUpTotal > 0 ? Math.round((gapUpSmash / gapUpTotal) * 100) : 0;
  const matchUpRate = matchTotal > 0 ? Math.round((matchUpClose / matchTotal) * 100) : 50;
  const matchAvgSurge = matchTotal > 0 ? Math.round((matchSurgeSum / matchTotal) * 100) / 100 : 0;
  const matchAvgDip = matchTotal > 0 ? Math.round((matchDipSum / matchTotal) * 100) / 100 : 0;
  const yangRate = Math.round((greenCloseDays / totalDays) * 100);

  // 提炼实验性股性基因标签
  let dnaTag = '⚖️ 均衡震荡基因';
  let dnaColor = '#0284c7';
  let dnaBg = '#f0f9ff';
  let dnaDesc = `过去 ${totalDays} 个交易日波动与收阳率 (${yangRate}%) 较均衡，可按常规分时均线高抛低吸。`;

  if (tFriendly3Pct < 35){
    dnaTag = '🐢 窄幅织布基因';
    dnaColor = '#64748b';
    dnaBg = '#f8fafc';
    dnaDesc = `过去 ${totalDays} 日中仅 ${tFriendly3Pct}% 的天数振幅 ≥3.0%，日内差价空间狭窄，非必要少做T以免被手续费磨损。`;
  } else if (gapUpTotal >= 6 && gapUpSmashRate >= 62){
    dnaTag = '🎭 高开砸盘(渣男)基因';
    dnaColor = '#d97706';
    dnaBg = '#fffbeb';
    dnaDesc = `近半年高开共 ${gapUpTotal} 次，高达 ${gapUpSmashRate}% 走出高开低走/冲高回落！早盘切忌追高开，高开优先考虑做倒T落袋。`;
  } else if (dipTotal >= 6 && dipWinRate >= 62){
    dnaTag = '⚡ 深V反弹(抗跌)基因';
    dnaColor = '#16a34a';
    dnaBg = '#f0fdf4';
    dnaDesc = `近半年深水下探共 ${dipTotal} 次，有 ${dipWinRate}% 的概率日内自低点反抽 ≥1.2%（平均反抽 +${dipAvgRebound.toFixed(2)}%），分时超跌承接基因较强。`;
  } else if (dipTotal >= 6 && dipWinRate <= 35){
    dnaTag = '🧊 单边阴跌基因(慎抄底)';
    dnaColor = '#dc2626';
    dnaBg = '#fef2f2';
    dnaDesc = `近半年深水下探共 ${dipTotal} 次，反抽 ≥1.2% 胜率仅 ${dipWinRate}%，习惯一跌到底很少收V，盘中急跌勿轻易接飞刀。`;
  }

  return {
    sampleDays: totalDays,
    tFriendly3Pct,
    tFriendly4Pct,
    dipTotal,
    dipWin,
    dipWinRate,
    dipAvgRebound,
    gapUpTotal,
    gapUpSmash,
    gapUpSmashRate,
    curBucketLabel,
    matchTotal,
    matchUpRate,
    matchAvgSurge,
    matchAvgDip,
    yangRate,
    dnaTag,
    dnaColor,
    dnaBg,
    dnaDesc,
  };
}


/* 研究数据装载：估值（按日缓存）+ 板块归属（按日缓存） */
const RSCH_FAIL_CD = 600000;
export async function loadResearch(s, force){
  const now = Date.now();
  const jobs = [];
  if (force || (!s._val && !(s._valErr && now - (s._valErrAt||0) < RSCH_FAIL_CD)))
    jobs.push(loadVal(s, force).then(()=>{ s._valErr = null; })
              .catch(e=>{ s._valErr = e.message || String(e); s._valErrAt = now; }));
  if (force || (!s._bd && !(s._bdErr && now - (s._bdErrAt||0) < RSCH_FAIL_CD)))
    jobs.push(loadBoards(s, force).then(()=>{ s._bdErr = null; })
              .catch(e=>{ s._bdErr = e.message || String(e); s._bdErrAt = now; }));
  await Promise.all(jobs);
}


/* ===================== 价格到位提醒 & 盘中分时异动雷达（15分钟冷却防抖 + P0/P1/P2 三级分级） ===================== */
const NEAR_PCT = 0.0045;
const PRICE_ALERT_CD_MS = 15 * 60 * 1000; // 同股同档位 15 分钟防乒乓刷屏冷却
const ANOM_ALERT_CD_MS = 15 * 60 * 1000;  // 盘中异动 15 分钟同向冷却
const PRIO_RANK = { P2: 1, P1: 2, P0: 3 };

const _priceAlertCd = (() => {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const raw = JSON.parse(sessionStorage.getItem('t-price-alert-cd') || '{}');
      if (raw && typeof raw === 'object') return raw;
    }
  } catch (_) {}
  return {};
})();
const _anomCooldown = {};
const _leadAlertCd = (() => {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const raw = JSON.parse(sessionStorage.getItem('t-lead-alert-cd') || '{}');
      if (raw && typeof raw === 'object') return raw;
    }
  } catch (_) {}
  return {};
})();
let _leadAlertDay = '';
const _quoteRing = {};
let _quoteRingDay = '';
const _mktSnapRing = {};
const _mktAlertCd = {};

function savePriceAlertCd() {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem('t-price-alert-cd', JSON.stringify(_priceAlertCd));
    }
  } catch (_) {}
}

function saveLeadAlertCd() {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem('t-lead-alert-cd', JSON.stringify(_leadAlertCd));
    }
  } catch (_) {}
}

function shouldFirePriceAlert(cdKey, priority, now = Date.now(), cdMs = PRICE_ALERT_CD_MS) {
  const prev = _priceAlertCd[cdKey];
  const rank = PRIO_RANK[priority] || 1;
  if (prev && now - prev.at < cdMs && rank <= (prev.rank || 1)) {
    return false;
  }
  _priceAlertCd[cdKey] = { at: now, rank };
  savePriceAlertCd();
  return true;
}

/* 3维/4维先导强共振 15 分钟同向防刷屏冷却；若由 3 维升级为 4 维满贯共振允许额外升档提醒一次 */
function shouldFireLeadResonanceAlert(cdKey, hits, now = Date.now(), cdMs = ANOM_ALERT_CD_MS) {
  const today = todayStr();
  if (_leadAlertDay !== today) {
    Object.keys(_leadAlertCd).forEach((k) => delete _leadAlertCd[k]);
    _leadAlertDay = today;
  }
  const prev = _leadAlertCd[cdKey];
  if (prev && prev.day === today && now - prev.at < cdMs && hits <= (prev.hits || 3)) {
    return false;
  }
  _leadAlertCd[cdKey] = { at: now, hits, day: today };
  saveLeadAlertCd();
  return true;
}

function isAlertMuted(){
  try {
    const raw = localStorage.getItem('t-alert-enabled');
    return raw !== null && JSON.parse(raw) === false;
  } catch (_) {
    return false;
  }
}

function pushSystemAlertRecord(entry){
  try {
    const stamped =
      entry && typeof entry === 'object'
        ? { date: entry.date || todayStr(), ...entry }
        : entry;
    const hist = JSON.parse(localStorage.getItem('t-system-alerts') || '[]');
    const updated = [stamped, ...(Array.isArray(hist) ? hist : [])].slice(0, 80);
    localStorage.setItem('t-system-alerts', JSON.stringify(updated));
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('t-alert-triggered', { detail: updated }));
      if (stamped && stamped.priority === 'P0') {
        window.dispatchEvent(new CustomEvent('t-p0-emergency', { detail: stamped }));
      }
    }
    return updated;
  } catch (_) {
    return [];
  }
}

export function checkPriceAlerts(targetPool = null){
  const muted = isAlertMuted();
  const isLiveWatch = checkAShareLiveWatchNow();
  if (muted && typeof document !== 'undefined' && document.title !== APP_PAGE_TITLE) {
    document.title = APP_PAGE_TITLE;
  }
  const list = Array.isArray(targetPool) ? targetPool : pool;
  if (!Array.isArray(list) || !list.length) return;
  const now = Date.now();
  const candidates = [];

  list.forEach((s) => {
    const p = +s.price;
    if (!p) return;
    const code6 = String(s.code || '').replace(/\D/g, '').padStart(6, '0');
    const held = (+s.shares || 0) > 0;
    let c;
    try { c = calc(s); } catch (_) { return; }

    // 1) 持仓止损红线检查（最高优先级 P0，兼容主池 slA 与尾盘/手工 stop）
    const effStop = +s.manual?.stop > 0 ? +s.manual.stop : (+s.stop > 0 ? +s.stop : (c.slA > 0 ? c.slA : 0));
    if (held && effStop > 0 && p <= effStop * (1 + NEAR_PCT * 0.5)) {
      const dev = Math.abs(p - effStop) / effStop;
      candidates.push({
        cdKey: `${code6}|stop`,
        code: code6,
        name: s.name || code6,
        priority: 'P0',
        label: '触及止损线',
        lv: effStop,
        p,
        dev,
        summary: `持仓跌破/触及防守止损线 ¥${f2(effStop)}，严防深套，请按纪律执行止损或反抽减仓`,
      });
    }

    // 2) 持仓双通道实战纪律 P0 检查（首阴清仓令 / 14:40后 T+1 收绿止损令）
    if (held) {
      try {
        const disc = evaluateChannelHoldingDiscipline(s, { tradeLogs: LOG });
        if (disc?.isFirstYinAfterStreak) {
          candidates.push({
            cdKey: `${code6}|first_yin`,
            code: code6,
            name: s.name || code6,
            priority: 'P0',
            label: '首阴清仓令',
            lv: c.outA || p,
            p,
            dev: 0,
            cdMs: 30 * 60 * 1000,
            summary: `弱势通道前 ${disc.prevRedStreak} 日连红后今日转阴（首阴），严防利润回撤，果断锁润清仓`,
          });
        } else if (disc?.isT1Day && disc.liveChg <= -0.25 && disc.isNearOrAfterClose) {
          candidates.push({
            cdKey: `${code6}|t1_cut`,
            code: code6,
            name: s.name || code6,
            priority: 'P0',
            label: 'T+1收绿砍仓令',
            lv: p,
            p,
            dev: 0,
            cdMs: 30 * 60 * 1000,
            summary: '弱势通道建仓次日尾盘仍收绿，拒绝幻想第3天反包，果断砍仓换强',
          });
        }
      } catch (_) {}
    }

    // 3) 买点与卖点双门禁分级提醒（日K未就绪 Fail-Closed 时跳过策略买卖提醒，保留上方硬止损提醒）
    const strategyAnchorBlocked = Boolean(c.anchorReady === false && Array.isArray(s._rtPts) && s._rtPts.length >= 4);
    if (strategyAnchorBlocked) return;
    const buyAlertsBlocked = Boolean(
      c.intradayDistLock ||
      c.brokenLock ||
      c.bear ||
      c.mktLevel === 'BAD' ||
      c.mode !== 'BUY' ||
      c.sellGate?.confirmed ||
      c.causalState?.sellPullbackActive
    );
    if (c.inA > 0 && !buyAlertsBlocked) {
      const devBuy1 = Math.abs(p - c.inA) / c.inA;
      if (c.buyGate?.confirmed) {
        candidates.push({
          cdKey: `${code6}|buy1`,
          code: code6,
          name: s.name || code6,
          priority: 'P1',
          label: '右侧确认买点',
          lv: c.inA,
          p,
          dev: devBuy1,
          summary: `${c.buyGate.desc}（参考买价 ¥${f2(c.inA)}，有效止盈 ¥${f2(c.tp1)}，止损 ¥${f2(c.slA)}）`,
        });
      } else if (devBuy1 <= NEAR_PCT) {
        candidates.push({
          cdKey: `${code6}|buy1`,
          code: code6,
          name: s.name || code6,
          priority: 'P2',
          label: c.buyGate?.stage === 'FALLING_HOLD' ? '到买区急跌禁接' : '进入买区待拐头',
          lv: c.inA,
          p,
          dev: devBuy1,
          summary: c.buyGate?.desc || `现价触及买区 ¥${f2(c.inA)}，等待分时缩量止跌拐头确认`,
        });
      }
    }

    if (!buyAlertsBlocked && c.inB > 0 && Math.abs(p - c.inB) / c.inB <= NEAR_PCT) {
      const devBuy2 = Math.abs(p - c.inB) / c.inB;
      candidates.push({
        cdKey: `${code6}|buy2`,
        code: code6,
        name: s.name || code6,
        priority: c.buyGate?.confirmed ? 'P1' : 'P2',
        label: c.buyGate?.confirmed ? '二买右侧确认' : '触及第二买区',
        lv: c.inB,
        p,
        dev: devBuy2,
        summary: `触及第二支撑买区 ¥${f2(c.inB)}（${c.buyGate?.confirmed ? '分时已止跌拐头' : '观察止跌信号'}）`,
      });
    }

    if (c.sellGate?.confirmed && held) {
      const refSellPx = c.outA > 0 ? c.outA : p;
      const devSell1 = refSellPx > 0 ? Math.abs(p - refSellPx) / refSellPx : 0;
      candidates.push({
        cdKey: `${code6}|sell1`,
        code: code6,
        name: s.name || code6,
        priority: 'P1',
        label: '右侧确认卖点',
        lv: refSellPx,
        p,
        dev: devSell1,
        summary: `${c.sellGate.desc}（参考卖位 ¥${f2(refSellPx)}${c.tValidOutPx > 0 ? `，扣费净赚线 ¥${f2(c.tValidOutPx)}` : ''}）`,
      });
    } else if (c.outA > 0) {
      const devSell1 = Math.abs(p - c.outA) / c.outA;
      if (devSell1 <= NEAR_PCT) {
        candidates.push({
          cdKey: `${code6}|sell1`,
          code: code6,
          name: s.name || code6,
          priority: 'P2',
          label: c.sellGate?.stage === 'STRONG_HOLD_RUN' ? '强势持有观察' : '进入卖区盯滞涨',
          lv: c.outA,
          p,
          dev: devSell1,
          summary: c.sellGate?.desc || `现价进入压力卖区 ¥${f2(c.outA)}，盯紧分时是否冲高滞涨`,
        });
      }
    }

    if (held && c.fly > 0 && Math.abs(p - c.fly) / c.fly <= NEAR_PCT) {
      const devFly = Math.abs(p - c.fly) / c.fly;
      candidates.push({
        cdKey: `${code6}|fly`,
        code: code6,
        name: s.name || code6,
        priority: 'P1',
        label: '触及卖飞线',
        lv: c.fly,
        p,
        dev: devFly,
        summary: `已触及卖飞保护线 ¥${f2(c.fly)}，倒T筹码严禁追高接回`,
      });
    }

    // 4) 持仓日线/分时顶背离主动锁盈推送（P1）
    if (held && c.divSignal?.type === 'top') {
      const refHigh = c.outA > 0 ? c.outA * 0.982 : (+s.avg || p) * 0.995;
      if (p >= refHigh) {
        candidates.push({
          cdKey: `${code6}|top_div`,
          code: code6,
          name: s.name || code6,
          priority: 'P1',
          label: '顶背离锁盈令',
          lv: c.outA || p,
          p,
          dev: 0.001,
          cdMs: 25 * 60 * 1000,
          summary: `${c.divSignal.badge} — ${c.divSignal.desc}`,
        });
      }
    }

    // 5) 自选观察池（起爆/五步严选/游龙/尾盘）右侧突破 5 日线放量点火推送（P1）
    if (!held && !c.brokenLock && !c.intradayDistLock && !c.bear && c.mktLevel !== 'BAD') {
      const stratTxt = `${s.strategyTag || ''} ${s.planStrategy || ''} ${s.memo || ''}`;
      const isKeyWatch = Boolean(
        s.ignitionMeta ||
        s.planStrategy === 'ignition' ||
        c.ignitionActive ||
        /起爆|游龙|五步|黑马|潜伏|主线/.test(stratTxt)
      );
      const ma5Val = +s.ma5 || 0;
      const avgVal = +s.avg || 0;
      const openVal = +s.open || +s.prevClose || p;
      const rightBreakout =
        isKeyWatch &&
        ma5Val > 0 &&
        p >= ma5Val * 1.001 &&
        p >= openVal &&
        (avgVal <= 0 || p >= avgVal * 0.999) &&
        c.chg >= 1.2 &&
        c.chg <= 6.8 &&
        c.vr >= 1.15;
      if (rightBreakout) {
        candidates.push({
          cdKey: `${code6}|right_ma5_ignite`,
          code: code6,
          name: s.name || code6,
          priority: 'P1',
          label: '右侧突破5日线点火',
          lv: ma5Val,
          p,
          dev: Math.abs(p - ma5Val) / ma5Val,
          cdMs: 30 * 60 * 1000,
          summary: `放量收阳(${c.chg >= 0 ? '+' : ''}${c.chg.toFixed(2)}% · 量比${f2(c.vr)})站上5日线 ¥${f2(ma5Val)} 与分时均线，右侧启动确认（严守止损 ¥${f2(c.slA)}）`,
        });
      }
    }
  });

  candidates.sort((a, b) => (PRIO_RANK[b.priority] - PRIO_RANK[a.priority]) || (a.dev - b.dev));

  if (!muted && isLiveWatch && typeof document !== 'undefined') {
    const activeTitleHit = candidates.find((h) => h.priority === 'P0' || h.priority === 'P1');
    document.title = activeTitleHit
      ? `${activeTitleHit.priority === 'P0' ? '🚨' : '🎯'}${activeTitleHit.name} ${activeTitleHit.p.toFixed(2)} ${activeTitleHit.label}`
      : APP_PAGE_TITLE;
  }

  let highestFiredTone = null;
  candidates.forEach((h) => {
    // 上班免打扰模式仅静音声音/系统弹窗/标题闪烁与 P1/P2 提醒，P0 救命级风控始终落库并弹出站内红色横幅
    if (muted && h.priority !== 'P0') return;
    if (!shouldFirePriceAlert(h.cdKey, h.priority, now, h.cdMs || PRICE_ALERT_CD_MS)) return;

    pushSystemAlertRecord({
      id: now + Math.random(),
      category: 'price',
      priority: h.priority,
      time: nowStr(),
      name: h.name,
      code: h.code,
      label: h.label,
      price: h.p,
      target: h.lv,
      dev: h.dev,
      summary: h.summary,
    });

    if (!muted && (h.priority === 'P0' || h.priority === 'P1')) {
      if (isLiveWatch && (!highestFiredTone || PRIO_RANK[h.priority] > PRIO_RANK[highestFiredTone])) {
        highestFiredTone = h.priority;
      }
      const msg = `${h.priority === 'P0' ? '🚨' : '🎯'} ${h.name} ¥${h.p.toFixed(2)} · ${h.label}（${h.summary}）`;
      if (h.priority === 'P0') toastErr(msg);
      else toastWarn(msg);

      if (isLiveWatch) {
        try {
          if (typeof window !== 'undefined' && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            new Notification(`${h.priority === 'P0' ? '🚨 P0持仓风控' : '🎯 P1确认信号'}: ${h.name} ${h.label}`, {
              body: h.summary,
            });
          }
        } catch (_) {}
      }
    }
  });

  if (highestFiredTone && !muted && isLiveWatch) {
    try { playAlertTone(highestFiredTone); } catch (_) {}
  }
}

/**
 * 第四步闭环：监控「破位离场 · 关键位收复观察池」(t-reclaim-watch-v1)
 * 当此前因跌破硬止损隔离的标的重新放量站稳 reclaimPx 关键位与分时均线时，主动触发 P1 召回提醒！
 */
const RECLAIM_WATCH_KEY = 't-reclaim-watch-v1';

export function loadReclaimWatchPool() {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(RECLAIM_WATCH_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

export function checkReclaimWatchAlerts(quoteMap = null, targetPool = null) {
  if (isAlertMuted()) return [];
  const watchList = loadReclaimWatchPool();
  if (!watchList.length) return [];

  const today = todayStr();
  const now = Date.now();
  const curPool = Array.isArray(targetPool) ? targetPool : pool;
  const fired = [];
  let updated = false;

  const nextWatch = watchList.map((it) => {
    if (!it || !it.code) return it;
    const code6 = String(it.code).replace(/\D/g, '').padStart(6, '0');
    const tc = tcodeFromCode(code6);
    const targetPx = +(it.reclaimPx || it.stopPx || it.stopPrice || 0);
    if (!(targetPx > 0)) return it;

    const pStock = (curPool || []).find((s) => String(s.code || '').padStart(6, '0') === code6);
    const q = (tc && quoteMap && quoteMap[tc]) || pStock || null;
    const px = +(q?.price || 0);
    const avgPx = +(q?.avg || 0);
    const prevClose = +(q?.prevClose || 0);
    if (!(px > 0)) return it;

    const chgPct = prevClose > 0 ? ((px - prevClose) / prevClose) * 100 : 0;
    const reclaimedStrong =
      px >= targetPx * 1.002 &&
      (avgPx <= 0 || px >= avgPx * 0.998) &&
      chgPct >= 0;

    if (!reclaimedStrong || it.alertedDate === today) {
      return it;
    }

    const cdKey = `${code6}|reclaim_recall`;
    if (!shouldFirePriceAlert(cdKey, 'P1', now, 45 * 60 * 1000)) {
      return it;
    }

    updated = true;
    const summary = `此前破位隔离标的现报 ¥${f2(px)}（${chgPct >= 0 ? '+' : ''}${chgPct.toFixed(2)}%），已重新站稳关键收复位 ¥${f2(targetPx)} 与分时均线，可纳回自选右侧跟踪`;
    fired.push({ code: code6, name: it.name || code6, price: px, reclaimPx: targetPx, summary });

    pushSystemAlertRecord({
      id: now + Math.random(),
      category: 'reclaim',
      priority: 'P1',
      time: nowStr(),
      name: it.name || code6,
      code: code6,
      label: '关键位收复召回',
      price: px,
      target: targetPx,
      dev: (px - targetPx) / targetPx,
      summary,
    });

    toastOk(`🔔 关键位收复召回 · ${it.name || code6} 现报 ¥${f2(px)}，已重新站稳 ¥${f2(targetPx)}！`);
    try {
      if (typeof window !== 'undefined' && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        new Notification(`🔔 关键位收复召回: ${it.name || code6}`, { body: summary });
      }
    } catch (_) {}

    return { ...it, alertedDate: today, lastReclaimPx: px };
  });

  if (updated) {
    try {
      localStorage.setItem(RECLAIM_WATCH_KEY, JSON.stringify(nextWatch));
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('t-reclaim-updated', { detail: nextWatch }));
      }
    } catch (_) {}
    try { playAlertTone('P1'); } catch (_) {}
  }

  return fired;
}

/**
 * 盘中分时异动雷达：零额外网络请求复用 s._rtPts + 报价环形缓冲兜底
 * 支持 15 分钟同向冷却与 P0(持仓炸板/跳水) / P1(持仓急拉或自选暴跌) / P2(普通自选急拉) 分级
 */
export function checkIntradayAnomalies(targetPool = null){
  const list = Array.isArray(targetPool) ? targetPool : pool;
  if (!Array.isArray(list) || !list.length) return [];

  const now = Date.now();
  const today = todayStr();
  if (_quoteRingDay !== today) {
    Object.keys(_quoteRing).forEach((k) => delete _quoteRing[k]);
    Object.keys(_anomCooldown).forEach((k) => delete _anomCooldown[k]);
    Object.keys(_priceAlertCd).forEach((k) => delete _priceAlertCd[k]);
    Object.keys(_leadAlertCd).forEach((k) => delete _leadAlertCd[k]);
    savePriceAlertCd();
    saveLeadAlertCd();
    _quoteRingDay = today;
    _leadAlertDay = today;
  }

  const triggered = [];
  const muted = isAlertMuted();
  let highestTone = null;

  list.forEach((s) => {
    if (!s) return;
    const code6 = String(s.code || '').replace(/\D/g, '').padStart(6, '0');
    const px = +s.price || 0;
    const pc = +s.prevClose || 0;
    const hi = +s.high || px;
    const avgPx = +s.avg || px;
    const held = (+s.shares || 0) > 0;
    if (!code6 || !(px > 0) || !(pc > 0)) return;

    if (s._anomaly && s._anomaly.at && now - s._anomaly.at > 12 * 60 * 1000) {
      delete s._anomaly;
    }

    const ring = _quoteRing[code6] || (_quoteRing[code6] = []);
    if (!ring.length || now - ring[ring.length - 1].at >= 6000) {
      ring.push({ at: now, price: px, vol: +s.vol || 0, avg: avgPx });
      while (ring.length > 0 && now - ring[0].at > 8 * 60 * 1000) {
        ring.shift();
      }
    }

    const is20cm = code6.startsWith('30') || code6.startsWith('68');
    const upFastPct = is20cm ? 2.5 : 1.8;
    const dnFastPct = is20cm ? -2.5 : -1.8;
    const brokenDropPct = is20cm ? -3.2 : -2.0;

    let deltaPct = 0;
    let volBurst = +s.vr || 1;
    let refPrice = px;
    let hasWindow = false;

    const pts = Array.isArray(s._rtPts) ? s._rtPts : [];
    if (pts.length >= 6) {
      const refIdx = Math.max(0, pts.length - 5);
      const refPt = pts[refIdx];
      if (refPt && +refPt.price > 0) {
        refPrice = +refPt.price;
        deltaPct = ((px - refPrice) / refPrice) * 100;
        hasWindow = true;
      }
      const normVols = pts
        .slice(0, -2)
        .filter((p) => p && String(p.t) > '0931' && +p.vol >= 0)
        .map((p) => +p.vol || 0);
      if (normVols.length >= 4) {
        const baseMinVol = normVols.reduce((a, b) => a + b, 0) / normVols.length;
        const vLast1 = +pts[pts.length - 1]?.vol || 0;
        const vLast2 = +pts[pts.length - 2]?.vol || 0;
        const recentPeak = Math.max(vLast1, (vLast1 + vLast2) / 2);
        if (baseMinVol > 0) {
          volBurst = recentPeak / baseMinVol;
        }
      } else if (s._vm && s._vm.ok && +s._vm.curR > 0) {
        volBurst = +s._vm.curR;
      }
    } else if (ring.length >= 2) {
      const cand = ring.find((pt) => now - pt.at >= 60 * 1000 && now - pt.at <= 360 * 1000) || ring[0];
      if (cand && now - cand.at >= 45 * 1000 && cand.price > 0) {
        refPrice = cand.price;
        deltaPct = ((px - refPrice) / refPrice) * 100;
        hasWindow = true;
      }
    }

    const ceilPx = +s.ceiling > 0 ? +s.ceiling : +(pc * (is20cm ? 1.2 : 1.1)).toFixed(2);
    const touchedLimit = ceilPx > 0 && hi >= ceilPx - 0.01;
    const dropFromHiPct = hi > 0 ? ((px - hi) / hi) * 100 : 0;
    const vsAvgPct = avgPx > 0 ? ((px - avgPx) / avgPx) * 100 : 0;

    let anom = null;
    if (touchedLimit && dropFromHiPct <= brokenDropPct) {
      anom = {
        type: 'limit_broken',
        priority: held ? 'P0' : 'P1',
        label: '冲板回落',
        badge: '💥 冲板炸板回落',
        level: 'danger',
        deltaPct: +dropFromHiPct.toFixed(2),
        volBurst: +volBurst.toFixed(1),
        refPrice: hi,
        time: nowStr(),
        summary: `日内触及涨停 ¥${hi.toFixed(2)} 后炸板回落 ${dropFromHiPct.toFixed(2)}%，严防大面，禁追高/禁正T`,
      };
    } else if (hasWindow && deltaPct <= dnFastPct && (volBurst >= 1.6 || vsAvgPct <= -0.8)) {
      anom = {
        type: 'waterfall_down',
        priority: held ? 'P0' : 'P1',
        label: '放量跳水',
        badge: '🌊 分时放量跳水',
        level: 'danger',
        deltaPct: +deltaPct.toFixed(2),
        volBurst: +volBurst.toFixed(1),
        refPrice,
        time: nowStr(),
        summary: `近5分钟急跌 ${deltaPct.toFixed(2)}%（分钟量能 ${volBurst.toFixed(1)}×），抛压宣泄中严禁接飞刀`,
      };
    } else if (hasWindow && deltaPct >= upFastPct && volBurst >= 1.8 && (avgPx <= 0 || px >= avgPx * 0.998)) {
      anom = {
        type: 'rocket_up',
        priority: held ? 'P1' : 'P2',
        label: '放量急拉',
        badge: '🚀 分时放量急拉',
        level: 'surge',
        deltaPct: +deltaPct.toFixed(2),
        volBurst: +volBurst.toFixed(1),
        refPrice,
        time: nowStr(),
        summary: `近5分钟爆量拉升 +${deltaPct.toFixed(2)}%（分钟量能 ${volBurst.toFixed(1)}×），持仓盯紧压力位锁盈，勿盲目追高`,
      };
    }

    if (!anom) return;

    s._anomaly = { ...anom, at: now };
    const cdKey = `${code6}|${anom.type}`;
    if (_anomCooldown[cdKey] && now - _anomCooldown[cdKey] < ANOM_ALERT_CD_MS) {
      return; // 15 分钟同向去重冷却
    }
    _anomCooldown[cdKey] = now;
    triggered.push({ stock: s, anom });

    const isLiveWatch = checkAShareLiveWatchNow();
    if (!muted || anom.priority === 'P0') {
      pushSystemAlertRecord({
        id: now + Math.random(),
        category: 'anomaly',
        priority: anom.priority,
        anomalyType: anom.type,
        time: anom.time,
        name: s.name || code6,
        code: code6,
        label: anom.label,
        price: px,
        target: anom.refPrice,
        deltaPct: anom.deltaPct,
        volBurst: anom.volBurst,
        summary: anom.summary,
      });

      if (!muted && (anom.priority === 'P0' || anom.priority === 'P1')) {
        if (isLiveWatch && (!highestTone || PRIO_RANK[anom.priority] > PRIO_RANK[highestTone])) {
          highestTone = anom.priority;
        }
        const toastMsg = `${anom.badge} · ${s.name || code6} 现价 ¥${px.toFixed(2)}（${anom.summary}）`;
        if (anom.type === 'rocket_up') toastOk(toastMsg);
        else toastErr(toastMsg);

        if (isLiveWatch && typeof document !== 'undefined') {
          document.title = `${anom.priority === 'P0' ? '🚨' : '🚀'}${s.name || code6} ${anom.label} ${anom.deltaPct > 0 ? '+' : ''}${anom.deltaPct}%`;
        }
        if (isLiveWatch) {
          try {
            if (typeof window !== 'undefined' && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
              new Notification(`${anom.badge}: ${s.name || code6} (¥${px.toFixed(2)})`, {
                body: anom.summary,
              });
            }
          } catch (_) {}
        }
      }
    }
  });

  const leadTriggered = checkLeadingResonanceAlerts(list, { now, deferTone: true });
  if (leadTriggered.length > 0) {
    triggered.push(...leadTriggered);
    if (!muted && (!highestTone || PRIO_RANK.P1 > PRIO_RANK[highestTone])) {
      highestTone = 'P1';
    }
  }

  if (highestTone && !muted) {
    try { playAlertTone(highestTone); } catch (_) {}
  }
  return triggered;
}

/**
 * 3 维及以上主力先导强共振自动推送盘中 P1 提醒流水（零额外网络请求）：
 * - 多头强共振：bullHits >= 3 且 score >= 45（如 压单暗吸 + 横盘OBV新高 + 逆势抗跌弹簧 / 拆单暗吸）
 * - 空头强共振：bearHits >= 3 且 score <= -45（如 托单诱多 + 横盘OBV下沉 + 跟跌不跟涨 / 脉冲砸单）
 * - 同股同向 15 分钟冷却去重；若 15 分钟内由 3 维进一步升级为 4 维满贯共振，允许升档再提醒一次
 */
export function checkLeadingResonanceAlerts(targetPool = null, options = {}) {
  const list = Array.isArray(targetPool) ? targetPool : pool;
  if (!Array.isArray(list) || !list.length) return [];

  const now = typeof options.now === 'number' ? options.now : Date.now();
  const deferTone = Boolean(options.deferTone);
  if (options.resetCooldown) {
    Object.keys(_leadAlertCd).forEach((k) => delete _leadAlertCd[k]);
    saveLeadAlertCd();
  }

  const muted = isAlertMuted();
  const triggered = [];
  let firedAnyP1 = false;

  list.forEach((s) => {
    if (!s) return;
    const code6 = String(s.code || '').replace(/\D/g, '').padStart(6, '0');
    const px = +s.price || 0;
    const pc = +s.prevClose || 0;
    const held = (+s.shares || 0) > 0;
    if (!code6 || !(px > 0) || !(pc > 0)) return;

    if (s._leadResonance && s._leadResonance.at && now - s._leadResonance.at > 12 * 60 * 1000) {
      delete s._leadResonance;
    }

    let lm = null;
    try {
      lm = computeLeadingMomentum(s, now);
    } catch (_) {
      return;
    }
    if (!lm || !lm.ready) return;

    const isBull = (lm.bullHits || 0) >= 3 && lm.score >= 45;
    const isBear = !isBull && (lm.bearHits || 0) >= 3 && lm.score <= -45;
    if (!isBull && !isBear) return;

    const hits = isBull ? lm.bullHits : lm.bearHits;
    const dir = isBull ? 'bull' : 'bear';
    let c = null;
    try { c = calc(s); } catch (_) {}

    const targetPx = isBull ? (c?.inA > 0 ? c.inA : px) : (c?.outA > 0 ? c.outA : px);
    const label = isBull ? `${hits}维先导强共振` : `${hits}维诱多暗出`;
    const badge = isBull
      ? `🔥 P1·${hits}维先导强共振(${lm.scoreTxt})`
      : `🚨 P1·${hits}维诱多暗出(${lm.scoreTxt})`;
    const tagJoin = Array.isArray(lm.tags) && lm.tags.length ? lm.tags.join(' + ') : lm.shortTag;
    const actionHint = isBull
      ? (c?.inA > 0
          ? `（参考低吸 ¥${f2(c.inA)}${c?.tp1 > 0 ? ` / 有效止盈 ¥${f2(c.tp1)}` : ''}）`
          : '')
      : (held && c?.outA > 0
          ? `（持仓盯紧 ¥${f2(c.outA)} 倒T锁盈，严禁低吸）`
          : '（盘口诱多暗出，暂停正T低吸防接盘）');
    const summary = `[${tagJoin}] 先导动能 ${lm.scoreTxt}${actionHint} — ${lm.summary}`;
    const timeStr = getCNClock(now).timeStr;

    const leadAlert = {
      type: isBull ? 'lead_bull_resonance' : 'lead_bear_resonance',
      priority: 'P1',
      dir,
      hits,
      score: lm.score,
      scoreTxt: lm.scoreTxt,
      tags: lm.tags || [],
      label,
      badge,
      targetPx,
      time: timeStr,
      at: now,
      summary,
    };
    s._leadResonance = leadAlert;

    const cdKey = `${code6}|lead_${dir}`;
    if (!shouldFireLeadResonanceAlert(cdKey, hits, now, ANOM_ALERT_CD_MS)) {
      return;
    }

    triggered.push({ stock: s, leadAlert });

    if (!muted) {
      firedAnyP1 = true;
      pushSystemAlertRecord({
        id: now + Math.random(),
        category: 'leading',
        priority: 'P1',
        anomalyType: leadAlert.type,
        leadDir: dir,
        hits,
        leadScore: lm.score,
        leadScoreTxt: lm.scoreTxt,
        tags: lm.tags || [],
        time: timeStr,
        name: s.name || code6,
        code: code6,
        label,
        price: px,
        target: targetPx,
        summary,
      });

      const toastMsg = `${badge} · ${s.name || code6} 现价 ¥${px.toFixed(2)}（${tagJoin}）`;
      if (isBull) toastOk(toastMsg);
      else toastWarn(toastMsg);

      if (typeof document !== 'undefined' && !String(document.title || '').startsWith('🚨')) {
        document.title = `${isBull ? '🔥' : '🎯'}${s.name || code6} ${label} ${lm.scoreTxt}`;
      }
      try {
        if (typeof window !== 'undefined' && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          new Notification(`${badge}: ${s.name || code6} (¥${px.toFixed(2)})`, {
            body: summary,
          });
        }
      } catch (_) {}
    }
  });

  if (firedAnyP1 && !muted && !deferTone) {
    try { playAlertTone('P1'); } catch (_) {}
  }
  return triggered;
}

/* 大盘指数 5 分钟急杀/异动监测（上证 5 分钟跌 ≥0.45% / 创业板 5 分钟跌 ≥0.80%） */
export function checkMarketAlerts(){
  if (!MKT || !Array.isArray(MKT.idx) || !MKT.idx.length) return;
  const now = Date.now();
  const muted = isAlertMuted();
  const hasAnyHolding = Array.isArray(pool) && pool.some((s) => (+s?.shares || 0) > 0);
  const rules = {
    sh000001: { dropThr: -0.45 },
    sz399006: { dropThr: -0.80 },
  };

  MKT.idx.forEach((item) => {
    const rule = rules[item.tc];
    if (!rule || !(item.price > 0)) return;
    const ring = _mktSnapRing[item.tc] || (_mktSnapRing[item.tc] = []);
    if (!ring.length || now - ring[ring.length - 1].at >= 10000) {
      ring.push({ at: now, price: +item.price, chg: +item.chg || 0 });
      while (ring.length > 0 && now - ring[0].at > 8 * 60 * 1000) {
        ring.shift();
      }
    }
    if (ring.length < 2) return;
    const ref = ring.find((pt) => now - pt.at >= 90 * 1000 && now - pt.at <= 360 * 1000) || ring[0];
    if (!ref || now - ref.at < 45 * 1000 || !(ref.price > 0)) return;

    const dPct = ((item.price - ref.price) / ref.price) * 100;
    if (dPct <= rule.dropThr) {
      const cdKey = `${item.tc}|plunge`;
      if (_mktAlertCd[cdKey] && now - _mktAlertCd[cdKey] < 15 * 60 * 1000) return;
      _mktAlertCd[cdKey] = now;
      const prio = hasAnyHolding ? 'P0' : 'P1';
      if (!muted || prio === 'P0') {
        const summary = `${item.label} 5分钟急挫 ${dPct.toFixed(2)}%（现报 ${item.price.toFixed(2)}），谨防泥沙俱下，暂停正T低吸`;
        if (!muted) {
          toastErr(`🚨 大盘急杀预警 · ${summary}`);
          if (checkAShareLiveWatchNow()) {
            try { playAlertTone(prio); } catch (_) {}
          }
        }
        pushSystemAlertRecord({
          id: now + Math.random(),
          category: 'anomaly',
          priority: prio,
          anomalyType: 'market_plunge',
          time: nowStr(),
          name: item.label,
          code: item.tc.replace(/^[a-z]+/, ''),
          label: '大盘急杀',
          price: +item.price,
          target: +ref.price,
          deltaPct: +dPct.toFixed(2),
          summary,
        });
      }
    }
  });
}

/* 盘后/非交易时段一键演练分时异动提醒（交替模拟 P1 放量急拉与 P0 放量跳水，验证顶栏应急红条+三级音效+流水闭环） */
let _simToggle = 0;
export function simulateIntradayAnomaly(targetPool = null){
  const list = Array.isArray(targetPool) && targetPool.length ? targetPool : pool;
  const target = (list || []).find((s) => +s.shares > 0) || (list || [])[0];
  const now = Date.now();
  const isUp = (_simToggle++ % 2) === 0;
  const code6 = target ? String(target.code || '').padStart(6, '0') : '605128';
  const name = target ? (target.name || code6) : '示例标的';
  const px = target && +target.price > 0 ? +target.price : 25.60;
  const deltaPct = isUp ? 2.46 : -2.35;
  const volBurst = isUp ? 3.2 : 2.7;
  const refPrice = +(px / (1 + deltaPct / 100)).toFixed(2);
  const prio = isUp ? 'P1' : 'P0';
  const anom = isUp
    ? {
        type: 'rocket_up',
        priority: 'P1',
        label: '放量急拉',
        badge: '🚀 P1·分时放量急拉(演练)',
        level: 'surge',
        deltaPct,
        volBurst,
        refPrice,
        time: nowStr(),
        at: now,
        isDrill: true,
        summary: `[演练] 近5分钟爆量拉升 +${deltaPct}%（分钟量能 ${volBurst}×），持仓盯紧压力位锁盈`,
      }
    : {
        type: 'waterfall_down',
        priority: 'P0',
        label: '放量跳水',
        badge: '🚨 P0·持仓放量跳水(演练)',
        level: 'danger',
        deltaPct,
        volBurst,
        refPrice,
        time: nowStr(),
        at: now,
        isDrill: true,
        summary: `[演练] 近5分钟放量急跌 ${deltaPct}%（分钟量能 ${volBurst}×），抛压宣泄中严禁接飞刀，优先执行止损防守`,
      };

  if (target) {
    target._anomaly = anom;
  }
  try { playAlertTone(prio, true); } catch (_) {}
  if (isUp) toastOk(`${anom.badge} · ${name} ¥${px.toFixed(2)}`);
  else toastErr(`${anom.badge} · ${name} ¥${px.toFixed(2)}`);

  pushSystemAlertRecord({
    id: now + Math.random(),
    date: todayStr(),
    isDrill: true,
    category: 'anomaly',
    priority: prio,
    anomalyType: anom.type,
    time: anom.time,
    name,
    code: code6,
    label: anom.label,
    price: px,
    target: refPrice,
    deltaPct,
    volBurst,
    summary: anom.summary,
  });
  return { code6, name, anom };
}

/* 盘后/非交易时段一键演练 3 维主力先导强共振 P1 提醒（交替模拟多头暗吸强共振与空头诱多暗出共振） */
let _simLeadToggle = 0;
export function simulateLeadingResonanceAlert(targetPool = null){
  const list = Array.isArray(targetPool) && targetPool.length ? targetPool : pool;
  const target = (list || []).find((s) => +s.shares > 0) || (list || [])[0];
  const now = Date.now();
  const isBull = (_simLeadToggle++ % 2) === 0;
  const code6 = target ? String(target.code || '').padStart(6, '0') : '605128';
  const name = target ? (target.name || code6) : '示例标的';
  const px = target && +target.price > 0 ? +target.price : 25.60;
  let c = null;
  try { if (target) c = calc(target); } catch (_) {}

  const score = isBull ? 84 : -78;
  const scoreTxt = isBull ? '+84' : '-78';
  const tags = isBull
    ? ['🔥 压单暗吸', '🚀 横盘OBV新高', '🛡️ 逆势抗跌弹簧']
    : ['🪤 托单诱多', '⚠️ 横盘OBV下沉', '🥀 跟跌不跟涨'];
  const label = isBull ? '3维先导强共振' : '3维诱多暗出';
  const badge = isBull ? '🔥 P1·3维先导强共振(演练)' : '🚨 P1·3维诱多暗出(演练)';
  const targetPx = isBull ? (c?.inA > 0 ? c.inA : +(px * 0.992).toFixed(2)) : (c?.outA > 0 ? c.outA : +(px * 1.012).toFixed(2));
  const summary = isBull
    ? `[演练][${tags.join(' + ')}] 先导动能 ${scoreTxt}，股价未急拉前主力暗中吃货+能量潮创日内新高（参考低吸 ¥${f2(targetPx)}）`
    : `[演练][${tags.join(' + ')}] 先导动能 ${scoreTxt}，下方垫大托单护盘而内盘与OBV同步暗出（盯紧 ¥${f2(targetPx)} 倒T锁盈）`;
  const leadAlert = {
    type: isBull ? 'lead_bull_resonance' : 'lead_bear_resonance',
    priority: 'P1',
    dir: isBull ? 'bull' : 'bear',
    hits: 3,
    score,
    scoreTxt,
    tags,
    label,
    badge,
    targetPx,
    time: nowStr(),
    at: now,
    isDrill: true,
    summary,
  };

  if (target) {
    target._leadResonance = leadAlert;
  }
  try { playAlertTone('P1', true); } catch (_) {}
  if (isBull) toastOk(`${badge} · ${name} ¥${px.toFixed(2)}（${scoreTxt}）`);
  else toastWarn(`${badge} · ${name} ¥${px.toFixed(2)}（${scoreTxt}）`);

  pushSystemAlertRecord({
    id: now + Math.random(),
    date: todayStr(),
    isDrill: true,
    category: 'leading',
    priority: 'P1',
    anomalyType: leadAlert.type,
    leadDir: leadAlert.dir,
    hits: 3,
    leadScore: score,
    leadScoreTxt: scoreTxt,
    tags,
    time: leadAlert.time,
    name,
    code: code6,
    label,
    price: px,
    target: targetPx,
    summary,
  });
  return { code6, name, leadAlert };
}

/* 持仓与做T降本核算：从台账 LOG 真实聚合该标的累计已实现做T净收益与笔数 */
export function tRealOf(code, logsOverride = null){
  const code6 = String(code || '').replace(/\D/g, '').padStart(6, '0');
  if (!code6 || code6 === '000000') return { sum: 0, n: 0 };
  const logs = Array.isArray(logsOverride) ? logsOverride : LOG;
  if (!Array.isArray(logs) || !logs.length) return { sum: 0, n: 0 };

  const nonTDirs = new Set(['买入建仓', '买入加仓', '直接买入', '直接卖出', '清仓卖出', '尾盘买入', '尾盘平仓']);
  let sum = 0, n = 0;
  logs.forEach(r => {
    if (!r) return;
    const rCode = String(r.code || '').replace(/\D/g, '').padStart(6, '0');
    const matched = (rCode && rCode !== '000000' && rCode === code6) || String(r.stock || '').includes(code6);
    if (!matched) return;

    const dir = String(r.dir || '');
    const isT = dir === '正T' || dir === '倒T' || dir === '做T' ||
      (+r.buy > 0 && +r.sell > 0 && !nonTDirs.has(dir));
    if (!isT) return;

    const netVal = (r.net !== undefined && r.net !== null && r.net !== '')
      ? Number(r.net)
      : (() => {
          const b = +r.buy || 0, s = +r.sell || 0, q = +r.qty || 0;
          const { totalFee } = calculateAShareFees({ side: 'round', buyAmt: b * q, sellAmt: s * q });
          return Math.round(((s - b) * q - totalFee) * 100) / 100;
        })();
    if (Number.isFinite(netVal)) {
      sum += netVal;
      n += 1;
    }
  });
  return { sum: Math.round(sum * 100) / 100, n };
}

export function posCalc(s){
  const px   = +s.price || 0;
  const cost = +s.cost  || 0;
  const sh   = Math.round(+s.shares || 0);
  const pc   = +s.prevClose || 0;
  const cap  = Math.round(+s.cap || 0);

  const curMkt  = px * sh;
  const mkt     = curMkt;
  const costAmt = cost * sh;
  const floatPL = sh ? (px - cost) * sh : 0;
  const floatPct= (sh && cost) ? (px - cost)/cost*100 : null;
  const dayPL   = (sh && pc) ? (px - pc) * sh : null;
  const dayPct  = pc ? (px - pc)/pc*100 : null;

  const t = tRealOf(s.code);
  const tPerShare = (sh && t.n) ? t.sum/sh : null;
  const tBudget = cap > 0 ? Math.round(cap*0.3) : (sh ? Math.round(sh*0.3*px) : 0);

  return { px, cost, sh, cap, curMkt, mkt, costAmt, floatPL, floatPct, dayPL, dayPct,
           tReal:t.sum, tCount:t.n, tPerShare,
           costNoT: tPerShare!==null ? cost + tPerShare : null,
           tBudget, hasPos: sh > 0,
           aboveCost: (sh && cost) ? px > cost : null };
}

/* 判断当前是否处于 A 股盘中连续竞价交易时段（交易日北京时间 09:30-11:30, 13:00-15:00，自动跳过法定节假日） */
export function isAShareTradingNow(now = new Date()) {
  return checkAShareTradingNow(now);
}

/* 判断当前是否处于 A 股早盘/尾盘集合竞价时段 */
export function isAShareAuctionNow(now = new Date()) {
  return checkAShareAuctionNow(now);
}

/* 判断当前是否处于 A 股盘口实时盯盘时段（含 09:15-09:29 集合竞价 + 连续竞价） */
export function isAShareLiveWatchNow(now = new Date()) {
  return checkAShareLiveWatchNow(now);
}

/**
 * 构建分时逐分钟累计带方向能量潮序列（Intraday OBV + EMA10 + 近15分窄幅箱体识别）
 * 同时服务于主力先导动能引擎与分时图「分时OBV」副图绘制
 */
export function buildIntradayObvSeries(pts = [], prevClose = 0, fallbackAvg = 0, is20cm = false) {
  if (!Array.isArray(pts) || !pts.length) {
    return {
      obv: [],
      ema10: [],
      priorMax: 0,
      priorMin: 0,
      boxAmpPct: null,
      isTightBox: false,
      obvNewHigh: false,
      obvNewLow: false,
      winObvNetRatio: 0,
    };
  }
  const pc = +prevClose || +pts[0]?.price || 0;
  const obv = [];
  let lastDir = (+pts[0]?.price || pc) >= pc ? 1 : -1;
  let cum =
    (+pts[0]?.vol || 0) * ((+pts[0]?.price || pc) > pc ? 1 : (+pts[0]?.price || pc) < pc ? -1 : 0);
  obv.push(cum);
  for (let i = 1; i < pts.length; i++) {
    const pCur = +pts[i]?.price || 0;
    const pPrev = +pts[i - 1]?.price || 0;
    const dp = pCur - pPrev;
    let dir = 0;
    if (dp > 0.0001) {
      dir = 1;
      lastDir = 1;
    } else if (dp < -0.0001) {
      dir = -1;
      lastDir = -1;
    } else {
      const refAvg = +pts[i]?.avg || fallbackAvg || pc;
      dir = pCur >= refAvg ? (lastDir >= 0 ? 0.45 : 0.2) : lastDir <= 0 ? -0.45 : -0.2;
    }
    cum += dir * (+pts[i]?.vol || 0);
    obv.push(cum);
  }

  const ema10 = emaArr(obv, 10);
  const W = Math.min(15, pts.length);
  const win = pts.slice(-W);
  const validWinPx = win.map((p) => +p.price || 0).filter((v) => v > 0);
  const boxHi = validWinPx.length ? Math.max(...validWinPx) : pc;
  const boxLo = validWinPx.length ? Math.min(...validWinPx) : pc;
  const boxAmpPct = boxLo > 0 ? +(((boxHi - boxLo) / boxLo) * 100).toFixed(2) : 99;
  const tightLimit = is20cm ? 1.85 : 1.25;
  const isTightBox = pts.length >= 18 && boxAmpPct <= tightLimit;

  const curObv = obv[obv.length - 1];
  const winStartObv = obv[Math.max(0, obv.length - W)];
  const priorSlice = obv.slice(0, Math.max(1, obv.length - 5));
  const priorMax = Math.max(...priorSlice);
  const priorMin = Math.min(...priorSlice);
  const winVolSum = win.reduce((a, p) => a + (+p.vol || 0), 0);
  const winObvNetRatio = winVolSum > 0 ? (curObv - winStartObv) / winVolSum : 0;
  const obvNewHigh = pts.length >= 18 && curObv >= priorMax && curObv > winStartObv;
  const obvNewLow = pts.length >= 18 && curObv <= priorMin && curObv < winStartObv;

  return {
    obv,
    ema10,
    priorMax,
    priorMin,
    boxHi,
    boxLo,
    boxAmpPct,
    isTightBox,
    obvNewHigh,
    obvNewLow,
    winObvNetRatio,
  };
}

/**
 * 09:15–09:25 早盘集合竞价 / 14:57–15:00 尾盘集合竞价未匹配量与弱转强抢筹先导识别
 * 兼容腾讯 Level-1 竞价结构（买一价===卖一价=参考匹配价，买二量/卖二量=未匹配剩余挂单）及定盘后弱转强延续
 */
export function computeAuctionSignalLead(s, nowDate = new Date()) {
  if (!s) return { type: 'NONE', tag: '', score: 0, desc: '', netUnmatchedLots: 0 };
  const book5 = s._book5 || s._k?.rt?.min?.book5 || null;
  const pc = +(book5?.prevClose || s.prevClose || 0);
  const px = +(book5?.price || s.price || pc);
  const open = +s.open || 0;
  if (!(pc > 0)) return { type: 'NONE', tag: '', score: 0, desc: '', netUnmatchedLots: 0 };

  const mins = getCNClock(nowDate).mins;
  const b1 = book5?.bids?.[0];
  const b2 = book5?.bids?.[1];
  const a1 = book5?.asks?.[0];
  const a2 = book5?.asks?.[1];

  // 1) 实时集合竞价撮合阶段特征：交易日且买一价 === 卖一价 > 0
  const inLiveAuction = Boolean(
    isAShareTradeDay(nowDate) && b1 && a1 && b1.price > 0 && a1.price > 0 && Math.abs(b1.price - a1.price) <= 0.001
  );
  if (inLiveAuction) {
    const indPx = b1.price;
    const indGapPct = ((indPx - pc) / pc) * 100;
    const unmatchedBuy =
      b2 && b2.vol > 0 && !(b2.price > 0) ? b2.vol : Math.max(0, (b1.vol || 0) - (a1.vol || 0));
    const unmatchedSell =
      a2 && a2.vol > 0 && !(a2.price > 0) ? a2.vol : Math.max(0, (a1.vol || 0) - (b1.vol || 0));
    const netUnmatchedLots = unmatchedBuy - unmatchedSell;
    const isNoCancelLock = (mins >= 560 && mins <= 566) || (mins >= 897 && mins <= 901);
    const isTailAuction = mins >= 896 && mins <= 901;
    // 按金额标准化未匹配净单门槛（至少约 30 万元，高价股不漏报、低价股防噪音）
    const minAucLots = Math.max(80, Math.min(1200, Math.round(300000 / Math.max(1, indPx * 100))));

    if (netUnmatchedLots >= minAucLots && indGapPct >= 0.4) {
      return {
        type: isTailAuction ? 'TAIL_AUCTION_RUSH' : 'AUCTION_UNMATCH_BUY',
        tag: isTailAuction
          ? '🌆 尾盘竞价抢筹'
          : isNoCancelLock
          ? '🌅 09:20锁单抢筹'
          : '🌅 竞价试盘抢筹',
        score: isNoCancelLock ? 30 : 18,
        netUnmatchedLots,
        desc: `竞价匹配价¥${f2(indPx)}(${indGapPct >= 0 ? '+' : ''}${indGapPct.toFixed(2)}%)，未匹配净买单+${netUnmatchedLots}手${isNoCancelLock ? '(不可撤单真金挂买)' : '(09:20前留意撤单)'}`,
      };
    }
    if (netUnmatchedLots <= -minAucLots && indGapPct <= -0.4) {
      return {
        type: 'AUCTION_UNMATCH_SELL',
        tag: isNoCancelLock ? '🚨 09:20未匹配核压' : '⚠️ 竞价未匹配卖压',
        score: isNoCancelLock ? -30 : -18,
        netUnmatchedLots,
        desc: `竞价匹配价¥${f2(indPx)}(${indGapPct.toFixed(2)}%)，未匹配净卖单${netUnmatchedLots}手压制`,
      };
    }
  }

  // 2) 09:25 定盘及盘中延续：昨弱今爆量高开「弱转强」 vs 昨强今低开「强转弱」
  if (open > 0) {
    const openGapPct = ((open - pc) / pc) * 100;
    const prevChg = s.prevChg !== undefined ? +s.prevChg : null;
    const wasWeakPrev = Boolean(s.hadPrevBroken || (prevChg !== null && prevChg <= -1.8));
    const pts = Array.isArray(s._rtPts) && s._rtPts.length ? s._rtPts : s._lastSessionPts || [];
    let openBarSharePct = 0;
    if (pts.length > 0 && Array.isArray(s._ks) && s._ks.length >= 6) {
      const histVols = s._ks.slice(-6, -1).map((k) => +k.vol || 0).filter((v) => v > 0);
      const avgDayVol5 = histVols.length ? histVols.reduce((a, b) => a + b, 0) / histVols.length : 0;
      if (avgDayVol5 > 0) {
        openBarSharePct = ((+pts[0]?.vol || 0) / avgDayVol5) * 100;
      }
    }
    const hasStrongOpenVol = (+s.vr || 0) >= 1.65 || openBarSharePct >= 3.8;
    if (
      wasWeakPrev &&
      openGapPct >= 1.2 &&
      openGapPct <= 6.2 &&
      hasStrongOpenVol &&
      px >= open * 0.992
    ) {
      const earlyWeight = mins <= 615 ? 26 : 15;
      return {
        type: 'WEAK_TO_STRONG',
        tag: '🌅 竞价弱转强',
        score: earlyWeight,
        netUnmatchedLots: 0,
        desc: `昨弱分歧后今竞价爆量高开+${openGapPct.toFixed(2)}%且稳守开盘承接，主力弱转强抢筹`,
      };
    }
    if (prevChg !== null && prevChg >= 3.0 && openGapPct <= -1.6 && px <= open * 1.004) {
      return {
        type: 'STRONG_TO_WEAK',
        tag: '⚠️ 竞价强转弱',
        score: mins <= 615 ? -24 : -14,
        netUnmatchedLots: 0,
        desc: `昨日强势但今日竞价低开${openGapPct.toFixed(2)}%且受制开盘价，短线资金兑现分歧`,
      };
    }
  }

  return { type: 'NONE', tag: '', score: 0, desc: '', netUnmatchedLots: 0 };
}

/**
 * 实时主力先导动能四维引擎（零额外请求，输出 -100 ~ +100 双向评分）：
 * 1) 五档盘口 × 内外盘增量欺骗识别：「🔥 压单暗吸」 vs 「🪤 托单诱多」
 * 2) 分时窄幅横盘 × Intraday OBV 能量潮先行：「🚀 横盘OBV新高」 vs 「⚠️ 横盘OBV下沉」
 * 3) 大盘急跌逆势抗跌弹簧（独立 Alpha 锁仓先导）：「🛡️ 逆势抗跌弹簧」 vs 「🥀 跟跌不跟涨」
 * 4) 09:20–09:25 竞价未匹配抢筹/弱转强 + 盘中逐笔拆单脉冲暗吸：「🌅 锁单抢筹/弱转强」 & 「🕵️ 拆单暗吸/脉冲吃单」
 */
export function computeLeadingMomentum(s, now = Date.now()) {
  if (!s || (!(s.price > 0) && !(s.prevClose > 0))) {
    return {
      ready: false,
      score: 0,
      scoreTxt: '0',
      level: 'neutral',
      shortTag: '同步中',
      badge: '—',
      orderType: 'NONE',
      obvType: 'NONE',
      alphaType: 'NONE',
      pulseType: 'NONE',
      orderTag: '',
      obvTag: '',
      alphaTag: '',
      pulseTag: '',
      tags: [],
      summary: '等待实时五档与分时数据同步',
      hasNotableSignal: false,
    };
  }

  const code6 = String(s.code || '').replace(/\D/g, '').padStart(6, '0');
  const is20cm = code6.startsWith('30') || code6.startsWith('68');
  const book5 = s._book5 || s._k?.rt?.min?.book5 || null;
  const px = +(book5?.price || s.price || s.prevClose || 0);
  const pc = +(book5?.prevClose || s.prevClose || px);
  const avgPx = +s.avg || 0;

  // ---- 引擎 1：五档盘口厚度与内外盘主动增量背离 ----
  const outer = +(book5?.outer ?? s.outer ?? 0);
  const inner = +(book5?.inner ?? s.inner ?? 0);
  const ring = (_flowRingDay === todayStr() && _flowRing[code6]) ? _flowRing[code6] : [];

  let dOuter = 0;
  let dInner = 0;
  let dPxPct = 0;
  let isIncremental = false;
  const minIncrLots = Math.max(10, Math.min(120, Math.round(50000 / Math.max(1, (px || pc || 10) * 100))));
  if (ring.length >= 2) {
    const lastSnap = ring[ring.length - 1];
    const refSnap =
      ring.find((pt) => now - pt.at >= 25 * 1000 && now - pt.at <= 360 * 1000) || ring[0];
    if (refSnap && lastSnap && lastSnap.outer >= refSnap.outer && lastSnap.inner >= refSnap.inner) {
      dOuter = Math.max(0, lastSnap.outer - refSnap.outer);
      dInner = Math.max(0, lastSnap.inner - refSnap.inner);
      if (refSnap.price > 0) {
        dPxPct = ((px - refSnap.price) / refSnap.price) * 100;
      }
      if (dOuter + dInner >= minIncrLots) {
        isIncremental = true;
      }
    }
  }

  const flowTotal = isIncremental ? dOuter + dInner : outer + inner;
  const activeBuyLots = isIncremental ? dOuter : outer;
  const flowImb = flowTotal > 0 ? (isIncremental ? dOuter - dInner : outer - inner) / flowTotal : 0;
  const buyShare = flowTotal > 0 ? Math.round((activeBuyLots / flowTotal) * 100) : 50;

  const weiBi = book5 ? (+book5.weiBi || 0) : 0;
  const wallThr = book5?.wallThreshold || 999999;
  const maxAskWall = book5?.asks ? Math.max(0, ...book5.asks.map((a) => +a.vol || 0)) : 0;
  const maxBidWall = book5?.bids ? Math.max(0, ...book5.bids.map((b) => +b.vol || 0)) : 0;
  const hasAskWall = Boolean(book5 && (maxAskWall >= wallThr || weiBi <= -22));
  const hasBidWall = Boolean(book5 && (maxBidWall >= wallThr || weiBi >= 22));

  let orderType = 'NEUTRAL';
  let orderTag = '';
  let orderScore = 0;
  let orderDesc = '';

  if (book5?.sealType === 'UP') {
    orderType = 'SEAL_UP';
    orderTag = '🔥 封板锁筹';
    orderScore = 58;
    orderDesc = `涨停买一封单 ${book5.sealVol} 手锁住筹码`;
  } else if (book5?.sealType === 'DOWN') {
    orderType = 'SEAL_DOWN';
    orderTag = '❄️ 跌停核封';
    orderScore = -58;
    orderDesc = `跌停卖一封单 ${book5.sealVol} 手压制流动性`;
  } else if (
    hasAskWall &&
    weiBi <= -12 &&
    flowImb >= (isIncremental ? 0.15 : 0.08) &&
    dPxPct >= -0.45 &&
    (avgPx <= 0 || px >= avgPx * 0.992)
  ) {
    orderType = 'STEALTH_BUY';
    orderTag = '🔥 压单暗吸';
    orderScore = Math.min(
      52,
      Math.round(30 + Math.min(12, Math.abs(weiBi) * 0.2) + Math.min(10, flowImb * 28))
    );
    orderDesc = `上方卖盘压单(委比${weiBi.toFixed(0)}%)制造抛压假象，${isIncremental ? '近期增量' : '盘中'}外盘占比${buyShare}%暗中吃货`;
  } else if (
    hasBidWall &&
    weiBi >= 12 &&
    flowImb <= (isIncremental ? -0.15 : -0.08) &&
    dPxPct <= 0.45
  ) {
    orderType = 'TRAP_SELL';
    orderTag = '🪤 托单诱多';
    orderScore = -Math.min(
      52,
      Math.round(30 + Math.min(12, Math.abs(weiBi) * 0.2) + Math.min(10, Math.abs(flowImb) * 28))
    );
    orderDesc = `下方垫大托单(委比+${weiBi.toFixed(0)}%)护盘诱多，${isIncremental ? '近期增量' : '盘中'}内盘砸盘占比${100 - buyShare}%暗中派发`;
  } else if (flowImb >= (isIncremental ? 0.22 : 0.14) && (avgPx <= 0 || px >= avgPx * 0.995)) {
    orderType = 'SWEEP_BUY';
    orderTag = isIncremental ? '⚡ 增量扫货' : '⚡ 外盘抢筹';
    orderScore = Math.min(38, Math.round(16 + flowImb * 40 + Math.max(0, weiBi * 0.08)));
    orderDesc = `${isIncremental ? '近期增量' : '全天'}主动外盘占比 ${buyShare}%，买力持续向上扫单`;
  } else if (flowImb <= (isIncremental ? -0.22 : -0.14)) {
    orderType = 'DUMP_SELL';
    orderTag = isIncremental ? '🌊 增量砸盘' : '🌊 内盘宣泄';
    orderScore = Math.max(-38, Math.round(-16 + flowImb * 40 + Math.min(0, weiBi * 0.08)));
    orderDesc = `${isIncremental ? '近期增量' : '全天'}主动内盘占比 ${100 - buyShare}%，卖盘主动向下砸档`;
  } else if (flowTotal > 0 || book5) {
    orderScore = Math.round(flowImb * 22 + weiBi * 0.07);
    orderDesc = book5
      ? `委比${weiBi >= 0 ? '+' : ''}${weiBi.toFixed(0)}% · 主动外盘${buyShare}%`
      : `主动外盘占比 ${buyShare}%`;
  }

  // ---- 引擎 2：分时窄幅横盘 × Intraday OBV 能量潮先行新高/背离 ----
  const pts =
    Array.isArray(s._rtPts) && s._rtPts.length >= 12
      ? s._rtPts
      : Array.isArray(s._k?.rt?.min?.pts) && s._k.rt.min.pts.length >= 12
      ? s._k.rt.min.pts
      : Array.isArray(s._lastSessionPts) && s._lastSessionPts.length >= 12
      ? s._lastSessionPts
      : [];

  let obvType = 'NEUTRAL';
  let obvTag = '';
  let obvScore = 0;
  let obvDesc = '';
  let boxAmpPct = null;
  let obvNewHigh = false;

  if (pts.length >= 18) {
    const obvInfo = buildIntradayObvSeries(pts, pc, avgPx, is20cm);
    boxAmpPct = obvInfo.boxAmpPct;
    obvNewHigh = obvInfo.obvNewHigh;
    const { isTightBox, obvNewLow, winObvNetRatio, boxHi } = obvInfo;
    const prior = pts.slice(0, -15);
    const priorPxMax = prior.length ? Math.max(...prior.map((p) => +p.price || 0)) : boxHi;
    const lastPt = pts[pts.length - 1];
    const lastAvg = +lastPt.avg || avgPx || pc;

    if (
      isTightBox &&
      lastPt.price >= lastAvg * 0.994 &&
      lastPt.price <= priorPxMax * 1.005 &&
      ((obvNewHigh && winObvNetRatio >= 0.18) || winObvNetRatio >= 0.34)
    ) {
      obvType = 'OBV_COIL_HIGH';
      obvTag = obvNewHigh ? '🚀 横盘OBV新高' : '🚀 窄幅蓄势吸筹';
      obvScore = Math.min(
        46,
        Math.round(28 + (obvNewHigh ? 8 : 0) + Math.min(10, winObvNetRatio * 20))
      );
      obvDesc = `近15分窄幅横盘(${boxAmpPct.toFixed(2)}%)站稳均线，分时OBV${obvNewHigh ? '先行创日内新高' : '持续净流入'}蓄势`;
    } else if (isTightBox && ((obvNewLow && winObvNetRatio <= -0.18) || winObvNetRatio <= -0.34)) {
      obvType = 'OBV_COIL_DROP';
      obvTag = '⚠️ 横盘OBV下沉';
      obvScore = -Math.min(
        44,
        Math.round(28 + (obvNewLow ? 8 : 0) + Math.min(8, Math.abs(winObvNetRatio) * 20))
      );
      obvDesc = `近15分股价窄幅横盘(${boxAmpPct.toFixed(2)}%)，但分时OBV暗中下台阶净流出`;
    } else if (!isTightBox && lastPt.price >= priorPxMax * 0.997 && winObvNetRatio <= -0.15) {
      obvType = 'OBV_TOP_DIV';
      obvTag = '⚠️ 冲高OBV背离';
      obvScore = -22;
      obvDesc = '现价贴近日内高点但近15分OBV净流出，量能未同步跟进';
    } else {
      obvScore = Math.round(
        Math.max(
          -18,
          Math.min(18, winObvNetRatio * 30 + (obvNewHigh && lastPt.price >= lastAvg ? 5 : 0))
        )
      );
      if (obvScore >= 12) {
        obvTag = '📈 OBV抬升';
        obvDesc = '近15分钟分时能量潮OBV稳步净流入';
      } else if (obvScore <= -12) {
        obvTag = '📉 OBV回落';
        obvDesc = '近15分钟分时能量潮OBV偏净流出';
      }
    }
  }

  // ---- 引擎 3：大盘急跌「逆势抗跌弹簧（独立 Alpha 锁仓先导）」 vs 大盘反弹「跟跌不跟涨」 ----
  let alphaType = 'NEUTRAL';
  let alphaTag = '';
  let alphaScore = 0;
  let alphaDesc = '';
  let alphaPct = null;

  const bmInfo = benchmarkIndexForStock(code6);
  const bench =
    s._k?.rt?.min?.bench ||
    s._benchData ||
    (_benchMinCache[bmInfo.tcode] ? _benchMinCache[bmInfo.tcode].data : null);

  if (pts.length >= 12 && bench && Array.isArray(bench.pts) && bench.pts.length >= 12 && bench.prev > 0) {
    const bMap = {};
    bench.pts.forEach((bp) => {
      if (bp && bp.t && bp.price > 0) bMap[bp.t] = +bp.price;
    });
    const aligned = [];
    pts.forEach((p) => {
      if (p && p.price > 0 && bMap[p.t] > 0) {
        aligned.push({ t: p.t, sp: +p.price, sa: +p.avg || avgPx || pc, bp: bMap[p.t] });
      }
    });
    if (aligned.length >= 11) {
      const lastA = aligned[aligned.length - 1];
      const sDayPct = ((lastA.sp - pc) / pc) * 100;
      const bDayPct = ((lastA.bp - bench.prev) / bench.prev) * 100;
      alphaPct = +(sDayPct - bDayPct).toFixed(2);

      let bestWin = 10;
      let bWavePct = 0;
      let sWavePct = 0;
      [10, 18].forEach((w) => {
        if (aligned.length > w) {
          const ref = aligned[aligned.length - 1 - w];
          const bw = ((lastA.bp - ref.bp) / ref.bp) * 100;
          if (Math.abs(bw) > Math.abs(bWavePct)) {
            bestWin = w;
            bWavePct = bw;
            sWavePct = ((lastA.sp - ref.sp) / ref.sp) * 100;
          }
        }
      });
      const waveAlpha = sWavePct - bWavePct;
      const bName = bench.name || bmInfo.name || '大盘';
      const dropThr = is20cm ? -0.35 : -0.22;
      const riseThr = is20cm ? 0.35 : 0.22;

      if (
        (bWavePct <= dropThr &&
          sWavePct >= -0.08 &&
          waveAlpha >= (is20cm ? 0.45 : 0.3) &&
          lastA.sp >= lastA.sa * 0.995) ||
        (bDayPct <= (is20cm ? -0.75 : -0.45) &&
          bWavePct <= -0.06 &&
          sDayPct >= 0.15 &&
          alphaPct >= (is20cm ? 1.1 : 0.75) &&
          lastA.sp >= lastA.sa * 0.997)
      ) {
        alphaType = 'ALPHA_SPRING';
        alphaTag = '🛡️ 逆势抗跌弹簧';
        alphaScore = Math.min(
          34,
          Math.round(22 + Math.min(12, Math.max(waveAlpha, alphaPct * 0.45) * 12))
        );
        alphaDesc =
          bWavePct <= dropThr
            ? `${bName}近${bestWin}分回落${bWavePct.toFixed(2)}%而该股逆势${sWavePct >= 0 ? '+' : ''}${sWavePct.toFixed(2)}%(超额+${waveAlpha.toFixed(2)}%)稳守均线，主力暗中锁仓护盘`
            : `${bName}走弱(${bDayPct.toFixed(2)}%)而该股独立红盘稳守均线(超额+${alphaPct.toFixed(2)}%)，具备率先领涨弹性`;
      } else if (
        (bWavePct >= riseThr &&
          sWavePct <= -0.12 &&
          waveAlpha <= (is20cm ? -0.48 : -0.34) &&
          lastA.sp < lastA.sa * 0.998) ||
        (bDayPct >= (is20cm ? 0.75 : 0.45) &&
          sDayPct <= -0.35 &&
          alphaPct <= (is20cm ? -1.1 : -0.8) &&
          lastA.sp < lastA.sa * 0.997)
      ) {
        alphaType = 'ALPHA_LAGGARD';
        alphaTag = '🥀 跟跌不跟涨';
        alphaScore = -Math.min(
          32,
          Math.round(20 + Math.min(12, Math.abs(Math.min(waveAlpha, alphaPct * 0.45)) * 10))
        );
        alphaDesc =
          bWavePct >= riseThr
            ? `${bName}近${bestWin}分反弹+${bWavePct.toFixed(2)}%而该股掉队(${sWavePct.toFixed(2)}%)受制均线，主动承接匮乏`
            : `${bName}走强(+${bDayPct.toFixed(2)}%)而该股逆势阴跌(${sDayPct.toFixed(2)}%)明显跑输基准`;
      }
    }
  }

  // ---- 引擎 4：集合竞价未匹配抢筹/弱转强 + 盘中逐笔拆单脉冲暗吸/派发 ----
  let pulseType = 'NEUTRAL';
  let pulseTag = '';
  let pulseScore = 0;
  let pulseDesc = '';

  const aucLead = computeAuctionSignalLead(s, new Date(now));
  const ddRecs = Array.isArray(s._dd?.raw?.recs) ? s._dd.raw.recs : null;

  if (ddRecs && ddRecs.length >= 12) {
    const winRecs = ddRecs.slice(-Math.min(80, ddRecs.length));
    const splitClips = winRecs.filter(
      (r) => r && (r.dir === 'B' || r.dir === 'S') && +r.amt >= 100000 && +r.amt <= 950000
    );
    let bCnt = 0;
    let sCnt = 0;
    let bAmt = 0;
    let sAmt = 0;
    const bLotFreq = {};
    splitClips.forEach((r) => {
      if (r.dir === 'B') {
        bCnt += 1;
        bAmt += +r.amt;
        const roundedLot = Math.round((+r.vol || 0) / 10) * 10;
        if (roundedLot >= 50) bLotFreq[roundedLot] = (bLotFreq[roundedLot] || 0) + 1;
      } else {
        sCnt += 1;
        sAmt += +r.amt;
      }
    });
    const totSplitAmt = bAmt + sAmt;
    const hasAlgoUniformLot = Object.values(bLotFreq).some((cnt) => cnt >= 3);
    if (bCnt >= 5 && totSplitAmt > 0 && bAmt / totSplitAmt >= 0.72) {
      pulseType = 'SPLIT_BUY_PULSE';
      pulseTag = `🕵️ 拆单暗吸(${bCnt}笔)`;
      pulseScore = hasAlgoUniformLot ? 28 : 24;
      pulseDesc = `逐笔检出近期${bCnt}笔10-95万中大买单密集拆单扫货(买占比${Math.round((bAmt / totSplitAmt) * 100)}%${hasAlgoUniformLot ? '·等手数算法单' : ''})`;
    } else if (sCnt >= 5 && totSplitAmt > 0 && sAmt / totSplitAmt >= 0.72) {
      pulseType = 'SPLIT_SELL_PULSE';
      pulseTag = `🕵️ 拆单派发(${sCnt}笔)`;
      pulseScore = -26;
      pulseDesc = `逐笔检出近期${sCnt}笔10-95万中大卖单连续拆单砸盘(卖占比${Math.round((sAmt / totSplitAmt) * 100)}%)`;
    }
  }

  // 若未点开逐笔明细，零额外请求复用 _flowRing 连续脉冲吃单/砸单检测
  if (pulseType === 'NEUTRAL' && ring.length >= 4) {
    const activeSteps = [];
    for (let i = 1; i < ring.length; i++) {
      const so = Math.max(0, ring[i].outer - ring[i - 1].outer);
      const si = Math.max(0, ring[i].inner - ring[i - 1].inner);
      if (so + si >= 15) {
        activeSteps.push({ so, si, p0: ring[i - 1].price, p1: ring[i].price });
      }
    }
    const tailSteps = activeSteps.slice(-4);
    if (tailSteps.length >= 3) {
      const buyStreak = tailSteps.filter((st) => st.so >= Math.max(12, st.si * 1.7)).length;
      const sellStreak = tailSteps.filter((st) => st.si >= Math.max(12, st.so * 1.7)).length;
      const spanPxPct =
        tailSteps[0].p0 > 0
          ? Math.abs((tailSteps[tailSteps.length - 1].p1 - tailSteps[0].p0) / tailSteps[0].p0) * 100
          : 0;
      if (buyStreak >= 3 && spanPxPct <= 0.85) {
        pulseType = 'FLOW_PULSE_BUY';
        pulseTag = '🕵️ 连续脉冲吃单';
        pulseScore = 18;
        pulseDesc = '盘口连续多拍主动外盘脉冲式隐蔽吃单，股价未急拉而筹码持续集中';
      } else if (sellStreak >= 3) {
        pulseType = 'FLOW_PULSE_SELL';
        pulseTag = '🕵️ 连续脉冲砸单';
        pulseScore = -18;
        pulseDesc = '盘口连续多拍主动内盘脉冲式砸向买档，暗中派发迹象明显';
      }
    }
  }

  // 融合竞价先导（在竞价期或无逐笔脉冲时直接展示，同向则叠加）
  if (aucLead.type !== 'NONE') {
    if (pulseType === 'NEUTRAL') {
      pulseType = aucLead.type;
      pulseTag = aucLead.tag;
      pulseScore = aucLead.score;
      pulseDesc = aucLead.desc;
    } else if (Math.sign(aucLead.score) === Math.sign(pulseScore)) {
      pulseScore = Math.max(-34, Math.min(34, pulseScore + Math.round(aucLead.score * 0.5)));
      pulseDesc = `${aucLead.desc}；${pulseDesc}`;
    }
  }

  // ---- 四维先导共振合成 ----
  const bullHits = [
    orderType === 'STEALTH_BUY',
    obvType === 'OBV_COIL_HIGH',
    alphaType === 'ALPHA_SPRING',
    pulseScore >= 18,
  ].filter(Boolean).length;
  const bearHits = [
    orderType === 'TRAP_SELL',
    obvType === 'OBV_COIL_DROP' || obvType === 'OBV_TOP_DIV',
    alphaType === 'ALPHA_LAGGARD',
    pulseScore <= -18,
  ].filter(Boolean).length;

  let score = orderScore + obvScore + alphaScore + pulseScore;
  if (bullHits >= 2) score += (bullHits - 1) * 10;
  if (bearHits >= 2) score -= (bearHits - 1) * 10;
  score = Math.max(-100, Math.min(100, Math.round(score)));

  const level =
    score >= 45
      ? 'strong_bull'
      : score >= 18
      ? 'bull'
      : score <= -45
      ? 'strong_bear'
      : score <= -18
      ? 'bear'
      : 'neutral';

  const tags = [orderTag, obvTag, alphaTag, pulseTag].filter(
    (v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx
  );

  let shortTag = '⚖️ 多空均衡';
  if (bullHits >= 3) {
    shortTag = `🔥 ${bullHits}维先导强共振`;
  } else if (bearHits >= 3) {
    shortTag = `🚨 ${bearHits}维诱多暗出`;
  } else if (orderType === 'STEALTH_BUY' && obvType === 'OBV_COIL_HIGH') {
    shortTag = '🔥 暗吸+OBV先行';
  } else if (orderType === 'STEALTH_BUY' && alphaType === 'ALPHA_SPRING') {
    shortTag = '🔥 暗吸+抗跌弹簧';
  } else if (obvType === 'OBV_COIL_HIGH' && alphaType === 'ALPHA_SPRING') {
    shortTag = '🛡️ 抗跌+OBV先行';
  } else if (orderType === 'TRAP_SELL' && (obvType === 'OBV_COIL_DROP' || alphaType === 'ALPHA_LAGGARD')) {
    shortTag = '🚨 诱多+暗出掉队';
  } else if (
    orderType === 'STEALTH_BUY' ||
    orderType === 'TRAP_SELL' ||
    orderType === 'SEAL_UP' ||
    orderType === 'SEAL_DOWN'
  ) {
    shortTag = orderTag;
  } else if (alphaType === 'ALPHA_SPRING' || alphaType === 'ALPHA_LAGGARD') {
    shortTag = alphaTag;
  } else if (obvType === 'OBV_COIL_HIGH' || obvType === 'OBV_COIL_DROP' || obvType === 'OBV_TOP_DIV') {
    shortTag = obvTag;
  } else if (pulseTag && Math.abs(pulseScore) >= 18) {
    shortTag = pulseTag;
  } else if (tags[0]) {
    shortTag = tags[0];
  } else if (score >= 18) {
    shortTag = '📈 先导偏多';
  } else if (score <= -18) {
    shortTag = '📉 先导偏空';
  }

  const scoreTxt = score > 0 ? `+${score}` : `${score}`;
  const badge = `${shortTag} ${scoreTxt}`;
  const summary =
    [orderDesc, obvDesc, alphaDesc, pulseDesc].filter(Boolean).join('；') ||
    '盘口挂单、能量潮与相对强弱暂处均衡区间';
  const hasNotableSignal = bullHits >= 1 || bearHits >= 1;

  return {
    ready: Boolean(book5 || flowTotal > 0 || pts.length >= 12 || aucLead.type !== 'NONE'),
    score,
    scoreTxt,
    level,
    shortTag,
    badge,
    orderType,
    obvType,
    alphaType,
    pulseType,
    orderTag,
    obvTag,
    alphaTag,
    pulseTag,
    tags,
    bullHits,
    bearHits,
    alphaPct,
    summary,
    hasNotableSignal,
    isIncremental,
    dOuter,
    dInner,
    buyShare,
    weiBi,
    boxAmpPct,
    obvNewHigh,
  };
}
