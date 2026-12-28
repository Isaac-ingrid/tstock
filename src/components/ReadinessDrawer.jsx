import React from 'react';
import ModalLayer from './ModalLayer.jsx';

const verdicts = {
  PAPER_ONLY: 'PAPER_ONLY（日常工具可用 · 策略仅纸面观察）',
  BLOCKED: 'BLOCKED（工程阻塞）',
  READY_FOR_LIMITED_PILOT: 'READY_FOR_LIMITED_PILOT（有限试点就绪）',
};

export default function ReadinessDrawer({ audit, onClose, onOpenEodModal, onTabChange }) {
  const verdict = audit?.overallVerdict;
  const gate = audit?.forwardSampleGate;
  const checks = gate?.checks || {};
  const authorized = verdict === 'READY_FOR_LIMITED_PILOT' ? audit.authorizedCandidates || [] : [];
  // 优先展示已通过的候选，再比较同一策略的新版闭环数，禁止拼接各策略的最佳值。
  const [name, best] = Object.entries(gate?.strategies || {}).filter(([, row]) => row && !row.paperOnly)
    .sort(([, a], [, b]) => Number(!!b.passed) - Number(!!a.passed) ||
      b.liveVersionedClosedCount - a.liveVersionedClosedCount)[0] || [];
  const gates = [
    ['reconciliation', '券商合格对账', `${gate?.paperVsBrokerReconciledDays ?? '—'} / 10 日`, gate?.paperVsBrokerReconciledDays, 10],
    ['independentSamples', '独立前向闭环样本', best
      ? `${name} · 新版闭环 ${best.liveVersionedClosedCount} / 20 笔 · 信号 ${best.liveSignalDays} / 15 日 · 标的 ${best.liveSymbols} / 10 股`
      : '暂无候选 · 门槛 20 笔 / 15 日 / 10 股', best?.liveVersionedClosedCount, 20],
    ['slippageFloor', '0.25% 单边滑点压测', '按单边成交成本检验'],
    ['capital', '实盘资金规模门槛', `核验资产 ${Number.isFinite(gate?.verifiedAssets) ? '¥' + gate.verifiedAssets.toLocaleString('zh-CN') : '—'} · 要求 ≥ ¥50,000，小资金更易受最低佣金磨损`],
    ['currentData', '行情与广度数据时效', '收盘数据与市场广度须完整且及时'],
  ];
  return (
    <ModalLayer label="有限试点准入进度" className="readiness-layer" onClose={onClose}>
      <div className="modal-box">
        <div className="modal-hd">
          <h3>有限试点准入进度</h3>
          <button type="button" className="modal-close" aria-label="关闭试点进度" onClick={onClose}>×</button>
        </div>
        <div className="modal-bd">
          <div className="pilot-verdict" data-verdict={verdict}>
            <strong>{verdicts[verdict] || '状态待核实'}</strong>
            <p><b>日常工具可用</b> 行情盯盘、做T计算、成交记账与对账</p>
            <p data-authorized={authorized.length > 0}><b>策略自动试点</b> {authorized.length
              ? '已授权名单 ' + authorized.map(x => `${x.candidate}（${x.strategyVersion}）`).join('、')
              : '未获准'}</p>
          </div>
          <h4>五项硬准入门槛</h4>
          <ol className="gate-list">
            {gates.map(([key, label, detail, count, target], index) => (
              <li key={key}>
                <span data-ok={typeof checks[key] === 'boolean' ? checks[key] : undefined}>
                  {checks[key] === true ? '通过' : checks[key] === false ? '未过线' : '待核实'}
                </span>
                <b>{index + 1}. {label}</b>
                <div>{detail}</div>
                {target && <progress aria-label={label} max={target} value={Number.isFinite(count) ? Math.max(0, Math.min(count, target)) : 0} />}
              </li>
            ))}
          </ol>
          <p className="pilot-rule">须全部条件同时达标，工程检查通过且当日有获准候选，才能解锁有限试点。仅累计 10 日对账无法解锁。</p>
        </div>
        <div className="modal-ft terminal-actions">
          <button type="button" onClick={() => { onClose(); onOpenEodModal(); }}>打开今日收盘对账</button>
          <button type="button" className="primary" onClick={() => { onClose(); onTabChange('/perf'); }}>前往策略战绩页</button>
        </div>
      </div>
    </ModalLayer>
  );
}
