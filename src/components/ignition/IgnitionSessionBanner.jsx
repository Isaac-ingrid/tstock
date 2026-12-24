'use client';

import React from 'react';

export const SESSION_STATUS_STYLE = {
  ACTIVE_IGNITING: { bg: 'var(--up-bg)', color: 'var(--up-d)', border: 'var(--up-b)' },
  ACTIVE_WATCH: { bg: 'var(--info-bg)', color: 'var(--info-d)', border: 'var(--info-b)' },
  EXTENDED: { bg: 'var(--warn-bg)', color: 'var(--warn-d)', border: 'var(--warn-b)' },
  INVALIDATED: { bg: 'var(--surface2)', color: 'var(--sub)', border: 'var(--line2)' },
};

export default function IgnitionSessionBanner({
  sessionBaseline,
  dataDate,
  isSnapshot,
  activeFallbackCount = 0,
  activeFilter = 'all',
  onSelectFilter,
  disabled = false,
  onResetBaseline,
}) {
  if (!sessionBaseline) return null;

  const isStaleCrossDay = Boolean(
    isSnapshot || (dataDate && sessionBaseline.tradeDate && sessionBaseline.tradeDate !== dataDate)
  );
  const baselineCount = sessionBaseline.baselineCount ?? activeFallbackCount;
  const watchCount = sessionBaseline.watchCount ?? 0;
  const ignitingCount = sessionBaseline.ignitingCount ?? 0;
  const baseExtCount = sessionBaseline.baselineExtendedCount ?? sessionBaseline.extendedCount ?? 0;
  const externalExtCount = sessionBaseline.externalExtendedCount ?? 0;
  const totalExtCount = baseExtCount + externalExtCount;
  const invalidatedCount = sessionBaseline.invalidatedCount ?? 0;

  const isAllActiveSelected =
    activeFilter !== 'ACTIVE_IGNITING' &&
    activeFilter !== 'EXTENDED' &&
    activeFilter !== 'INVALIDATED';

  const handleResetClick = () => {
    if (!onResetBaseline) return;
    if (
      typeof window !== 'undefined' &&
      !window.confirm('确定清空今日基准池锚点，并按当前时刻盘口重新锁定基准池吗？')
    ) {
      return;
    }
    onResetBaseline();
  };

  const segments = [
    {
      key: 'all',
      label: '全部活跃',
      count: activeFallbackCount || watchCount + ignitingCount,
      subHint: `潜伏 ${watchCount}`,
      dotColor: 'var(--info)',
      cls: '',
      active: isAllActiveSelected,
      title: `查看全部活跃基准标的（含潜伏 ${watchCount} 只 + 点火 ${ignitingCount} 只）`,
    },
    {
      key: 'ACTIVE_IGNITING',
      label: '盘中点火',
      count: ignitingCount,
      dotColor: 'var(--up)',
      cls: 'is-igniting',
      active: activeFilter === 'ACTIVE_IGNITING',
      title: '查看活跃池中已放量点火或右侧阳线确认的标的',
    },
    {
      key: 'EXTENDED',
      label: '已拉升勿追',
      count: totalExtCount,
      dotColor: 'var(--warn)',
      cls: 'is-extended',
      active: activeFilter === 'EXTENDED',
      title:
        externalExtCount > 0
          ? `底池拉升偏离 ${baseExtCount} 只 + 未入池初筛急拉 ${externalExtCount} 只`
          : `今日拉升偏离潜伏买点 ${baseExtCount} 只，严禁追高`,
    },
    {
      key: 'INVALIDATED',
      label: '盘中失效',
      count: invalidatedCount,
      dotColor: 'var(--sub)',
      cls: 'is-invalidated',
      active: activeFilter === 'INVALIDATED',
      title: '查看今日盘中破位或触发风控移出的标的',
    },
  ];

  return (
    <div className="ign-triage-bar" role="region" aria-label="今日基准池状态分流">
      <div className="ign-triage-head">
        <span className="ign-triage-title">
          {isStaleCrossDay
            ? `历史基准快照 · ${sessionBaseline.tradeDate || '—'} ${sessionBaseline.anchoredTime || ''}`
            : `基准池锁定 · ${sessionBaseline.anchoredTime || '—'} 锚定 (${baselineCount}只)`}
        </span>

        {sessionBaseline.volumeNormalized && !isStaleCrossDay && (
          <span
            className="ign-meta-chip is-info"
            title="盘中未收盘日K成交量与成交额已按 A 股 U 型交易进度折算为全天预估值，消除午盘与尾盘口径漂移"
          >
            量能 {sessionBaseline.intradayProgressPct}% 进度折算
          </span>
        )}

        {sessionBaseline.macroSource === 'cached_fallback' && !isStaleCrossDay && (
          <span
            className="ign-meta-chip is-warn"
            title="行情天时接口瞬时超时，已自动沿用当日最近一次成功拉取的大盘结构与热点主线缓存，避免榜单模式跳变"
          >
            天时沿用同日缓存
          </span>
        )}
      </div>

      <div className="ign-triage-group" role="group" aria-label="按盘中流转状态筛选">
        {segments.map((seg) => (
          <button
            key={seg.key}
            type="button"
            className={`ign-triage-seg ${seg.cls} ${seg.active ? 'is-active' : ''}`}
            aria-pressed={seg.active}
            onClick={() => onSelectFilter && onSelectFilter(seg.key)}
            title={seg.title}
          >
            <span className="ign-seg-dot" aria-hidden="true" style={{ background: seg.dotColor }} />
            <span>{seg.label}</span>
            <span className="ign-seg-num">{seg.count}</span>
            {seg.subHint && (
              <span style={{ fontSize: '11px', color: 'var(--sub)', fontWeight: 500 }}>
                ({seg.subHint})
              </span>
            )}
          </button>
        ))}

        {!isStaleCrossDay && (
          <button
            type="button"
            className="ign-btn is-compact"
            disabled={disabled}
            onClick={handleResetClick}
            title="清空今日基准池锚点，按当前时刻盘口重新锁底池（需登录权限）"
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M2.5 8a5.5 5.5 0 1 1 1.4 3.68M2.5 12V8.5H6"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>重置底池</span>
          </button>
        )}
      </div>
    </div>
  );
}
