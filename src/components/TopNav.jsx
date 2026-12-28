import React, { useEffect, useRef, useState } from 'react';
import { money } from '../services/utils.js';
import { NAV_ROUTES, PRIMARY_NAV_ITEMS, resolvePrimaryNavKey } from '../data/site.js';
import { getUpcomingHolidayReminder, syncRemoteTradeCalendar, getCNClock, isAShareTradeDay } from '../services/calendar.js';
import { holidayReminderForRules, evaluateTopNavClockBadge } from '../services/risk.js';
import DirectMoneyInput from './DirectMoneyInput.jsx';
import ReadinessDrawer from './ReadinessDrawer.jsx';
import Icon from './Icons.jsx';

export default function TopNav({
  activeTab,
  onTabChange,
  pool = [],
  tailCount,
  ledgerCount,
  totalAssets,
  cash = 0,
  marketValue,
  posRate,
  allowedCapPct = 80,
  posRules,
  onUpdateTotalAssets = null,
  onUpdateCash = null,
  clockPhase,
  quoteStamp,
  isStale,
  onOpenClock,
  onOpenRules,
  onOpenAlertModal,
  onOpenEodModal,
  onOpenPwaModal,
  isStandalone = false,
  todayArchived = false,
  todayReconciled = false,
  readinessAudit, readinessMeta,
  isPostMarketWindow = false,
  onCopyPlan,
  onExport,
  onImportClick,
  onRefresh,
  onToggleNotify,
  notifyActive,
  alertEnabled = true,
  currentUser = null,
  onOpenAccountModal = null,
  theme = 'dark',
  onToggleTheme = null,
  onOpenQuickSearch = null,
  onOpenBrokerImport = null,
}) {
  const moreRef = useRef(null);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [, setCalendarReadyTick] = useState(0);

  useEffect(() => {
    syncRemoteTradeCalendar().finally(() => {
      setCalendarReadyTick((n) => n + 1);
    });
  }, []);

  const closeMore = () => {
    if (moreRef.current) {
      moreRef.current.open = false;
    }
  };

  // 支持 Escape 关闭更多菜单与移动端抽屉，以及点击外部自动收起菜单
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && (moreRef.current?.open || mobileSheetOpen)) {
        e.stopPropagation();
        closeMore();
        setMobileSheetOpen(false);
      }
    };
    const onPointerDown = (e) => {
      if (moreRef.current && moreRef.current.open && !moreRef.current.contains(e.target)) {
        moreRef.current.open = false;
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [mobileSheetOpen]);

  const activeRoute = NAV_ROUTES.find((r) => r.tab === activeTab) || NAV_ROUTES[0];
  const heading = PRIMARY_NAV_ITEMS?.find(r => r.tab === activeTab);
  const holdingCount = pool.filter((s) => (s.shares || 0) > 0).length;
  const watchCount = Math.max(0, pool.length - holdingCount);

  const clockBadge = evaluateTopNavClockBadge({
    totalPosPct: posRate,
    totalMkt: marketValue,
    totalAssets,
    emotionCapPct: allowedCapPct,
    holidayReminder: holidayReminderForRules(getUpcomingHolidayReminder(new Date()), posRules),
  });

  const [showReadiness, setShowReadiness] = useState(false);
  const audit = readinessMeta?.isStale || readinessMeta?.error ? null : readinessAudit;
  const paper = audit?.overallVerdict === 'PAPER_ONLY';
  const progress = `${audit?.forwardSampleGate?.paperVsBrokerReconciledDays ?? '—'}/10`;
  const readinessLabel = paper ? `策略仅观察 · 对账 ${progress}`
    : audit?.overallVerdict === 'READY_FOR_LIMITED_PILOT' ? '有限试点就绪'
    : audit?.overallVerdict === 'BLOCKED' ? '工程阻塞' : '状态待核实';
  const archiveLabel = todayArchived ? (todayReconciled ? '已归档' : '待对账')
    : isPostMarketWindow ? '待归档' : '归档';
  const archiveToneCls = todayArchived && todayReconciled ? 'is-archived'
    : todayArchived || isPostMarketWindow ? 'is-eod-due' : '';

  // 尾盘只改变角标，保持四个常用入口和「更多」位置不变。
  const now = new Date();
  const { mins } = getCNClock(now);
  const isMobileTailWindow = isAShareTradeDay(now) && mins >= 860 && mins <= 905;
  const mobileTabs = PRIMARY_NAV_ITEMS?.slice(0, 4) ?? [];
  const openRules = () => {
    closeMore();
    setMobileSheetOpen(false);
    if (onOpenRules) onOpenRules();
    else onTabChange('/rules');
  };

  return (
    <>
      <header className={`topbar topbar-v3 ${isStale ? 'stale' : ''}`} id="topbar">
        {/* 左侧：移动端品牌 + 当前活跃视图标题 */}
        <div className="tb-left">
          <button
            type="button"
            className="tb-mobile-brand"
            onClick={() => onTabChange('/trade')}
            aria-label="返回今日作战台"
            title="智策战情室 · 今日作战台"
          >
            <img src="/favicon.svg" alt="" className="tb-logo" aria-hidden="true" />
          </button>

          <div className="tb-view-heading" id="topNav">
            <Icon name={activeRoute.iconKey} size={16} active />
            <h1 className="tb-view-title">{heading?.displayLabel || heading?.label || activeRoute.label}</h1>
            {isStandalone && (
              <span className="tb-pwa-tag" title="独立全屏盯盘模式">
                APP
              </span>
            )}
          </div>

          <button type="button" className="readiness-pill" data-verdict={audit?.overallVerdict}
            onClick={() => setShowReadiness(true)} aria-haspopup="dialog" aria-expanded={showReadiness}
            aria-label={`${readinessLabel}，查看试点准入进度`}>
            <span className="readiness-wide">{readinessLabel}</span>
            <span className="readiness-narrow">{paper ? `仅观察 ${progress}` : readinessLabel}</span>
          </button>

          <button
            type="button"
            className="tb-pool-summary"
            onClick={() => onTabChange('/trade')}
            title="直达今日作战台查看持仓与自选卡片"
          >
            <span className="tb-grp-lbl pos num-mono">持 {holdingCount}</span>
            <span className="tb-grp-lbl watch num-mono">选 {watchCount}</span>
          </button>
        </div>

        {/* 中右部：账户资金直输胶囊 + 交易时钟与节前黄牌角标 + 快捷工具栏 */}
        <div className="tb-right">
          <div
            className="tb-acc-pill num-mono"
            id="tbAccPill"
          >
            <span className="tb-acc-k">资产</span>
            {onUpdateTotalAssets ? (
              <DirectMoneyInput
                value={totalAssets}
                onCommit={onUpdateTotalAssets}
                min={0}
                allowZero={true}
                size="pill"
                ariaLabel="顶栏实时总资产输入"
                title="点击直接输入账户总资产（如 200000 或 20w，回车保存）"
              />
            ) : (
              <b>¥{money(totalAssets)}</b>
            )}
            <span className="tb-acc-sep" />
            <span className="tb-acc-k">现金</span>
            {onUpdateCash ? (
              <DirectMoneyInput
                value={cash}
                onCommit={onUpdateCash}
                min={0}
                allowZero={true}
                size="pill"
                tone="cash"
                ariaLabel="顶栏可用现金输入"
                title="点击直接输入可用现金（如 85000 或 8.5w，回车保存）"
              />
            ) : (
              <b>¥{money(cash)}</b>
            )}
            <span className="tb-acc-sep tb-acc-mkt" />
            <button
              type="button"
              className="tb-acc-go"
              onClick={() => onTabChange('/account')}
              title="点击前往「账户总览」查看净值曲线与节前水位"
              aria-label="前往账户总览查看市值与仓位"
            >
              <span className="tb-acc-k tb-acc-mkt">市值</span>
              <b className="tb-acc-mkt">¥{money(marketValue)}</b>
              <span className="tb-acc-sep tb-acc-mkt" />
              <span className="tb-acc-k">仓位</span>
              <b className={posRate > allowedCapPct + 0.1 ? 'is-overcap' : ''}>
                {posRate.toFixed(1)}%
              </b>
            </button>
          </div>

          <button
            type="button"
            className={`tb-clock-pill ${clockBadge.pillTone || ''}`.trim()}
            id="tbClockPill"
            title={clockBadge.tooltip}
            onClick={onOpenClock}
            aria-label={`交易时钟：${clockPhase}`}
          >
            <span className={`clock-dot dot-${clockBadge.dotTone}`} aria-hidden="true" />
            <span id="tbClockPhase">{clockPhase}</span>
            {clockBadge.showBadge && (
              <span
                className={`tb-clock-badge tone-${clockBadge.badgeTone}`}
                id="tbClockHolidayBadge"
              >
                {clockBadge.badgeText}
              </span>
            )}
            <span
              className={`tb-quote-time num-mono ${isStale ? 'tb-quote-stale' : ''}`}
              id="tbQuoteTime"
            >
              {quoteStamp}
            </span>
          </button>

          <div className="tb-actions">
            {onOpenQuickSearch && (
              <button
                type="button"
                className="tb-btn tb-icon-btn"
                onClick={onOpenQuickSearch}
                title="全局键盘精灵搜股与快捷跳转 (Ctrl+K)"
                aria-label="快捷搜股"
              >
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" />
                </svg>
                <span className="tb-btn-txt">Ctrl+K</span>
              </button>
            )}
            {onToggleTheme && (
              <button
                type="button"
                className="tb-btn tb-btn-icon tb-mobile-theme"
                onClick={onToggleTheme}
                title={theme === 'dark' ? '切换为日间浅色模式' : '切换为暗黑终端模式'}
                aria-label={theme === 'dark' ? '切换为日间浅色模式' : '切换为暗黑终端模式'}
              >
                <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
              </button>
            )}

            <button
              type="button"
              className={`tb-btn ${!alertEnabled ? 'tb-btn-muted' : notifyActive ? 'tb-btn-active' : ''}`}
              id="btnToggleNotify"
              onClick={onOpenAlertModal || onToggleNotify}
              title={alertEnabled ? '盘中到价与买卖提醒设置' : '免打扰模式已开启，点击设置'}
              aria-label={alertEnabled ? '盘中提醒设置' : '当前静音，点击设置提醒'}
            >
              <Icon name={alertEnabled ? 'bell' : 'bellOff'} size={14} />
              <span className="tb-btn-txt">{alertEnabled ? '提醒' : '静音'}</span>
            </button>

            {onOpenEodModal && (
              <button
                type="button"
                className={`tb-btn ${archiveToneCls}`.trim()}
                id="btnEodArchive"
                onClick={onOpenEodModal}
                title={todayArchived && !todayReconciled ? '简报已归档 · 券商对账尚未确认' : '15:05 盘后归档与券商对账'}
                aria-label={`收盘归档 · ${archiveLabel}`}
              >
                <Icon name="archive" size={14} />
                <span className="tb-btn-txt">
                  {archiveLabel}
                </span>
              </button>
            )}

            <button
              type="button"
              className="tb-btn tb-btn-refresh"
              id="btnRefreshAll"
              onClick={onRefresh}
              title="立即拉取最新行情与深度分时"
              aria-label="立即刷新行情"
            >
              <Icon name="refresh" size={14} />
              <span className="tb-btn-txt">刷新</span>
            </button>

            <details className="tb-more" ref={moreRef}>
              <summary
                className="tb-btn tb-btn-icon"
                title="更多工具（账号金库 / 手机主屏 / 计划复制 / 备份恢复）"
                aria-label="打开更多操作菜单"
              >
                <Icon name="more" size={15} />
              </summary>
              <div className="tb-more-menu" role="menu">
                <button type="button" role="menuitem" onClick={openRules}>
                  <Icon name="rules" size={14} /><span>纪律速查</span>
                </button>
                <button type="button" role="menuitem" onClick={() => {
                  closeMore();
                  onTabChange('/diagnosis');
                }}>
                  <Icon name="diagnosis" size={14} /><span>全景诊断</span>
                </button>
                {onToggleTheme && (
                  <button
                    type="button"
                    role="menuitem"
                    aria-label={theme === 'dark' ? '切换为日间浅色模式' : '切换为暗色终端模式'}
                    onClick={() => {
                      closeMore();
                      onToggleTheme();
                    }}
                  >
                    <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={14} />
                    <span>{theme === 'dark' ? '切换为日间浅色模式' : '切换为暗色终端模式'}</span>
                  </button>
                )}
                {currentUser && onOpenAccountModal && (
                  <button
                    type="button"
                    role="menuitem"
                    aria-label={currentUser.role === 'owner' ? '账号与邀请码管理' : '个人账号与云金库'}
                    onClick={() => {
                      closeMore();
                      onOpenAccountModal();
                    }}
                  >
                    <Icon name="user" size={14} />
                    <span>
                      {currentUser.role === 'owner' ? '账号与邀请码管理' : '个人账号与云金库'}
                    </span>
                  </button>
                )}
                {onOpenClock && (
                  <button type="button" role="menuitem" onClick={() => { closeMore(); onOpenClock(); }}>
                    交易时钟 · {clockPhase}
                  </button>
                )}
                {onOpenPwaModal && (
                  <button
                    type="button"
                    role="menuitem"
                    aria-label={isStandalone ? '全屏盯盘模式说明' : '添加到手机主屏幕'}
                    onClick={() => {
                      closeMore();
                      onOpenPwaModal();
                    }}
                  >
                    <Icon name="smartphone" size={14} />
                    <span>{isStandalone ? '全屏盯盘模式说明' : '添加到手机主屏幕'}</span>
                  </button>
                )}
                {onOpenEodModal && (
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="15:05 盘后一键收盘归档"
                    onClick={() => {
                      closeMore();
                      onOpenEodModal();
                    }}
                  >
                    <Icon name="archive" size={14} />
                    <span>15:05 盘后一键收盘归档</span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  aria-label="复制今日作战计划"
                  onClick={() => {
                    closeMore();
                    if (onCopyPlan) onCopyPlan();
                  }}
                >
                  <Icon name="copy" size={14} />
                  <span>复制今日作战计划</span>
                </button>
                {onOpenBrokerImport && (
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="券商持仓和交割单导入"
                    onClick={() => {
                      closeMore();
                      onOpenBrokerImport('positions');
                    }}
                  >
                    <Icon name="upload" size={14} />
                    <span>券商持仓/交割单导入</span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  aria-label="导出 JSON 备份"
                  onClick={() => {
                    closeMore();
                    if (onExport) onExport();
                  }}
                >
                  <Icon name="download" size={14} />
                  <span>导出 JSON 备份</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  aria-label="导入 JSON 恢复"
                  onClick={() => {
                    closeMore();
                    if (onImportClick) onImportClick();
                  }}
                >
                  <Icon name="upload" size={14} />
                  <span>导入 JSON 恢复</span>
                </button>
              </div>
            </details>
          </div>
        </div>
      </header>
      {showReadiness && <ReadinessDrawer audit={audit}
        onClose={() => setShowReadiness(false)}
        onOpenEodModal={onOpenEodModal} onTabChange={onTabChange} />}

      {/* 移动端（<960px）底部安全区常驻导航栏（44px+ 触控热区） */}
      <nav className="mobile-bottom-dock" aria-label="移动端底部主导航">
        {mobileTabs.map((item) => {
          const isActive = resolvePrimaryNavKey(activeTab) === item.tab;
          return (
            <a
              key={item.path}
              href={`#${item.path}`}
              className={`mbd-item ${isActive ? 'active' : ''}`}
              onClick={(e) => {
                e.preventDefault();
                setMobileSheetOpen(false);
                onTabChange(item.path);
              }}
              aria-current={isActive ? 'page' : undefined}
            >
              <Icon name={item.iconKey} size={18} active={isActive} />
              <span>{item.shortLabel}</span>
              {item.path === '/ignition' && isMobileTailWindow && (
                <i className="nav-tail" aria-label="尾盘时段" />
              )}
            </a>
          );
        })}
        <button
          type="button"
          className={`mbd-item mbd-more-btn ${mobileSheetOpen ? 'active' : ''}`}
          onClick={() => setMobileSheetOpen((v) => !v)}
          aria-expanded={mobileSheetOpen}
          aria-label="展开全部导航模块"
        >
          <Icon name="all" size={18} active={mobileSheetOpen} />
          <span>更多</span>
        </button>
      </nav>

      {/* 移动端「更多模块」上拉面板（使用纯色遮罩） */}
      {mobileSheetOpen && (
        <div
          className="modal-mask"
          onClick={() => setMobileSheetOpen(false)}
          role="dialog"
          aria-modal="true"
          aria-label="全部功能模块导航"
        >
          <div className="modal-box mbd-sheet-box" onClick={(e) => e.stopPropagation()}>
            <div className="modal-hd">
              <h3>全部战情模块</h3>
              <button
                type="button"
                className="modal-close"
                onClick={() => setMobileSheetOpen(false)}
                aria-label="关闭模块导航"
              >
                ×
              </button>
            </div>
            <div className="modal-bd mbd-sheet-grid">
              {NAV_ROUTES.map((item) => {
                const isActive = activeTab === item.tab;
                const badgeCount =
                  item.badgeKey === 'poolCount'
                    ? pool.length
                    : item.badgeKey === 'tailCount'
                    ? tailCount
                    : item.badgeKey === 'ledgerCount'
                    ? ledgerCount
                    : null;
                return (
                  <button
                    key={item.path}
                    type="button"
                    className={`mbd-sheet-card ${isActive ? 'active' : ''}`}
                    onClick={() => {
                      setMobileSheetOpen(false);
                      if (item.path === '/rules') openRules();
                      else onTabChange(item.path);
                    }}
                  >
                    <div className="mbd-sc-top">
                      <Icon name={item.iconKey} size={17} active={isActive} />
                      <b>{item.path === '/rules' ? '实战纪律速查' : item.path === '/tail' ? '尾盘隔夜'
                        : item.path === '/perf' ? '策略战绩' : item.label}</b>
                      {badgeCount > 0 && <span className="sr-badge num-mono">{badgeCount}</span>}
                    </div>
                    <span className="mbd-sc-desc">{item.desc}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
