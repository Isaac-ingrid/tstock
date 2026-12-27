/**
 * tail.js —— 尾盘黑马盘中实时精选（14:30 定时任务专用）
 *
 * 与 engine.js 的根本区别：
 *   engine.js  收盘后跑，产的是「明天做T」的候选，同时写 ledger/picks + ledger/close；
 *   tail.js    14:30 盘中跑，产的是「今天尾盘潜伏、明天早盘冲高卖出」的隔夜 T+0 名单。
 *
 * 所以本脚本有三条铁律（踩过坑，别改）：
 *   1. 绝不写 ledger/ —— ledger/close-<日期>.json 是收益回算的唯一数据源，
 *      14:30 的半日价写进去，returns.js 当天收益全部失真且无法回滚。
 *   2. 绝不吃 engine.js 的当日 snapshot 缓存 —— 那份可能是盘前/半日残值。
 *      本脚本用独立的 tail-snapshot-<日期>-<时分>.json，每跑一次重抓一次。
 *   3. 分时数据必须校验日期 —— 开盘前/非交易日腾讯 minute 会返回「上一交易日全天」，
 *      不校验就会拿昨天的尾盘强度给今天打分。
 *
 * 盘中筛选口径（与隔夜 T+0 战法对齐，不是六步法）：
 *   涨幅 3%~7%（有强度但还没封板，封板买不到）
 *   量比 ≥ 1.2（尾盘有量）
 *   换手 3%~20%（够活跃但没爆量）
 *   总市值 30~300 亿（中小盘才有次日冲高弹性）
 *   现价 ≥ 当日最高 × 96%（尾盘收在高位，不接跳水）
 *   分时均价线上方占比 ≥ 80%（重心没塌）
 *   14:00 后量能密度 ≥ 0.8（尾盘有资金进，不是缩量阴跌）
 *
 * 用法：node tail.js [--top 2] [--dry]
 */
const fs = require('fs');
const path = require('path');

const OUT_DIR = path.join(__dirname, 'out');
const nowBJ = () => new Date(Date.now() + 8 * 3600 * 1000);
const TODAY = nowBJ().toISOString().slice(0, 10);
const HHMM = nowBJ().toISOString().slice(11, 16).replace(':', '');

const ARG = process.argv.slice(2);
const TOPN = ARG.includes('--top') ? +ARG[ARG.indexOf('--top') + 1] : 2;
const DRY = ARG.includes('--dry');

/* ---------------- 口径 ---------------- */
const CFG = {
  chgMin: 3, chgMax: 7,
  volRatioMin: 1.2,
  turnoverMin: 3, turnoverMax: 20,
  capMin: 30, capMax: 300,
  closeStrengthMin: 96,      // 现价 / 当日最高
  vwapOnlineMin: 80,
  /* 尾盘量能密度只用于打分，不做硬闸门。
     原因：14:00–15:00 本身是全天次低量时段，密度 0.4~0.7 是常态；
     14:30 跑的时候 14:00 后才走了一半，密度天然更低。
     拿它当闸门会把整市场一天全部筛空（实测 28 只里淘汰 19 只）。 */
  scoreMin: 70,              // 低于此分不进推送名单，宁缺毋滥
  prefilterN: 70,            // 进分时复核的数量上限（控速，防限流）
  /* 排除板块（统一 10cm 主板口径，剔除 20cm 创业板与科创板） */
  excludeBoards: ['创业板', '科创板'],
};

/* --exclude=创业板,科创板 覆盖默认排除项；--exclude=none 关闭排除 */
const EXCLUDE = (() => {
  const a = ARG.find((s) => s.startsWith('--exclude='));
  if (!a) return CFG.excludeBoards;
  const v = a.slice('--exclude='.length).trim();
  if (!v || v.toLowerCase() === 'none') return [];
  return v.split(',').map((s) => s.trim()).filter(Boolean);
})();

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

async function getJson(url, encoding = 'utf-8', retry = 2, timeoutMs = 2800) {
  let lastErr;
  for (let i = 0; i < retry; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Referer: url.includes('eastmoney') ? 'https://quote.eastmoney.com/' : 'https://gu.qq.com/',
          Accept: '*/*',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      let text;
      try { text = new TextDecoder(encoding).decode(buf); } catch { text = buf.toString('latin1'); }
      return JSON.parse(text);
    } catch (e) {
      lastErr = e;
      if (i + 1 < retry) await new Promise((r) => setTimeout(r, 120 * (i + 1)));
    }
  }
  throw lastErr;
}

