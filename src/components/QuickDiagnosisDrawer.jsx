import React, { useEffect, useState } from 'react';
import ModalLayer from './ModalLayer.jsx';
import { fetchStockDiagnosis } from '../services/api.js';

const price = value => Number(value) > 0 ? `¥${Number(value).toFixed(2)}` : '—';
const pct = value => value != null && Number.isFinite(+value) ? `${Number(value).toFixed(2)}%` : '—';

function DiagnosisSummary({ report }) {
  const quote = report.quote || {};
  const chips = report.chips || {};
  const tech = report.technicals || {};
  const decision = report.decision || {};
  const flags = Array.isArray(report.redFlags) ? report.redFlags : [];
  const alerts = Array.isArray(report.yellowAlerts) ? report.yellowAlerts : [];
  const unchecked = report.noticeUnchecked || report.riskLevel === '未核验' || !Array.isArray(report.redFlags);
  const highRisk = flags.length > 0 || report.riskColor === 'red' || report.riskLevel === '高危利空警示';
  const hasBoll = tech.bollLower > 0 && tech.bollUpper > 0;
  const levels = [
    [hasBoll ? 'BOLL 支撑' : '箱底支撑', price(hasBoll ? tech.bollLower : chips.boxBot)],
    [hasBoll ? 'BOLL 压力' : '箱顶压力', price(hasBoll ? tech.bollUpper : chips.boxTop)],
    ['筹码均价', price(chips.avgCost)],
    ['获利比例', pct(chips.profitRatio)],
  ];
  return (
    <>
      <section>
        <h4>综合结论</h4>
        <div className="diag-verdict">
          <strong>{decision.canBuyVerdict || decision.riskRating || '暂无综合评级'}</strong>
          <b className={quote.chg > 0 ? 'up' : quote.chg < 0 ? 'down' : ''}>
            {price(quote.price || chips.curPrice)} · {quote.chg > 0 ? '+' : ''}{pct(quote.chg)}
          </b>
        </div>
        {decision.totalScore != null && <p>综合评分 {decision.totalScore} / 100 · 风险 {decision.riskRating || '—'}</p>}
        {decision.timingHeadline && <p>{decision.timingHeadline}</p>}
      </section>
      <section className={highRisk || unchecked || alerts.length ? 'diag-caution' : ''}>
        <h4>公告排雷 · 近 35 天</h4>
        {highRisk && <strong>高危公告{flags.length ? ` · ${flags.length} 条` : ''}</strong>}
        {unchecked && <p>公告未核验，请查阅交易所公告。</p>}
        {!unchecked && !highRisk && <strong>未检出高危公告</strong>}
        {[...flags, ...alerts].map((item, i) => (
          <p key={i}>{item.date} {item.tag || (i < flags.length ? '高危' : '关注')} · {item.title || String(item)}</p>
        ))}
      </section>
      <section>
        <h4>筹码与关键价位</h4>
        <dl>{levels.map(([label, value]) => (
          <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
        ))}</dl>
      </section>
      <section>
        <h4>操作与做T参考</h4>
        <p>{report.prescriptions?.[0] || decision.timingAnalysis || '暂无操作参考'}</p>
      </section>
    </>
  );
}

export default function QuickDiagnosisDrawer({
  code, name, pool = [], onClose, onAddStock, onSelectStock, onOpenFullDiagnosis,
}) {
  const code6 = String(code).trim().padStart(6, '0');
  const stock = pool.find(item => String(item.code).padStart(6, '0') === code6);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState(null);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState(false);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const report = await fetchStockDiagnosis(code6);
        if (!report?.ok) throw new Error(report?.message || '诊断服务暂不可用');
        if (report.code && String(report.code).padStart(6, '0') !== code6) {
          throw new Error('返回标的与当前股票不符，请重试');
        }
        if (active) setResult({ code6, attempt, report });
      } catch (err) {
        if (active) setResult({ code6, attempt, error: err?.name === 'AbortError' ? '诊断请求超时' : err?.message || '诊断加载失败' });
      }
    }
    load();
    return () => { active = false; };
  }, [code6, attempt]);

  const current = result?.code6 === code6 && result.attempt === attempt ? result : null;
  const report = current?.report;
  const label = report?.quote?.name || stock?.name || name;
  const add = async () => {
    setAddError(false);
    setAdding(true);
    try {
      const added = await onAddStock(code6, { name: label }, { jumpToTrade: false, preserveSelection: true });
      if (!added) setAddError(true);
    } catch {
      setAddError(true);
    } finally {
      setAdding(false);
    }
  };

  return (
    <ModalLayer label="个股快诊" onClose={onClose} className="terminal-drawer">
      <div className="modal-box">
        <div className="modal-hd">
          <h3>个股快诊 · {label} {code6}</h3>
          <button type="button" className="modal-close" aria-label="关闭个股快诊" onClick={onClose}>×</button>
        </div>
        <div className="modal-bd quick-diagnosis">
          {!current && <p role="status">正在获取行情、筹码与公告…</p>}
          {current?.error && (
            <div className="terminal-actions" role="alert">
              {current.error}
              <button type="button" onClick={() => setAttempt(n => n + 1)}>重试</button>
            </div>
          )}
          {report && <DiagnosisSummary report={report} />}
          {addError && !stock && <p role="alert">加入自选失败，请重试。</p>}
        </div>
        <div className="modal-ft terminal-actions">
          {stock ? (
            <button type="button" onClick={() => { onClose(); onSelectStock(code6); }}>定位到作战台卡片</button>
          ) : (
            <button type="button" disabled={adding} onClick={add}>{adding ? '正在加入…' : '加入自选观察'}</button>
          )}
          <button type="button" className="primary" onClick={() => {
            onClose();
            onOpenFullDiagnosis(code6);
          }}>打开完整全景诊断页</button>
        </div>
      </div>
    </ModalLayer>
  );
}
