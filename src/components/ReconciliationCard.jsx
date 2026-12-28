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
  const refreshing = snapshot?.refreshKey !== refreshKey;
  const status = message || (busy ? '正在归档今日对账…' : !report || refreshing ? '正在核验云端账本…'
    : report.todayReconciled ? '' : report.qualified ? '已满足核销条件，请核对后确认归档。' : '今日对账条件尚未满足。');
  return (
    <section className="recon-card" style={{ fontVariantNumeric: 'tabular-nums' }}>
      <div className="recon-heading">
        <strong>收盘四本账对账归档 · {report?.date || '—'}</strong>
        <span>已核对 {report?.reconciledDays ?? '—'} / {report?.requiredDays ?? 10} 日</span>
      </div>
      {broker && <>
        <dl className="recon-comparison">
          <div><dt>券商导入</dt><dd>{broker.brokerImportedCount ?? '—'} 笔</dd></div>
          <div><dt>手工或未知</dt><dd>{broker.manualCount ?? '—'} 笔</dd></div>
          <div><dt>实盘净额</dt><dd>{amount(attr?.brokerNet)} 元</dd></div>
          <div><dt>纸面净额</dt><dd>{amount(attr?.portfolioNet)} 元</dd></div>
        </dl>
        <dl className="recon-factors" aria-label="五项归因（元）">
          {items.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{amount(attr?.[key])}</dd></div>)}
        </dl>
      </>}
      <div className="recon-assets">核验总资产 <b>¥ {amount(totalAssets)}</b></div>
      <div role="status" className="recon-notice">
        {report?.todayReconciled && <strong>今日已归档，同日重核只计一天</strong>}
        {status} {report?.reasons?.join(' · ')} {!validAssets && '请先核实账户总资产'}
        {!vaultSynced && <div>待金库同步后再复核，当前显示云端账本。</div>}
      </div>
      <div className="terminal-actions">
        {onOpenBrokerImport && broker && (broker.manualCount > 0 || !broker.brokerImportedCount) && (
          <button type="button" className="btn" onClick={() => onOpenBrokerImport('trades')}>导入/核销今日券商交割单</button>
        )}
        <button type="button" className="btn primary" disabled={busy || snapshot?.refreshKey !== refreshKey || !vaultSynced || !report?.qualified || !validAssets} onClick={confirm}>
          {busy ? '归档中…' : '确认归档今日券商对账'}
        </button>
      </div>
    </section>
  );
}
