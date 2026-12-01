'use client';

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  fetchStrategyPerf,
  triggerStrategySnapshot,
  fetchIgnitionTracking,
  postIgnitionTrackingAction,
  loadLocalTrackedCodes,
} from '../services/api.js';
import { f2, toastOk, toastErr, copyPlain } from '../services/utils.js';
import { BoardStockActions } from '../components/board/boardShared.jsx';

const STRAT_META = {
  steady: { label: '稳健长线', color: 'var(--accent-d)', bg: 'var(--info-bg)', border: 'var(--info-b)', icon: '🛡️', route: '/trade' },
  short: { label: '短线做T', color: 'var(--teal)', bg: 'var(--teal-bg)', border: '#5eead4', icon: '🎯', route: '/trade' },
  tail: { label: '尾盘黑马', color: 'var(--accent-d)', bg: 'var(--accent-bg)', border: 'var(--accent-b)', icon: '⚡', route: '/tail' },
  board: { label: '连板打板', color: 'var(--up)', bg: 'var(--up-bg)', border: 'var(--up-b)', icon: '🔥', route: '/board' },
  ignition: { label: '横盘起爆', color: 'var(--warn-d)', bg: 'var(--warn-bg)', border: 'var(--warn-b)', icon: '🚀', route: '/ignition' },
  bottom: { label: '深跌抄底', color: 'var(--down-d)', bg: 'var(--down-bg)', border: 'var(--down-b)', icon: '🛟', route: '/ignition' },
};

function fmtRet(v, emptyText = '待结算') {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return emptyText;
  const n = Number(v);
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function retColor(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return 'var(--mute)';
  return Number(v) >= 0 ? 'var(--up)' : 'var(--down)';
}

function MetricPill({ label, stats }) {
  const c = stats?.count || 0;
  return (
    <div style={{ padding: '7px 9px', borderRadius: '6px', background: 'var(--card)', border: '1px solid var(--line)', minWidth: 0 }}>
      <div style={{ fontSize: '10.5px', color: 'var(--mute)', marginBottom: '2px' }}>{label}</div>
      {c === 0 ? (
        <div style={{ fontSize: '12px', color: 'var(--mute)', fontWeight: 600 }}>待 T+1 结算</div>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px', flexWrap: 'wrap' }}>
            <b style={{ fontSize: '14px', fontFamily: 'monospace', color: retColor(stats.mean) }}>{fmtRet(stats.mean)}</b>
            <span style={{ fontSize: '11px', color: 'var(--sub)' }}>胜率 <b>{stats.winRate}%</b></span>
          </div>
          <div style={{ fontSize: '10.5px', color: 'var(--mute)', marginTop: '2px', fontFamily: 'monospace' }}>
            中位 {fmtRet(stats.median)} · 样本{c}{stats.bigLossRate != null ? ` · 大面${stats.bigLossRate}%` : ''}
          </div>
        </>
      )}
    </div>
  );
}

function ExpectancyBadge({ summary }) {
  const st = summary?.expectancyStatus;
  const label = summary?.expectancyLabel;
  if (!st || !label) return null;
  const tone = st === 'NEGATIVE_EXPECTANCY_FREEZE'
    ? { bg: 'var(--up-bg)', color: 'var(--up)', border: 'var(--up-b)' }
    : st === 'VERIFIED_EDGE'
      ? { bg: 'var(--down-bg)', color: 'var(--down)', border: 'var(--down-b)' }
      : st === 'NEUTRAL_EDGE'
        ? { bg: 'var(--warn-bg)', color: 'var(--warn)', border: 'var(--warn-b)' }
        : { bg: 'var(--surface)', color: 'var(--sub)', border: 'var(--line2)' };
  return (
    <div
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        marginBottom: '8px',
        padding: '2px 8px',
        borderRadius: '4px',
        fontSize: '11px',
        fontWeight: 700,
        background: tone.bg,
        color: tone.color,
        border: `1px solid ${tone.border}`,
      }}
    >
      {label}
    </div>
  );
}