async function mapPool(items, concurrency, iterFn) {
  const list = Array.from(items);
  const out = new Array(list.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, list.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < list.length) {
        const idx = cursor++;
        out[idx] = await iterFn(list[idx], idx);
      }
    })
  );
  return out;
}

/* ---------------- 板块与涨跌幅上限 ---------------- */
function boardOf(code) {
  const c = code.replace(/^(sh|sz|bj)/, '');
  if (c.startsWith('688')) return '科创板';
  if (/^(300|301|302)/.test(c)) return '创业板';
  if (/^(4|8|920)/.test(c)) return '北交所';
  return '主板';
}
const LIMIT_OF = { 主板: 10, 创业板: 20, 科创板: 20, 北交所: 30 };

/* ---------------- 全市场实时快照（复用 engine.js 的分页+轮换方案，独立缓存） ---------------- */
const EM_HOSTS = [1, 2, 7, 8, 9, 21, 25, 32, 40, 60, 82, 90];
const emHost = () => `${EM_HOSTS[Math.floor(Math.random() * EM_HOSTS.length)]}.push2.eastmoney.com`;
const EM_QS =
  'po=1&np=1&fltt=2&invt=2&fid=f3&pz=100' +
  '&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23' +
  '&fields=f2,f3,f6,f8,f10,f12,f14,f15,f16,f18,f20,f100';

const CACHE = path.join(OUT_DIR, `tail-snapshot-${TODAY}-${HHMM}.json`);

function mapRow(d) {
  const p = d.f12.startsWith('6') ? 'sh' : d.f12.startsWith('9') || d.f12.startsWith('4') ? 'bj' : 'sz';
  const sec = d.f100 && d.f100 !== '-' ? String(d.f100).trim() : '';
  return {
    code: p + d.f12, raw: d.f12, name: d.f14,
    price: d.f2, chgPct: d.f3, amount: d.f6, turnover: d.f8,
    volRatio: d.f10, totalCap: d.f20 / 1e8,
    high: d.f15, low: d.f16, prevClose: d.f18,
    sector: sec, hybk: sec,
  };
}

const { fetchTencentUniverseSnapshot } = require('../scripts/tencent_market_snapshot.cjs');

async function fetchViaTencentRealtime() {
  const onlyMainboard = EXCLUDE.includes('创业板') && EXCLUDE.includes('科创板');
  const t0 = Date.now();
  const qqSnap = await fetchTencentUniverseSnapshot({
    mainboardOnly: onlyMainboard,
    batchSize: 80,
    concurrency: 14,
  });
  const rows = (qqSnap.rows || []).filter((x) => Number.isFinite(x.chgPct) && x.price > 0);
  if (rows.length >= 200) {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(
      CACHE,
      JSON.stringify({ date: TODAY, at: HHMM, total: qqSnap.totalMarket, source: 'tencent', rows }, null, 0)
    );
    console.log(
      `  ✓ 腾讯极速实时行情主备源命中：${rows.length} 只（耗时 ${((Date.now() - t0) / 1000).toFixed(2)}s）`
    );
    return { rows, totalMarket: qqSnap.totalMarket || rows.length };
  }
  throw new Error('腾讯实时行情返回样本不足');
}

