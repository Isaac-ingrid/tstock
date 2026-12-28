'use client';

import ReconciliationCard from '../components/ReconciliationCard.jsx';
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  fetchStrategyPerf,
  triggerStrategySnapshot,
  runHistoricalBacktest,
  fetchIgnitionTracking,
  postIgnitionTrackingAction,
  loadLocalTrackedCodes,
} from '../services/api.js';
import { SYSTEM_VIOLATION_TAGS } from '../services/risk.js';
import { f2, toastOk, toastErr, copyPlain } from '../services/utils.js';
import { BoardStockActions } from '../components/board/boardShared.jsx';

const STRAT_META = {
  steady: { label: '稳健长线', color: 'var(--accent-d)', bg: 'var(--info-bg)', border: 'var(--info-b)', icon: '🛡️', route: '/trade' },
  short: { label: '短线做T', color: 'var(--teal)', bg: 'var(--teal-bg)', border: 'var(--teal-b)', icon: '🎯', route: '/trade' },
  tail: { label: '尾盘黑马', color: 'var(--accent-d)', bg: 'var(--accent-bg)', border: 'var(--accent-b)', icon: '⚡', route: '/tail' },
  board: { label: '连板打板', color: 'var(--up)', bg: 'var(--up-bg)', border: 'var(--up-b)', icon: '🔥', route: '/board' },
  ignition: { label: '横盘起爆', color: 'var(--warn-d)', bg: 'var(--warn-bg)', border: 'var(--warn-b)', icon: '🚀', route: '/ignition' },
  bottom: { label: '深跌抄底', color: 'var(--down-d)', bg: 'var(--down-bg)', border: 'var(--down-b)', icon: '🛟', route: '/ignition' },
};

const STATE_BADGE_META = {
  BROAD_RALLY: { label: '🔥 普涨共振', short: '普涨共振', bg: 'var(--up-bg)', color: 'var(--up)', border: 'var(--up-b)' },
  STRUCTURAL_ROTATION: { label: '🎯 结构分化', short: '结构分化', bg: 'var(--info-bg)', color: 'var(--accent-d)', border: 'var(--info-b)' },
  CLIMAX_TRANSITION: { label: '⚠️ 高潮拐点', short: '高潮拐点', bg: 'var(--warn-bg)', color: 'var(--warn-d)', border: 'var(--warn-b)' },
  BROAD_SELLOFF: { label: '🌧️ 普跌下行', short: '普跌下行', bg: 'var(--down-bg)', color: 'var(--down-d)', border: 'var(--down-b)' },
  WASHOUT_BOUNCE: { label: '🛟 冰点修复', short: '冰点修复', bg: 'var(--teal-bg)', color: 'var(--teal)', border: 'var(--teal-b)' },
};

const EXIT_REASON_LABELS = {
  TP2_FULL_SURGE: '🎯 TP2全止盈',
  TP2_TARGET: '🎯 TP2目标止盈',
  BREAKEVEN_STOP: '🛡️ 半盈推保本出',
  HARD_STOP: '✂️ 触硬止损',
  STOP_GAP_OPEN: '⚡ 跳空破位止损',
  TIME_STOP: '⏱️ 到期时间止损',
  MA60_TREND_STOP: '📐 破MA60趋势防守',
  CYCLE_TAKE_PROFIT: '📅 周期届满止盈',
  CYCLE_REVIEW_EXIT: '📅 季度复核换仓',
  TAIL_T1_CUTOFF: '🌅 T+1隔夜兑现',
  BOARD_UNSEALED_EXIT: '📉 断板纪律出清',
  BOARD_CYCLE_EXIT: '🔥 连板周期兑现',
  MISSED: '🕊️ 未回踩踏空',
  SKIPPED_GAP: '🚫 高开超买区放弃',
  SKIPPED_GAP_DOWN: '⬇️ 跳空破买区放弃',
  SKIPPED_WEAK_AUCTION: '🥀 竞价绿开放弃',
  UNFILLED_POST_AUCTION: '09:30 竞价确认后未成交',
  BLOCKED_LIMIT_UP: '🔒 一字涨停排不进',
  OPEN_T0_LOCKED: '🌙 T+0锁仓中',
  OPEN_HOLDING: '⏳ 在途持仓中',
  OPEN_AFTER_TP1: '⏳ 半仓已盈在途',
};

