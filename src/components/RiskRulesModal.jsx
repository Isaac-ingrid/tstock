import React, { useState } from 'react';
import { DEFAULT_POS_RULES, PILOT_POS_RULES, evaluatePilotEligibility } from '../services/risk.js';
import ModalLayer from './ModalLayer.jsx';

const groups = [
  ['仓位与风险预算', [
    ['riskPerTradePct', '1R 风险比例 (%)', .25, 5],
    ['singleMaxPct', '单票上限 (%)', 5, 100],
    ['maxOpenPositions', '最大并发持仓数', 1, 20, true],
    ['greenMaxPct', '绿灯总仓上限 (%)', 10, 100],
    ['yellowMaxPct', '黄灯总仓上限 (%)', 0, 100],
    ['redMaxPct', '红灯总仓上限 (%)', 0, 100],
  ]],
  ['熔断与节前预警', [
    ['maxConsecLosses', '单日连亏熔断 (笔)', 1, 10, true],
    ['dailyLossLimitPct', '日回撤熔断 (%)', .5, 15],
    ['weeklyLossLimitPct', '周回撤上限 (%)', 1, 25],
    ['monthlyLossLimitPct', '月回撤上限 (%)', 2, 35],
    ['holidayMaxPct', '连休 3~6 天预警 (%)', 1, 50],
    ['longHolidayMaxPct', '连休 ≥7 天预警 (%)', 1, 30],
  ]],
  ['持有与退出', [
    ['tailReservePct', '尾盘预留现金 (%)', 0, 40],
    ['ignitionMaxHoldDays', '起爆最长持有 (交易日)', 2, 15, true],
    ['ignitionTimeStopGainPct', '时间止损浮盈豁免 (%)', 0, 15],
    ['scorecardFreezeWindow', '缩量预警窗口 (笔)', 3, 15, true],
    ['scorecardFreezeAvgR', '缩量预警均值 (R)', -1, 0],
  ]],
];
const caps = ['riskPerTradePct', 'singleMaxPct', 'maxOpenPositions', 'greenMaxPct', 'yellowMaxPct', 'redMaxPct'];
const moneyValue = n => Math.round(n * 100) / 100;

