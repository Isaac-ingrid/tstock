import React from 'react';
import { strategyNames } from '../services/buyRiskReview.js';

const inputStyle = { width: '100%', minWidth: 0, minHeight: 44, padding: '6px 9px', color: 'var(--text)',
  background: 'var(--card)', border: '1px solid var(--line2)', borderRadius: 6, fontVariantNumeric: 'tabular-nums' };
const labelStyle = { display: 'grid', gap: 4, minWidth: 0, color: 'var(--sub)', fontSize: 12 };
const balance = n => n < -1e-6 ? '超出 ' + (-n).toFixed(3) + 'R' : '剩余 ' + Math.max(0,n).toFixed(3) + 'R';

export default function BuyRiskFields({ draft, setDraft, preview, row, onCodeChange }) {
  const field = key => ({ value: draft[key] ?? '', onChange: e => {
    const value = e.target.value;
    setDraft(prev => ({ ...prev, [key]: value }));
  } });
  return (
    <fieldset style={{ gridColumn: '1 / -1', padding: 12, margin: 0, minWidth: 0, background: 'var(--surface)',
      borderRadius: 8, border: '1px solid var(--line2)', display: 'grid', gap: 10 }}>
      <legend style={{ fontWeight: 600, color: 'var(--text)' }}>风险预算核对</legend>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(125px, 100%), 1fr))', gap: 8 }}>
        <label style={labelStyle}>股票代码
          <input style={inputStyle} value={row.code || ''} readOnly={!onCodeChange} inputMode="numeric"
            onChange={onCodeChange} maxLength={6} pattern="[0-9]{6}" required placeholder="6 位代码" />
        </label>
        {!onCodeChange && <>
          <label style={labelStyle}>成交价（元）<input style={inputStyle} readOnly value={row.buy} /></label>
          <label style={labelStyle}>数量（股）<input style={inputStyle} readOnly value={row.qty} /></label>
        </>}
        <label style={labelStyle}>买入策略
          <select style={inputStyle} {...field('riskStrategy')}>
            <option value="">选择策略</option>
            {Object.entries(strategyNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
        </label>
        <label style={labelStyle}>行业
          <input style={inputStyle} {...field('riskSector')} placeholder="如 银行" />
        </label>
      </div>
      <label style={labelStyle}>核对方式
        <select style={inputStyle} {...field('riskSource')}>
          {onCodeChange && <option value="pending">先暂存，稍后核对</option>}
          <option value="confirmed_stop">按成交时止损价计算</option>
          <option value="manual_r">无法还原止损，人工确认占用 R</option>
        </select>
      </label>
      {draft.riskSource === 'manual_r' ? <>
        <label style={labelStyle}>人工确认占用 R
          <input style={inputStyle} {...field('manualR')} type="number" step="any" inputMode="decimal" required />
        </label>
        <label style={labelStyle}>核对依据（必填）
          <input style={inputStyle} {...field('riskReason')} required placeholder="说明无法还原止损的原因及风险依据" />
        </label>
      </> : draft.riskSource === 'confirmed_stop' && (
        <label style={labelStyle}>成交时止损价（元）
          <input style={inputStyle} {...field('stopPrice')} type="number" inputMode="decimal" step="any" required />
        </label>
      )}
      <output aria-live="polite" style={{ color: preview.error || preview.pending || preview.remaining < 0 ||
        preview.strategyRemaining < 0 ? 'var(--warn)' : 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>
        {preview.pending ? '当日待核对买单会暂停新增风险。' : preview.error ||
          <>本笔占用 <b>{preview.fields.usedRiskR.toFixed(3)}R</b> · 1R 为 ¥{preview.fields.oneRAmount.toFixed(2)}
            <br />当日总额{balance(preview.remaining)} · 本策略{balance(preview.strategyRemaining)}
            {preview.incomplete && <div>其他买单尚未核对，余额仅计已知流水。</div>}
            {(preview.remaining < -1e-6 || preview.strategyRemaining < -1e-6) &&
              <div>仍可如实保存，超额范围内继续限买。</div>}
          </>}
      </output>
    </fieldset>
  );
}