function fmtRet(v, emptyText = '待结算') {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return emptyText;
  const n = Number(v);
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function fmtR(v, emptyText = '—') {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return emptyText;
  const n = Number(v);
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}R`;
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
            <b style={{ fontSize: '14px', fontFamily: 'monospace', color: retColor(stats.mean ?? stats.meanNetPct) }}>
              {fmtRet(stats.mean ?? stats.meanNetPct)}
            </b>
            <span style={{ fontSize: '11px', color: 'var(--sub)' }}>胜率 <b>{stats.winRate}%</b></span>
          </div>
          <div style={{ fontSize: '10.5px', color: 'var(--mute)', marginTop: '2px', fontFamily: 'monospace' }}>
            中位 {fmtRet(stats.median ?? stats.medianNetPct)} · 样本{c}
            {stats.avgR != null ? ` · ${fmtR(stats.avgR)}` : (stats.bigLossRate != null ? ` · 大面${stats.bigLossRate}%` : '')}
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
    ? { bg: 'var(--risk-bg)', color: 'var(--risk-d)', border: 'var(--risk-b)' }
    : st === 'VERIFIED_EDGE'
      ? { bg: 'var(--safe-bg)', color: 'var(--safe-d)', border: 'var(--safe-b)' }
      : st === 'NEUTRAL_EDGE'
        ? { bg: 'var(--warn-bg)', color: 'var(--warn-d)', border: 'var(--warn-b)' }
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

function ShadowEquitySvgChart({ curve = [], trackMode = 'historical' }) {
  if (!Array.isArray(curve) || curve.length < 2) {
    return (
      <div style={{ padding: '24px', textAlign: 'center', color: 'var(--mute)', fontSize: '12.5px', background: 'var(--card)', borderRadius: '8px', border: '1px solid var(--line)' }}>
        {trackMode === 'live'
          ? '实盘前向闭环净值序列点不足（待积累更多交易日实盘建档后自动绘制曲线）'
          : '暂无足够净值序列点（请点击右上角「⚡ 运行近3年跨周期回溯」生成完整账户曲线）'}
      </div>
    );
  }

  const safeNorm = (v, fb = 1) => {
    if (v === null || v === undefined || v === '') return fb;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fb;
  };
  const safeDd = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(0, n) : 0;
  };

  const W = 860;
  const H_TOP = 155;
  const H_GAP = 16;
  const H_BOT = 58;
  const H = H_TOP + H_GAP + H_BOT + 22;
  const PAD_L = 48;
  const PAD_R = 16;
  const plotW = W - PAD_L - PAD_R;

  const eqVals = curve.map(p => safeNorm(p.equityNorm, 1));
  const csiVals = curve.map(p => safeNorm(p.csi1000Norm, 1));
  const medVals = curve.map(p => safeNorm(p.allAMedianNorm, 1));
  const hasDualCompare = curve.some(p => p.rawBaselineNorm != null || p.l0OnlyNorm != null);
  const hasCore2 = curve.some(p => p.core2Norm != null);
  const core2Vals = hasCore2 ? curve.map(p => safeNorm(p.core2Norm, safeNorm(p.equityNorm, 1))) : [];
  const l0Vals = hasDualCompare ? curve.map(p => safeNorm(p.l0OnlyNorm ?? p.equityNorm, 1)) : [];
  const rawVals = hasDualCompare ? curve.map(p => safeNorm(p.rawBaselineNorm ?? p.equityNorm, 1)) : [];
  const ddVals = curve.map(p => safeDd(p.drawdownPct));

  const allNorm = [...eqVals, ...csiVals, ...medVals, ...core2Vals, ...l0Vals, ...rawVals, 1.0];
  const minY = Math.min(...allNorm) * 0.985;
  const maxY = Math.max(...allNorm) * 1.015;
  const spanY = Math.max(0.04, maxY - minY);
  const minDd = Math.min(-3.0, ...ddVals);

  const xAt = idx => PAD_L + (idx / Math.max(1, curve.length - 1)) * plotW;
  const yTop = val => 10 + (1 - (val - minY) / spanY) * (H_TOP - 16);
  const botTopY = H_TOP + H_GAP;
  const yBot = dd => botTopY + (Math.abs(dd) / Math.abs(minDd)) * (H_BOT - 6);

  const buildPath = arr =>
    arr.map((v, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yTop(v).toFixed(1)}`).join(' ');

  const eqPath = buildPath(eqVals);
  const core2Path = hasCore2 ? buildPath(core2Vals) : '';
  const csiPath = buildPath(csiVals);
  const medPath = buildPath(medVals);
  const l0Path = hasDualCompare ? buildPath(l0Vals) : '';
  const rawPath = hasDualCompare ? buildPath(rawVals) : '';

  const ddLine = ddVals.map((v, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yBot(v).toFixed(1)}`).join(' ');
  const ddArea = `${ddLine} L${xAt(curve.length - 1).toFixed(1)},${botTopY} L${xAt(0).toFixed(1)},${botTopY} Z`;

  const base1Y = yTop(1.0);
  const midIdx = Math.floor(curve.length / 2);
  const fmtSignedPct = normVal => `${normVal >= 1 ? '+' : ''}${((normVal - 1) * 100).toFixed(1)}%`;

  return (
    <div style={{ background: 'var(--card)', border: '1px solid var(--line)', borderRadius: '9px', padding: '10px 12px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '6px', fontSize: '11.5px', fontVariantNumeric: 'tabular-nums' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '13px', flexWrap: 'wrap' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontWeight: 800, color: 'var(--up)' }}>
            <span style={{ width: '14px', height: '3px', background: 'var(--up)', display: 'inline-block', borderRadius: '2px' }} />
            {trackMode === 'historical' ? 'L2 优化主账户·严选+冻结L0' : 'L2 实盘前向影子账户'} ({fmtSignedPct(eqVals[eqVals.length - 1])})
          </span>
          {hasCore2 && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', color: 'var(--accent)', fontWeight: 800 }}>
              <span style={{ width: '14px', height: '2.5px', background: 'var(--accent)', display: 'inline-block', borderRadius: '2px' }} />
              Core-2 起爆+稳健 ({fmtSignedPct(core2Vals[core2Vals.length - 1])})
            </span>
          )}
          {hasDualCompare && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', color: 'var(--teal)', fontWeight: 700 }}>
              <span style={{ width: '14px', height: '2px', borderTop: '2px dashed var(--teal)', display: 'inline-block' }} />
              仅冻结L0·未收紧分化 ({fmtSignedPct(l0Vals[l0Vals.length - 1])})
            </span>
          )}
          {hasDualCompare && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', color: 'var(--warn)', fontWeight: 700 }}>
              <span style={{ width: '14px', height: '2px', borderTop: '2px dashed var(--warn)', display: 'inline-block' }} />
              优化前原始全混基线 ({fmtSignedPct(rawVals[rawVals.length - 1])})
            </span>
          )}
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', color: 'var(--info)', fontWeight: 600 }}>
            <span style={{ width: '14px', height: '2px', borderTop: '2px dashed var(--info)', display: 'inline-block' }} />
            中证1000基准 ({fmtSignedPct(csiVals[csiVals.length - 1])})
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', color: 'var(--sub)', fontWeight: 600 }}>
            <span style={{ width: '14px', height: '2px', borderTop: '2px dotted var(--sub)', display: 'inline-block' }} />
            全A日均中位数连乘 ({fmtSignedPct(medVals[medVals.length - 1])})
          </span>
        </div>
        <span style={{ fontSize: '11px', color: 'var(--mute)', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums' }}>
          区间: {curve[0]?.date} ~ {curve[curve.length - 1]?.date}（下方阴影为主账户水下回撤深度）
        </span>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`L2 影子账户净值与水下回撤对比曲线，区间 ${curve[0]?.date || ''} 至 ${curve[curve.length - 1]?.date || ''}`}
        style={{ width: '100%', height: 'auto', display: 'block', overflow: 'visible' }}
      >
        {/* 净值 1.0 基准线与网格 */}
        <line x1={PAD_L} y1={base1Y} x2={W - PAD_R} y2={base1Y} stroke="var(--sub)" strokeOpacity="0.35" strokeDasharray="3,3" />
        <text x={PAD_L - 6} y={yTop(maxY) + 4} fontSize="10" fill="var(--mute)" textAnchor="end" fontFamily="var(--font-mono)">
          {maxY.toFixed(2)}x
        </text>
        <text x={PAD_L - 6} y={base1Y + 3} fontSize="10" fill="var(--mute)" textAnchor="end" fontFamily="var(--font-mono)">
          1.00x
        </text>
        <text x={PAD_L - 6} y={yTop(minY)} fontSize="10" fill="var(--mute)" textAnchor="end" fontFamily="var(--font-mono)">
          {minY.toFixed(2)}x
        </text>

        {/* 多条净值对比线（含 Core-2 与优化前基线对比叠加） */}
        <path d={medPath} fill="none" stroke="var(--sub)" strokeWidth="1.3" strokeDasharray="2,3" />
        {hasDualCompare && <path d={rawPath} fill="none" stroke="var(--warn)" strokeWidth="1.5" strokeDasharray="4,3" />}
        <path d={csiPath} fill="none" stroke="var(--info)" strokeWidth="1.6" strokeDasharray="5,4" />
        {hasDualCompare && <path d={l0Path} fill="none" stroke="var(--teal)" strokeWidth="1.7" strokeDasharray="6,3" />}
        {hasCore2 && <path d={core2Path} fill="none" stroke="var(--accent)" strokeWidth="2.1" />}
        <path d={eqPath} fill="none" stroke="var(--up)" strokeWidth="2.5" />

        {/* 水下回撤区 */}
        <line x1={PAD_L} y1={botTopY} x2={W - PAD_R} y2={botTopY} stroke="var(--sub)" strokeOpacity="0.35" />
        <path d={ddArea} fill="var(--down-bg)" />
        <path d={ddLine} fill="none" stroke="var(--down)" strokeWidth="1.5" />
        <text x={PAD_L - 6} y={botTopY + 8} fontSize="9.5" fill="var(--mute)" textAnchor="end" fontFamily="var(--font-mono)">
          0%
        </text>
        <text x={PAD_L - 6} y={botTopY + H_BOT - 4} fontSize="9.5" fill="var(--down)" textAnchor="end" fontFamily="var(--font-mono)">
          {minDd.toFixed(1)}%
        </text>

        {/* X 轴日期刻度 */}
        <text x={PAD_L} y={H - 4} fontSize="10" fill="var(--mute)" textAnchor="start" fontFamily="var(--font-mono)">
          {curve[0]?.date}
        </text>
        <text x={xAt(midIdx)} y={H - 4} fontSize="10" fill="var(--mute)" textAnchor="middle" fontFamily="var(--font-mono)">
          {curve[midIdx]?.date}
        </text>
        <text x={W - PAD_R} y={H - 4} fontSize="10" fill="var(--mute)" textAnchor="end" fontFamily="var(--font-mono)">
          {curve[curve.length - 1]?.date}
        </text>
      </svg>
    </div>
  );
}

export default function PerfPage({
  refreshKey, onReconciled, onOpenBrokerImport, vaultSynced,
  totalAssets,
  initialData = null,
  tradeLogs = [],
  pool = [],
  onAddStock,
  onSelectStock,
  onJumpIgnition,
  onTabChange,
  onTrustGatesChange = null,
}) {
  const [data, setData] = useState(initialData);
  const [loading, setLoading] = useState(!initialData);
  const [syncing, setSyncing] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const [replayDays, setReplayDays] = useState(680);
  const [evalTrack, setEvalTrack] = useState('historical'); // 'historical' | 'live' | 'compare'
  const [regimeStratFilter, setRegimeStratFilter] = useState('all');
  const [stateFilter, setStateFilter] = useState('all');
  const [error, setError] = useState('');
  const [stratTab, setStratTab] = useState('all');
  const [dateFilter, setDateFilter] = useState('all');
  const [searchKw, setSearchKw] = useState('');
  const [onlyFillable, setOnlyFillable] = useState(false);
  const [trackedCodes, setTrackedCodes] = useState(() => new Set(loadLocalTrackedCodes()));
  const [trackBusyCode, setTrackBusyCode] = useState('');
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadPerf = useCallback(async (forceRefresh = false) => {
    const seq = ++loadSeqRef.current;
    try {
      if (mountedRef.current) {
        setLoading(true);
        setError('');
      }
      const res = await fetchStrategyPerf(forceRefresh);
      if (!mountedRef.current || seq !== loadSeqRef.current) return false;
      onTrustGatesChange?.(res);
      if (res && res.ok) {
        setData(res);
        // 若本地尚未生成多年度历史回溯账本，首次自动落到实盘视图并在顶部引导一键生成
        if (!res.historicalReplay?.ok) {
          setEvalTrack(prev => (prev === 'historical' ? 'live' : prev));
        }
        return true;
      }
      throw new Error(res?.detail || '获取战绩统计失败');
    } catch (err) {
      if (mountedRef.current && seq === loadSeqRef.current) {
        onTrustGatesChange?.(null);
        setError(err?.message || '战绩接口不可用，请确认后端已启动');
      }
      return false;
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [onTrustGatesChange]);

  const loadTrackedPool = useCallback(async () => {
    try {
      const res = await fetchIgnitionTracking();
      if (!mountedRef.current) return;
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
      if (!mountedRef.current) return;
      const reloaded = await loadPerf(true);
      if (!mountedRef.current) return;
      if (reloaded) {
        toastOk(`已同步今日建档快照（共 ${snap.totalSignals} 条；打板剔除一字${snap.excludedLocked || 0}、尾盘偷袭${snap.excludedLate || 0}）`);
      }
    } catch (err) {
      if (mountedRef.current) toastErr(err?.message || '同步建档失败');
    } finally {
      if (mountedRef.current) setSyncing(false);
    }
  };

  const handleRunMultiYearReplay = async () => {
    try {
      setReplaying(true);
      const res = await runHistoricalBacktest({
        days: Number(replayDays) || 680,
        universeSize: 180,
        initialCapital: 100000,
        riskPerTradePct: 1.5,
      });
      if (!mountedRef.current) return;
      if (res?.busy) {
        toastErr(res.detail || '跨周期回溯正在执行中，请稍候');
        return;
      }
      if (!res || res.ok === false) {
        toastErr(res?.detail || '跨周期回溯执行未返回有效结果');
        return;
      }
      const reloaded = await loadPerf(false);
      if (!mountedRef.current) return;
      if (reloaded) {
        setEvalTrack('historical');
        toastOk(
          `✓ 已完成 ${res.actualTradingDays} 个交易日 (${res.startDate}~${res.endDate}) 五态回溯！共撮合 ${res.totalSignals} 条契约信号，耗时 ${res.elapsedSec}s`
        );
      }
    } catch (err) {
      if (mountedRef.current) toastErr(err?.message || '运行跨周期回溯失败');
    } finally {
      if (mountedRef.current) setReplaying(false);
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
      if (!mountedRef.current) return;
      if (res && res.ok) {
        setTrackedCodes(prev => {
          const next = new Set(prev);
          if (action === 'add') next.add(code6);
          else next.delete(code6);
          return next;
        });
        toastOk(
          action === 'add'
            ? `📌 已将 ${item?.name || code6} 加入多周期跟踪池！`
            : `已将 ${item?.name || code6} 移出多周期跟踪池`
        );
      } else {
        toastErr(res?.detail || '更新跟踪池失败');
      }
    } catch (err) {
      if (mountedRef.current) toastErr('加入跟踪池失败：' + (err?.message || '未知错误'));
    } finally {
      if (mountedRef.current) setTrackBusyCode('');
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
        strategyVersion: r?.strategyVersion,
        ignitionSubtype: r?.ignitionSubtype,
        subType: r?.subType,
        strategyTag: sm.label,
        refPrice: refPx > 0 ? refPx : undefined,
      },
      { jumpToTrade: false }
    );
  }, [onAddStock]);

  const inPoolCodes = useMemo(() => new Set((pool || []).map(s => String(s.code).padStart(6, '0'))), [pool]);
  const histReplay = data?.historicalReplay?.ok ? data.historicalReplay : null;
  const liveEval = data?.liveEvaluation || null;
  const trustGates = data?.trustGates || {};
  const latestRegime = data?.marketBreadth?.latestRegime || null;

  // 根据当前选中的评估轨道切换主数据源
  const activeEvalBundle = useMemo(() => {
    if (evalTrack === 'historical' && histReplay) {
      return {
        mode: 'historical',
        title: `近 ${Number.isFinite(Number(histReplay.actualTradingDays)) && Number(histReplay.actualTradingDays) > 0 ? (Number(histReplay.actualTradingDays) / 242).toFixed(1) : '—'} 年跨周期历史回溯 (${histReplay.startDate || '—'} ~ ${histReplay.endDate || '—'})`,
        fidelityBadge: `${histReplay.researchProxy ? "研究代理 · 存续样本 · 组合整手及逐单最低佣金" : "日线撮合"} · 单边滑点 ${histReplay.slippageSidePct == null ? '—' : histReplay.slippageSidePct + '%'}`,
        contractSummaries: histReplay.contractSummaries || {},
        regimeBreakdown: histReplay.regimeBreakdown || { states: [] },
        transitionMatrix: histReplay.transitionMatrix || { transitions: [], dangerPaths: [], goldenPaths: [] },
        shadowPortfolio: histReplay.shadowPortfolio || null,
        optimizationComparison: histReplay.optimizationComparison || null,
        records: histReplay.records || [],
      };
    }
    return {
      mode: 'live',
      title: `前向纸面观察账本（逐日冻结） (${liveEval?.startDate || data?.baselineDate || '2026-10-29'} ~ ${liveEval?.endDate || '至今'})`,
      fidelityBadge: `前向纸面信号 · 按日建档 · 税费 ${data?.feeRatePct ?? 0.102}%`,
      contractSummaries: liveEval?.contractSummaries || {},
      regimeBreakdown: liveEval?.regimeBreakdown || { states: [] },
      transitionMatrix: liveEval?.transitionMatrix || { transitions: [], dangerPaths: [], goldenPaths: [] },
      shadowPortfolio: liveEval?.shadowPortfolio || null,
      optimizationComparison: null,
      records: data?.records || [],
    };
  }, [evalTrack, histReplay, liveEval, data]);

  const records = activeEvalBundle.records;
  const summaries = useMemo(() => data?.summaries || {}, [data]);
  const factorAttribution = useMemo(() => data?.factorAttribution || { factors: [] }, [data]);

  // L3 人机执行偏离对账（比对用户实盘 tradeLogs 与系统契约/违纪标签）
  const humanAudit = useMemo(() => {
    const closed = (tradeLogs || []).filter(lg => {
      const isPureBuy = lg.dir === '买入建仓' || lg.dir === '买入加仓' || lg.dir === '直接买入' || lg.dir === '尾盘买入' || lg.dir === '底仓建仓';
      return !isPureBuy && ((+lg.buy > 0 && +lg.sell > 0) || Number.isFinite(Number(lg.net)));
    });
    const liveSignalCodes = new Set((data?.records || []).map(r => String(r.code || '').padStart(6, '0')));
    let cleanCount = 0;
    let cleanNet = 0;
    let violatedCount = 0;
    let violatedNet = 0;
    let offPlanCount = 0;
    let offPlanNet = 0;
    let chaseSlipCount = 0;
    let chaseSlipNet = 0;

    closed.forEach(lg => {
      const net = Number(lg.net) || 0;
      const code6 = String(lg.code || lg.stock?.match(/\d{6}/)?.[0] || '').padStart(6, '0');
      const tags = Array.isArray(lg.mistakeTags) ? lg.mistakeTags : (Array.isArray(lg.mistakes) ? lg.mistakes : []);
      const hasViolation = tags.some(t => SYSTEM_VIOLATION_TAGS.has(t));
      const bmBuy = Number(lg.systemBenchmark?.sysBuy || 0);
      const buyPx = Number(lg.buy || 0);
      const chased = bmBuy > 0 && buyPx > bmBuy * 1.008;

      if (hasViolation) {
        violatedCount += 1;
        violatedNet += net;
      } else {
        cleanCount += 1;
        cleanNet += net;
      }
      if (code6 && code6 !== '000000' && liveSignalCodes.size > 0 && !liveSignalCodes.has(code6) && !lg.systemBenchmark?.source) {
        offPlanCount += 1;
        offPlanNet += net;
      }
      if (chased) {
        chaseSlipCount += 1;
        chaseSlipNet += net;
      }
    });

    const wins = closed.filter(lg => (+lg.net || 0) > 0).length;
    const netSum = closed.reduce((acc, lg) => acc + (+lg.net || 0), 0);
    const liveShadowPnl = liveEval?.shadowPortfolio?.ok
      ? Math.round((liveEval.shadowPortfolio.finalEquity - liveEval.shadowPortfolio.initialCapital) * 100) / 100
      : 0;

    return {
      totalTrades: closed.length,
      winRate: closed.length > 0 ? ((wins / closed.length) * 100).toFixed(1) : null,
      netSum: Math.round(netSum * 100) / 100,
      cleanCount,
      cleanNet: Math.round(cleanNet * 100) / 100,
      violatedCount,
      violatedNet: Math.round(violatedNet * 100) / 100,
      offPlanCount,
      offPlanNet: Math.round(offPlanNet * 100) / 100,
      chaseSlipCount,
      chaseSlipNet: Math.round(chaseSlipNet * 100) / 100,
      liveShadowPnl,
      gapVsShadow: Math.round((netSum - liveShadowPnl) * 100) / 100,
    };
  }, [tradeLogs, data, liveEval]);

  const availDates = useMemo(() => {
    return Array.from(new Set(records.map(r => r.signalDate))).sort().reverse().slice(0, 120);
  }, [records]);

  const filteredRecords = useMemo(() => {
    return records.filter(r => {
      if (stratTab !== 'all' && r.strategy !== stratTab) return false;
      if (stateFilter !== 'all' && (r.contractEval?.decisionState || r.contractEval?.entryState || r.marketState) !== stateFilter) return false;
      if (dateFilter !== 'all' && r.signalDate !== dateFilter) return false;
      if (onlyFillable && r.contractEval?.fillStatus !== 'FILLED') return false;
      if (searchKw.trim()) {
        const q = searchKw.trim().toLowerCase();
        return String(r.code || '').includes(q) || String(r.name || '').toLowerCase().includes(q) || String(r.hybk || '').toLowerCase().includes(q);
      }
      return true;
    });
  }, [records, stratTab, stateFilter, dateFilter, onlyFillable, searchKw]);

  const handleCopyReport = () => {
    if (!data) return;
    const sp = activeEvalBundle.shadowPortfolio || {};
    const lines = [
      `📊【智策战情室 · 全周期契约测评与影子账户报告】`,
      `当前视角：${activeEvalBundle.title}`,
      latestRegime
        ? `今日市场五态：${latestRegime.stateIcon || ''} ${latestRegime.stateLabel} (上涨占比 ${latestRegime.upRatioPct}% · 中位数 ${fmtRet(latestRegime.medianChgPct)} · 风控阀 ${latestRegime.riskValve} · 总仓上限 ${latestRegime.allowedCapPct}%)`
        : '',
      sp.ok
        ? `💰 L2 影子标准账户(¥${sp.initialCapital}): 期末 ¥${f2(sp.finalEquity)} (${fmtRet(sp.totalReturnPct)}, 年化 ${fmtRet(sp.cagrPct)}) ｜ 最大回撤 ${sp.maxDrawdownPct}% ｜ 跑赢中证1000 ${fmtRet(sp.excessVsCsi1000Pct)} ｜ 红灯闸门减亏 ${fmtR(sp.gateSavedR)}`
        : '',
      ...Object.keys(STRAT_META).map(sk => {
        const tg = trustGates[sk];
        if (!tg) return '';
        return `· ${STRAT_META[sk].icon} ${STRAT_META[sk].label}: ${tg.badge} ｜ 闭环${tg.closedCount}笔 E[R]=${fmtR(tg.histStats?.avgR)} 胜率${tg.histStats?.winRate ?? '—'}% ｜ ${tg.todayAdvice}`;
      }),
      `👤 L3 实盘台账对账: ${humanAudit.totalTrades}笔 净盈亏 ¥${f2(humanAudit.netSum)} (合规单 ¥${f2(humanAudit.cleanNet)} / 违纪单 ¥${f2(humanAudit.violatedNet)})`,
    ].filter(Boolean);
    copyPlain(lines.join('\n'), '✓ 已复制全周期策略测评报告');
  };

  const renderHorizonChips = (r) => {
    const ce = r.contractEval;
    const h = r.horizons || {};
    const chips = [];
    if (ce && ce.fillStatus === 'FILLED') {
      const reasonTxt = EXIT_REASON_LABELS[ce.exitReason] || ce.exitReason;
      chips.push([`${reasonTxt}(${ce.heldDays}d)`, ce.netReturnPct]);
      if (ce.alphaVsMedianPct != null) {
        chips.push(['超额α', ce.alphaVsMedianPct]);
      }
    } else if (ce && ce.fillStatus !== 'PENDING') {
      return (
        <span style={{ fontSize: '10.5px', padding: '2px 6px', borderRadius: '4px', background: 'var(--surface)', color: 'var(--sub)', border: '1px solid var(--line)' }}>
          {EXIT_REASON_LABELS[ce.fillStatus] || ce.fillStatus}
        </span>
      );
    }
    if (h.t1 != null) chips.push(['T+1', h.t1]);
    if (h.t3 != null) chips.push(['T+3', h.t3]);
    if (h.t5 != null) chips.push(['T+5', h.t5]);
    if (chips.length === 0) {
      return <span style={{ fontSize: '11px', color: 'var(--mute)' }}>今日建档 · 待 T+1 撮合结算</span>;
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
  const sp = activeEvalBundle.shadowPortfolio;
  const rb = activeEvalBundle.regimeBreakdown;
  const tm = activeEvalBundle.transitionMatrix;

  return (
    <div className="perf-page-wrap">
      {/* 顶部总览与双轨控制横幅（严格遵循 DESIGN.md：分层中性面 + 语义色 Token，无紫色渐变） */}
      <div style={{
        background: 'var(--card)',
        color: 'var(--text)',
        border: '1px solid var(--line2)',
        borderRadius: 'var(--radius-card)',
        padding: '16px 20px',
        marginBottom: '14px',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
          <div>
            <div style={{ fontSize: '18px', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', textWrap: 'balance' }}>
              <span>📊 跨周期五态测评 · 影子标准仓与可信度驾驶舱</span>
              {latestRegime && (
                <span style={{ fontSize: '11.5px', padding: '2px 9px', borderRadius: '999px', background: 'var(--warn-bg)', border: '1px solid var(--warn-b)', color: 'var(--warn-d)', fontVariantNumeric: 'tabular-nums' }}>
                  今日天时：{latestRegime.stateIcon} {latestRegime.stateLabel}（上涨 {latestRegime.upRatioPct}% · 中位数 {fmtRet(latestRegime.medianChgPct)} · 总仓上限 {latestRegime.allowedCapPct}%）
                </span>
              )}
            </div>
            <div style={{ fontSize: '12px', color: 'var(--sub)', marginTop: '5px', lineHeight: 1.5, textWrap: 'pretty' }}>
              三层闭环核验：<b>L1 买卖点契约闭环撮合</b>（买区/分批止盈/硬止损/时间止损） → <b>L2 ¥10万影子标准账户</b>（1R定仓+红灯0%锁仓） → <b>L3 普涨/分化/拐点/普跌/冰点五态超额剥离</b>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap' }}>
            <select
              aria-label="选择历史回溯交易日窗口"
              value={replayDays}
              onChange={e => setReplayDays(Number(e.target.value))}
              disabled={replaying}
              style={{ background: 'var(--surface2)', color: 'var(--text)', border: '1px solid var(--line2)', borderRadius: '6px', padding: '4px 8px', fontSize: '11.5px' }}
            >
              <option value={500}>回溯 500 交易日 (≈2年)</option>
              <option value={680}>回溯 680 交易日 (≈2.8年)</option>
              <option value={750}>回溯 750 交易日 (≈3年)</option>
            </select>
            <button
              type="button"
              className="mini"
              disabled={replaying || syncing || loading}
              onClick={handleRunMultiYearReplay}
              style={{ marginLeft: 0, background: 'var(--warn-bg)', color: 'var(--warn-d)', borderColor: 'var(--warn-b)', padding: '4px 11px', fontWeight: 700 }}
            >
              {replaying ? '⚡ 正在拉取3年日K回溯…' : (histReplay ? '⚡ 刷新跨周期回溯' : '⚡ 运行近3年跨周期回溯')}
            </button>
            <button
              type="button"
              className="mini"
              disabled={syncing || replaying || loading}
              onClick={handleSyncSnapshot}
              style={{ marginLeft: 0, background: 'var(--safe-bg)', color: 'var(--safe-d)', borderColor: 'var(--safe-b)', padding: '4px 11px', fontWeight: 700 }}
            >
              {syncing ? '⟳ 同步中…' : '⟳ 同步今日实盘建档'}
            </button>
            <button
              type="button"
              className="mini"
              disabled={!data || loading}
              onClick={handleCopyReport}
              style={{ marginLeft: 0, background: 'var(--accent-bg)', color: 'var(--accent-d)', borderColor: 'var(--accent-b)', padding: '4px 10px' }}
            >
              📋 复制测评报告
            </button>
          </div>
        </div>

        {/* 双轨切换选项卡 */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', marginTop: '12px', paddingTop: '10px', borderTop: '1px solid var(--line)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            {[
              {
                k: 'historical',
                disabled: !histReplay,
                label: histReplay
                  ? `🔬 近3年跨周期回溯 (${histReplay.actualTradingDays ?? '—'}交易日 · ${histReplay.totalSignals ?? histReplay.records?.length ?? '—'}笔)`
                  : '🔬 近3年跨周期回溯 (待首次生成)',
              },
              {
                k: 'live',
                disabled: false,
                label: `📡 前向纸面观察账本（逐日冻结） (${data?.totalSignals || 0}笔)`,
              },
              {
                k: 'compare',
                disabled: false,
                label: `⚖️ 双轨衰减校准 & L3 人机对账 (${humanAudit.totalTrades}笔实盘)`,
              },
            ].map(tab => (
              <button
                key={tab.k}
                type="button"
                disabled={tab.disabled}
                onClick={() => !tab.disabled && setEvalTrack(tab.k)}
                style={{
                  padding: '5px 11px',
                  borderRadius: '6px',
                  fontSize: '12px',
                  fontWeight: evalTrack === tab.k ? 800 : 600,
                  cursor: tab.disabled ? 'not-allowed' : 'pointer',
                  opacity: tab.disabled ? 0.5 : 1,
                  background: evalTrack === tab.k ? 'var(--info-bg)' : 'var(--surface)',
                  color: evalTrack === tab.k ? 'var(--info-d)' : 'var(--sub)',
                  border: evalTrack === tab.k ? '1px solid var(--info-b)' : '1px solid var(--line)',
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <span style={{ fontSize: '11px', color: 'var(--mute)', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums' }}>
            当前口径：{activeEvalBundle.fidelityBadge}
          </span>
        </div>
      </div>

      {evalTrack === 'live' && <ReconciliationCard {...{ totalAssets, refreshKey, onReconciled, onOpenBrokerImport, vaultSynced }} />}

      {error && (
        <div role="alert" style={{ padding: '14px', marginBottom: '12px', background: 'var(--risk-bg)', border: '1px solid var(--risk-b)', borderRadius: '8px', color: 'var(--risk-d)', fontSize: '13px' }}>
          <b>战绩数据加载失败：</b>{error}
        </div>
      )}

      {!histReplay && !loading && !error && (
        <div style={{ padding: '12px 16px', marginBottom: '14px', borderRadius: '10px', background: 'var(--warn-bg)', border: '1px solid var(--warn-b)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', fontSize: '12.5px' }}>
          <div>
            <b>💡 尚未生成 2.5~3 年跨周期历史回溯基库：</b>点击右侧按钮即可自动拉取四大宽基指数与 180 只全行业分层样本近 680 个交易日前复权日 K，一次性算出五态市场表现与影子账户净值。
          </div>
          <button type="button" className="mini primary" disabled={replaying || syncing || loading} onClick={handleRunMultiYearReplay} style={{ marginLeft: 0, fontWeight: 800 }}>
            {replaying ? '正在拉取并回算…' : '⚡ 立即生成近3年回溯账本'}
          </button>
        </div>
      )}

      {/* 模块一：六大策略 L0~L3 可信度准入与今日五态环境仓位指令 */}
      {Object.keys(trustGates).length > 0 && (
        <div style={{ marginBottom: '14px', padding: '14px 16px', borderRadius: '11px', background: 'var(--surface)', border: '1px solid var(--line2)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
            <div>
              <b style={{ fontSize: '14.5px' }}>🛡️ 六大策略 L0~L3 可信度准入闸门（什么时候可信、该上多少仓位？）</b>
              <div style={{ fontSize: '11.5px', color: 'var(--mute)', marginTop: '2px' }}>
                准入铁律：闭环样本≥50笔、跨越普涨/分化/逆风完整周期且结构分化期正超额方可解锁 <b>L2 (1.0R标准仓)</b>；若实盘前向样本外显著滑坡自动触发 <b>L3 (0.5R降级)</b>。
              </div>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(275px, 1fr))', gap: '10px' }}>
            {Object.keys(STRAT_META).map(sk => {
              const sm = STRAT_META[sk];
              const tg = trustGates[sk];
              if (!tg) return null;
              const hs = tg.histStats || {};
              const ls = tg.liveStats || {};
              const ts = tg.todayEnvStats || {};
              const badgeStyle = tg.tier === 'L2'
                ? { bg: 'var(--safe-bg)', color: 'var(--safe-d)', border: 'var(--safe-b)' }
                : tg.tier === 'L0'
                  ? { bg: 'var(--risk-bg)', color: 'var(--risk-d)', border: 'var(--risk-b)' }
                  : { bg: 'var(--warn-bg)', color: 'var(--warn-d)', border: 'var(--warn-b)' };
              return (
                <div
                  key={sk}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    setStratTab(stratTab === sk ? 'all' : sk);
                    setRegimeStratFilter(regimeStratFilter === sk ? 'all' : sk);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setStratTab(stratTab === sk ? 'all' : sk);
                      setRegimeStratFilter(regimeStratFilter === sk ? 'all' : sk);
                    }
                  }}
                  style={{
                    padding: '11px 12px',
                    borderRadius: '9px',
                    background: 'var(--card)',
                    border: stratTab === sk ? `2px solid ${sm.color}` : '1px solid var(--line)',
                    cursor: 'pointer',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                  }}
                  title="点击联动筛选该策略的五态分层表与交易明细"
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    <b style={{ fontSize: '13.5px', color: sm.color }}>{sm.icon} {sm.label}</b>
                    <span style={{ fontSize: '10.5px', fontWeight: 800, padding: '2px 7px', borderRadius: '4px', background: badgeStyle.bg, color: badgeStyle.color, border: `1px solid ${badgeStyle.border}` }}>
                      {tg.badge}
                    </span>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '6px', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', fontSize: '11px', background: 'var(--surface)', padding: '6px 8px', borderRadius: '6px' }}>
                    <div>
                      <div style={{ fontSize: '10px', color: 'var(--mute)' }}>单笔期望 E[R]</div>
                      <b style={{ color: retColor(hs.avgR), fontSize: '13px' }}>{fmtR(hs.avgR)}</b>
                    </div>
                    <div>
                      <div style={{ fontSize: '10px', color: 'var(--mute)' }}>契约胜率 / PF</div>
                      <b>{hs.winRate ?? '—'}%</b> <span style={{ color: 'var(--sub)' }}>/{hs.profitFactor ?? '—'}</span>
                    </div>
                    <div>
                      <div style={{ fontSize: '10px', color: 'var(--mute)' }}>分化期超额α</div>
                      <b style={{ color: retColor(tg.rotationAlphaPct) }}>{fmtRet(tg.rotationAlphaPct, '—')}</b>
                    </div>
                  </div>

                  <div style={{ fontSize: '11px', color: 'var(--sub)', lineHeight: 1.4 }}>
                    {tg.reason}
                    {ls.count > 0 && (
                      <span style={{ marginLeft: '4px', fontFamily: 'monospace', color: 'var(--mute)' }}>
                        (实盘样本外 {ls.count}笔: {fmtR(ls.avgR)}
                        {tg.causalHealth?.liveEwmaR != null ? ` / EWMA ${fmtR(tg.causalHealth.liveEwmaR)}` : ''})
                      </span>
                    )}
                  </div>

                  <div style={{ marginTop: 'auto', paddingTop: '5px', borderTop: '1px dashed var(--line)', fontSize: '11px', fontWeight: 700, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
                    <span>{tg.todayAdvice}</span>
                    {ts.count > 0 && (
                      <span style={{ fontSize: '10px', fontFamily: 'monospace', color: 'var(--mute)' }}>
                        同态历史{ts.count}笔:{fmtRet(ts.meanNetPct)}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 模块二：L2 影子标准账户净值与水下回撤面板 */}
      {sp && sp.ok && (
        <div style={{ marginBottom: '14px', padding: '14px 16px', borderRadius: '11px', background: 'var(--surface)', border: '1px solid var(--line2)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
            <div>
              <b style={{ fontSize: '14.5px' }}>💰 L2 影子标准账户仿真（¥100,000 本金 · 1R=1.5% 以损定仓 · 红灯 0% 锁仓）</b>
              <span style={{ fontSize: '11.5px', color: 'var(--mute)', marginLeft: '8px' }}>
                {activeEvalBundle.title}
              </span>
            </div>
            <span style={{ fontSize: '11px', fontFamily: 'monospace', color: 'var(--sub)' }}>
              平均仓位占用 {sp.avgPosRatePct}% · 同板块限持 1 只 (规避集中踩雷 {sp.skippedBySectorGuard} 次)
            </span>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '8px', marginBottom: '10px' }}>
            {[
              { k: '期末净值 / 总收益', v: `¥${f2(sp.finalEquity)}`, sub: `${fmtRet(sp.totalReturnPct)} (年化 ${fmtRet(sp.cagrPct)})`, c: retColor(sp.totalReturnPct) },
              { k: '跑赢中证1000超额', v: fmtRet(sp.excessVsCsi1000Pct), sub: `基准同期 ${fmtRet(sp.benchmarkCsi1000Pct)}`, c: retColor(sp.excessVsCsi1000Pct) },
              { k: '最大回撤 / 水下期', v: `${sp.maxDrawdownPct}%`, sub: `最长回撤修复 ${sp.maxUnderwaterDays} 交易日`, c: sp.maxDrawdownPct < -12 ? 'var(--down)' : 'var(--text)' },
              { k: '夏普比 / 卡玛比', v: `${sp.sharpeRatio}`, sub: `Calmar ${sp.calmarRatio} · PF ${sp.profitFactor}`, c: 'var(--text)' },
              { k: '闭环笔数 / 账户胜率', v: `${sp.totalTrades} 笔`, sub: `胜率 ${sp.winRate ?? '—'}% · 单笔 ${fmtR(sp.avgAccountR)}`, c: retColor(sp.avgAccountR) },
              { k: '红灯&L0冻结减亏', v: fmtR((sp.gateSavedR || 0) + (sp.l0FrozenSavedR || 0)), sub: `红灯拦${sp.gateBlockedCount}笔 · L0冻${sp.l0FrozenCount || 0}笔`, c: retColor((sp.gateSavedR || 0) + (sp.l0FrozenSavedR || 0)) },
            ].map(item => (
              <div key={item.k} style={{ padding: '8px 10px', borderRadius: '8px', background: 'var(--card)', border: '1px solid var(--line)' }}>
                <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>{item.k}</div>
                <div style={{ fontSize: '15px', fontWeight: 800, fontFamily: 'monospace', color: item.c, marginTop: '2px' }}>{item.v}</div>
                <div style={{ fontSize: '10.5px', color: 'var(--sub)', marginTop: '2px', fontFamily: 'monospace' }}>{item.sub}</div>
              </div>
            ))}
          </div>

          {activeEvalBundle.optimizationComparison && (
            <div style={{ marginBottom: '10px', padding: '10px 12px', borderRadius: '8px', background: 'var(--card)', border: '1px dashed var(--line2)', fontSize: '11.5px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginBottom: '7px' }}>
                <b style={{ color: 'var(--text)' }}>🔬 无前视 PIT 样本 · 统一因果 EWMA 熔断与隔离负期望赛道对照</b>
                <span style={{ fontSize: '10.5px', color: 'var(--mute)', fontFamily: 'monospace' }}>
                  统一累计+EWMA({sp.l0RollingWindow || 25}) 熔断赛道: {(sp.frozenL0Strategies || []).join(', ') || '无'} (规避 {fmtR(sp.l0FrozenSavedR)} · L3降档 {sp.l3ThrottledCount || 0}笔)
                </span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(215px, 1fr))', gap: '8px', fontFamily: 'monospace', fontSize: '11px' }}>
                {(() => {
                  const oc = activeEvalBundle.optimizationComparison;
                  const rawS = oc.rawBaselineShadow || {};
                  const l0S = oc.l0FrozenOnlyShadow || {};
                  const optS = oc.optimizedShadow || {};
                  const core2S = oc.core2Shadow || null;
                  const igCmp = oc.strategyBeforeAfter?.ignition || {};
                  const shCmp = oc.strategyBeforeAfter?.short || {};
                  return (
                    <>
                      <div style={{ padding: '6px 8px', borderRadius: '6px', background: 'var(--surface)', borderLeft: '3px solid var(--warn)' }}>
                        <div style={{ fontWeight: 700, color: 'var(--warn-d)' }}>① 优化前原始全混基线</div>
                        <div>净值 ¥{f2(rawS.finalEquity)} ({fmtRet(rawS.totalReturnPct)})</div>
                        <div style={{ color: 'var(--sub)' }}>回撤 {rawS.maxDrawdownPct}% · 夏普 {rawS.sharpeRatio} · {rawS.totalTrades}笔</div>
                      </div>
                      <div style={{ padding: '6px 8px', borderRadius: '6px', background: 'var(--surface)', borderLeft: '3px solid var(--teal)' }}>
                        <div style={{ fontWeight: 700, color: 'var(--teal)' }}>② 仅统一因果 L0/EWMA (未收紧分化)</div>
                        <div>净值 ¥{f2(l0S.finalEquity)} ({fmtRet(l0S.totalReturnPct)})</div>
                        <div style={{ color: 'var(--sub)' }}>回撤 {l0S.maxDrawdownPct}% · 夏普 {l0S.sharpeRatio} · Calmar {l0S.calmarRatio}</div>
                      </div>
                      <div style={{ padding: '6px 8px', borderRadius: '6px', background: 'var(--surface)', borderLeft: '3px solid var(--up)' }}>
                        <div style={{ fontWeight: 800, color: 'var(--up)' }}>③ 全5赛道 + 严选 + 统一 EWMA</div>
                        <div>净值 ¥{f2(optS.finalEquity)} ({fmtRet(optS.totalReturnPct)})</div>
                        <div style={{ color: 'var(--sub)' }}>回撤 {optS.maxDrawdownPct}% · 夏普 {optS.sharpeRatio} · PF {optS.profitFactor} · 胜{optS.winRate}%</div>
                      </div>
                      {core2S && (
                        <div style={{ padding: '6px 8px', borderRadius: '6px', background: 'var(--surface)', borderLeft: '3px solid var(--safe)' }}>
                          <div style={{ fontWeight: 800, color: 'var(--safe-d)' }}>④ 隔离负期望 · 仅 Core-2 (起爆+稳健)</div>
                          <div>净值 ¥{f2(core2S.finalEquity)} ({fmtRet(core2S.totalReturnPct)})</div>
                          <div style={{ color: 'var(--sub)' }}>回撤 {core2S.maxDrawdownPct}% · 夏普 {core2S.sharpeRatio} · PF {core2S.profitFactor} · {core2S.totalTrades}笔</div>
                        </div>
                      )}
                      <div style={{ padding: '6px 8px', borderRadius: '6px', background: 'var(--surface)', borderLeft: '3px solid var(--line2)' }}>
                        <div style={{ fontWeight: 700, color: 'var(--text)' }}>🎯 起爆 &amp; 短线分化期提纯对照</div>
                        <div>
                          起爆分化: {fmtR(igCmp.rotationBefore?.avgR)} → <b style={{ color: retColor(igCmp.rotationAfter?.avgR) }}>{fmtR(igCmp.rotationAfter?.avgR)}</b> (全期 {fmtR(igCmp.allAfter?.avgR)})
                        </div>
                        <div>
                          短线分化: {fmtR(shCmp.rotationBefore?.avgR)} → <b style={{ color: retColor(shCmp.rotationAfter?.avgR) }}>{fmtR(shCmp.rotationAfter?.avgR)}</b> (PF {shCmp.rotationAfter?.profitFactor ?? '—'})
                        </div>
                      </div>
                    </>
                  );
                })()}
              </div>

              {(() => {
                const rawCore2 = Array.isArray(histReplay?.core2SlippageStressTest) && histReplay.core2SlippageStressTest.length > 0
                  ? histReplay.core2SlippageStressTest
                  : null;
                const rawAll5 = Array.isArray(histReplay?.slippageStressTest) && histReplay.slippageStressTest.length > 0
                  ? histReplay.slippageStressTest
                  : null;
                const stressList = rawCore2 || rawAll5 || [];
                if (stressList.length === 0) return null;
                const isCore2Stress = Boolean(rawCore2);
                const floorTier = stressList.find(t => t.key === 'realistic_025') || stressList[1];
                const passedFloor = Boolean(floorTier?.passLiveFloor);
                return (
                <div style={{ marginTop: '8px', paddingTop: '8px', borderTop: '1px dashed var(--line)' }}>
                        {histReplay?.confirmationImpactPct != null && (
                          <div style={{ color: 'var(--sub)', fontSize: '11px' }}>
                            起爆在 09:25 确认，日线模拟 09:30 追价 +{histReplay.confirmationImpactPct}%，另计单边滑点。组合佣金每单最低 5 元。
                          </div>
                        )}
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginBottom: '6px' }}>
                          <b style={{ fontSize: '11.5px', color: 'var(--text)' }}>
                            🧪 三档滑点情景压测（{isCore2Stress ? 'Core-2 起爆+稳健 隔离组合' : '全5赛道'}）
                          </b>
                          <span
                            style={{
                              fontSize: '10.5px',
                              fontWeight: 800,
                              padding: '2px 7px',
                              borderRadius: '4px',
                              background: passedFloor ? 'var(--safe-bg)' : 'var(--risk-bg)',
                              color: passedFloor ? 'var(--safe-d)' : 'var(--risk-d)',
                              border: `1px solid ${passedFloor ? 'var(--safe-b)' : 'var(--risk-b)'}`,
                            }}
                          >
                            {passedFloor
                              ? '✅ 通过单边 0.25% 实盘底线 (Sharpe≥0.5 & PF≥1.15)'
                              : '🛑 未通过单边 0.25% 实盘底线，暂不宜主力实盘'}
                          </span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '6px', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', fontSize: '10.5px' }}>
                          {stressList.map(t => (
                            <div key={t.key} style={{ padding: '5px 8px', borderRadius: '6px', background: 'var(--surface)', border: '1px solid var(--line)' }}>
                              <div style={{ fontWeight: 700, color: 'var(--text)' }}>{t.label} <span style={{ color: 'var(--mute)' }}>(比例往返 {t.roundTripCostPct}%)</span></div>
                              <div style={{ color: retColor(t.totalReturnPct), fontWeight: 800 }}>
                                {fmtRet(t.totalReturnPct)} <span style={{ color: 'var(--sub)', fontWeight: 400 }}>(年化 {fmtRet(t.cagrPct)})</span>
                              </div>
                              <div style={{ color: 'var(--sub)' }}>回撤 {t.maxDrawdownPct}% · 夏普 {t.sharpeRatio} · PF {t.profitFactor} · {t.totalTrades}笔</div>
                            </div>
                          ))}
                        </div>
                    </div>
                );
              })()}
            </div>
          )}

          <ShadowEquitySvgChart curve={sp.curve} trackMode={activeEvalBundle.mode} />
        </div>
      )}

      {/* 模块三：五态市场环境（普涨 / 分化 / 拐点 / 普跌 / 冰点）收益与超额 Alpha 分层表 + 转移矩阵 */}
      {rb && Array.isArray(rb.states) && rb.states.length > 0 && (
        <div style={{ marginBottom: '14px', padding: '14px 16px', borderRadius: '11px', background: 'var(--surface)', border: '1px solid var(--line2)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
            <div>
              <b style={{ fontSize: '14.5px' }}>🌗 五态市场环境分层归因（剥离普涨 Beta 幻觉，看清各阶段真盈利与风控减亏）</b>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '11px', color: 'var(--mute)' }}>查看赛道：</span>
              {[
                { k: 'all', label: '全部策略汇总' },
                ...Object.keys(STRAT_META).map(k => ({ k, label: `${STRAT_META[k].icon}${STRAT_META[k].label}` })),
              ].map(opt => (
                <button
                  key={opt.k}
                  type="button"
                  className={`mini ${regimeStratFilter === opt.k ? 'primary' : ''}`}
                  onClick={() => setRegimeStratFilter(opt.k)}
                  style={{ marginLeft: 0, fontSize: '11px', padding: '2px 7px' }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px', background: 'var(--card)', borderRadius: '8px', overflow: 'hidden' }}>
              <thead>
                <tr style={{ background: 'var(--surface)', borderBottom: '1px solid var(--line2)', textAlign: 'left', fontSize: '11px', color: 'var(--sub)' }}>
                  <th style={{ padding: '8px 10px' }}>市场阶段 (日历天数占比)</th>
                  <th style={{ padding: '8px 10px' }}>闭环成交</th>
                  <th style={{ padding: '8px 10px' }}>契约胜率</th>
                  <th style={{ padding: '8px 10px' }}>均值 / 中位净收益</th>
                  <th style={{ padding: '8px 10px' }}>单笔期望 E[R]</th>
                  <th style={{ padding: '8px 10px' }}>盈亏比 PF</th>
                  <th style={{ padding: '8px 10px' }}>超额 Alpha (vs全A中位)</th>
                  <th style={{ padding: '8px 10px' }}>红灯拦截 / 减亏贡献</th>
                </tr>
              </thead>
              <tbody>
                {rb.states.map(stRow => {
                  const sStats = regimeStratFilter === 'all' ? stRow.execStats : (stRow.byStrategy?.[regimeStratFilter] || {});
                  const blkCnt = regimeStratFilter === 'all' ? stRow.blockedCount : (sStats.blockedCount || 0);
                  const savedR = regimeStratFilter === 'all' ? stRow.gateSavedR : (sStats.gateSavedR || 0);
                  const bMeta = STATE_BADGE_META[stRow.key] || STATE_BADGE_META.STRUCTURAL_ROTATION;
                  const isToday = latestRegime?.marketState === stRow.key;
                  return (
                    <tr
                      key={stRow.key}
                      role="button"
                      tabIndex={0}
                      onClick={() => setStateFilter(stateFilter === stRow.key ? 'all' : stRow.key)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setStateFilter(stateFilter === stRow.key ? 'all' : stRow.key);
                        }
                      }}
                      style={{
                        borderBottom: '1px solid var(--line)',
                        cursor: 'pointer',
                        background: stateFilter === stRow.key ? 'var(--info-bg)' : (isToday ? 'var(--warn-bg)' : 'transparent'),
                      }}
                      title="点击按该市场阶段筛选下方交易明细"
                    >
                      <td style={{ padding: '8px 10px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          <span style={{ fontSize: '11px', fontWeight: 800, padding: '2px 6px', borderRadius: '4px', background: bMeta.bg, color: bMeta.color, border: `1px solid ${bMeta.border}` }}>
                            {bMeta.label}
                          </span>
                          <span style={{ fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', fontSize: '11px', color: 'var(--mute)' }}>
                            {stRow.calendarDays}日 ({stRow.calendarSharePct}%)
                          </span>
                          {isToday && (
                            <span style={{ fontSize: '10px', fontWeight: 800, padding: '1px 5px', borderRadius: '3px', background: 'var(--warn-bg)', color: 'var(--warn-d)', border: '1px solid var(--warn-b)' }}>
                              今日所处
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={{ padding: '8px 10px', fontFamily: 'monospace', fontWeight: 700 }}>{sStats.count || 0} 笔</td>
                      <td style={{ padding: '8px 10px', fontFamily: 'monospace' }}>{sStats.winRate != null ? `${sStats.winRate}%` : '—'}</td>
                      <td style={{ padding: '8px 10px', fontFamily: 'monospace' }}>
                        <b style={{ color: retColor(sStats.meanNetPct) }}>{fmtRet(sStats.meanNetPct, '—')}</b>
                        <span style={{ color: 'var(--mute)', marginLeft: '4px' }}>/ {fmtRet(sStats.medianNetPct, '—')}</span>
                      </td>
                      <td style={{ padding: '8px 10px', fontFamily: 'monospace', fontWeight: 800, color: retColor(sStats.avgR) }}>
                        {fmtR(sStats.avgR)}
                      </td>
                      <td style={{ padding: '8px 10px', fontFamily: 'monospace' }}>{sStats.profitFactor ?? '—'}</td>
                      <td style={{ padding: '8px 10px', fontFamily: 'monospace', fontWeight: 700, color: retColor(sStats.alphaVsMedianPct) }}>
                        {fmtRet(sStats.alphaVsMedianPct, '—')}
                      </td>
                      <td style={{ padding: '8px 10px', fontFamily: 'monospace' }}>
                        {blkCnt > 0 ? (
                          <span>
                            拦 <b>{blkCnt}</b> 笔 · 减亏 <b style={{ color: retColor(savedR) }}>{fmtR(savedR)}</b>
                          </span>
                        ) : (
                          <span style={{ color: 'var(--mute)' }}>无拦截</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* 环境状态转移高危路径 vs 顺风路径 */}
          {tm && ((tm.dangerPaths || []).length > 0 || (tm.goldenPaths || []).length > 0) && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: '10px', marginTop: '10px' }}>
              <div style={{ padding: '9px 11px', borderRadius: '8px', background: 'var(--card)', border: '1px solid var(--down-b)' }}>
                <div style={{ fontSize: '11.5px', fontWeight: 800, color: 'var(--down-d)', marginBottom: '5px' }}>
                  🚨 高危环境切换亏损路径（买入环境 → 持仓最差环境）
                </div>
                {(tm.dangerPaths || []).length === 0 ? (
                  <div style={{ fontSize: '11px', color: 'var(--mute)' }}>当前样本内暂无显著负期望转移路径</div>
                ) : (
                  tm.dangerPaths.map(p => (
                    <div key={p.transitionLabel} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', fontFamily: 'monospace', padding: '3px 0', borderBottom: '1px dashed var(--line)' }}>
                      <b>{p.transitionLabel} ({p.count}笔)</b>
                      <span>
                        胜率 {p.winRate}% · 均 <b style={{ color: retColor(p.meanNetPct) }}>{fmtRet(p.meanNetPct)}</b> ({fmtR(p.avgR)})
                      </span>
                    </div>
                  ))
                )}
              </div>

              <div style={{ padding: '9px 11px', borderRadius: '8px', background: 'var(--card)', border: '1px solid var(--up-b)' }}>
                <div style={{ fontSize: '11.5px', fontWeight: 800, color: 'var(--up)', marginBottom: '5px' }}>
                  🌟 高胜率顺风共振路径（买入环境 → 持仓最差环境）
                </div>
                {(tm.goldenPaths || []).length === 0 ? (
                  <div style={{ fontSize: '11px', color: 'var(--mute)' }}>待更多跨周期闭环样本生成</div>
                ) : (
                  tm.goldenPaths.map(p => (
                    <div key={p.transitionLabel} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', fontFamily: 'monospace', padding: '3px 0', borderBottom: '1px dashed var(--line)' }}>
                      <b>{p.transitionLabel} ({p.count}笔)</b>
                      <span>
                        胜率 {p.winRate}% · 均 <b style={{ color: retColor(p.meanNetPct) }}>{fmtRet(p.meanNetPct)}</b> ({fmtR(p.avgR)})
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 模块四：双轨衰减校准（历史回溯 vs 实盘样本外）与 L3 人机执行偏离对账台 */}
      {evalTrack === 'compare' && Object.keys(trustGates).length > 0 && (
        <div style={{ marginBottom: '14px', padding: '13px 16px', borderRadius: '11px', background: 'var(--surface)', border: '1px solid var(--line2)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '8px' }}>
            <b style={{ fontSize: '13.5px' }}>⚖️ 双轨样本外衰减校准矩阵（跨周期历史回溯 vs 实盘前向样本外）</b>
            <span style={{ fontSize: '11px', color: 'var(--mute)', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums' }}>
              历史影子收益 {histReplay?.shadowPortfolio?.ok ? fmtRet(histReplay.shadowPortfolio.totalReturnPct) : '未生成'} ｜ 实盘影子收益 {liveEval?.shadowPortfolio?.ok ? fmtRet(liveEval.shadowPortfolio.totalReturnPct) : '—'}
            </span>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px', background: 'var(--card)', borderRadius: '8px', overflow: 'hidden', fontVariantNumeric: 'tabular-nums' }}>
              <thead>
                <tr style={{ background: 'var(--surface)', borderBottom: '1px solid var(--line2)', textAlign: 'left', fontSize: '11px', color: 'var(--sub)' }}>
                  <th style={{ padding: '7px 10px' }}>策略赛道</th>
                  <th style={{ padding: '7px 10px' }}>当前准入</th>
                  <th style={{ padding: '7px 10px' }}>跨周期历史 (笔数 / 胜率 / E[R])</th>
                  <th style={{ padding: '7px 10px' }}>实盘样本外 (笔数 / 胜率 / E[R])</th>
                  <th style={{ padding: '7px 10px' }}>样本外衰减 ΔR</th>
                </tr>
              </thead>
              <tbody>
                {Object.keys(STRAT_META).map(sk => {
                  const sm = STRAT_META[sk];
                  const tg = trustGates[sk];
                  if (!tg) return null;
                  const hs = tg.histStats || {};
                  const ls = tg.liveStats || {};
                  const deltaR =
                    hs.avgR != null && ls.avgR != null && ls.count > 0
                      ? Math.round((Number(ls.avgR) - Number(hs.avgR)) * 100) / 100
                      : null;
                  return (
                    <tr key={`cmp-${sk}`} style={{ borderBottom: '1px solid var(--line)' }}>
                      <td style={{ padding: '7px 10px', fontWeight: 700, color: sm.color }}>{sm.icon} {sm.label}</td>
                      <td style={{ padding: '7px 10px', fontFamily: 'var(--font-mono)' }}>{tg.badge}</td>
                      <td style={{ padding: '7px 10px', fontFamily: 'var(--font-mono)' }}>
                        {hs.count || 0}笔 · {hs.winRate ?? '—'}% · <b style={{ color: retColor(hs.avgR) }}>{fmtR(hs.avgR)}</b>
                      </td>
                      <td style={{ padding: '7px 10px', fontFamily: 'var(--font-mono)' }}>
                        {ls.count || 0}笔 · {ls.winRate ?? '—'}% · <b style={{ color: retColor(ls.avgR) }}>{fmtR(ls.avgR)}</b>
                      </td>
                      <td style={{ padding: '7px 10px', fontFamily: 'var(--font-mono)', fontWeight: 800, color: retColor(deltaR) }}>
                        {deltaR !== null ? `${deltaR >= 0 ? '+' : ''}${deltaR.toFixed(2)}R` : '样本外积累中'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {(evalTrack === 'compare' || (evalTrack === 'live' && humanAudit.totalTrades > 0)) && (
        <div style={{ marginBottom: '14px', padding: '13px 16px', borderRadius: '11px', background: 'var(--surface)', border: '1px solid var(--line)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '8px' }}>
            <b style={{ fontSize: '13.5px' }}>👤 L3 人机执行偏离对账台（实盘台账 vs 同期系统影子账户）</b>
            {onTabChange && (
              <button type="button" className="mini" onClick={() => onTabChange('/ledger')} style={{ marginLeft: 0, fontSize: '11px' }}>
                打开实盘执行台账 →
              </button>
            )}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '8px' }}>
            <div style={{ padding: '8px 10px', borderRadius: '8px', background: 'var(--card)', border: '1px solid var(--line)' }}>
              <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>我的实盘台账累计净盈亏</div>
              <div style={{ fontSize: '15px', fontWeight: 800, fontFamily: 'monospace', color: retColor(humanAudit.netSum), marginTop: '2px' }}>
                {humanAudit.netSum >= 0 ? `+¥${f2(humanAudit.netSum)}` : `-¥${f2(Math.abs(humanAudit.netSum))}`}
              </div>
              <div style={{ fontSize: '10.5px', color: 'var(--sub)' }}>共 {humanAudit.totalTrades} 笔已平仓 · 胜率 {humanAudit.winRate ?? '—'}%</div>
            </div>
            <div style={{ padding: '8px 10px', borderRadius: '8px', background: 'var(--card)', border: '1px solid var(--line)' }}>
              <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>守纪合规单 vs 违纪变形单</div>
              <div style={{ fontSize: '12.5px', fontWeight: 800, fontFamily: 'monospace', marginTop: '3px' }}>
                <span style={{ color: retColor(humanAudit.cleanNet) }}>合规 ¥{f2(humanAudit.cleanNet)}({humanAudit.cleanCount})</span>
                {' / '}
                <span style={{ color: retColor(humanAudit.violatedNet) }}>违纪 ¥{f2(humanAudit.violatedNet)}({humanAudit.violatedCount})</span>
              </div>
              <div style={{ fontSize: '10.5px', color: 'var(--sub)' }}>违纪标签直接量化手痒变形损耗</div>
            </div>
            <div style={{ padding: '8px 10px', borderRadius: '8px', background: 'var(--card)', border: '1px solid var(--line)' }}>
              <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>计划外交易 & 买点追高滑点</div>
              <div style={{ fontSize: '12.5px', fontWeight: 800, fontFamily: 'monospace', marginTop: '3px' }}>
                池外 {humanAudit.offPlanCount}笔 (¥{f2(humanAudit.offPlanNet)})
              </div>
              <div style={{ fontSize: '10.5px', color: 'var(--sub)' }}>追高超买区上限 {humanAudit.chaseSlipCount} 笔 (¥{f2(humanAudit.chaseSlipNet)})</div>
            </div>
            <div style={{ padding: '8px 10px', borderRadius: '8px', background: 'var(--card)', border: '1px solid var(--line)' }}>
              <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>同期实盘前向影子账户盈亏</div>
              <div style={{ fontSize: '15px', fontWeight: 800, fontFamily: 'monospace', color: retColor(humanAudit.liveShadowPnl), marginTop: '2px' }}>
                {humanAudit.liveShadowPnl >= 0 ? `+¥${f2(humanAudit.liveShadowPnl)}` : `-¥${f2(Math.abs(humanAudit.liveShadowPnl))}`}
              </div>
              <div style={{ fontSize: '10.5px', color: 'var(--sub)' }}>人机净值剪刀差: ¥{f2(humanAudit.gapVsShadow)}</div>
            </div>
          </div>
        </div>
      )}

      {/* 原有六维实盘前向策略卡片横向对比（仅在实盘前向视图展示，与 compare 轨区分职责） */}
      {evalTrack === 'live' && (
        <div className="perf-strat-grid">
          <div style={{ padding: '14px', borderRadius: '10px', background: STRAT_META.steady.bg, border: `1.5px solid ${STRAT_META.steady.border}` }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
              <b onClick={() => setStratTab(stratTab === 'steady' ? 'all' : 'steady')} style={{ fontSize: '14px', color: STRAT_META.steady.color, cursor: 'pointer' }}>
                🛡️ ① 稳健底仓（长线）
              </b>
              <span style={{ fontSize: '11px', fontWeight: 700, color: STRAT_META.steady.color }}>实盘建档 {st.totalSignals || 0} 只</span>
            </div>
            <ExpectancyBadge summary={st} />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <MetricPill label="纯持有至今 (T+1开盘起)" stats={st.holdStats} />
              <MetricPill label="含逐日倒T增厚总收益" stats={st.withTStats} />
            </div>
          </div>

          <div style={{ padding: '14px', borderRadius: '10px', background: STRAT_META.short.bg, border: `1.5px solid ${STRAT_META.short.border}` }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
              <b onClick={() => setStratTab(stratTab === 'short' ? 'all' : 'short')} style={{ fontSize: '14px', color: STRAT_META.short.color, cursor: 'pointer' }}>
                🎯 ② 短线做T候选（双口径）
              </b>
              <span style={{ fontSize: '11px', fontWeight: 700, color: STRAT_META.short.color }}>可执行 {sh.execSignals || 0} / 闸门 {sh.badBlockedSignals || 0}</span>
            </div>
            <ExpectancyBadge summary={sh} />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <MetricPill label="列A · 次日开盘直接买" stats={sh.openCol?.stats} />
              <MetricPill label={`列B · 回踩买区 (达成${sh.pullbackCol?.fillRate ?? '—'}%)`} stats={sh.pullbackCol?.stats} />
            </div>
          </div>

          <div style={{ padding: '14px', borderRadius: '10px', background: STRAT_META.tail.bg, border: `1.5px solid ${STRAT_META.tail.border}` }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
              <b onClick={() => setStratTab(stratTab === 'tail' ? 'all' : 'tail')} style={{ fontSize: '14px', color: STRAT_META.tail.color, cursor: 'pointer' }}>
                ⚡ ③ 尾盘黑马（14:30 隔夜）
              </b>
              <span style={{ fontSize: '11px', fontWeight: 700, color: STRAT_META.tail.color }}>实盘建档 {tl.totalSignals || 0} 只</span>
            </div>
            <ExpectancyBadge summary={tl} />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <MetricPill label="T+1 规则出场(+2.5%/-1.5%)" stats={tl.t1RuleStats} />
              <MetricPill label="T+1 盘中最高冲高空间" stats={tl.t1HighStats} />
            </div>
          </div>

          <div style={{ padding: '14px', borderRadius: '10px', background: STRAT_META.board.bg, border: `1.5px solid ${STRAT_META.board.border}` }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
              <b onClick={() => setStratTab(stratTab === 'board' ? 'all' : 'board')} style={{ fontSize: '14px', color: STRAT_META.board.color, cursor: 'pointer' }}>
                🔥 ④ 连板打板（含炸板对照）
              </b>
              <span style={{ fontSize: '11px', fontWeight: 700, color: STRAT_META.board.color }}>样本 {bd.totalSignals || 0} 只</span>
            </div>
            <ExpectancyBadge summary={bd} />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <MetricPill label="T+1 次日开盘溢价" stats={bd.t1OpenStats} />
              <MetricPill label="T+1 收盘净收益" stats={bd.t1CloseStats} />
            </div>
          </div>

          <div style={{ padding: '14px', borderRadius: '10px', background: STRAT_META.ignition.bg, border: `1.5px solid ${STRAT_META.ignition.border}` }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
              <b onClick={() => setStratTab(stratTab === 'ignition' ? 'all' : 'ignition')} style={{ fontSize: '14px', color: STRAT_META.ignition.color, cursor: 'pointer' }}>
                🚀 ⑤ 横盘试盘起爆
              </b>
              <span style={{ fontSize: '11px', fontWeight: 700, color: STRAT_META.ignition.color }}>实盘建档 {ig.totalSignals || 0} 只</span>
            </div>
            <ExpectancyBadge summary={ig} />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <MetricPill label="🔥 震仓完成·待起爆" stats={ig.shakeoutStats} />
              <MetricPill label="⏳ 均线粘合·缩量蓄势" stats={ig.convergedStats} />
            </div>
          </div>

          <div style={{ padding: '14px', borderRadius: '10px', background: STRAT_META.bottom.bg, border: `1.5px solid ${STRAT_META.bottom.border}` }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '8px' }}>
              <b onClick={() => setStratTab(stratTab === 'bottom' ? 'all' : 'bottom')} style={{ fontSize: '14px', color: STRAT_META.bottom.color, cursor: 'pointer' }}>
                🛟 ⑥ 深跌抗跌抄底
              </b>
              <span style={{ fontSize: '11px', fontWeight: 700, color: STRAT_META.bottom.color }}>实盘建档 {bt.totalSignals || 0} 只</span>
            </div>
            <ExpectancyBadge summary={bt} />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              <MetricPill label="抗跌触发持有至今" stats={bt.latestStats} />
              <MetricPill label="T+5 波段反抽均值" stats={bt.byHorizon?.t5} />
            </div>
          </div>
        </div>
      )}

      {/* 五步交易系统 · 核心因子胜率证伪对比台 (Welch t 检验) */}
      {evalTrack === 'live' && (factorAttribution?.factors || []).length > 0 && (
        <div style={{ marginTop: '14px', marginBottom: '14px', padding: '14px 16px', borderRadius: '11px', background: 'var(--surface)', border: '1px solid var(--line2)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
            <b style={{ fontSize: '14.5px' }}>🧬 五步交易系统 · 实盘前向核心因子 Welch t 检验台</b>
            <span style={{ fontSize: '11.5px', color: 'var(--mute)' }}>
              进攻样本 {factorAttribution.totalTacticalSignals || 0} 条 · 已结算 {factorAttribution.settledTacticalSignals || 0} 条
            </span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(245px, 1fr))', gap: '10px' }}>
            {(factorAttribution.factors || []).map((f) => {
              const pLat = f.posGroup?.latest || {};
              const nLat = f.negGroup?.latest || {};
              return (
                <div key={f.id} style={{ padding: '10px 12px', borderRadius: '9px', background: 'var(--card)', border: '1px solid var(--line)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10.5px', fontWeight: 700, marginBottom: '4px' }}>
                    <span style={{ color: 'var(--accent-d)' }}>{f.step}</span>
                    <span>{f.verdictText}</span>
                  </div>
                  <div style={{ fontSize: '12.5px', fontWeight: 800, marginBottom: '6px' }}>{f.title}</div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px', fontSize: '11px', fontFamily: 'monospace' }}>
                    <div style={{ padding: '5px 7px', background: 'var(--surface)', borderRadius: '5px' }}>
                      <div>{f.posGroup?.label} ({pLat.count || 0})</div>
                      <b style={{ color: retColor(pLat.mean) }}>{fmtRet(pLat.mean, '—')}</b> · 胜{pLat.winRate ?? '—'}%
                    </div>
                    <div style={{ padding: '5px 7px', background: 'var(--surface)', borderRadius: '5px' }}>
                      <div>{f.negGroup?.label} ({nLat.count || 0})</div>
                      <b style={{ color: retColor(nLat.mean) }}>{fmtRet(nLat.mean, '—')}</b> · 胜{nLat.winRate ?? '—'}%
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 明细筛选工具栏 */}
      <div className="perf-filter-toolbar" style={{ marginTop: '14px' }}>
        <div className="perf-strat-tabs">
          {[
            { k: 'all', label: `全部赛道 (${records.length})` },
            ...Object.keys(STRAT_META).map(k => ({
              k,
              label: `${STRAT_META[k].icon} ${STRAT_META[k].label} (${activeEvalBundle.contractSummaries?.[k]?.totalSignals ?? records.filter(r => r.strategy === k).length})`,
            })),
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
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
            <input type="checkbox" checked={onlyFillable} onChange={e => setOnlyFillable(e.target.checked)} />
            <span>仅看契约已成交</span>
          </label>
          <select
            aria-label="按五态市场环境筛选明细"
            value={stateFilter}
            onChange={e => setStateFilter(e.target.value)}
            className="perf-date-select"
          >
            <option value="all">全部五态环境</option>
            {Object.entries(STATE_BADGE_META).map(([k, m]) => (
              <option key={k} value={k}>{m.label}</option>
            ))}
          </select>
          <select
            aria-label="按信号日期筛选明细"
            value={dateFilter}
            onChange={e => setDateFilter(e.target.value)}
            className="perf-date-select"
          >
            <option value="all">全部信号日</option>
            {availDates.map(d => (
              <option key={d} value={d}>{d}</option>
            ))}
          </select>
          <input
            type="text"
            aria-label="搜索股票代码、名称或板块"
            placeholder="搜代码 / 名称 / 板块…"
            value={searchKw}
            onChange={e => setSearchKw(e.target.value)}
            className="perf-search-input"
          />
        </div>
      </div>

      {/* 契约闭环逐笔追踪明细表 */}
      <div className="perf-table-scroll">
        <div className="perf-table-inner">
          <div className="perf-grid-header">
            <div>策略赛道</div>
            <div>信号日 / 五态</div>
            <div>标的 / 评级</div>
            <div>契约入→出价</div>
            <div>契约净收益</div>
            <div>净 R / 闸门</div>
            <div>MFE / MAE</div>
            <div>出场原因 & 超额α</div>
            <div style={{ textAlign: 'right' }}>诊断 / 跟踪 / 自选</div>
          </div>

          {loading && !data && (
            <div style={{ padding: '30px', textAlign: 'center', color: 'var(--mute)', fontSize: '13px' }}>
              正在聚合策略契约账本与五态市场宽度…
            </div>
          )}

          {!loading && filteredRecords.length === 0 && (
            <div style={{ padding: '30px', textAlign: 'center', color: 'var(--sub)', fontSize: '13px' }}>
              当前筛选条件下暂无信号记录。
            </div>
          )}

          {filteredRecords.slice(0, 250).map((r, idx) => {
            const sm = STRAT_META[r.strategy] || STRAT_META.short;
            const c6 = String(r.code || '').padStart(6, '0');
            const ce = r.contractEval || {};
            const stKey = ce.decisionState || ce.entryState || r.marketState || 'STRUCTURAL_ROTATION';
            const stBadge = STATE_BADGE_META[stKey] || STATE_BADGE_META.STRUCTURAL_ROTATION;
            const fillSt = ce.fillStatus || '';
            const isUnfilled =
              fillSt === 'MISSED' ||
              fillSt === 'SKIPPED_GAP' ||
              fillSt === 'SKIPPED_GAP_DOWN' ||
              fillSt === 'SKIPPED_WEAK_AUCTION' ||
              fillSt === 'UNFILLED_POST_AUCTION' ||
              fillSt === 'BLOCKED_LIMIT_UP';
            const dispNet = isUnfilled ? null : (ce.netReturnPct != null ? ce.netReturnPct : r.retLatest);
            return (
              <div
                key={r.id}
                className={`perf-grid-row ${idx % 2 === 1 ? 'is-alt' : ''}`}
                style={{ borderBottom: idx === Math.min(filteredRecords.length, 250) - 1 ? 'none' : '1px solid var(--line)' }}
              >
                <div className="pgr-col-strat">
                  <span style={{ fontSize: '11px', fontWeight: 800, padding: '2px 6px', borderRadius: '4px', background: sm.bg, color: sm.color, border: `1px solid ${sm.border}`, display: 'inline-block', whiteSpace: 'nowrap' }}>
                    {sm.icon} {sm.label}
                  </span>
                  {r.subType && (
                    <div style={{ fontSize: '10px', color: 'var(--mute)', marginTop: '2px' }}>{r.subType}</div>
                  )}
                </div>

                <div className="pgr-col-date" style={{ fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', fontSize: '11px' }}>
                  <div>{r.signalDate}</div>
                  <span style={{ fontSize: '10px', padding: '0 4px', borderRadius: '3px', background: stBadge.bg, color: stBadge.color, border: `1px solid ${stBadge.border}`, fontWeight: 700 }}>
                    {stBadge.short}
                  </span>
                </div>

                <div className="pgr-col-ident" style={{ minWidth: 0 }}>
                  <div style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <b>{r.name}</b>
                    <span style={{ fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', fontSize: '11px', color: 'var(--mute)' }}>{c6}</span>
                    {r.isMainTheme && (
                      <span style={{ fontSize: '9.5px', padding: '0 4px', borderRadius: '3px', background: 'var(--up-bg)', color: 'var(--up)', border: '1px solid var(--up-b)', fontWeight: 700 }}>
                        🎯主线
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: '10.5px', color: 'var(--sub)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {r.score ? `${Math.round(r.score)}分` : ''}{r.verdict ? ` · ${r.verdict}` : ''}{r.hybk ? ` · ${r.hybk}` : ''}
                    {r.rs5d != null ? ` · RS5d ${r.rs5d >= 0 ? '+' : ''}${r.rs5d}%` : ''}
                  </div>
                </div>

                <div className="pgr-col-px" style={{ fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', fontSize: '11px' }}>
                  {isUnfilled ? (
                    <>
                      <div style={{ color: 'var(--sub)' }}>锚 ¥{f2(r.refPrice || r.buy)}</div>
                      <div style={{ color: 'var(--mute)' }}>{fillSt === 'UNFILLED_POST_AUCTION' ? EXIT_REASON_LABELS[fillSt] : '未成交'}</div>
                    </>
                  ) : (
                    <>
                      <div>入 ¥{f2(ce.entryPrice || r.entryPrice || r.buy || r.refPrice)}</div>
                      <div style={{ color: 'var(--mute)' }}>
                        出 ¥{f2(ce.exitPrice || r.latestPrice)}
                      </div>
                    </>
                  )}
                </div>

                <div className="pgr-col-ret" style={{ fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', fontWeight: 800, color: retColor(dispNet) }}>
                  <div>{isUnfilled ? '—' : fmtRet(dispNet, fillSt === 'PENDING' || !fillSt ? '待T+1' : '—')}</div>
                  {!isUnfilled && ce.tAlphaPct ? (
                    <div style={{ fontSize: '10px', color: retColor(ce.tAlphaPct) }}>含倒T {fmtRet(ce.tAlphaPct)}</div>
                  ) : null}
                </div>

                <div className="pgr-col-alt" style={{ fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', fontSize: '11px' }}>
                  <div style={{ fontWeight: 800, color: retColor(ce.rMultiple) }}>
                    {isUnfilled ? '—' : fmtR(ce.rMultiple)}
                  </div>
                  <div style={{ fontSize: '10px', color: ce.gateBlocked ? 'var(--safe-d)' : 'var(--mute)', fontWeight: ce.gateBlocked ? 700 : 400 }}>
                    {ce.gateBlocked ? '🛑红灯已拦' : `损线-${ce.riskPct ?? '—'}%`}
                  </div>
                </div>

                <div className="pgr-col-ext" style={{ fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', fontSize: '11px' }}>
                  <div style={{ color: 'var(--up)' }}>{isUnfilled ? '—' : fmtRet(ce.mfePct ?? r.maxGainPct, '—')}</div>
                  <div style={{ color: 'var(--down)' }}>{isUnfilled ? '—' : fmtRet(ce.maePct ?? r.maxDrawdownPct, '—')}</div>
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
          {(filteredRecords.length > 250 || (evalTrack === 'historical' && histReplay?.recordsTruncated)) && (
            <div style={{ padding: '10px 14px', textAlign: 'center', fontSize: '11.5px', color: 'var(--mute)', borderTop: '1px solid var(--line)', fontVariantNumeric: 'tabular-nums' }}>
              {filteredRecords.length > 250
                ? `当前仅展示前 250 条（共命中 ${filteredRecords.length} 条），请使用上方策略、五态或关键词筛选收窄范围`
                : `跨周期历史明细已按六大策略均衡抽样下发最新 ${records.length} 条（完整回溯共 ${histReplay?.totalRecords || histReplay?.totalSignals || records.length} 条，所有汇总指标均基于全量样本计算）`}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