export default function PerfPage({
  tradeLogs = [],
  pool = [],
  onAddStock,
  onSelectStock,
  onJumpIgnition,
  onTabChange,
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState('');
  const [stratTab, setStratTab] = useState('all');
  const [dateFilter, setDateFilter] = useState('all');
  const [searchKw, setSearchKw] = useState('');
  const [onlyFillable, setOnlyFillable] = useState(false);
  const [trackedCodes, setTrackedCodes] = useState(() => new Set(loadLocalTrackedCodes()));
  const [trackBusyCode, setTrackBusyCode] = useState('');

  const loadPerf = useCallback(async (forceRefresh = false) => {
    try {
      setLoading(true);
      setError('');
      const res = await fetchStrategyPerf(forceRefresh);
      if (res && res.ok) {
        setData(res);
      } else {
        throw new Error(res?.detail || '获取战绩统计失败');
      }
    } catch (err) {
      setError(err?.message || '战绩接口不可用，请确认后端已启动');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadTrackedPool = useCallback(async () => {
    try {
      const res = await fetchIgnitionTracking();
      if (res && res.ok && Array.isArray(res.items)) {
        setTrackedCodes(prev => {
          const next = new Set([...prev, ...loadLocalTrackedCodes()]);
          res.items.forEach(it => {
            if (it?.code) next.add(String(it.code).padStart(6, '0'));
          });
          return next;
        });
      }
    } catch (_) {}
  }, []);

  useEffect(() => {
    loadPerf(false);
    loadTrackedPool();
  }, [loadPerf, loadTrackedPool]);

  const handleSyncSnapshot = async () => {
    try {
      setSyncing(true);
      const snap = await triggerStrategySnapshot();
      await loadPerf(true);
      toastOk(`已同步今日建档快照（共 ${snap.totalSignals} 条；打板剔除一字${snap.excludedLocked || 0}、尾盘偷袭${snap.excludedLate || 0}）`);
    } catch (err) {
      toastErr(err?.message || '同步建档失败');
    } finally {
      setSyncing(false);
    }
  };

  const handleTrackStock = useCallback(async (action, item) => {
    const code6 = String(item?.code || '').padStart(6, '0');
    if (!code6 || code6 === '000000') return;
    setTrackBusyCode(code6);
    try {
      const sm = STRAT_META[item?.strategy] || STRAT_META.short;
      const res = await postIgnitionTrackingAction({
        action,
        code: code6,
        name: item?.name || code6,
        hybk: item?.hybk || sm.label,
        price: +(item?.latestPrice || item?.entryPrice || item?.buy || item?.refPrice || 0),
        strategy: item?.strategy || 'short',
        subType: 'PERF_WATCH',
        verdict: `${sm.label}建档跟踪 (${item?.signalDate || ''})`,
      });
      if (res && res.ok) {
        setTrackedCodes(prev => {
          const next = new Set(prev);
          if (action === 'add') next.add(code6);
          else next.delete(code6);
          return next;
        });
      }
      toastOk(`📌 已将 ${item?.name || code6} 加入多周期跟踪池！`);
    } catch (err) {
      toastErr('加入跟踪池失败：' + (err?.message || '未知错误'));
    } finally {
      setTrackBusyCode('');
    }
  }, []);

  const handleAddSingleToPool = useCallback((code, name, r) => {
    if (!onAddStock) return;
    const sm = STRAT_META[r?.strategy] || STRAT_META.short;
    const refPx = +(r?.entryPrice || r?.buy || r?.refPrice || r?.latestPrice || 0);
    onAddStock(
      code,
      {
        tier: r?.strategy === 'steady' ? 'long' : 'short',
        strategy: r?.strategy || 'short',
        strategyTag: sm.label,
        refPrice: refPx > 0 ? refPx : undefined,
      },
      { jumpToTrade: false }
    );
  }, [onAddStock]);

  const inPoolCodes = useMemo(() => new Set((pool || []).map(s => String(s.code).padStart(6, '0'))), [pool]);
  const records = useMemo(() => data?.records || [], [data]);
  const summaries = useMemo(() => data?.summaries || {}, [data]);
  const factorAttribution = useMemo(() => data?.factorAttribution || { factors: [] }, [data]);

  const manualStats = useMemo(() => {
    const closed = (tradeLogs || []).filter(lg => {
      const isPureBuy = lg.dir === '买入建仓' || lg.dir === '买入加仓' || lg.dir === '直接买入' || lg.dir === '尾盘买入';
      return !isPureBuy && (+lg.buy > 0 && +lg.sell > 0);
    });
    const wins = closed.filter(lg => (+lg.net || 0) > 0).length;
    const netSum = closed.reduce((acc, lg) => acc + (+lg.net || 0), 0);
    return {
      totalTrades: closed.length,
      winRate: closed.length > 0 ? ((wins / closed.length) * 100).toFixed(1) : null,
      netSum: Math.round(netSum * 100) / 100,
    };
  }, [tradeLogs]);

  const availDates = useMemo(() => {
    return Array.from(new Set(records.map(r => r.signalDate))).sort().reverse();
  }, [records]);

  const filteredRecords = useMemo(() => {
    return records.filter(r => {
      if (stratTab !== 'all' && r.strategy !== stratTab) return false;
      if (dateFilter !== 'all' && r.signalDate !== dateFilter) return false;
      if (onlyFillable && r.strategy === 'short' && r.status === 'active' && r.pullbackFilled === false) return false;
      if (searchKw.trim()) {
        const q = searchKw.trim().toLowerCase();
        return r.code.includes(q) || String(r.name || '').toLowerCase().includes(q) || String(r.hybk || '').toLowerCase().includes(q);
      }
      return true;
    });
  }, [records, stratTab, dateFilter, onlyFillable, searchKw]);

  const handleCopyReport = () => {
    if (!data) return;
    const { steady = {}, short = {}, tail = {}, board = {}, ignition = {}, bottom = {} } = summaries;
    const lines = [
      `📊【智策战情室 六维策略战绩透视 · 基线 ${data.baselineDate}】`,
      `累计追踪信号：${data.totalSignals} 条 ｜ 费率口径：往返 ${data.feeRatePct}%`,
      `1️⃣ 稳健长线(${steady.totalSignals || 0}只): 纯持有均值 ${fmtRet(steady.holdStats?.mean)} (胜率 ${steady.holdStats?.winRate ?? '—'}%) ｜ 含倒T ${fmtRet(steady.withTStats?.mean)} (增厚 ${fmtRet(steady.avgTAlpha)})`,
      `2️⃣ 短线做T(${short.execSignals || 0}只):`,
      `   · 列A次日开盘: 均值 ${fmtRet(short.openCol?.stats?.mean)} ｜ 胜率 ${short.openCol?.stats?.winRate ?? '—'}%`,
      `   · 列B回踩区间: 达成率 ${short.pullbackCol?.fillRate ?? '—'}% ｜ 均值 ${fmtRet(short.pullbackCol?.stats?.mean)} ｜ 胜率 ${short.pullbackCol?.stats?.winRate ?? '—'}%`,
      `   · 做T增厚α: ${fmtRet(short.tAlpha?.avgTAlpha)} ｜ BAD拦截对照: ${fmtRet(short.badControlStats?.mean)}`,
      `3️⃣ 尾盘黑马(${tail.totalSignals || 0}只): 次日冲高+2.5%命中率 ${tail.tpHitRate ?? '—'}% ｜ 规则出场均值 ${fmtRet(tail.t1RuleStats?.mean)} (中位 ${fmtRet(tail.t1RuleStats?.median)})`,
      `4️⃣ 连板打板(${board.totalSignals || 0}只, 已剔除一字/14:30+尾盘): T+1均值 ${fmtRet(board.t1CloseStats?.mean)} (中位 ${fmtRet(board.t1CloseStats?.median)}) ｜ 次日晋级率 ${board.promoRateT1 ?? '—'}%`,
      `5️⃣ 横盘起爆(${ignition.totalSignals || 0}只): 最新均值 ${fmtRet(ignition.latestStats?.mean)} (震仓 ${fmtRet(ignition.shakeoutStats?.mean)} vs 粘合 ${fmtRet(ignition.convergedStats?.mean)})`,
      `6️⃣ 深跌抄底(${bottom.totalSignals || 0}只): 抗跌触发均值 ${fmtRet(bottom.latestStats?.mean)} (胜率 ${bottom.latestStats?.winRate ?? '—'}%)`,
      `👤 实盘手工做T账本: ${manualStats.totalTrades} 笔 ｜ 胜率 ${manualStats.winRate ?? '—'}% ｜ 净盈亏 ¥${f2(manualStats.netSum)}`,
    ];
    copyPlain(lines.join('\n'), '✓ 已复制策略战绩透视摘要');
  };

  const renderHorizonChips = (r) => {
    const h = r.horizons || {};
    const hAlt = r.horizonsAlt || {};
    const chips = [];
    if (r.strategy === 'tail' && h.t0Close != null) chips.push(['当日尾盘', h.t0Close]);
    if (h.t1Open != null) chips.push(['T+1开盘', h.t1Open]);
    if (h.t1High != null) chips.push(['T+1冲高', h.t1High]);
    if (h.t1RuleExit != null) chips.push(['T+1规则出', h.t1RuleExit]);
    if (h.t1 != null) chips.push(['T+1收', h.t1]);
    if (r.strategy === 'short' && r.pullbackFilled && hAlt.t1 != null) chips.push(['T+1回踩收', hAlt.t1]);
    if (h.t2 != null) chips.push(['T+2', h.t2]);
    if (h.t3 != null) chips.push(['T+3', h.t3]);
    if (h.t5 != null) chips.push(['T+5', h.t5]);
    if (h.t10 != null) chips.push(['T+10', h.t10]);
    if (h.t20 != null) chips.push(['T+20', h.t20]);
    if (chips.length === 0) {
      return <span style={{ fontSize: '11px', color: 'var(--mute)' }}>今日建档 · 待下一个交易日产生节点曲线</span>;
    }
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
        {chips.map(([k, v]) => (
          <span
            key={k}
            style={{
              fontSize: '10.5px',
              padding: '1px 5px',
              borderRadius: '4px',
              background: v >= 0 ? 'var(--up-bg)' : 'var(--down-bg)',
              color: v >= 0 ? 'var(--up)' : 'var(--down-d)',
              border: `1px solid ${v >= 0 ? 'var(--up-b)' : 'var(--down-b)'}`,
              fontFamily: 'monospace',
              fontWeight: 700,
              whiteSpace: 'nowrap',
            }}
          >
            {k} {fmtRet(v)}
          </span>
        ))}
      </div>
    );
  };

  const st = summaries.steady || {};
  const sh = summaries.short || {};
  const tl = summaries.tail || {};
  const bd = summaries.board || {};
  const ig = summaries.ignition || {};
  const bt = summaries.bottom || {};

  return (
    <div className="perf-page-wrap">
      {/* 顶部总览横幅 */}
      <div style={{
        background: 'linear-gradient(135deg, #0f172a 0%, #1e293b 60%, #312e81 100%)',
        color: '#fff',
        borderRadius: '12px',
        padding: '16px 20px',
        marginBottom: '14px',
        boxShadow: '0 4px 16px rgba(0, 0, 0, 0.16)',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
          <div>
            <div style={{ fontSize: '18px', fontWeight: 800, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span>📊 六维策略胜率与收益率归因透视</span>
              <span style={{ fontSize: '11px', padding: '2px 8px', borderRadius: '4px', background: 'rgba(16,185,129,0.25)', border: '1px solid #34d399', color: 'var(--down-b)' }}>
                建档基线：{data?.baselineDate || '2026-11-10'} 起
              </span>
            </div>
            <div style={{ fontSize: '12px', color: 'var(--line2)', marginTop: '4px', lineHeight: 1.5 }}>
              已纳入 <b>稳健长线 / 短线做T(双列) / 尾盘黑马 / 连板打板 / 横盘起爆 / 深跌抄底</b> 六条赛道，统一扣除双边交易费率 <b>{data?.feeRatePct ?? 0.102}%</b>；
              连板打板已自动剔除「09:25 一字封死 ({bd.lastExclude?.excludedLocked ?? 0}只)」与「14:30+ 尾盘偷袭 ({bd.lastExclude?.excludedLate ?? 0}只)」。
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <button type="button" className="mini" onClick={handleCopyReport} style={{ marginLeft: 0, background: 'rgba(56,189,248,0.2)', color: 'var(--info-b)', borderColor: '#38bdf8', padding: '4px 10px' }}>
              📋 复制战绩摘要
            </button>
            <button
              type="button"
              className="mini"
              disabled={syncing || loading}
              onClick={handleSyncSnapshot}
              style={{ marginLeft: 0, background: '#10b981', color: '#fff', borderColor: '#059669', padding: '4px 12px', fontWeight: 700 }}
            >
              {syncing ? '⟳ 同步建档中…' : '⟳ 同步今日各池建档'}
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div style={{ padding: '14px', marginBottom: '12px', background: 'var(--up-bg)', border: '1px solid var(--up-b)', borderRadius: '8px', color: 'var(--up)', fontSize: '13px' }}>
          <b>战绩数据加载失败：</b>{error}
        </div>
      )}

      {/* T+0 首日说明 & 实盘对比条 */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        flexWrap: 'wrap',
        gap: '10px',
        padding: '10px 14px',
        marginBottom: '14px',
        background: 'var(--surface)',
        border: '1px solid var(--line)',
        borderRadius: '10px',
        fontSize: '12px',
      }}>
        <div style={{ color: 'var(--sub)' }}>
          📌 <b>实时战绩核验：</b>累计建档 <b>{data?.totalSignals ?? 0}</b> 条信号（更新时间 {data?.evaluatedAt || '—'}）。
          <span style={{ color: 'var(--mute)', marginLeft: '6px' }}>
            建档当日 (T+0) 标为「待结算」，自首个次日 (T+1) 起每日自动核算开盘/回踩/做T增厚与多周期节点收益。
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span>
            👤 <b>我的手工做T实盘：</b>{manualStats.totalTrades} 笔 ｜ 胜率 <b>{manualStats.winRate ?? '—'}%</b> ｜ 净盈亏{' '}
            <b style={{ fontFamily: 'monospace', color: retColor(manualStats.netSum) }}>
              {manualStats.netSum >= 0 ? `+¥${f2(manualStats.netSum)}` : `-¥${f2(Math.abs(manualStats.netSum))}`}
            </b>
          </span>
          {onTabChange && (
            <button type="button" className="mini" onClick={() => onTabChange('/ledger')} style={{ marginLeft: 0, fontSize: '11px' }}>
              去台账明细 →
            </button>
          )}
        </div>
      </div>

      {/* 六维策略卡片横向对比 */}
      <div className="perf-strat-grid">
        {/* 1. 稳健长线 */}
        <div style={{ padding: '14px', borderRadius: '10px', background: STRAT_META.steady.bg, border: `1.5px solid ${STRAT_META.steady.border}` }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
            <b
              onClick={() => setStratTab(stratTab === 'steady' ? 'all' : 'steady')}
              style={{ fontSize: '14px', color: STRAT_META.steady.color, cursor: 'pointer' }}
              title="点击筛选稳健长线建档明细"
            >
              🛡️ ① 稳健底仓（长线）
            </b>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: STRAT_META.steady.color }}>建档 {st.totalSignals || 0} 只</span>
              {onTabChange && (
                <button type="button" className="board-mini-pill-btn diag" onClick={() => onTabChange('/trade')}>作战台 →</button>
              )}
            </div>
          </div>
          <ExpectancyBadge summary={st} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '8px' }}>
            <MetricPill label="纯持有至今 (T+1开盘起)" stats={st.holdStats} />
            <MetricPill label="含逐日倒T增厚总收益" stats={st.withTStats} />
          </div>
          <div style={{ fontSize: '11px', color: 'var(--sub)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px' }}>
            <span>倒T日均累计增厚: <b style={{ color: retColor(st.avgTAlpha) }}>{fmtRet(st.avgTAlpha, '—')}</b></span>
            <span>T+5: <b>{fmtRet(st.byHorizon?.t5?.mean, '—')}</b> · T+20: <b>{fmtRet(st.byHorizon?.t20?.mean, '—')}</b></span>
          </div>
        </div>

        {/* 2. 短线做T（两列并列展示） */}
        <div style={{ padding: '14px', borderRadius: '10px', background: STRAT_META.short.bg, border: `1.5px solid ${STRAT_META.short.border}` }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
            <b
              onClick={() => setStratTab(stratTab === 'short' ? 'all' : 'short')}
              style={{ fontSize: '14px', color: STRAT_META.short.color, cursor: 'pointer' }}
              title="点击筛选短线做T建档明细"
            >
              🎯 ② 短线做T候选（双口径）
            </b>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: STRAT_META.short.color }}>
                可执行 {sh.execSignals || 0} / 闸门 {sh.badBlockedSignals || 0}
              </span>
              {onTabChange && (
                <button type="button" className="board-mini-pill-btn diag" onClick={() => onTabChange('/trade')}>作战台 →</button>
              )}
            </div>
          </div>
          <ExpectancyBadge summary={sh} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '8px' }}>
            <MetricPill label="列A · 次日开盘直接买" stats={sh.openCol?.stats} />
            <MetricPill label={`列B · 回踩区间成交 (达成${sh.pullbackCol?.fillRate ?? '—'}%)`} stats={sh.pullbackCol?.stats} />
          </div>
          <div style={{ fontSize: '11px', color: 'var(--sub)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px' }}>
            <span>正T日K增厚α: <b style={{ color: retColor(sh.tAlpha?.avgTAlpha) }}>{fmtRet(sh.tAlpha?.avgTAlpha, '—')}</b> (触发胜率 {sh.tAlpha?.tDayWinRate ?? '—'}%)</span>
            <span>BAD闸门对照: <b>{fmtRet(sh.badControlStats?.mean, '无')}</b></span>
          </div>
        </div>

        {/* 3. 尾盘黑马 */}
        <div style={{ padding: '14px', borderRadius: '10px', background: STRAT_META.tail.bg, border: `1.5px solid ${STRAT_META.tail.border}` }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
            <b
              onClick={() => setStratTab(stratTab === 'tail' ? 'all' : 'tail')}
              style={{ fontSize: '14px', color: STRAT_META.tail.color, cursor: 'pointer' }}
              title="点击筛选尾盘黑马建档明细"
            >
              ⚡ ③ 尾盘黑马（14:30 隔夜）
            </b>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: STRAT_META.tail.color }}>建档 {tl.totalSignals || 0} 只</span>
              {onTabChange && (
                <button type="button" className="board-mini-pill-btn diag" onClick={() => onTabChange('/tail')}>潜伏台 →</button>
              )}
            </div>
          </div>
          <ExpectancyBadge summary={tl} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '8px' }}>
            <MetricPill label="T+1 规则出场(+2.5%止盈/-1.5%止损)" stats={tl.t1RuleStats} />
            <MetricPill label="T+1 盘中最高冲高空间" stats={tl.t1HighStats} />
          </div>
          <div style={{ fontSize: '11px', color: 'var(--sub)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px' }}>
            <span>当日尾盘浮盈: <b style={{ color: retColor(tl.t0DriftStats?.mean) }}>{fmtRet(tl.t0DriftStats?.mean, '—')}</b></span>
            <span>次日冲高≥+2.5%命中率: <b>{tl.tpHitRate != null ? `${tl.tpHitRate}%` : '待T+1'}</b></span>
          </div>
        </div>

        {/* 4. 连板打板 */}
        <div style={{ padding: '14px', borderRadius: '10px', background: STRAT_META.board.bg, border: `1.5px solid ${STRAT_META.board.border}` }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
            <b
              onClick={() => setStratTab(stratTab === 'board' ? 'all' : 'board')}
              style={{ fontSize: '14px', color: STRAT_META.board.color, cursor: 'pointer' }}
              title="点击筛选连板打板建档明细"
            >
              🔥 ④ 连板打板（剔除一字/尾盘）
            </b>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: STRAT_META.board.color }}>样本 {bd.totalSignals || 0} 只</span>
              {onTabChange && (
                <button type="button" className="board-mini-pill-btn diag" onClick={() => onTabChange('/board')}>天梯台 →</button>
              )}
            </div>
          </div>
          <ExpectancyBadge summary={bd} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '8px' }}>
            <MetricPill label="T+1 次日开盘溢价" stats={bd.t1OpenStats} />
            <MetricPill label="T+1 收盘净收益" stats={bd.t1CloseStats} />
          </div>
          <div style={{ fontSize: '11px', color: 'var(--sub)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px' }}>
            <span>次日连板晋级率: <b>{bd.promoRateT1 != null ? `${bd.promoRateT1}%` : '待T+1'}</b></span>
            <span>红灯熔断组T+1: <b>{fmtRet(bd.redControlStats?.mean, '无红灯')}</b> · 绿黄灯: <b>{fmtRet(bd.greenYellowStats?.mean, '—')}</b></span>
          </div>
        </div>

        {/* 5. 横盘试盘起爆 */}
        <div style={{ padding: '14px', borderRadius: '10px', background: STRAT_META.ignition.bg, border: `1.5px solid ${STRAT_META.ignition.border}` }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
            <b
              onClick={() => setStratTab(stratTab === 'ignition' ? 'all' : 'ignition')}
              style={{ fontSize: '14px', color: STRAT_META.ignition.color, cursor: 'pointer' }}
              title="点击筛选横盘起爆建档明细"
            >
              🚀 ⑤ 横盘试盘起爆（多周期潜伏）
            </b>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: STRAT_META.ignition.color }}>建档 {ig.totalSignals || 0} 只</span>
              {onTabChange && (
                <button type="button" className="board-mini-pill-btn diag" onClick={() => onTabChange('/ignition')}>起爆台 →</button>
              )}
            </div>
          </div>
          <ExpectancyBadge summary={ig} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '8px' }}>
            <MetricPill label="🔥 震仓完成·待起爆" stats={ig.shakeoutStats} />
            <MetricPill label="⏳ 均线粘合·缩量蓄势" stats={ig.convergedStats} />
          </div>
          <div style={{ fontSize: '11px', color: 'var(--sub)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px' }}>
            <span>整体T+1开盘持有: <b style={{ color: retColor(ig.latestStats?.mean) }}>{fmtRet(ig.latestStats?.mean, '待T+1')}</b></span>
            <span>T+3: <b>{fmtRet(ig.byHorizon?.t3?.mean, '—')}</b> · T+10: <b>{fmtRet(ig.byHorizon?.t10?.mean, '—')}</b></span>
          </div>
        </div>

        {/* 6. 深跌抗跌抄底 */}
        <div style={{ padding: '14px', borderRadius: '10px', background: STRAT_META.bottom.bg, border: `1.5px solid ${STRAT_META.bottom.border}` }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
            <b
              onClick={() => setStratTab(stratTab === 'bottom' ? 'all' : 'bottom')}
              style={{ fontSize: '14px', color: STRAT_META.bottom.color, cursor: 'pointer' }}
              title="点击筛选深跌抄底建档明细"
            >
              🛟 ⑥ 深跌抗跌抄底（利空钝化）
            </b>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <span style={{ fontSize: '11px', fontWeight: 700, color: STRAT_META.bottom.color }}>建档 {bt.totalSignals || 0} 只</span>
              {onTabChange && (
                <button type="button" className="board-mini-pill-btn diag" onClick={() => onTabChange('/ignition')}>抄底台 →</button>
              )}
            </div>
          </div>
          <ExpectancyBadge summary={bt} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginBottom: '8px' }}>
            <MetricPill label="抗跌触发持有至今" stats={bt.latestStats} />
            <MetricPill label="T+5 波段反抽均值" stats={bt.byHorizon?.t5} />
          </div>
          <div style={{ fontSize: '11px', color: 'var(--sub)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px' }}>
            <span>T+1: <b>{fmtRet(bt.byHorizon?.t1?.mean, '待T+1')}</b></span>
            <span>T+10: <b>{fmtRet(bt.byHorizon?.t10?.mean, '—')}</b> · T+20: <b>{fmtRet(bt.byHorizon?.t20?.mean, '—')}</b></span>
          </div>
        </div>
      </div>

      {/* 信号事后四象限归因（区分选股假阳性 vs 大盘环境错配 vs 门禁踏空） */}
      {data?.signalPostmortem && data.signalPostmortem.totalSettled > 0 && (
        <div
          style={{
            marginTop: '14px',
            marginBottom: '12px',
            padding: '12px 14px',
            borderRadius: '11px',
            background: 'var(--surface)',
            border: '1px solid var(--line)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginBottom: '8px' }}>
            <b style={{ fontSize: '13.5px' }}>🔬 策略信号事后四象限归因（Signal Postmortem · 已结算 {data.signalPostmortem.totalSettled} 笔）</b>
            <span style={{ fontSize: '11.5px', color: 'var(--sub)' }}>{data.signalPostmortem.actionHint}</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '8px' }}>
            {[
              { q: data.signalPostmortem.truePositive, border: 'var(--down-b)', color: 'var(--down-d)' },
              { q: data.signalPostmortem.falsePositive, border: 'var(--up-b)', color: 'var(--up)' },
              { q: data.signalPostmortem.regimeMismatch, border: 'var(--warn-b)', color: 'var(--warn)' },
              { q: data.signalPostmortem.missedOpportunity, border: 'var(--info-b)', color: 'var(--accent)' },
            ].map(({ q, border, color }) => (
              <div key={q.label} style={{ padding: '8px 10px', borderRadius: '8px', background: 'var(--card)', border: `1px solid ${border}` }}>
                <div style={{ fontSize: '11.5px', fontWeight: 700, color }}>{q.label}</div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px', marginTop: '3px', fontFamily: 'monospace' }}>
                  <b style={{ fontSize: '16px' }}>{q.count}</b>
                  <span style={{ fontSize: '11px', color: 'var(--sub)' }}>占比 {q.sharePct}%</span>
                  {q.meanRet != null && (
                    <span style={{ fontSize: '11px', color: retColor(q.meanRet), fontWeight: 700 }}>
                      均 {fmtRet(q.meanRet)}
                    </span>
                  )}
                </div>
                <div style={{ fontSize: '10.5px', color: 'var(--mute)', marginTop: '2px' }}>{q.desc}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 五步交易系统 · 核心因子胜率证伪对比台 */}
      {(factorAttribution?.factors || []).length > 0 && (
        <div
          style={{
            marginTop: '14px',
            marginBottom: '14px',
            padding: '14px 16px',
            borderRadius: '11px',
            background: 'var(--surface)',
            border: '1px solid var(--line2)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <b style={{ fontSize: '14.5px' }}>🧬 五步交易系统 · 核心因子胜率证伪对比台</b>
              <span style={{ fontSize: '11px', padding: '1px 7px', borderRadius: '4px', background: 'var(--accent-bg)', color: 'var(--accent-d)', border: '1px solid var(--accent-b)', fontWeight: 700 }}>
                进攻样本 {factorAttribution.totalTacticalSignals || 0} 条 · 已结算 {factorAttribution.settledTacticalSignals || 0} 条
              </span>
            </div>
            <span style={{ fontSize: '11.5px', color: 'var(--mute)' }}>
              用真金白银净收益检验「顺天时 · 抓主线 · 五星游龙 · 右侧确认」每一步是否带来真实正超额
            </span>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(265px, 1fr))', gap: '10px' }}>
            {(factorAttribution.factors || []).map((f) => {
              const pLat = f.posGroup?.latest || {};
              const nLat = f.negGroup?.latest || {};
              const statusTone =
                f.status === 'verified'
                  ? { bg: 'var(--up-bg)', color: 'var(--up)', border: 'var(--up-b)' }
                  : f.status === 'falsified'
                  ? { bg: 'var(--down-bg)', color: 'var(--down-d)', border: 'var(--down-b)' }
                  : { bg: 'var(--card)', color: 'var(--sub)', border: 'var(--line)' };
              return (
                <div
                  key={f.id}
                  style={{
                    padding: '11px 12px',
                    borderRadius: '9px',
                    background: 'var(--card)',
                    border: '1px solid var(--line)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '7px',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '10.5px', fontWeight: 800, padding: '1px 6px', borderRadius: '4px', background: 'var(--info-bg)', color: 'var(--accent-d)', border: '1px solid var(--info-b)' }}>
                      {f.step}
                    </span>
                    <span style={{ fontSize: '10.5px', fontWeight: 700, padding: '1px 6px', borderRadius: '4px', background: statusTone.bg, color: statusTone.color, border: `1px solid ${statusTone.border}` }}>
                      {f.verdictText}
                    </span>
                  </div>
                  <div style={{ fontSize: '13px', fontWeight: 800 }}>{f.title}</div>
                  <div style={{ fontSize: '11px', color: 'var(--mute)', lineHeight: 1.4 }}>{f.question}</div>
                  {f.pValue != null && Array.isArray(f.ci95) && (
                    <div
                      style={{
                        fontSize: '10.5px',
                        fontFamily: 'monospace',
                        color: f.statisticallySignificant ? 'var(--accent-d)' : 'var(--sub)',
                        background: 'var(--surface)',
                        border: '1px solid var(--line)',
                        borderRadius: '5px',
                        padding: '3px 7px',
                      }}
                    >
                      Welch t 检验：p = <b>{Number(f.pValue).toFixed(3)}</b>{f.statisticallySignificant ? ' (< 0.05 显著)' : ' (≥ 0.05 未达显著)'}
                      {' ｜ '}95% CI [{Number(f.ci95[0]) >= 0 ? '+' : ''}{Number(f.ci95[0]).toFixed(2)}%, {Number(f.ci95[1]) >= 0 ? '+' : ''}{Number(f.ci95[1]).toFixed(2)}%]
                    </div>
                  )}

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px', marginTop: '2px' }}>
                    <div style={{ padding: '7px 8px', borderRadius: '6px', background: 'var(--surface)', border: '1px solid var(--up-b)' }}>
                      <div style={{ fontSize: '10.5px', fontWeight: 700, color: 'var(--text)', marginBottom: '2px' }}>
                        {f.posGroup?.label} ({f.posGroup?.totalSignals || 0})
                      </div>
                      {pLat.count > 0 ? (
                        <>
                          <div style={{ display: 'flex', alignItems: 'baseline', gap: '5px', flexWrap: 'wrap' }}>
                            <b style={{ fontSize: '13.5px', fontFamily: 'monospace', color: retColor(pLat.mean) }}>{fmtRet(pLat.mean)}</b>
                            <span style={{ fontSize: '10.5px', color: 'var(--sub)' }}>胜率 <b>{pLat.winRate}%</b></span>
                          </div>
                          <div style={{ fontSize: '10px', color: 'var(--mute)', fontFamily: 'monospace', marginTop: '2px' }}>
                            T+1 {fmtRet(f.posGroup?.t1?.mean, '—')} · T+3 {fmtRet(f.posGroup?.t3?.mean, '—')}
                          </div>
                        </>
                      ) : (
                        <div style={{ fontSize: '11px', color: 'var(--mute)' }}>待 T+1 结算</div>
                      )}
                    </div>

                    <div style={{ padding: '7px 8px', borderRadius: '6px', background: 'var(--surface)', border: '1px solid var(--line)' }}>
                      <div style={{ fontSize: '10.5px', fontWeight: 700, color: 'var(--sub)', marginBottom: '2px' }}>
                        {f.negGroup?.label} ({f.negGroup?.totalSignals || 0})
                      </div>
                      {nLat.count > 0 ? (
                        <>
                          <div style={{ display: 'flex', alignItems: 'baseline', gap: '5px', flexWrap: 'wrap' }}>
                            <b style={{ fontSize: '13.5px', fontFamily: 'monospace', color: retColor(nLat.mean) }}>{fmtRet(nLat.mean)}</b>
                            <span style={{ fontSize: '10.5px', color: 'var(--sub)' }}>胜率 <b>{nLat.winRate}%</b></span>
                          </div>
                          <div style={{ fontSize: '10px', color: 'var(--mute)', fontFamily: 'monospace', marginTop: '2px' }}>
                            T+1 {fmtRet(f.negGroup?.t1?.mean, '—')} · T+3 {fmtRet(f.negGroup?.t3?.mean, '—')}
                          </div>
                        </>
                      ) : (
                        <div style={{ fontSize: '11px', color: 'var(--mute)' }}>暂无对照样本</div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 明细筛选工具栏 */}
      <div className="perf-filter-toolbar">
        <div className="perf-strat-tabs">
          {[
            { k: 'all', label: `全部策略 (${records.length})` },
            { k: 'steady', label: `🛡️ 稳健长线 (${st.totalSignals || 0})` },
            { k: 'short', label: `🎯 短线做T (${sh.totalSignals || 0})` },
            { k: 'tail', label: `⚡ 尾盘黑马 (${tl.totalSignals || 0})` },
            { k: 'board', label: `🔥 连板打板 (${bd.totalSignals || 0})` },
            { k: 'ignition', label: `🚀 横盘起爆 (${ig.totalSignals || 0})` },
            { k: 'bottom', label: `🛟 深跌抄底 (${bt.totalSignals || 0})` },
          ].map(t => (
            <button
              key={t.k}
              type="button"
              className={`mini ${stratTab === t.k ? 'primary' : ''}`}
              onClick={() => setStratTab(t.k)}
              style={{ marginLeft: 0, fontWeight: stratTab === t.k ? 800 : 600 }}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="perf-search-controls">
          {stratTab === 'short' && (
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
              <input type="checkbox" checked={onlyFillable} onChange={e => setOnlyFillable(e.target.checked)} />
              <span>仅看回踩买进</span>
            </label>
          )}
          <select
            value={dateFilter}
            onChange={e => setDateFilter(e.target.value)}
            className="perf-date-select"
          >
            <option value="all">全部建档日</option>
            {availDates.map(d => (
              <option key={d} value={d}>{d}</option>
            ))}
          </select>
          <input
            type="text"
            placeholder="搜代码 / 名称 / 板块…"
            value={searchKw}
            onChange={e => setSearchKw(e.target.value)}
            className="perf-search-input"
          />
        </div>
      </div>

      {/* 明细表：宽屏 9 列精确对齐零溢出，窄屏自动沉降为单手无横滑卡片 */}
      <div className="perf-table-scroll">
        <div className="perf-table-inner">
          <div className="perf-grid-header">
            <div>策略赛道</div>
            <div>建档 / 闸门</div>
            <div>标的 / 评级</div>
            <div>买入基准价</div>
            <div>列A / 现收益</div>
            <div>列B回踩 / 做Tα</div>
            <div>极值(盈/撤)</div>
            <div>各时间节点收益率</div>
            <div style={{ textAlign: 'right' }}>诊断 / 跟踪 / 自选</div>
          </div>

          {loading && !data && (
            <div style={{ padding: '30px', textAlign: 'center', color: 'var(--mute)', fontSize: '13px' }}>
              正在聚合六维策略信号并拉取日K线实时回算…
            </div>
          )}

          {!loading && filteredRecords.length === 0 && (
            <div style={{ padding: '30px', textAlign: 'center', color: 'var(--sub)', fontSize: '13px' }}>
              当前筛选条件下暂无建档记录，可点击右上角「⟳ 同步今日各池建档」。
            </div>
          )}

          {filteredRecords.map((r, idx) => {
            const sm = STRAT_META[r.strategy] || STRAT_META.short;
            const c6 = String(r.code || '').padStart(6, '0');
            return (
              <div
                key={r.id}
                className={`perf-grid-row ${idx % 2 === 1 ? 'is-alt' : ''}`}
                style={{
                  borderBottom: idx === filteredRecords.length - 1 ? 'none' : '1px solid var(--line)',
                }}
              >
                <div className="pgr-col-strat">
                  <span style={{ fontSize: '11px', fontWeight: 800, padding: '2px 6px', borderRadius: '4px', background: sm.bg, color: sm.color, border: `1px solid ${sm.border}`, display: 'inline-block', whiteSpace: 'nowrap' }}>
                    {sm.icon} {sm.label}
                  </span>
                  {r.subType && (
                    <div style={{ fontSize: '10.5px', color: 'var(--mute)', marginTop: '2px' }}>{r.subType}</div>
                  )}
                </div>

                <div className="pgr-col-date" style={{ fontFamily: 'monospace', fontSize: '11px' }}>
                  <div>{r.signalDate}</div>
                  <div style={{ color: r.env === 'BAD' || r.env === 'RED' ? 'var(--up)' : r.env === 'WARN' || r.env === 'YELLOW' ? '#d97706' : 'var(--down-d)', fontWeight: 700 }}>
                    闸门:{r.env}
                  </div>
                </div>

                <div className="pgr-col-ident" style={{ minWidth: 0 }}>
                  <div style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <b>{r.name}</b>
                    <span style={{ fontFamily: 'monospace', fontSize: '11px', color: 'var(--mute)' }}>{c6}</span>
                    {r.dragonStars != null && r.dragonStars >= 4.0 && (
                      <span style={{ fontSize: '9.5px', padding: '0 4px', borderRadius: '3px', background: 'var(--warn-bg)', color: 'var(--warn-d)', border: '1px solid var(--warn-b)', fontWeight: 700 }}>
                        🐉{r.dragonStars}★
                      </span>
                    )}
                    {r.isMainTheme && (
                      <span style={{ fontSize: '9.5px', padding: '0 4px', borderRadius: '3px', background: 'var(--up-bg)', color: 'var(--up)', border: '1px solid var(--up-b)', fontWeight: 700 }}>
                        🎯主线
                      </span>
                    )}
                    {r.rightSideConfirm && (
                      <span style={{ fontSize: '9.5px', padding: '0 4px', borderRadius: '3px', background: 'var(--info-bg)', color: 'var(--accent-d)', border: '1px solid var(--info-b)', fontWeight: 700 }}>
                        ✅右侧
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: '10.5px', color: 'var(--sub)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {r.score ? `${Math.round(r.score)}分` : ''}{r.verdict ? ` · ${r.verdict}` : ''}{r.hybk ? ` · ${r.hybk}` : ''}
                    {r.rs5d != null ? ` · RS5d ${r.rs5d >= 0 ? '+' : ''}${r.rs5d}%` : ''}
                    {r.isMysticResonant && r.mysticCluster ? ` · 🔮${r.mysticCluster}` : ''}
                  </div>
                </div>

                <div className="pgr-col-px" style={{ fontFamily: 'monospace', fontSize: '11px' }}>
                  <div>现 ¥{f2(r.latestPrice)}</div>
                  <div style={{ color: 'var(--mute)' }}>
                    {r.entryPrice ? `入 ¥${f2(r.entryPrice)}` : `锚 ¥${f2(r.buy || r.refPrice)}`}
                  </div>
                </div>

                <div className="pgr-col-ret" style={{ fontFamily: 'monospace', fontWeight: 800, color: retColor(r.retLatest) }}>
                  <div>{fmtRet(r.retLatest, '待T+1')}</div>
                  {r.totalReturnWithT != null && (
                    <div style={{ fontSize: '10.5px', color: retColor(r.totalReturnWithT) }}>
                      含T {fmtRet(r.totalReturnWithT)}
                    </div>
                  )}
                </div>

                <div className="pgr-col-alt" style={{ fontFamily: 'monospace', fontSize: '11px' }}>
                  {r.strategy === 'short' ? (
                    <>
                      <div style={{ fontWeight: 700, color: r.pullbackFilled === false ? 'var(--mute)' : retColor(r.retAltLatest) }}>
                        {r.pullbackFilled === true ? `踩 ¥${f2(r.pullbackEntryPrice)} ${fmtRet(r.retAltLatest)}` : r.pullbackFilled === false ? '未踩到踏空' : '待T+1回踩'}
                      </div>
                      <div style={{ color: retColor(r.tAlphaPct) }}>
                        做Tα {fmtRet(r.tAlphaPct)}
                      </div>
                    </>
                  ) : r.strategy === 'steady' ? (
                    <div style={{ color: retColor(r.tAlphaPct), fontWeight: 700 }}>
                      倒Tα {fmtRet(r.tAlphaPct)} ({r.tTriggeredDays}次)
                    </div>
                  ) : r.strategy === 'tail' ? (
                    <div style={{ color: retColor(r.horizons?.t1RuleExit), fontWeight: 700 }}>
                      规则出 {fmtRet(r.horizons?.t1RuleExit, '待T+1')}
                    </div>
                  ) : r.strategy === 'ignition' ? (
                    <div style={{ color: 'var(--warn-d)', fontWeight: 700 }}>
                      月{r.monthVolRatio || '—'}x · 缩{r.volShrinkPct || '—'}%
                    </div>
                  ) : r.strategy === 'bottom' ? (
                    <div style={{ color: 'var(--down-d)', fontWeight: 700 }}>
                      回撤{r.stockDrawdownPct || '—'}%
                    </div>
                  ) : (
                    <div style={{ color: r.horizons?.promotedT1 ? 'var(--up)' : 'var(--mute)', fontWeight: 700 }}>
                      {r.horizons?.promotedT1 === true ? '🔥 次日晋级' : r.horizons?.promotedT1 === false ? '次日未晋级' : '待T+1开盘'}
                    </div>
                  )}
                </div>

                <div className="pgr-col-ext" style={{ fontFamily: 'monospace', fontSize: '11px' }}>
                  <div style={{ color: 'var(--up)' }}>{fmtRet(r.maxGainPct, '—')}</div>
                  <div style={{ color: 'var(--down)' }}>{fmtRet(r.maxDrawdownPct, '—')}</div>
                </div>

                <div className="pgr-col-horizons">{renderHorizonChips(r)}</div>

                <div className="pgr-col-acts">
                  <BoardStockActions
                    stock={{ ...r, code: c6 }}
                    inPoolCodes={inPoolCodes}
                    herdCodeSet={trackedCodes}
                    herdBusyCode={trackBusyCode}
                    onHerdAction={handleTrackStock}
                    onJumpHerd={() => onTabChange && onTabChange('/ignition')}
                    onAddSingle={handleAddSingleToPool}
                    onSelectStock={onSelectStock}
                    onJumpIgnition={onJumpIgnition}
                    showScore={false}
                    allowAllBoardsTrack={true}
                    compact={true}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
