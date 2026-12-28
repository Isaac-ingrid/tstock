import ModalLayer from './ModalLayer.jsx';
import ReconciliationCard from './ReconciliationCard.jsx';
import React, { useState, useMemo, useEffect } from 'react';
import { f2, todayStr, copyPlain, toastOk } from '../services/utils.js';

const STEP_DEFS = [
  { key: 'quotes', num: '01', title: '同步收盘行情', desc: '拉取持仓/尾盘最新收盘价与指数' },
  { key: 'audit', num: '02', title: '核查未平T与节前仓位', desc: '排查滞留T仓、隔夜仓与节前超限敞口' },
  { key: 'snapshot', num: '03', title: '归档今日净值快照', desc: '落盘总资产、仓位与单日涨跌' },
  { key: 'brief', num: '04', title: '生成量化复盘简报', desc: '纪律分、先导命中对照与明日锚点' },
  { key: 'vault', num: '05', title: '双写本地磁盘金库', desc: '同步 user_vault.json 与按日备份' },
];

const money = n => Number.isFinite(Number(n))
  ? Number(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';
const stepLabels = { done: '完成', warn: '核查', running: '执行中', idle: '待启动' };

export default function PostMarketModal({
  open,
  onClose,
  eodArchives = [],
  isRunning = false,
  stepStates = {},
  livePositionCheck = null,
  onRunWorkflow,
  onOpenQuickT,
  onMarkOvernightT,
  onTabChange,
  totalAssets, refreshKey, onReconciled, onOpenBrokerImport, onSyncVault,
  vaultSynced, todayReconciled, reconciledDays,
}) {
  const today = todayStr();
  const [selectedDate, setSelectedDate] = useState(today);

  useEffect(() => {
    if (open) {
      setSelectedDate(todayStr());
    }
  }, [open]);

  const todayArchive = useMemo(
    () => (eodArchives || []).find((a) => a && a.date === today) || null,
    [eodArchives, today]
  );

  const activeArchive = useMemo(() => {
    if (selectedDate === today && todayArchive) return todayArchive;
    return (eodArchives || []).find((a) => a && a.date === selectedDate) || todayArchive;
  }, [eodArchives, selectedDate, today, todayArchive]);

  if (!open) return null;

  const unclosedList = livePositionCheck?.unclosedTList || [];
  const overnightTails = livePositionCheck?.overnightTailList || [];
  const activeHolidayAudit =
    activeArchive?.holidayAudit || (selectedDate === today ? livePositionCheck?.holidayGuard : null);

  const handleDownloadMd = () => {
    if (!activeArchive?.briefMarkdown) return;
    const blob = new Blob([activeArchive.briefMarkdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tstock-eod-${activeArchive.date}.md`;
    a.click();
    URL.revokeObjectURL(url);
    toastOk(`✓ 已下载 ${activeArchive.date} 盘后归档简报 Markdown！`);
  };

  const recent = [today, ...eodArchives.map(a => a.date).filter(date => date && date !== today).sort().reverse().slice(0, 2)];
  const delta = activeArchive?.deltaInfo;
  const review = activeArchive?.leadingReview;

  return (
    <ModalLayer label="盘后归档与券商对账" onClose={onClose}>
      <div className="modal-box eod-box" onClick={e => e.stopPropagation()}>
        <div className="modal-hd">
          <div>
            <h3>15:05 盘后一键收盘归档与券商对账</h3>
            <div className="review-badges" role="status">
              <span data-ok={!!todayArchive}>盘后简报 · {todayArchive ? '已归档' : '待执行'}</span>
              <span data-ok={!!vaultSynced}>云金库 · {vaultSynced ? '已同步' : '异常或未同步'}</span>
              <span data-ok={!!todayReconciled}>券商对账 · {todayReconciled ? '今日已核对' : '待核对或无成交'} · {reconciledDays ?? '—'} / 10 日</span>
            </div>
          </div>
          <button type="button" className="modal-close" aria-label="关闭盘后归档与券商对账" onClick={onClose}>×</button>
        </div>
        <div className="modal-bd">
          <div className="terminal-actions eod-toolbar">
            <button type="button" className="primary" disabled={isRunning} onClick={onRunWorkflow}>
              {isRunning ? '正在执行五步收盘归档…' : todayArchive ? '重新同步并刷新今日归档' : '一键执行 15:05 收盘归档'}
            </button>
            <button type="button" disabled={!activeArchive?.briefMarkdown} onClick={handleDownloadMd}>下载 Markdown 简报</button>
            <div className="eod-dates" role="group" aria-label="切换简报日期">
              {recent.map(date => (
                <button type="button" key={date} aria-pressed={selectedDate === date} title={date}
                  onClick={() => setSelectedDate(date)}>{date === today ? '今日 ' : ''}{date.slice(5)}</button>
              ))}
              {eodArchives.length > 0 && (
                <select value={selectedDate} onChange={e => setSelectedDate(e.target.value)}
                  aria-label="切换查看历史收盘归档报告" title="切换查看历史收盘归档报告">
                  {!todayArchive && <option value={today}>{today}</option>}
                  {eodArchives.map(item => (
                    <option key={item.date} value={item.date}>
                      {item.date} · {item.disciplineScore}分 · ¥{money(item.snapshot?.total || 0)}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>
          <ol className="eod-pipeline" aria-label="今日收盘归档进度" aria-live="polite">
            {STEP_DEFS.map(s => {
              const step = stepStates[s.key] || (s.key === 'vault' && todayArchive && !vaultSynced
                ? { status: 'warn', note: '请核对金库同步状态' }
                : todayArchive ? { status: 'done', note: '已归档' } : { status: 'idle', note: '待启动' });
              return (
                <li key={s.key} data-state={step.status} title={s.desc}>
                  <div><span>{s.num}</span><b>{stepLabels[step.status] || step.status}</b></div>
                  <strong>{s.title}</strong>
                  <span>{step.note || s.desc}</span>
                </li>
              );
            })}
          </ol>
          <section className="review-step">
            <div className="eod-row">
              <strong>步骤 06 · 券商交割单核销与四本账对账归档</strong>
              <div className="terminal-actions">
                <button type="button" onClick={() => onOpenBrokerImport('trades')}>导入/核销券商交割单</button>
                <button type="button" onClick={onSyncVault}>同步最新金库</button>
              </div>
            </div>
            <p>简报归档与券商对账独立记录。请先核销成交并同步金库，再确认今日对账。</p>
            <ReconciliationCard {...{ totalAssets, refreshKey, onReconciled, onOpenBrokerImport, vaultSynced }} />
          </section>

          {/* 🚨 未平 T 仓滞留处置卡（若检测到当日买入做T未在收盘前卖出，提供一键补录或打标） */}
          {unclosedList.length > 0 && (
            <div className="eod-alert danger">
              <div className="eod-alert-title">
                <span>发现 {unclosedList.length} 只标的今日尚有未平做T仓！请确认实盘交割状态：</span>
              </div>
              {unclosedList.map((u) => (
                <div className="eod-row eod-holding" key={u.code}>
                  <div>
                    <b>{u.name} ({u.code})</b> · 滞留未平 <b>{u.unclosedShares} 股</b>（收盘价 ¥{f2(u.price)} / 成本 ¥{f2(u.cost)}）
                  </div>
                  <div className="terminal-actions">
                    {onOpenQuickT && u.stock && (
                      <button
                        type="button"
                        className="mini"
                        onClick={() => {
                          onClose();
                          onOpenQuickT(u.stock, '直接卖出', f2(u.price), u.unclosedShares);
                        }}
                        title="若券商实盘其实已卖出只是漏记账，点击补录今日平仓卖单"
                      >
                        补录今日已卖平仓
                      </button>
                    )}
                    {onMarkOvernightT && (
                      <button
                        type="button"
                        className="mini"
                        onClick={() => onMarkOvernightT(u)}
                        title="确认实盘未卖出，自动标记『做T做反变加仓』失误标签并结转隔夜底仓"
                      >
                        确认未卖 · 记入「做T变加仓」
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* 🟨 节前连续长假超上限持仓黄牌与节后首日/次日减仓纠偏卡 */}
          {activeHolidayAudit?.isYellowCard && (
            <div className="eod-alert">
              <div className="eod-row">
                <div className="eod-alert-title">
                  <span>{activeHolidayAudit.actionTitle || `节前长假超上限持仓黄牌预警（超上限 ${activeHolidayAudit.excessPct}%）`}</span>
                  <span className="eod-cap">
                    收盘总仓 {Number(activeHolidayAudit.totalPosPct || 0).toFixed(1)}% / 上限 ≤{activeHolidayAudit.effectiveCapPct}% · 待降约 ¥{money(activeHolidayAudit.excessAmt || 0)}
                  </span>
                </div>
                {onTabChange && (
                  <button
                    type="button"
                    className="mini"
                    onClick={() => {
                      onClose();
                      onTabChange('/trade');
                    }}
                  >
                    去作战台查看减仓锚点 →
                  </button>
                )}
              </div>
              {activeHolidayAudit.actionSummary && (
                <div>
                  {activeHolidayAudit.actionSummary}
                </div>
              )}
              {Array.isArray(activeHolidayAudit.reductionTargets) && activeHolidayAudit.reductionTargets.length > 0 && (
                <div className="eod-targets">
                  {activeHolidayAudit.reductionTargets.map((rt) => (
                    <span
                      key={`${rt.isTail ? 'tail' : 'pool'}_${rt.code}`}
                    >
                      <b>{rt.name}({rt.code})</b>：建议减 <b>{rt.trimShares}股</b>(≈¥{money(rt.trimAmt)}) · 锚点 <b>¥{f2(rt.refAnchor)}</b> / 防守 <b>¥{f2(rt.stopAnchor)}</b>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 尾盘黑马隔夜持仓次日必平提示 */}
          {overnightTails.length > 0 && (
            <div className="eod-alert eod-row overnight">
              <div>
                <b>明日 09:30~10:00 尾盘隔夜仓必平提醒：</b>
                {overnightTails.map((t) => (
                  <span key={t.id}>
                    <b>{t.name}</b>({t.shares}股 · 成本¥{f2(t.cost)} → 止盈1 <b>¥{f2(t.tp1)}</b> / 止损 <b>¥{f2(t.stop)}</b>)
                  </span>
                ))}
              </div>
              {onTabChange && (
                <button
                  type="button"
                  className="mini"
                  onClick={() => {
                    onClose();
                    onTabChange('/tail');
                  }}
                >
                  去尾盘潜伏台 →
                </button>
              )}
            </div>
          )}

          {activeArchive ? <>
            <dl className="eod-metrics">
              <div><dt>收盘总资产 · {activeArchive.date}</dt>
                <dd>¥{money(activeArchive.snapshot?.total || 0)}</dd>
                <span className={delta?.dayDelta >= 0 ? 'up' : 'down'}>
                  单日 {delta?.dayDelta >= 0 ? '+' : ''}¥{money(delta?.dayDelta || 0)} ({delta?.dayDeltaPct >= 0 ? '+' : ''}{(delta?.dayDeltaPct || 0).toFixed(2)}%)
                </span>
              </div>
              <div><dt>收盘仓位与现金水位</dt><dd>{activeArchive.snapshot?.rate || '0.0'}%</dd>
                现金 ¥{money(activeArchive.snapshot?.cash || 0)}</div>
              <div><dt>当日操盘纪律评分</dt><dd>{activeArchive.disciplineScore}/100</dd>
                {activeArchive.grade} · {activeArchive.tradeCount || 0}笔交割</div>
              <div><dt>归档时金库状态</dt><dd data-ok={!!activeArchive.vaultSynced}>
                {activeArchive.vaultSynced ? '已双写本地磁盘' : '已存浏览器缓存'}</dd>
                归档时刻 {activeArchive.archivedAt || '—'}</div>
            </dl>
            {review && (
              <div className="eod-review">
                <strong>当日主力先导强共振 × 做T知行对照</strong>
                {review.totalCount > 0 ? <>
                  <p>命中 {review.hitCount}/{review.totalCount} ({review.hitRate}%) · 平均顺向空间 +{Number(review.avgFavorablePct || 0).toFixed(2)}%</p>
                  <div className="eod-outcomes">
                    <span data-result="ALIGNED_EXEC">顺向执行 {review.alignedCount}
                      {review.alignedNetSum !== 0 && ` (${review.alignedNetSum >= 0 ? '+' : ''}¥${money(review.alignedNetSum)})`}</span>
                    <span>守纪/观望 {review.disciplinedPassCount}</span>
                    <span data-result="MISSED_OPPORTUNITY">踏空好球 {review.missedCount}</span>
                    {review.contraryCount > 0 && <span data-result="CONTRARY_EXEC">逆向违背 {review.contraryCount}</span>}
                  </div>
                  <div className="eod-table-wrap">
                    <table>
                      <thead><tr><th>触发时刻</th><th>标的 / 共振维度</th><th>触发价 → 信号后验证</th><th>命中判定</th><th>实盘做T执行对照</th></tr></thead>
                      <tbody>
                        {(review.items || []).map((it, idx) => (
                          <tr key={it.id || idx}>
                            <td>{it.time}</td>
                            <td><b>{it.name} ({it.code})</b>
                              <div className={it.dir === 'bear' ? 'down' : 'up'}>{it.label} ({it.scoreTxt})
                                {it.tags?.length > 0 && Array.isArray(it.tags) && ' · ' + it.tags.join(' + ')}
                              </div>
                            </td>
                            <td><b>触发 ¥{f2(it.triggerPrice)}</b><div>{it.outcomeNote}</div></td>
                            <td data-ok={!!it.hit}>{it.hit ? '命中' : '未达标'}</td>
                            <td data-result={it.execStatus}><b>{it.execBadge}</b><div>{it.execDetail}</div></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </> : <p>今日盘中未触发 3维/4维主力先导强共振实盘信号</p>}
                {review.drillFilteredCount > 0 && <p>已自动剔除 {review.drillFilteredCount} 条演练记录</p>}
              </div>
            )}
            <div className="eod-review">
              <div className="eod-row">
                <strong>收盘复盘与明日挂单简报 · {activeArchive.date}</strong>
                <div className="terminal-actions">
                  <button type="button" onClick={() => copyPlain(activeArchive.briefMarkdown, '✓ 收盘归档与明日预案简报已复制到剪贴板！')}>复制简报</button>
                  <button type="button" onClick={handleDownloadMd}>下载 .md</button>
                </div>
              </div>
              <div className="eod-brief">{activeArchive.briefMarkdown}</div>
            </div>
          </> : <p className="eod-empty">执行今日归档后，可在此查看收盘净值快照、纪律评分与明日挂单简报。</p>}
        </div>
      </div>
    </ModalLayer>
  );
}