async function fetchSnapshot({ force = true } = {}) {
  if (!force && fs.existsSync(CACHE)) {
    const c = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
    if (c?.rows?.length > 500) {
      console.log(`（复用 ${path.basename(CACHE)}，${c.rows.length} 只）`);
      return { rows: c.rows, totalMarket: c.total || c.rows.length };
    }
  }

  // 1) 快速单次探测东财 clist（1.4s 超时，云服务器机房 IP 被东财拦截时秒级熔断切腾讯实时源）
  let total = 0;
  let firstPageDiff = null;
  try {
    const j = await getJson(`https://${emHost()}/api/qt/clist/get?${EM_QS}&pn=1`, 'utf-8', 1, 1400);
    total = j?.data?.total || 0;
    firstPageDiff = j?.data?.diff || null;
  } catch {
    total = 0;
  }

  if (!total) {
    console.log('  ⚡ 东财 clist 响应受阻，秒切腾讯全市场极速实时快照引擎…');
    try {
      return await fetchViaTencentRealtime();
    } catch (qqErr) {
      if (fs.existsSync(OUT_DIR)) {
        const snaps = fs
          .readdirSync(OUT_DIR)
          .filter((f) => f.startsWith(`tail-snapshot-${TODAY}-`))
          .map((f) => {
            try {
              const p = path.join(OUT_DIR, f);
              const c = JSON.parse(fs.readFileSync(p, 'utf8'));
              return { f, total: c?.total || (c?.rows?.length || 0), rows: c?.rows || [] };
            } catch {
              return { f, total: 0, rows: [] };
            }
          })
          .filter((x) => x.rows.length >= 300)
          .sort((a, b) => b.rows.length - a.rows.length);

        if (snaps.length > 0) {
          console.log(`⚠️ 启用今日历史快照兜底: ${snaps[0].f} (${snaps[0].rows.length} 只)`);
          return { rows: snaps[0].rows, totalMarket: snaps[0].total };
        }
      }
      throw new Error(`全市场实时快照拉取失败: ${qqErr.message}`);
    }
  }

  const pages = Math.ceil(total / 100);
  const pageMap = new Map();
  let cutoffPage = pages;
  const minTargetChg = Math.max(1.5, CFG.chgMin - 0.5);

  if (Array.isArray(firstPageDiff) && firstPageDiff.length > 0) {
    const mapped1 = firstPageDiff.map(mapRow);
    pageMap.set(1, mapped1);
    const lastChg1 = mapped1.at(-1)?.chgPct;
    if (Number.isFinite(lastChg1) && lastChg1 < minTargetChg) {
      cutoffPage = 1;
    }
  }

  let nextPn = pageMap.has(1) ? 2 : 1;
  const failedPages = [];
  const workerCount = 8;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextPn <= cutoffPage) {
        const pn = nextPn++;
        if (pn > cutoffPage) break;
        try {
          const j = await getJson(`https://${emHost()}/api/qt/clist/get?${EM_QS}&pn=${pn}`, 'utf-8', 1, 1800);
          const diff = j?.data?.diff || [];
          if (diff.length > 0) {
            const mapped = diff.map(mapRow);
            pageMap.set(pn, mapped);
            const tailChg = mapped.at(-1)?.chgPct;
            if (Number.isFinite(tailChg) && tailChg < minTargetChg && pn < cutoffPage) {
              cutoffPage = pn;
            }
          } else if (pn <= cutoffPage) {
            failedPages.push(pn);
          }
        } catch {
          if (pn <= cutoffPage) failedPages.push(pn);
        }
      }
    })
  );

  // 若东财分页中途触发限流导致漏页，直接切腾讯全市场实时源，确保零漏票
  const missingCritical = failedPages.filter((pn) => pn <= cutoffPage && !pageMap.has(pn));
  if (missingCritical.length > 2) {
    console.log(`  ⚡ 东财分页中途限流(漏 ${missingCritical.length} 页)，自动切换腾讯全市场实时源补全…`);
    return await fetchViaTencentRealtime();
  }
  if (missingCritical.length > 0) {
    await mapPool(missingCritical, 6, async (pn) => {
      try {
        const j = await getJson(`https://${emHost()}/api/qt/clist/get?${EM_QS}&pn=${pn}`, 'utf-8', 1, 2000);
        const diff = j?.data?.diff || [];
        if (diff.length > 0) pageMap.set(pn, diff.map(mapRow));
      } catch {}
    });
  }

  const sortedKeys = Array.from(pageMap.keys()).filter((pn) => pn <= cutoffPage).sort((a, b) => a - b);
  console.log(`  全市场 ${total} 只（涨幅降序精准扫描前 ${sortedKeys.length}/${pages} 页，已完整覆盖 ≥${CFG.chgMin}% 强势区间）`);
  const out = [];
  for (const pn of sortedKeys) {
    out.push(...pageMap.get(pn));
  }
  const rows = out.filter((x) => Number.isFinite(x.chgPct) && x.price > 0);
  if (rows.length < 80) {
    return await fetchViaTencentRealtime();
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(CACHE, JSON.stringify({ date: TODAY, at: HHMM, total, cutoffPage, rows }, null, 0));
  return { rows, totalMarket: total };
}

