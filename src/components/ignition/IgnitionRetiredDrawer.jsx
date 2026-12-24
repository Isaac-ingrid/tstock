'use client';

import React from 'react';
import { f2 } from '../../services/utils.js';
import { SESSION_STATUS_STYLE } from './IgnitionSessionBanner.jsx';

function fmtSigned(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '—';
  const n = Number(v);
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}%`;
}

function chgClr(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return 'var(--sub)';
  return Number(v) >= 0 ? 'var(--up-d)' : 'var(--down-d)';
}

export default function IgnitionRetiredDrawer({
  items = [],
  open = false,
  onToggle,
  onRunDiag,
  onJumpFilter,
}) {
  if (!items || items.length === 0) return null;

  const extCount = items.filter((x) => x.sessionStatus === 'EXTENDED').length;
  const invCount = items.filter((x) => x.sessionStatus === 'INVALIDATED').length;
  const baselineRetiredCount = items.filter((x) => x.wasInBaseline).length;

  return (
    <div className="ign-retired-drawer">
      <button
        type="button"
        className="ign-retired-toggle"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span style={{ fontVariantNumeric: 'tabular-nums' }}>
          <b style={{ color: 'var(--text)' }}>今日流转与分流标的 {items.length} 只</b>
          {' · '}
          <span style={{ color: 'var(--warn-d)', fontWeight: 700 }}>
            已拉升勿追 {extCount}
          </span>
          {' · '}
          <span style={{ color: 'var(--sub)', fontWeight: 700 }}>
            盘中失效/过滤 {invCount}
          </span>
          {baselineRetiredCount > 0 ? ` · 曾入基准池 ${baselineRetiredCount} 只` : ''}
        </span>
        <span style={{ fontSize: '11.5px', fontWeight: 700, color: 'var(--info-d)' }}>
          {open ? '收起去向明细 ▲' : '展开去向明细 ▼'}
        </span>
      </button>

      {open && (
        <div className="ign-retired-body">
          {items.map((item) => {
            const sStyle = SESSION_STATUS_STYLE[item.sessionStatus] || SESSION_STATUS_STYLE.INVALIDATED;
            return (
              <div key={`drawer-${item.code}`} className="ign-retired-item">
                <div style={{ flex: '1 1 360px', minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    <span
                      className="ign-badge-primary"
                      style={{
                        background: sStyle.bg,
                        color: sStyle.color,
                        border: `1px solid ${sStyle.border}`,
                      }}
                    >
                      {item.sessionStatusLabel}
                    </span>
                    <b style={{ fontSize: '13px', color: 'var(--text)' }}>{item.name}</b>
                    <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11.5px', color: 'var(--sub)', fontVariantNumeric: 'tabular-nums' }}>
                      {item.code}
                    </span>
                    <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, fontVariantNumeric: 'tabular-nums', color: 'var(--text)' }}>
                      ¥{f2(item.price)}{' '}
                      <span style={{ color: chgClr(item.chg) }}>{fmtSigned(item.chg)}</span>
                    </span>
                    {item.wasInBaseline && item.firstSeenAt ? (
                      <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--sub)', fontVariantNumeric: 'tabular-nums' }}>
                        {item.firstSeenAt} 初见 ¥{f2(item.firstSeenPrice)}
                        {item.intradayDeltaPct ? ` (${fmtSigned(item.intradayDeltaPct, 1)})` : ''}
                      </span>
                    ) : (
                      <span style={{ fontSize: '11px', color: 'var(--sub)' }}>
                        盘中初筛即偏离·未入潜伏池
                      </span>
                    )}
                  </div>
                  <div style={{ color: 'var(--sub)', marginTop: '3px', lineHeight: 1.45, fontSize: '11.5px' }}>
                    {item.sessionStatusReason}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <button
                    type="button"
                    className="ign-btn is-compact"
                    onClick={() => onRunDiag && onRunDiag(item.code)}
                  >
                    复核体检
                  </button>
                  <button
                    type="button"
                    className="ign-btn is-compact"
                    onClick={() => onJumpFilter && onJumpFilter(item.sessionStatus === 'EXTENDED' ? 'EXTENDED' : 'INVALIDATED')}
                  >
                    查看完整表 →
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