export default function RiskRulesModal({
  posRules, totalAssets, cash, initialCapital, holdings = [], locked,
  onUpdateTotalAssets, onUpdateCash, onUpdateInitialCapital, onUpdateRules, onSelectStock, onClose,
}) {
  const [draft, setDraft] = useState(() => ({ ...DEFAULT_POS_RULES, ...posRules }));
  const [funds, setFunds] = useState({});
  const [error, setError] = useState('');
  const market = moneyValue(totalAssets - cash);
  const target = funds.total ?? (funds.cash != null ? moneyValue(market + Number(funds.cash)) : moneyValue(totalAssets));
  const available = funds.cash ?? (funds.total != null ? moneyValue(target - market) : moneyValue(cash));
  const change = (key, value) => setDraft(prev => ({ ...prev, [key]: value }));

  function togglePilot(enabled) {
    const next = { ...draft, pilotMode: enabled };
    if (enabled) for (const key of caps) next[key] = PILOT_POS_RULES[key];
    setDraft(next);
    setError('');
  }

  function save() {
    const next = { ...draft };
    for (const [, fields] of groups) {
      for (const [key, label, min, max, integer] of fields) {
        if (key === 'maxOpenPositions' && !draft.pilotMode && (draft[key] == null || draft[key] === '')) {
          delete next[key];
          continue;
        }
        const n = Number(draft[key]);
        if (draft[key] === '' || !Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n)))
          return setError(`${label} 须在 ${min}~${max} 之间${integer ? '，且为整数' : ''}`);
        next[key] = n;
      }
    }
    if (next.redMaxPct > next.yellowMaxPct || next.yellowMaxPct > next.greenMaxPct)
      return setError('总仓上限须满足红灯 ≤ 黄灯 ≤ 绿灯');
    if (target === '' || available === '' || !Number.isFinite(+target) || !Number.isFinite(+available) ||
        +target < market || +available < 0 || (funds.initial != null && !(+funds.initial >= 100 && Number.isFinite(+funds.initial))))
      return setError('请核对资金，总资产不得低于持仓市值，现金不得为负，初始本金至少 100 元');
    if (next.pilotMode) {
      const check = evaluatePilotEligibility({ totalAssets: +target, posRules: next });
      if (!check.ok) return setError(check.reason);
    }
    if (locked && (!next.tiltLockEnabled || next.maxConsecLosses > posRules.maxConsecLosses ||
        next.dailyLossLimitPct > posRules.dailyLossLimitPct))
      return setError('熔断期间不能放宽保护，请先完成冷静复核');
    // 总资产与现金是同一余额的两个视图，仅提交最后编辑的一项。
    if (funds.total != null) onUpdateTotalAssets(+target);
    else if (funds.cash != null) onUpdateCash(+available);
    if (funds.initial != null) onUpdateInitialCapital(+funds.initial);
    onUpdateRules(next);
    onClose();
  }

  return (
    <ModalLayer label="资金校准与风控规则" onClose={onClose} className="rules-layer">
      <div className="modal-box">
        <div className="modal-hd">
          <h3>资金校准与风控规则</h3>
          <button className="modal-close" type="button" aria-label="关闭规则设置" onClick={onClose}>×</button>
        </div>
        <div className="modal-bd">
          <h4>资金底数校准 · 元</h4>
          <div className="rules-fields">
            {onUpdateTotalAssets && <label>总资产<input type="number" min={market} step="0.01" value={target}
              onChange={e => setFunds({ ...funds, total: e.target.value, cash: null })} /></label>}
            {onUpdateCash && <label>可用现金<input type="number" min="0" step="0.01" value={available}
              onChange={e => setFunds({ ...funds, cash: e.target.value, total: null })} /></label>}
            {onUpdateInitialCapital && <label>初始本金<input type="number" min="100" step="0.01" value={funds.initial ?? initialCapital}
              onChange={e => setFunds({ ...funds, initial: e.target.value })} /></label>}
          </div>
          <label className="rules-switch"><input type="checkbox" checked={!!draft.pilotMode}
            onChange={e => togglePilot(e.target.checked)} /> 启用 Pilot 试运行限额</label>
          <p>启用将填入试运行参数，保存后仍须通过策略准入。关闭后保留当前限额。</p>
          {groups.map(([title, fields]) => (
            <section key={title}>
              <h4>{title}</h4>
              {title === '熔断与节前预警' && <label className="rules-switch">
                <input type="checkbox" checked={draft.tiltLockEnabled} disabled={locked}
                  onChange={e => change('tiltLockEnabled', e.target.checked)} /> 单日防上头熔断保护
              </label>}
              <div className="rules-fields">
                {fields.map(([key, label, min, max, integer]) => (
                  <label key={key}>{label}
                    <input type="number" name={key} value={draft[key] ?? ''} min={min} max={max}
                      step={integer ? 1 : 'any'} placeholder={key === 'maxOpenPositions' ? '未设置' : undefined}
                      onChange={e => change(key, e.target.value)} />
                  </label>
                ))}
                {title === '持有与退出' && <label>尾盘次日兑现截止
                  <select value={draft.tailExitCutoffMins} onChange={e => change('tailExitCutoffMins', +e.target.value)}>
                    {[...new Set([585, 600, 615, 630, 660, 690, 870, draft.tailExitCutoffMins])].map(m =>
                      <option key={m} value={m}>{String(Math.floor(m / 60)).padStart(2, '0')}:{String(m % 60).padStart(2, '0')}</option>)}
                  </select>
                </label>}
              </div>
            </section>
          ))}
          {!!holdings.length && <section>
            <h4>当前持仓分布</h4>
            <div className="terminal-actions">
              {holdings.map(h => <button type="button" key={h.key} onClick={() => {
                onClose();
                if (h.isTail) window.location.hash = '#/tail';
                else onSelectStock?.(h.code6);
              }}>{h.name} · {h.pct.toFixed(1)}%</button>)}
            </div>
          </section>}
        </div>
        {error && <div className="rules-error" role="alert">{error}</div>}
        <div className="modal-ft terminal-actions">
          <button type="button" onClick={() => { setDraft({ ...DEFAULT_POS_RULES }); setFunds({}); setError(''); }}>恢复默认</button>
          <button type="button" onClick={onClose}>取消</button>
          <button type="button" className="primary" onClick={save}>保存规则</button>
        </div>
      </div>
    </ModalLayer>
  );
}