/* ---------------- 日K：30 日内涨停史 + 顶部见顶风控 + 相对上证抗跌 RS ---------------- */
const { detectBearishKlineRisk } = require('./backtest');
const {
  evaluateLiveMacroGate,
  evaluateRotationStrictGate,
  resolveMainThemeSectors,
  computeStockMacroMetrics,
} = require('./macro_gate');

async function klineCheck(code, board, name, curPrice, curChgPct, macroEnv) {
  const bars = await fetchDailyKline(code, 90);
  if (!bars) return { ok: false, reason: 'K线请求失败', klineRisk: { risky: false, reasons: [] } };
  if (bars.length < 10) return { ok: false, reason: 'K线不足', klineRisk: { risky: false, reasons: [] } };
  const macroMetrics = computeStockMacroMetrics(bars, curPrice, curChgPct, macroEnv);
  /* 末根若是今天（盘中未收盘），剔除，只用已收盘的历史算涨停史与风控 */
  const hist = bars.at(-1).date === TODAY ? bars.slice(0, -1) : bars;
  const effLimit = /ST/i.test(name) ? 5 : LIMIT_OF[board];
  const klineRisk = hist.length >= 12 ? detectBearishKlineRisk(hist, hist.length - 1, effLimit) : { risky: false, reasons: [] };

  let hit = null;
  const scan = hist.slice(-31);
  for (let i = 1; i < scan.length; i++) {
    const prev = scan[i - 1].close;
    const chg = (scan[i].close / prev - 1) * 100;
    if (chg >= effLimit - 0.35 && Math.abs(scan[i].close - scan[i].high) < Math.max(0.005, prev * 0.001)) {
      hit = { date: scan[i].date, low: scan[i].low, close: scan[i].close, chg: +chg.toFixed(2) };
    }
  }
  if (!hit) return { ok: false, reason: '30日内无涨停', klineRisk, ...macroMetrics };
  const last = hist.at(-1).close;
  return {
    ok: true,
    hit,
    pullback: +(((hit.close - last) / hit.close) * 100).toFixed(2),
    brokeLow: last < hit.low,
    klineRisk,
    ...macroMetrics,
  };
}

const { vwapCheck, fetchDailyKline } = require('./vwap');

/* ---------------- 打分：尾盘强度 + 涨停基因 + 热点主线/逆势抗跌加权 ---------------- */
function scoreTail(c, vw, kl, medianTI, isMainTheme = false) {
  const p = {};
  const chg = c.chgPct;
  p.chg = chg >= 4 && chg <= 6 ? 20 : chg >= 3 ? 14 : chg <= 7 ? 14 : 8;

  const cs = vw?.closeStrength;
  p.pos = cs == null ? 6 : cs >= 99 ? 20 : cs >= 98 ? 16 : cs >= 97 ? 12 : cs >= 96 ? 8 : 3;

  const on = vw?.onlineRatio;
  p.vwap = on == null ? 0 : on >= 95 ? 15 : on >= 90 ? 12 : on >= 85 ? 9 : on >= 80 ? 6 : 0;

  const ti = vw?.tailIntensity;
  let rel = null;
  if (ti != null && medianTI > 0) rel = ti / medianTI;      // 1 = 与全市场中位持平
  p.tail = rel == null ? 6
    : rel >= 2.0 ? 15 : rel >= 1.5 ? 13 : rel >= 1.2 ? 11 : rel >= 1.0 ? 9 : rel >= 0.8 ? 6 : 3;

  const vr = c.volRatio;
  p.vol = vr >= 2.5 ? 15 : vr >= 2 ? 13 : vr >= 1.5 ? 11 : vr >= 1.2 ? 8 : 3;

  const tr = c.turnover;
  p.turn = tr >= 5 && tr <= 10 ? 10 : tr >= 3 && tr <= 15 ? 7 : 4;

  p.limitUp = kl?.ok ? (kl.brokeLow ? 0 : 5) : 0;
  p.theme = isMainTheme ? 5 : 0;
  p.rs = kl?.isResilient ? 3 : 0;

  const total = Math.min(100, Object.values(p).reduce((a, b) => a + b, 0));
  const verdict = kl?.klineRisk?.risky ? '放弃' : (total >= 80 ? '可挂' : total >= 70 ? '观察' : '放弃');
  return { parts: p, total, verdict, tailRel: rel == null ? null : +rel.toFixed(2) };
}

