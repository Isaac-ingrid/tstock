import React, { useEffect, useState } from 'react';
import { fetchPaperAttribution, submitPaperReconciliation } from '../services/api.js';

const items = [['selection', '选股'], ['gate', '门禁'], ['execution', '执行'],
  ['sizingAndExits', '仓位与退出'], ['manual', '实盘与纸面差额']];
const amount = n => Number.isFinite(n) ? n.toFixed(2) : '—';

export default function ReconciliationCard({
  totalAssets, refreshKey, onReconciled, onOpenBrokerImport, vaultSynced = true,
}) {
  // App 使用「账户:交易日:版本」；纯数字版本属于同一账户。
  const account = typeof refreshKey === 'string' && refreshKey.includes(':') ? refreshKey.split(':')[0] : '';
  const [snapshot, setSnapshot] = useState(null);
  const report = snapshot?.account === account ? snapshot.report : null;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    setMessage('');
    fetchPaperAttribution().then(report => {
      if (active) setSnapshot({ account, refreshKey, report });
    }).catch(e => {
      if (!active) return;
      setSnapshot(null);
      setMessage(e.message);
    });
    return () => { active = false; };
  }, [account, refreshKey]);

  async function confirm() {
    setBusy(true);
    setMessage('');
    try {
      const result = await submitPaperReconciliation({ reviewed: true, totalAssets });
      setSnapshot({ account, refreshKey, report: result });
      if (result.qualified) onReconciled?.(result);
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
        {report?.todayReconciled && <div style={{ color: 'var(--down-d)' }}>今日已归档，同日重核只计一天</div>}
        {report?.reasons?.join(' · ')} {!validAssets && '请先核实账户总资产'} {message}
      </div>
      {!vaultSynced && <div style={{ color: 'var(--warn)' }}>待金库同步后再复核，当前显示云端账本。</div>}
      {onOpenBrokerImport && broker && (broker.manualCount > 0 || !broker.brokerImportedCount) && (
        <button type="button" className="btn" onClick={() => onOpenBrokerImport('trades')}>导入/核销今日券商交割单</button>
      )}
      <button className="btn" disabled={busy || snapshot?.refreshKey !== refreshKey || !vaultSynced || !report?.qualified || !validAssets} onClick={confirm}>
        {busy ? '归档中…' : '确认归档今日券商对账'}
      </button> · 总资产 {amount(totalAssets)} 元
    </section>
  );
}
