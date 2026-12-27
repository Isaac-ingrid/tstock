/**
 * plan.js —— 明日挂单计划（选股 × 冲高时段统计 × 做T三闸门）
 *
 * 输入：ledger/picks-YYYY-MM-DD.json（当日候选）+ 腾讯日K（个股与指数）
 * 口径全部对齐《做T执行台》：
 *   七格阶梯 GRID = 4/3 ≈ 1.3333%；振幅 ≥3 格才做；正T止损 −1.5%；量比 1.5 放量 / 1.0 缩量
 * 叠加本次回溯结论：
 *   次日平均低开 0.63%；+1% 有 70% 在开盘半小时触及；10:30 后仅剩 7.5pp；不守收盘
 *
 * 用法：node plan.js [YYYY-MM-DD]
 */
const fs = require('fs');
const path = require('path');

const LEDGER = path.join(__dirname, 'ledger');
const GRID = 4 / 3;
const STOP = 1.5;
const T1 = 1.0, T2 = 2.0;  // 主副目标

const date = process.argv[2] || new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

const { fetchDailyKline } = require('./vwap');
const {
  evaluateLiveMacroGate,
  computeStockMacroMetrics,
  evaluateRotationStrictGate,
  evaluateShortCandidateRotation,
} = require('./macro_gate');

function loadSnapshotBreadthUpRatio(targetDate) {
  const closePath = path.join(LEDGER, `close-${targetDate}.json`);
  if (!fs.existsSync(closePath)) return null;
  try {
    const jd = JSON.parse(fs.readFileSync(closePath, 'utf8'));
    const rows = Array.isArray(jd?.rows) ? jd.rows : [];
    if (rows.length < 200) return null;
    let up = 0;
    let valid = 0;
    for (const r of rows) {
      const rawPx = r?.[2];
      const rawChg = r?.[3];
      if (rawPx === null || rawPx === undefined || rawPx === '' || rawChg === null || rawChg === undefined || rawChg === '') {
        continue;
      }
      const px = Number(rawPx);
      const chg = Number(rawChg);
      if (px > 0 && Number.isFinite(chg)) {
        valid += 1;
        if (chg > 0) up += 1;
      }
    }
    return valid >= 200 ? +((up / valid) * 100).toFixed(1) : null;
  } catch {
    return null;
  }
}

async function kline(code, n = 70) {
  const raw = await fetchDailyKline(code, n + 10);
  if (!Array.isArray(raw)) return null;
  const bars = raw.filter((b) => b.date <= date).slice(-n);
  return bars.length >= 25 ? bars : null;
}

const ma = (b, n) => { const w = b.slice(-n); return w.reduce((a, c) => a + c.close, 0) / w.length; };

function shortZone(pc) {
  const cents = Math.round(pc * 100);
  const hi = Math.floor((cents * 994 + 500) / 1000);
  return { buyHi: hi / 100, buyLo: Math.floor((hi * 985 + 500) / 1000) / 100 };
}

module.exports = { shortZone };