/* ---------------- 主流程 ---------------- */
(async function main() {
  console.log(`\n【${TODAY} ${HHMM.slice(0, 2)}:${HHMM.slice(2)}】尾盘黑马实时精选`);

  /* 0. 时间闸：14:30 前跑没有意义（尾盘强度还没成形），15:00 后跑就该走 engine.js */
  const mins = +HHMM.slice(0, 2) * 60 + +HHMM.slice(2);
  if (mins < 845 && !DRY) console.log('  ⚠ 当前早于 14:05，尾盘量能尚未成形，结果仅供参考');
  if (mins >= 900 && !DRY) console.log('  ⚠ 已收盘，尾盘战法请改用 engine.js 的收盘候选');

  /* 0.5 实时评估第一步「顺天时」双锚结构（绝不再因缺少当日 plan-*.json 而退化为 UNKNOWN 盲放行） */
  const env = await evaluateLiveMacroGate({ date: TODAY });
  const isStrictBear = env.regimeMode === 'BEAR_STRICT' || env.level === 'BAD';
  const effScoreMin = isStrictBear ? 86 : (env.level === 'WARN' ? 76 : CFG.scoreMin);
  console.log(`  🧭 天时闸门 [${env.level}/${env.regimeMode}]：${env.text}（入池门槛 ${effScoreMin} 分）`);

  /* 1. 实时全市场快照 */
  console.log('① 拉取全市场实时快照…');
  let all;
  let totalMarketCount = 0;
  try {
    const snap = await fetchSnapshot({ force: true });
    all = snap.rows;
    totalMarketCount = snap.totalMarket || all.length;
  } catch (e) {
    console.error('✗ 全市场快照失败：' + e.message);
    console.error('  东财 clist 限流时，可先跑 node snapshot_fallback.js 生成兜底快照（但那不是实时价，仅供试跑）。');
    process.exit(2);
  }
  // Do not confuse a strong-movers subset with full breadth.
  const shDdRisk = env.distributionDays?.sh?.riskLevel || 'UNAVAILABLE';
  const zzDdRisk = env.distributionDays?.zz?.riskLevel || shDdRisk;
  const ddOrder = { SEVERE: 4, HIGH: 3, CAUTION: 2, NORMAL: 1, UNAVAILABLE: 0 };
  const worstDdRisk = (ddOrder[zzDdRisk] || 0) > (ddOrder[shDdRisk] || 0) ? zzDdRisk : shDdRisk;
  env.rotationGate = evaluateRotationStrictGate({
    ...env, envLevel: env.level, shDdRisk, worstDdRisk,
    upRatioPct: all.length && all.length === totalMarketCount
      ? 100 * all.filter(s => s.chgPct > 0).length / all.length : null,
  });
  const mainThemeSet = resolveMainThemeSectors(all);
  console.log(`  已抓取强势区间样本 ${all.length} 只（全市场 ${totalMarketCount} 只，识别热点主线 ${mainThemeSet.size} 个）`);

  /* 2. 快照级预筛 */
  const pre = all.filter((s) => {
    if (/ST/i.test(s.name)) return false;
    if (/^(bj)/.test(s.code)) return false;                        // 北交所 30% 涨跌幅，隔夜风险不成比例
    if (EXCLUDE.includes(boardOf(s.code))) return false;           // 用户口径：排除创业板/科创板
    if (s.totalCap < CFG.capMin || s.totalCap > CFG.capMax) return false;
    if (s.chgPct < CFG.chgMin || s.chgPct > CFG.chgMax) return false;
    if (!(s.volRatio >= CFG.volRatioMin)) return false;
    if (s.turnover < CFG.turnoverMin || s.turnover > CFG.turnoverMax) return false;
    if (s.high > 0 && s.price < s.high * (CFG.closeStrengthMin / 100)) return false;
    const lim = LIMIT_OF[boardOf(s.code)] ?? 10;
    if (s.chgPct >= lim - 0.6) return false;                       // 已近封板，买不到
    if (s.high > 0 && s.high === s.low) return false;              // 一字板
    return true;
  });
  console.log(`② 快照预筛：${pre.length} 只` +
    (EXCLUDE.length ? `（已排除 ${EXCLUDE.join('、')}）` : '') +
    (pre.length ? `（${pre.slice(0, 6).map((s) => s.name).join('、')}${pre.length > 6 ? '…' : ''}）` : ''));

  if (!pre.length) {
    console.log('  今日无标的通过预筛 —— 尾盘不勉强，空仓是最优操作。');
  }

  /* 3. 排序后取前 N 做分时 + 日K 复核 */
  const preRank = pre
    .map((s) => ({
      ...s,
      _pre: (s.high > 0 ? (s.price / s.high) * 100 : 0) * 1.2
        + Math.min(s.volRatio, 4) * 3
        + Math.min(s.turnover, 12) * 0.6
        + Math.min(s.chgPct, 7) * 1.5,
    }))
    .sort((a, b) => b._pre - a._pre)
    .slice(0, CFG.prefilterN);

  // 12 并发 Worker 池并发核验分时 VWAP（替代原单线程逐只串行 + 80ms 休眠，顺序严格保持不变）
  const pool = await mapPool(preRank, 12, async (s) => {
    const board = boardOf(s.code);
    const vw = await vwapCheck(s.code);
    if (vw && vw.date && vw.date !== TODAY) {
      console.log(`  ! ${s.name} 分时日期为 ${vw.date}，非今日，丢弃`);
      return { ...s, board, vw: null, kl: null, dropped: '分时非今日' };
    }
    return { ...s, board, vw, kl: null };
  });

  const tis = pool.map((r) => r.vw?.tailIntensity).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  const medianTI = tis.length ? tis[Math.floor(tis.length / 2)] : 0;
  if (tis.length) {
    console.log(`  尾盘量能密度中位 ${medianTI.toFixed(2)}（样本 ${tis.length} 只，区间 ${tis[0].toFixed(2)}–${tis.at(-1).toFixed(2)}）`);
  }

  const survivors = pool.filter((r) => {
    if (!r.vw || r.dropped) return false;
    if (r.vw.onlineRatio < CFG.vwapOnlineMin) return false;
    if ((r.vw.closeStrength ?? 0) < CFG.closeStrengthMin) return false;
    return true;
  });

  // 12 并发 Worker 池并发核验 90 日 K 线涨停基因、相对上证抗跌 RS 与顶部形态风控
  await mapPool(survivors, 12, async (r) => {
    r.kl = await klineCheck(r.code, r.board, r.name, r.price, r.chgPct, env);
    const sec = String(r.sector || r.hybk || '').trim();
    r.isMainTheme = Boolean(sec && [...mainThemeSet].some((t) => sec.includes(t) || t.includes(sec)));
    Object.assign(r, scoreTail(r, r.vw, r.kl, medianTI, r.isMainTheme));
  });

  const passed = survivors
    .filter((r) => {
      if (r.total < effScoreMin || r.verdict === '放弃' || r.kl?.klineRisk?.risky) return false;
      // 大盘下跌结构/退潮期天时硬门禁：宁缺毋滥，必须站稳20日线+具备涨停基因+5日显著跑赢上证指数
      if (isStrictBear) {
        if (!r.kl?.ok || r.kl?.brokeLow) return false;
        if (r.kl?.aboveMa20 === false) return false;
        if ((r.kl?.rs5d ?? 0) < 2.0 || (r.kl?.rs1d ?? 0) < 1.2) return false;
      }
      return true;
    })
    .sort((a, b) => (b.isMainTheme ? 1 : 0) - (a.isMainTheme ? 1 : 0) || b.total - a.total);

  console.log(`③ 分时+涨停史+天时RS风控复核后合格 ${passed.length} 只（门槛 ${effScoreMin} 分${isStrictBear ? ' · 已开启大盘下行RS硬过滤' : ''}），取 TOP ${Math.min(TOPN, passed.length)}`);

  const picks = passed.slice(0, Math.max(TOPN, 2)).map((r, i) => {
    const px = +r.price;
    const lim = LIMIT_OF[r.board] ?? 10;
    const room = +(((r.prevClose * (1 + lim / 100)) / px - 1) * 100).toFixed(2);
    const rs5Txt = r.kl?.rs5d != null ? `${r.kl.rs5d >= 0 ? '+' : ''}${r.kl.rs5d}%` : '—';
    return {
      rank: i + 1,
      code: r.raw || r.code.replace(/^(sh|sz|bj)/, ''),
      tcode: r.code,
      name: r.name,
      sector: r.sector || '',
      isMainTheme: Boolean(r.isMainTheme),
      rs5d: r.kl?.rs5d ?? null,
      isResilient: Boolean(r.kl?.isResilient),
      regimeMode: env.regimeMode,
      pool: 'tail',
      poolLabel: '尾盘黑马',
      price: px,
      chgPct: +r.chgPct.toFixed(2),
      volRatio: +r.volRatio.toFixed(2),
      turnover: +r.turnover.toFixed(2),
      totalCap: +r.totalCap.toFixed(1),
      score: r.total,
      verdict: env.level === 'BAD' ? '逆势轻仓试错' : r.verdict,
      parts: r.parts,
      high: +(r.high || 0).toFixed(2),
      low: +(r.low || 0).toFixed(2),
      prevClose: +(+r.prevClose).toFixed(2),
      vwap: +r.vw.lastVwap.toFixed(2),
      vwapOnline: r.vw.onlineRatio,
      closeStrength: r.vw.closeStrength,
      tailIntensity: r.vw.tailIntensity,
      tailRel: r.tailRel,
      tailVolShare: r.vw.tailVolShare == null ? null : +(r.vw.tailVolShare * 100).toFixed(1),
      limitRoom: room,
      limitUpDate: r.kl?.ok ? r.kl.hit.date : null,
      retOpen: +r.chgPct.toFixed(2),
      whyReasons: [
        `📈 现价 ${px.toFixed(2)}，日内 +${r.chgPct.toFixed(2)}%，5日相对上证超额 RS ${rs5Txt}${r.isMainTheme ? ` · 命中热点主线(${r.sector})` : ''}`,
        `🛡️ 分时均价线上方运行 ${r.vw.onlineRatio}%，现价站在当日最高价 ${r.vw.closeStrength}% 的位置`,
        r.vw.tailIntensity != null
          ? `🔥 14:00 后量能密度 ${r.vw.tailIntensity}×，为当日全市场中位的 ${r.tailRel} 倍（尾盘成交占全天 ${(r.vw.tailVolShare * 100).toFixed(1)}%）`
          : `🔥 量比 ${r.volRatio}、换手 ${r.turnover}%，尾盘成交活跃`,
        r.kl?.ok
          ? `⚡ 涨停基因：${r.kl.hit.date} 曾涨停，此后回落 ${r.kl.pullback}%，未破涨停日低点`
          : `⚡ 无 30 日涨停记录，纯尾盘强度入选，仓位按半仓执行`,
      ],
    };
  });

  /* 6. 落盘 */
  const payload = {
    date: TODAY,
    scanTime: `${HHMM.slice(0, 2)}:${HHMM.slice(2)}`,
    generatedAt: new Date().toISOString(),
    note: '尾盘黑马（隔夜 T+0）盘中实时精选。14:30 生成，次日 09:30–10:00 冲高闭环。不写 ledger，不参与收益回算。',
    cfg: CFG,
    excludeBoards: EXCLUDE,
    env,
    stats: {
      totalMarket: totalMarketCount || all.length,
      prefilter: pre.length,
      reviewed: pool.length,
      passed: passed.length,
    },
    picks,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `tail-${TODAY}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 1));

  console.log('\n' + '─'.repeat(78));
  if (!picks.length) {
    console.log('今日尾盘无合格黑马，宁缺毋滥。');
  } else {
    console.log('排名  名称        代码      涨幅%  量比  换手%  均价上%  高位%  尾盘密度  得分  结论  距涨停');
    for (const p of picks) {
      console.log(
        String(p.rank).padEnd(6) + p.name.slice(0, 6).padEnd(12) + p.code.padEnd(10) +
        String(p.chgPct).padEnd(7) + String(p.volRatio).padEnd(6) + String(p.turnover).padEnd(7) +
        String(p.vwapOnline).padEnd(9) + String(p.closeStrength).padEnd(7) +
        String(p.tailIntensity ?? '-').padEnd(10) + String(p.score).padEnd(5) + p.verdict.padEnd(6) + (p.limitRoom + '%')
      );
    }
  }
  console.log('─'.repeat(78));
  console.log(`→ ${file}`);
  console.log(`环境 ${env.level}（仓位系数 ${env.posFactor}）｜下一步：node publish.js 把名单发布到 data/latest.js\n`);
})();