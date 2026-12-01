'use client';

import React, { useState } from 'react';
import { recordRuleGateDecision } from '../services/risk.js';

/**
 * 盘前单卡式风险确认卡（整合所有纪律红线，彻底替代连环原生 window.confirm / alert 弹窗）
 * - 物理账实死线（hardErrors）：不可覆盖，仅提示修正
 * - 纪律红线（warnings）：单卡聚审，需显式勾选破戒确认框后方可执行，并自动回传违规审计标签
 */
export default function RiskConfirmCard({
  title = '⚠️ 盘前风控纪律确认',
  hardErrors = [],
  warnings = [],
  onCancel,
  onConfirmOverride,
}) {
  const [ack, setAck] = useState(false);
  const hasHard = Array.isArray(hardErrors) && hardErrors.length > 0;
  const hasWarn = Array.isArray(warnings) && warnings.length > 0;
  if (!hasHard && !hasWarn) return null;

  return (
    <div
      role="alert"
      style={{
        marginTop: '10px',
        marginBottom: '10px',
        padding: '10px 12px',
        borderRadius: '8px',
        background: hasHard ? 'var(--risk-bg, #fef2f2)' : 'var(--warn-bg, #fffbeb)',
        border: `1.5px solid ${hasHard ? 'var(--risk, #dc2626)' : '#f59e0b'}`,
        color: 'var(--text)',
        fontSize: '12px',
        lineHeight: 1.55,
      }}
    >
      <div style={{ fontWeight: 800, color: hasHard ? 'var(--risk, #b91c1c)' : 'var(--warn-d, #92400e)', marginBottom: '6px' }}>
        {hasHard ? '🛑 触发物理账实硬拦截（不可覆盖）' : title}
      </div>

      {hasHard && (
        <ul style={{ margin: '0 0 8px 16px', padding: 0, color: 'var(--risk, #b91c1c)' }}>
          {hardErrors.map((err, i) => (
            <li key={`h-${i}`}>{err}</li>
          ))}
        </ul>
      )}

      {!hasHard && hasWarn && (
        <>
          <ul style={{ margin: '0 0 8px 16px', padding: 0 }}>
            {warnings.map((w, i) => (
              <li key={`w-${i}`}>{w}</li>
            ))}
          </ul>
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: '6px', cursor: 'pointer', fontSize: '11.5px', fontWeight: 600, marginBottom: '8px' }}>
            <input
              type="checkbox"
              checked={ack}
              onChange={(e) => setAck(e.target.checked)}
              style={{ marginTop: '2px' }}
            />
            <span>我已清楚上述纪律红线风险，确认坚持执行并接受自动写入交易台账违规审计与扣分</span>
          </label>
        </>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px' }}>
        <button
          type="button"
          className="mini"
          onClick={() => {
            if (!hasHard && hasWarn) {
              recordRuleGateDecision({ action: 'cancelled', title, warnings });
            }
            if (onCancel) onCancel();
          }}
          style={{ marginLeft: 0 }}
        >
          {hasHard ? '知道了，去调整' : '取消下单'}
        </button>
        {!hasHard && hasWarn && onConfirmOverride && (
          <button
            type="button"
            className="mini"
            disabled={!ack}
            onClick={() => {
              recordRuleGateDecision({ action: 'overridden', title, warnings });
              onConfirmOverride();
            }}
            style={{
              marginLeft: 0,
              background: ack ? '#dc2626' : '#94a3b8',
              borderColor: ack ? '#dc2626' : '#94a3b8',
              color: '#fff',
              fontWeight: 700,
              cursor: ack ? 'pointer' : 'not-allowed',
            }}
          >
            仍要破戒执行
          </button>
        )}
      </div>
    </div>
  );
}
