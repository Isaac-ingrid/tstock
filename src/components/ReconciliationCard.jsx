import React, { useEffect, useState } from 'react';
import { fetchPaperAttribution, submitPaperReconciliation } from '../services/api.js';

const items = [['selection', '选股'], ['gate', '门禁'], ['execution', '执行'],
  ['sizingAndExits', '仓位与退出'], ['manual', '实盘与纸面差额']];
const amount = n => Number.isFinite(n) ? n.toFixed(2) : '—';

export default function ReconciliationCard({ totalAssets }) {
  const [report, setReport] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    fetchPaperAttribution().then(r => { if (active) setReport(r); })
      .catch(e => { if (active) setMessage(e.message); });
    return () => { active = false; };
  }, []);

  async function confirm() {
    setBusy(true);
    setMessage('');
    try {
      const result = await submitPaperReconciliation({ reviewed: true, totalAssets });
      setReport(result);
      if (result.qualified) setMessage('今日已归档，同日重核只计一天');
    } catch (e) {
      setMessage(e.message);
    } finally {
      setBusy(false);
    }
  }

  const broker = report?.BrokerActual;
  const attr = report?.attribution;
  const validAssets = Number.isFinite(totalAssets) && totalAssets > 0;
  return (
    <section className="card" style={{ marginBottom: 12, padding: 14, fontSize: 12, lineHeight: 1.9, fontVariantNumeric: 'tabular-nums' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, justifyContent: 'space-between' }}>
        <strong>收盘四本账对账归档 · {report?.date || '—'}</strong>
        <span style={{ color: 'var(--accent)' }}>已核对 {report?.reconciledDays ?? '—'} / {report?.requiredDays ?? 10} 日</span>
      </div>
      {broker && <>
        <div>券商导入 {broker.brokerImportedCount} 笔 · 手工或未知 {broker.manualCount} 笔 ·
          实盘净额 {amount(attr?.brokerNet)} 元 · 纸面净额 {amount(attr?.portfolioNet)} 元</div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, color: 'var(--sub)' }}>
          {items.map(([key, label]) => <span key={key}>{label} {amount(attr?.[key])}</span>)}
        </div>
      </>}
      <div role="status" style={{ color: 'var(--warn-d)' }}>
        {report?.reasons?.join(' · ')} {!validAssets && '请先核实账户总资产'} {message}
      </div>
      <button className="btn" disabled={busy || !report?.qualified || !validAssets} onClick={confirm}>
        {busy ? '归档中…' : '确认归档今日券商对账'}
      </button> · 总资产 {amount(totalAssets)} 元
    </section>
  );
}
