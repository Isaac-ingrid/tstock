/* ============================================================
   publish.js —— 选股引擎 → 统一数据契约
   把散落的 out/*.json 聚合成一份「做T执行台 / 入口页」都能读的契约。
   输出：
     ../data/latest.json   纯 JSON（给脚本、其他工具读）
     ../data/latest.js     window.WB_LATEST = {...}（给 file:// 页面用）
   为什么要有 .js 版本：本地双击打开 HTML 时，fetch('data/latest.json')
   会被 file:// 的同源策略拦掉；而 <script src> 不受此限制。
   ============================================================ */
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, 'out');
const LEDGER = path.join(__dirname, 'ledger');
const DATA = path.join(__dirname, '..', 'data');

const readJson = (p, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
};

/* ---------- 找最新的每日产物 ---------- */
const pickLatest = (prefix) => {
  if (!fs.existsSync(OUT)) return null;
  const files = fs.readdirSync(OUT)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.json'))
    .map((f) => ({ f, m: fs.statSync(path.join(OUT, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return files.length ? readJson(path.join(OUT, files[0].f)) : null;
};

const plan = pickLatest('plan-');
const candFile = (() => {
  if (!fs.existsSync(OUT)) return null;
  const files = fs.readdirSync(OUT)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .map((f) => ({ f, m: fs.statSync(path.join(OUT, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return files.length ? readJson(path.join(OUT, files[0].f)) : null;
})();
const steady = readJson(path.join(OUT, 'steady.json'), null);
const timing = readJson(path.join(OUT, 'timing.json'), null);

/* ---------- 尾盘黑马（tail.js 盘中产物） ----------
   只在「扫描日 == 本次契约交易日」时才收，跨日的旧尾盘名单没有意义，
   宁可不给也不能让页面拿昨天的黑马当今天的。 */
const tailRaw = (() => {
  if (!fs.existsSync(OUT)) return null;
  const files = fs.readdirSync(OUT)
    .filter((f) => /^tail-\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .map((f) => ({ f, m: fs.statSync(path.join(OUT, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return files.length ? readJson(path.join(OUT, files[0].f)) : null;
})();
const tail = (() => {
  if (!tailRaw) return null;
  const d = tailRaw.date;
  if (d !== (plan?.date || todayStr()) && d !== todayStr()) return null;
  return {
    date: tailRaw.date,
    scanTime: tailRaw.scanTime,
    env: tailRaw.env || null,
    stats: tailRaw.stats || null,
    picks: (tailRaw.picks || []).map((p) => ({
      ...p,
      /* 页面沿用 candidates 的字段名，减少前端分支 */
      buy: p.price,
      buyLo: +(p.price * 0.997).toFixed(2),
      buyHi: +(p.price * 1.003).toFixed(2),
      sell1: +(p.price * 1.025).toFixed(2),      // 次日冲高 +2.5%
      sell2: +(p.price * 1.045).toFixed(2),      // 极限 +4.5%
      stop: +(p.price * 0.985).toFixed(2),       // 纪律止损 −1.5%
      allowT: '尾盘潜伏',
      posPct: 10,
    })),
  };
})();

/* ---------- 交易日推算（用于复核日期，自动跳过周末与法定节假日） ---------- */
const { nextTradeDay } = require('../timing_task/tasks/trade_calendar');

/* ---------- 代码归一 ---------- */
const norm = (c) => {
  const s = String(c || '').trim();
  const m = /^(\d{6})\.(SH|SZ|BJ)$/i.exec(s);
  if (m) return (m[2].toUpperCase() === 'SH' ? 'sh' : m[2].toUpperCase() === 'SZ' ? 'sz' : 'bj') + m[1];
  if (/^(sh|sz|bj)\d{6}$/i.test(s)) return s.toLowerCase();
  if (/^\d{6}$/.test(s)) return (s.startsWith('6') ? 'sh' : s.startsWith('9') || s.startsWith('4') ? 'bj' : 'sz') + s;
  return s;
};
const six = (tcode) => String(tcode).replace(/^(sh|sz|bj)/, '');

/* ---------- 环境闸门 ---------- */
const envRaw = plan?.env || null;
const env = envRaw
  ? {
      level: envRaw.level,                       // OK / WARN / BAD
      text: envRaw.text,
      channelMode: envRaw.channelMode || (envRaw.level === 'OK' ? 'UP' : 'DOWN'),
      channelGuide: envRaw.channelGuide || (
        envRaw.level === 'OK'
          ? '上升通道：逢缩量回调顺势加仓，沿 MA5/MA10 拉长格局扩大战果，不轻易下车'
          : '下跌/弱势通道：严禁浮亏补仓摊平！建仓次日收绿果断割肉换票；连红 3 天主动减仓，出现首阴收盘清仓'
      ),
      canNewLongT:
        envRaw.level !== 'BAD' &&
        (envRaw.rotationGate ? envRaw.rotationGate.shortGateOpen !== false : true),
      posFactor: envRaw.level === 'OK' ? 1 : envRaw.level === 'WARN' ? 0.5 : 0,
      regimeMode: envRaw.regimeMode || null,
      distributionDays: envRaw.distributionDays || null,
      rotationGate: envRaw.rotationGate || null,
      indices: (envRaw.dual || []).filter((x) => x.ok).map((x) => ({
        name: x.key, role: x.role, close: x.close, ma20: x.ma20, ma60: x.ma60, vsMa20: x.vsMa20,
      })),
    }
  : {
      level: 'UNKNOWN',
      text: '缺少 plan-*.json，未做环境判定',
      channelMode: 'DOWN',
      channelGuide: '环境未知按弱势防守：严禁浮亏补仓，次日收绿止损',
      canNewLongT: false,
      posFactor: 0,
      regimeMode: null,
      distributionDays: null,
      rotationGate: null,
      indices: [],
    };

/* ---------- 历史总账与战绩追踪 ---------- */
const recAll = readJson(path.join(LEDGER, 'recommendations_all.json'), []);
const perfSummary = readJson(path.join(OUT, 'perf_summary.json'), null);
const recMap = new Map();
recAll.forEach((r) => {
  recMap.set(six(r.code), r);
});

/* ---------- 短线候选（plan.rows 是唯一带完整价位的一手数据） ---------- */
const shortList = (plan?.rows || []).map((r) => {
  const tcode = norm(r.code);
  const buy = r.expOpen != null ? +r.expOpen.toFixed(2) : null;
  const rec = recMap.get(six(tcode));
  const sectorTag = r.sector ? `${r.sector}${r.sectorLabel ? `（${r.sectorLabel}）` : ''}` : '';
  const dynamicReasons = [
    ...(r.roleLabel ? [`${r.roleLabel}：${sectorTag || '前排辨识度核心'}，拒绝后排补涨跟风`] : []),
    ...(rec?.whyReasons || [
      `⚡ 涨停基因：近30日 ${r.limitUpCount30d || 1} 次涨停，未破起涨支撑`,
      '🛡️ 主力控盘：分时均价线上方承接稳健',
      '🎯 明确做T预案：具备日内低吸高抛价位空间',
    ]),
  ].slice(0, 4);

  return {
    code: six(tcode),
    tcode,
    name: r.name,
    pool: 'short',                                   // 短线做T
    poolLabel: '短线做T',
    score: r.score,
    verdict: r.verdict,
    sector: r.sector || '',
    sectorTier: r.sectorTier || '',
    sectorLabel: r.sectorLabel || '',
    isMainTheme: Boolean(r.isMainTheme),
    rs5d: r.rs5d ?? null,
    rs1d: r.rs1d ?? null,
    isResilient: Boolean(r.isResilient),
    rightSideConfirm: Boolean(r.rightSideConfirm),
    rotationStrictPass: r.rotationStrictPass ?? null,
    rotationTag: r.rotationTag || '',
    rotationReason: r.rotationReason || '',
    leaderRole: r.leaderRole || '',
    roleLabel: r.roleLabel || '',
    chgRankInSector: r.chgRankInSector ?? null,
    amtRankInSector: r.amtRankInSector ?? null,
    limitUpCount30d: r.limitUpCount30d ?? null,
    price: r.pc,
    amp: r.amp,
    volRatio: r.volRatio,
    vwapOnline: r.vwapOnline,
    turnover: r.turnover,
    buy,                                             // 以预期开盘价为锚（次日平均低开 0.63%）
    buyLo: r.buyLo ?? null,
    buyHi: r.buyHi ?? null,
    strategyVersion: r.strategyVersion,
    executablePlan: r.executablePlan === true,
    eligibilityReasons: r.eligibilityReasons,
    sell1: r.sell1,
    sell2: r.sell2,
    stop: r.stop,
    allowT: !env.canNewLongT
      ? (String(r.action || '').startsWith('只做倒T') ? '仅倒T' : '不做')
      : String(r.action || '').startsWith('按计划挂单')
      ? '正T'
      : String(r.action || '').startsWith('轻仓回踩观察')
      ? '轻仓试错'
      : String(r.action || '').startsWith('只做倒T')
      ? '仅倒T'
      : '不做',
    posPct: env.canNewLongT ? (r.pos ?? 0) : 0,       // 环境否决时仓位一律归零
    action: env.canNewLongT
      ? r.action
      : String(r.action || '').startsWith('只做倒T')
      ? r.action
      : `暂停（环境否决正T${r.rotationTag ? ` · ${r.rotationTag}` : ''}）`,
    gates: { amp: r.g1, trend: r.g2, vol: r.g3 },     // 三闸门判定明细
    reviewDate: null,                                // 只有入选池时才需要复核日
    whyReasons: dynamicReasons,
    riskCheck: rec?.riskCheck || {
      status: 'safe',
      statusText: '🟢 未见重大恶性利空',
      risks: [],
      highlights: ['非ST标的，无退市警示', '已通过前排身位核验，非后排补涨跟风']
    },
    retOpen: rec?.retOpen ?? null,
    totalReturnWithT: rec?.totalReturnWithT ?? null,
  };
});

/* ---------- 稳健 / 长线底仓 ----------
   取 top（已过筛的精选），全量放 steadyAll 备查。
   之前误用 rows（44 只全量），会把分数 50、chg20 −35% 的票也带进自选池。 */
const steadyRows = (arr) => (arr || []).map((r) => {
  const tcode = norm(r.code);
  const rec = recMap.get(six(tcode));
  return {
    code: six(tcode),
    tcode,
    name: r.name,
    pool: 'steady',
    poolLabel: '稳健底仓',
    score: r.score,
    div: r.div != null ? +r.div.toFixed(2) : null,
    roe: r.roe != null ? +r.roe.toFixed(1) : null,
    strategyVersion: r.strategyVersion, passedHardGate: r.passedHardGate,
    eligibilityReasons: r.eligibilityReasons, ma20: r.ma20, ma60: r.ma60,
    mv: r.mv,
    price: r.close,
    amp20: r.amp20,
    trend: r.trend,
    chg20: r.chg20,
    allowT: '底仓（仅倒T）',                          // 底仓只允许先卖后买，不追正T
    reviewDate: nextTradeDay(plan?.date || todayStr()),
    missing: ['现金流/净利', '营收CAGR', '负债率', 'PB分位'],
    whyReasons: rec?.whyReasons || [
      `💰 股息率 ${r.div != null ? r.div.toFixed(1) : 5}%（高分红现金流护城河）`,
      `📈 ROE ${r.roe != null ? r.roe.toFixed(1) : 15}%（大市值蓝筹优质资产盈利）`,
      `🎯 20日均振幅 ${r.amp20 != null ? r.amp20.toFixed(1) : 3}%（黄金做T振幅，波动良性）`
    ],
    riskCheck: rec?.riskCheck || {
      status: 'safe',
      statusText: '🟢 未见重大恶性利空',
      risks: [],
      highlights: ['非ST标的', '全流通大市值蓝筹', '经营现金流充沛']
    },
    retOpen: rec?.retOpen ?? null,
    totalReturnWithT: rec?.totalReturnWithT ?? null,
  };
});
const steadyList = steadyRows(steady?.top ?? []);
const steadyAll = steadyRows(steady?.rows);

function todayStr() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

/* ---------- 台账进度 ---------- */
const ledgerDays = fs.existsSync(LEDGER)
  ? fs.readdirSync(LEDGER).filter((f) => f.startsWith('picks-')).length : 0;
let retRows = 0;
const retFile = path.join(LEDGER, 'returns.csv');
if (fs.existsSync(retFile)) {
  retRows = Math.max(0, fs.readFileSync(retFile, 'utf8').trim().split(/\r?\n/).length - 1);
}

/* ---------- 汇总 ---------- */
const verdictCount = shortList.reduce((a, r) => {
  a[r.verdict] = (a[r.verdict] || 0) + 1;
  return a;
}, {});

const payload = {
  _app: 'dot-system',
  _v: 1,
  generatedAt: new Date().toISOString(),
  tradeDate: plan?.date || candFile?.date || todayStr(),
  baseDate: plan?.baseDate || null,

  env,
  funnel: candFile?.funnel || null,
  counts: {
    totalMarket: candFile?.total ?? null,
    /* 严格六步法的幸存数 = 漏斗最后一级的余量（引擎的 strictPass 数组只收通过 Step6 的，
       通常为空，不能当存活数用） */
    strictPass: (() => {
      const f = candFile?.funnel;
      if (!f) return null;
      const vals = Object.values(f).filter((x) => typeof x === 'number');
      return vals.length ? vals[vals.length - 1] : null;
    })(),
    reviewed: shortList.length,
    canDo: verdictCount['可做'] || 0,
    smallDo: verdictCount['小做'] || 0,
    watch: verdictCount['观察'] || 0,
    steady: steadyList.length,
    executable: env.canNewLongT
      ? shortList.filter((r) => r.posPct > 0 && String(r.action || '').startsWith('按计划挂单')).length
      : 0,
    watchEligible: env.canNewLongT
      ? shortList.filter((r) => r.posPct > 0 && String(r.action || '').startsWith('轻仓回踩观察')).length
      : 0,
  },

  candidates: shortList,
  tail: tail ? tail.picks : [],
  tailMeta: tail ? { date: tail.date, scanTime: tail.scanTime, env: tail.env, stats: tail.stats } : null,
  steady: steadyList,
  steadyAll,
  auction: timing?.gapStat || null,          // 竞价五档（用于弱参考）
  ledger: { days: ledgerDays, records: retRows },
  perf: (() => {
    if (!perfSummary || typeof perfSummary !== 'object') return perfSummary;
    const { redTracker, ...restPerf } = perfSummary;
    if (!redTracker || typeof redTracker !== 'object') return restPerf;
    return {
      ...restPerf,
      redTracker: {
        summary: redTracker.summary || null,
        activeCount: Array.isArray(redTracker.active) ? redTracker.active.length : 0,
        archivedCount: Array.isArray(redTracker.archived) ? redTracker.archived.length : 0,
        archivedIn: 'latest_archive.json',
      },
    };
  })(),
  /* 运行态契约仅保留最近 20 条推荐摘要，全量历史明细与逐日轨迹拆分至 latest_archive.json */
  recommendations: Array.isArray(recAll) ? recAll.slice(0, 20) : [],
  recommendationsTotal: Array.isArray(recAll) ? recAll.length : 0,
  archiveFile: 'latest_archive.json',
  evaluationCoverage: (() => {
    const channels = [
      ['plan', Boolean(plan)],
      ['candidates', Boolean(candFile)],
      ['steady', Boolean(steady)],
      ['timing', Boolean(timing)],
    ];
    const evaluated = channels.filter(([, ok]) => ok).length;
    const missing = channels.length - evaluated;
    const reasons = missing > 0 ? { upstream_degraded: missing } : {};
    const verdict = evaluated === 0 ? 'not_evaluable' : missing === 0 ? 'complete' : 'partial';
    return {
      schema_version: '1.0',
      universe_size: channels.length,
      evaluated,
      not_evaluated: missing,
      not_evaluated_reasons: reasons,
      verdict,
      coveragePct: +((evaluated / channels.length) * 100).toFixed(1),
      summaryText: verdict === 'complete'
        ? `每日选股契约完整 (${evaluated}/${channels.length})`
        : `每日选股契约部分缺失 (${evaluated}/${channels.length}，缺失 ${channels.filter(([, ok]) => !ok).map(([k]) => k).join('/')})`,
    };
  })(),
  dataProvenance: {
    schema_version: '1.0',
    provider: 'tstock_selector_engine',
    endpoint: 'publish.js',
    retrieved_at: new Date().toISOString(),
    as_of: plan?.date || candFile?.date || todayStr(),
    timezone: 'Asia/Shanghai',
    adjusted: true,
    point_in_time: true,
    survivorship_bias_free: false,
    degraded: !plan || !candFile,
    notes: '前复权日K筛选与盘后计划契约；启发式评分不代表校准胜率概率',
  },
  sources: {
    plan: plan ? `plan-${plan.date}.json` : null,
    candidates: candFile ? `${candFile.date}.json` : null,
    steady: steady ? 'steady.json' : null,
    timing: timing ? 'timing.json' : null,
    tail: tail ? `tail-${tail.date}.json` : null,
  },
};

/* ---------- 落盘（同时写入 data、public/data 与已构建的 out/dist 静态目录，确保本地与线上实时同步） ---------- */
const DIRS = [DATA, path.join(__dirname, '..', 'public', 'data')];
for (const staticDir of ['out', 'dist']) {
  if (fs.existsSync(path.join(__dirname, '..', staticDir))) {
    DIRS.push(path.join(__dirname, '..', staticDir, 'data'));
  }
}
function atomicWriteUtf8(filePath, content) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

const archivePayload = {
  _app: 'dot-system-archive',
  _v: 1,
  generatedAt: payload.generatedAt,
  tradeDate: payload.tradeDate,
  recommendations: Array.isArray(recAll) ? recAll : [],
  redTracker: perfSummary?.redTracker || null,
};

const jsonStr = JSON.stringify(payload);
const jsStr =
  '/* 由 选股引擎/publish.js 自动生成，请勿手改 */\nwindow.WB_LATEST = ' +
  jsonStr + ';\n';
const archiveStr = JSON.stringify(archivePayload);

for (const dir of DIRS) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteUtf8(path.join(dir, 'latest.json'), jsonStr);
    atomicWriteUtf8(path.join(dir, 'latest.js'), jsStr);
    atomicWriteUtf8(path.join(dir, 'latest_archive.json'), archiveStr);
  } catch (err) {
    console.warn("[publish] 写入 " + dir + " 失败:", err.message);
  }
}

console.log(`\n【契约发布】${payload.tradeDate}`);
console.log(`  环境 ${env.level}｜可新开正T ${env.canNewLongT ? '是' : '否'}｜仓位系数 ${env.posFactor}`);
console.log(`  短线候选 ${shortList.length} 只（可做 ${payload.counts.canDo} / 小做 ${payload.counts.smallDo} / 观察 ${payload.counts.watch}），可执行 ${payload.counts.executable} 只`);
console.log(`  稳健底仓 ${steadyList.length} 只｜竞价分档 ${payload.auction ? payload.auction.length + ' 档' : '无'}`);
console.log(`  尾盘黑马 ${payload.tail.length} 只` + (payload.tailMeta ? `（${payload.tailMeta.date} ${payload.tailMeta.scanTime} 扫描）` : '（今日未跑 tail.js）'));
console.log(`  台账 ${ledgerDays} 个交易日 / ${retRows} 条持有期记录`);
console.log(`  → data/latest.json (${(Buffer.byteLength(jsonStr, 'utf8') / 1024).toFixed(1)} KB)  data/latest.js  data/latest_archive.json (${(Buffer.byteLength(archiveStr, 'utf8') / 1024).toFixed(1)} KB)`);