if (require.main === module) (async function main() {
  const picks = JSON.parse(fs.readFileSync(path.join(LEDGER, `picks-${date}.json`), 'utf8'));
  const cands = picks.picks.filter((p) => p.score >= 60 && p.verdict !== '放弃');
  console.log(`候选 ${picks.picks.length} 只 → 进入计划 ${cands.length} 只\n`);

  // 统一接入五步交易系统同源实时天时闸门（上证指数 + 中证1000 结构三态 / BOLL / MACD顶底背离）
  const liveGate = await evaluateLiveMacroGate(date);
  const envIdx = liveGate.dual || [];
  const envLevel = liveGate.level || 'OK';
  const envText = `${liveGate.regimeLabel || ''} · ${liveGate.text || ''}`;
  const iClose = liveGate.idx, iMa20 = liveGate.ma20, iMa60 = liveGate.ma60;
  const snapUpRatio = loadSnapshotBreadthUpRatio(date);
  const shDdRisk = liveGate.distributionDays?.sh?.riskLevel || 'UNAVAILABLE';
  const zzDdRisk = liveGate.distributionDays?.zz?.riskLevel || shDdRisk;
  const ddOrder = { SEVERE: 4, HIGH: 3, CAUTION: 2, NORMAL: 1, UNAVAILABLE: 0 };
  const worstDdRisk = (ddOrder[zzDdRisk] || 0) > (ddOrder[shDdRisk] || 0) ? zzDdRisk : shDdRisk;
  const rotationGate = evaluateRotationStrictGate({
    upRatioPct: snapUpRatio,
    shDdRisk,
    worstDdRisk,
    envLevel,
    shStructure: liveGate.shStructure,
    regimeMode: liveGate.regimeMode,
    topDivergence: liveGate.topDivergence,
    bottomDivergence: liveGate.bottomDivergence,
  });

  const rows = [];
  for (const p of cands) {
    const bars = await kline(p.code);
    await new Promise((r) => setTimeout(r, 60));
    if (!bars) { console.log('  !', p.code, p.name, '日K失败'); continue; }
    const last = bars.at(-1), prev = bars.at(-2);
    const pc = last.close;                      // 今日收盘 = 明日基准
    const amp = (last.high - last.low) / prev.close * 100;
    const grid = amp / GRID;
    const m5 = ma(bars, 5), m10 = ma(bars, 10), m20 = ma(bars, 20);
    const bull = m5 > m10 && m10 > m20 && pc > m5;
    const bear = m5 < m10 && m10 < m20 && pc < m5;

    // 三闸门
    const g1 = grid < 3 ? { c: 'wait', t: `振幅 ${amp.toFixed(1)}%（${grid.toFixed(1)}格）不足 3 格` }
      : grid <= 6 ? { c: 'ok', t: `振幅 ${amp.toFixed(1)}%（${grid.toFixed(1)}格）在 3–6 格区间` }
        : { c: 'warn', t: `振幅 ${amp.toFixed(1)}%（${grid.toFixed(1)}格）超 6 格` };
    const g2 = bear ? { c: 'bad', t: '空头排列，只允许倒T' } : bull ? { c: 'ok', t: '多头排列' } : { c: 'wait', t: '震荡' };
    const g3 = p.volRatio >= 1.5 ? { c: 'ok', t: `量比 ${p.volRatio.toFixed(2)} 放量` }
      : p.volRatio < 1 ? { c: 'wait', t: `量比 ${p.volRatio.toFixed(2)} 缩量` }
        : { c: 'ok', t: `量比 ${p.volRatio.toFixed(2)} 中性` };

    // expOpen 兼容旧消费者，价格锚为回踩买区上沿。
    const { buyLo, buyHi: expOpen } = shortZone(pc);
    const sell1 = expOpen * (1 + T1 / 100);
    const sell2 = expOpen * (1 + T2 / 100);
    const stop = expOpen * (1 - STOP / 100);
    const posPct = p.verdict === '可做' ? 30 : p.verdict === '小做' ? 15 : 0;
    let pos = envLevel === 'WARN' ? Math.round(posPct / 2) : envLevel === 'BAD' ? 0 : posPct;

    // 综合放行判定（结合大盘上升/下跌通道切换执行口令；硬否决标的必须同步将新开仓位归零）
    let action = envLevel === 'OK' ? '按计划挂单（顺均线格局·无底仓T+1次日方可卖）' : '按计划挂单（弱势轻仓·T+1次日收绿必砍）';
    if (envLevel === 'BAD') {
      action = '暂停（环境否决正T）';
      pos = 0;
    } else if (g2.c === 'bad') {
      action = '只做倒T';
      pos = 0;
    } else if (g1.c === 'wait') {
      action = '放弃（振幅不足）';
      pos = 0;
    } else if (pos === 0) {
      action = '观察，不挂单';
    }

    const stockChg1d = prev.close > 0 ? ((pc - prev.close) / prev.close) * 100 : 0;
    const macroMetrics = computeStockMacroMetrics(bars, pc, stockChg1d, liveGate);
    const isMainTheme = p.isMainTheme ?? ['HOT', 'ACTIVE', 'A', 'B'].includes(String(p.sectorTier || '').toUpperCase());
    const rotAudit = evaluateShortCandidateRotation(
      { score: p.score, bull, amp: +amp.toFixed(2), isMainTheme, rs5d: macroMetrics.rs5d },
      rotationGate
    );
    const rallyExempt = rotationGate.fiveState === 'BROAD_RALLY';
    let finalPos = pos;
    if (
      !rallyExempt &&
      !rotAudit.qualified &&
      finalPos > 0 &&
      action.startsWith('按计划挂单')
    ) {
      if (!rotationGate.shortGateOpen) {
        finalPos = 0;
        action = `观察，不挂单（${rotAudit.tag}）`;
      } else {
        finalPos = Math.min(finalPos, 10);
        action = `轻仓回踩观察（${rotAudit.tag}）`;
      }
    }

    rows.push({
      code: p.code, name: p.name, score: p.score, verdict: p.verdict,
      pc, amp: +amp.toFixed(2), grid: +grid.toFixed(1), bull, bear,
      volRatio: p.volRatio, vwapOnline: p.vwapOnline, turnover: p.turnover,
      sector: p.sector || '',
      sectorTier: p.sectorTier || '',
      sectorLabel: p.sectorLabel || '',
      isMainTheme,
      rs5d: macroMetrics.rs5d,
      rs1d: macroMetrics.rs1d,
      isResilient: macroMetrics.isResilient,
      rightSideConfirm: macroMetrics.rightSideConfirm,
      rotationStrictPass: rallyExempt || rotAudit.qualified,
      rotationTag: rallyExempt ? 'BROAD_RALLY_EXEMPT' : rotAudit.tag,
      rotationReason: rallyExempt ? '普涨豁免分化严选' : rotAudit.reason,
      regimeMode: liveGate.regimeMode,
      leaderRole: p.leaderRole || '',
      roleLabel: p.roleLabel || '',
      chgRankInSector: p.chgRankInSector ?? null,
      amtRankInSector: p.amtRankInSector ?? null,
      limitUpDate: p.limitUpDate || null,
      limitUpCount30d: p.limitUpCount30d ?? null,
      pullback: p.pullback ?? null,
      strategyVersion: "short-v2", buyLo, buyHi: expOpen,
      expOpen: +expOpen.toFixed(2), sell1: +sell1.toFixed(2), sell2: +sell2.toFixed(2), stop: +stop.toFixed(2),
      t1Note: '无底仓新开仓受A股T+1约束，买入当日不可卖出/止损，卖点与止损自次日开盘生效',
      pos: finalPos, action, g1, g2, g3,
    });
  }

  const rowTierPriority = (r) =>
    r.action.startsWith('按计划挂单') ? 2 : r.action.startsWith('轻仓回踩观察') ? 1 : 0;
  rows.sort((a, b) => rowTierPriority(b) - rowTierPriority(a) || b.score - a.score || b.pos - a.pos);

  // 总仓位归一：与后端五态口径对齐（OK 80% / WARN 40% / BAD 0%），单票上限 30%；
  // 严格优先保障通过严选的「按计划挂单」标的额度，仅将剩余额度分给「轻仓回踩观察」，超限时先削减观察股绝不淘汰合规挂单股
  const maxTotalPos = envLevel === 'OK' ? 80 : envLevel === 'WARN' ? 40 : 0;
  const planRows = rows.filter((r) => r.pos > 0 && r.action.startsWith('按计划挂单'));
  const watchRows = rows.filter((r) => r.pos > 0 && r.action.startsWith('轻仓回踩观察'));
  const normalizeTier = (list, cap) => {
    list.forEach((r) => {
      r.pos = Math.min(30, Math.max(0, Math.floor(r.pos / 5) * 5));
    });
    if (cap <= 0) {
      list.forEach((r) => {
        r.pos = 0;
        r.action = '观察，不挂单（总仓位已满）';
      });
      return 0;
    }
    const rawSum = list.reduce((acc, r) => acc + r.pos, 0);
    if (rawSum > cap) {
      const scale = cap / rawSum;
      list.forEach((r) => {
        r.pos = Math.min(30, Math.floor((r.pos * scale) / 5) * 5);
      });
      let sumPos = list.reduce((acc, r) => acc + r.pos, 0);
      for (let i = list.length - 1; i >= 0 && sumPos > cap; i--) {
        const cut = Math.min(list[i].pos, sumPos - cap);
        const cutRounded = Math.ceil(cut / 5) * 5;
        const actualCut = Math.min(list[i].pos, cutRounded);
        list[i].pos -= actualCut;
        sumPos -= actualCut;
      }
      list.forEach((r) => {
        if (r.pos <= 0) {
          r.pos = 0;
          r.action = '观察，不挂单（总仓位已满）';
        }
      });
    }
    return list.reduce((acc, r) => acc + r.pos, 0);
  };
  const usedPlanPos = normalizeTier(planRows, maxTotalPos);
  const remWatchCap = Math.max(0, maxTotalPos - usedPlanPos);
  normalizeTier(watchRows, remWatchCap);
  rows.forEach((row, index) => {
    row.selectionRank = index + 1;
    row.executablePlan = row.action.startsWith('按计划挂单');
    if (rotationGate.fiveState === 'BROAD_RALLY') row.rotationStrictPass = row.executablePlan;
    row.eligibilityReasons = row.executablePlan ? [] : [row.action];
  });
  const active = rows.filter((r) => r.pos > 0 && r.action.startsWith('按计划挂单'));

  for (const x of envIdx) {
    console.log(x.ok ? `  ${x.key} ${x.close}｜MA20 ${x.ma20}（${x.vsMa20}%）｜MA60 ${x.ma60}` : `  ${x.key} 取数失败`);
  }
  console.log(`闸门4：${envLevel} ${envText}`);
  console.log(`可挂单 ${active.length} 只\n`);
  console.log('名称'.padEnd(10) + '得分'.padEnd(6) + '今收'.padEnd(8) + '预计开'.padEnd(8) + '挂+1%'.padEnd(8) + '止损'.padEnd(8) + '仓位'.padEnd(6) + '动作');
  for (const r of rows) {
    console.log(r.name.slice(0, 5).padEnd(10) + String(r.score).padEnd(6) + String(r.pc).padEnd(8) +
      String(r.expOpen).padEnd(8) + String(r.sell1).padEnd(8) + String(r.stop).padEnd(8) +
      (r.pos + '%').padEnd(6) + r.action);
  }

  const channelMode = liveGate.channelMode || (envLevel === 'OK' ? 'UP' : 'DOWN');
  const channelGuide = channelMode === 'UP'
    ? '上升通道：逢缩量回调顺势加仓，沿 MA5/MA10 拉长格局扩大战果，不轻易下车'
    : '下跌/弱势通道：严禁浮亏补仓摊平！建仓次日收绿果断割肉换票；连红 3 天主动减仓，出现首阴收盘清仓';

  fs.writeFileSync(path.join(__dirname, 'out', `plan-${date}.json`),
    JSON.stringify({
      date,
      generatedAt: new Date().toISOString(),
      baseDate: picks.date,
      env: {
        level: envLevel,
        regimeMode: liveGate.regimeMode,
        regimeLabel: liveGate.regimeLabel,
        shStructure: liveGate.shStructure,
        shStructureLabel: liveGate.shStructureLabel,
        shChg1d: liveGate.shChg1d,
        shChg5d: liveGate.shChg5d,
        bottomDivergence: liveGate.bottomDivergence,
        topDivergence: liveGate.topDivergence,
        distributionDays: liveGate.distributionDays || null,
        rotationGate,
        text: envText,
        channelMode,
        channelGuide,
        idx: iClose,
        ma20: iMa20,
        ma60: iMa60,
        dual: envIdx,
      },
      rows,
    }, null, 1));
  console.log(`\n→ out/plan-${date}.json`);
})();
