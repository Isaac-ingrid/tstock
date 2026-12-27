import React, { useState, useMemo, useEffect } from 'react';
import StockCard from './StockCard.jsx';
import BattleCardGrid from './BattleCardGrid.jsx';
import PositionRiskBar, {
  loadPosRules,
  savePosRules,
  getAllowedPosCap,
} from './PositionRiskBar.jsx';
import { posCalc, fetchQuotes, tcodeFromCode } from '../services/api.js';
import {
  f2,
  money,
  todayStr,
  toastOk,
  STOCK_CATEGORIES,
  CATEGORY_META,
  resolveStockCategory,
  resolveStockTier,
} from '../services/utils.js';
import { getUpcomingHolidayReminder, syncRemoteTradeCalendar } from '../services/calendar.js';
import { resolveDailyExecutionPhase } from '../services/tradingSystem.js';
import DirectMoneyInput from './DirectMoneyInput.jsx';

const RECLAIM_POOL_KEY = 't-reclaim-watch-v1';

export default function ConsoleSection({
  pool = [],
  tailActives = [],
  sentiment = null,
  wbLatest = null,
  trustGates = null,
  noticeRisks = {},
  posRules: externalPosRules = null,
  tiltState = null,
  onUpdatePosRules,
  onUnlockTilt,
  onRelockTilt,
  activeStockCode,
  totalAssets = 100000,
  cash = 0,
  initialCapital = 100000,
  onUpdateTotalAssets,
  onUpdateCash,
  onUpdateInitialCapital,
  tradeLogs = [],
  isTailAlertTime = false,
  simTailAlert = false,
  onSelectStock,
  onAddStock,
  onUpdateStock,
  onBuyStock,
  onRemoveStock,
  onAddBlank,
  onSaveLocal,
  onResetDefault,
  onRefresh,
  onOpenQuickT,
  onOpenReason,
  onRefreshSingle,
  onCopySinglePlan,
  onJumpDiagnosis,
  onJumpIgnition,
  onJumpTail,
  fastRefresh = true,
  onToggleFastRefresh,
}) {
  const [groupTab, setGroupTab] = useState('all'); // 'all' | 'holding' | 'watch'
  const [tierFilter, setTierFilter] = useState('all'); // 'all' | 'long' | 'short'
  const [expandedCode, setExpandedCode] = useState(''); // 点击卡片才展开对应完整做T详情面板
  const [expandAll, setExpandAll] = useState(false);
  const [internalPosRules, setInternalPosRules] = useState(() => loadPosRules());
  const [calTick, setCalTick] = useState(0);
  const [clockTick, setClockTick] = useState(0);
  const [reclaimList, setReclaimList] = useState(() => {
    try {
      const raw = localStorage.getItem(RECLAIM_POOL_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });
  const [reclaimQuotes, setReclaimQuotes] = useState({});

  const persistReclaim = (nextList) => {
    setReclaimList(nextList);
    try {
      localStorage.setItem(RECLAIM_POOL_KEY, JSON.stringify(nextList));
    } catch (_) {}
  };

  const handleMoveToReclaim = (stock, calcObj) => {
    const code6 = String(stock.code || '').padStart(6, '0');
    const reclaimPx = Number(
      Math.max(
        calcObj?.slA || 0,
        calcObj?.bollInfo?.mid || 0,
        (+stock.price || 0) * 1.015
      ).toFixed(2)
    );
    const entry = {
      code: code6,
      name: stock.name || code6,
      stopPx: Number((calcObj?.slA || stock.price || 0).toFixed(2)),
      reclaimPx,
      exitDate: todayStr(),
    };
    const next = [entry, ...reclaimList.filter((x) => x.code !== code6)].slice(0, 20);
    persistReclaim(next);
    if (onRemoveStock) {
      onRemoveStock(code6, { skipConfirm: true, silentToast: true });
    }
    toastOk(`👁️ 已将 ${entry.name} 移入「破位收复观察池」，待重新站稳 ¥${f2(reclaimPx)} 自动亮灯提醒`);
  };

  const handleRestoreFromReclaim = (item) => {
    persistReclaim(reclaimList.filter((x) => x.code !== item.code));
    if (pool.some((s) => String(s.code).padStart(6, '0') === item.code)) {
      if (onSelectStock) onSelectStock(item.code);
      return;
    }
    if (onAddStock) {
      onAddStock(
        item.code,
        {
          name: item.name || item.code,
          tier: 'short',
          strategy: 'ignition',
          strategyTag: '关键位收复',
          refPrice: item.reclaimPx,
          stopPrice: Number(((item.reclaimPx || 0) * 0.985).toFixed(2)),
        },
        { jumpToTrade: false, silentToast: true }
      );
      toastOk(`✅ 已将 ${item.name} (${item.code}) 带防守线 ¥${f2((item.reclaimPx || 0) * 0.985)} 重新纳回自选观察池！`);
      return;
    }
    toastOk(`✅ ${item.name} (${item.code}) 已重新站稳关键位 ¥${f2(item.reclaimPx)}，可在上方输入代码纳回观察`);
  };

  useEffect(() => {
    const onSyncEvent = (ev) => {
      if (Array.isArray(ev?.detail)) setReclaimList(ev.detail);
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('t-reclaim-updated', onSyncEvent);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('t-reclaim-updated', onSyncEvent);
      }
    };
  }, []);

  useEffect(() => {
    if (!reclaimList.length) return;
    let alive = true;
    const syncQuotes = async () => {
      try {
        const tcs = reclaimList.map((x) => tcodeFromCode(x.code)).filter(Boolean);
        const qMap = await fetchQuotes(tcs);
        if (alive && qMap) setReclaimQuotes(qMap);
      } catch (_) {}
    };
    syncQuotes();
    const timer = setInterval(syncQuotes, 30000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [reclaimList]);

  useEffect(() => {
    let mounted = true;
    syncRemoteTradeCalendar().then(() => {
      if (mounted) setCalTick((t) => t + 1);
    });
    const clockTimer = setInterval(() => {
      setClockTick((t) => t + 1);
    }, 60000);
    return () => {
      mounted = false;
      clearInterval(clockTimer);
    };
  }, []);

  const posRules = externalPosRules || internalPosRules;
  const holidayReminder = useMemo(() => getUpcomingHolidayReminder(new Date()), [calTick]);

  const handleUpdatePosRules = (next) => {
    if (onUpdatePosRules) {
      onUpdatePosRules(next);
    } else {
      setInternalPosRules(next);
      savePosRules(next);
    }
  };

  // 当外部（如 TopNav 胶囊、起爆/连板/战绩/账户/台账跳转）明确选中某只标的时，确保其不被当前分组过滤隐藏并同步展开面板
  useEffect(() => {
    if (!activeStockCode) return;
    const code6 = String(activeStockCode).padStart(6, '0');
    const matched = pool.find((s) => String(s.code).padStart(6, '0') === code6);
    if (!matched) return;
    const hasPos = posCalc(matched).hasPos;
    if ((groupTab === 'holding' && !hasPos) || (groupTab === 'watch' && hasPos)) {
      setGroupTab('all');
    }
    const cat = resolveStockCategory(matched);
    if (tierFilter !== 'all' && tierFilter !== cat) {
      setTierFilter('all');
    }
    if (expandedCode) {
      setExpandedCode(code6);
    }
  }, [activeStockCode, pool]);

  // 当前展开详情抽屉的标的被移除时，自动关闭详情抽屉
  useEffect(() => {
    if (!expandedCode) return;
    const exists = pool.some((s) => String(s.code).padStart(6, '0') === expandedCode);
    if (!exists) setExpandedCode('');
  }, [pool, expandedCode]);

  // 支持按 Escape 收起底部完整详情面板
  useEffect(() => {
    if (!expandedCode || typeof window === 'undefined') return undefined;
    const onKeyDown = (e) => {
      if (e.key !== 'Escape') return;
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (document.querySelector('[role="dialog"], dialog[open]')) return;
      setExpandedCode('');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expandedCode]);

  // 资金隔离测算 (70% 长线底仓做T池 vs 30% 短线/尾盘机动池)
  const totalAssetsNum = +totalAssets || 100000;
  const baseCapital = totalAssetsNum * 0.7;
  const tacticalCapital = totalAssetsNum * 0.3;

  const baseStocks = useMemo(() => pool.filter((s) => resolveStockTier(s) === 'long'), [pool]);
  const tacticalStocks = useMemo(() => pool.filter((s) => resolveStockTier(s) === 'short'), [pool]);
  const baseMktVal = useMemo(() => baseStocks.reduce((acc, s) => acc + (s.shares || 0) * (s.price || s.cost || 0), 0), [baseStocks]);
  const shortPoolMktVal = useMemo(() => tacticalStocks.reduce((acc, s) => acc + (s.shares || 0) * (s.price || s.cost || 0), 0), [tacticalStocks]);
  const tailMktVal = useMemo(
    () => (tailActives || []).reduce((acc, t) => acc + (t.status === 'closed' ? 0 : (t.shares || 0) * (t.price || t.cost || 0)), 0),
    [tailActives]
  );
  const tacticalMktVal = shortPoolMktVal + tailMktVal;
  const totalMktVal = baseMktVal + tacticalMktVal;
  const { capPct: allowedCapPct } = getAllowedPosCap(sentiment, posRules);
  const baseCash = Math.max(0, baseCapital - baseMktVal);
  const tacticalCash = Math.max(0, tacticalCapital - tacticalMktVal);

  // 将所有未平仓的尾盘隔夜独立持仓同步展示至「尾盘」分类区（与主自选池互不吞没，保持资产与SOP一致）
  const virtualTailStocks = useMemo(() => {
    return (tailActives || [])
      .filter((t) => t && t.status !== 'closed' && (+t.shares || 0) > 0)
      .map((t) => {
        const code6 = String(t.code || '').padStart(6, '0');
        const px = +t.price || +t.cost || 0;
        const cost = +t.cost || px;
        return {
          code: code6,
          name: t.name || code6,
          tier: 'short',
          poolTag: '尾盘',
          strategyTag: '尾盘隔夜',
          planStrategy: 'tail',
          shares: +t.shares || 0,
          cost,
          price: px,
          prevClose: cost,
          avg: px,
          tp1: +t.tp1 || 0,
          tp2: +t.tp2 || 0,
          stop: +t.stop || 0,
          stopPrice: +t.stop || 0,
          isTailActive: true,
          tailActiveId: t.id,
          entryDate: t.buyDate || t.entryDate || t.date || '',
          inPool: false,
        };
      });
  }, [tailActives]);

  const combinedStocks = useMemo(
    () => [...pool, ...virtualTailStocks],
    [pool, virtualTailStocks]
  );

  // 按「实盘持仓 / 自选观察」与「长线 / 短线 / 尾盘」双维汇总与分类切片
  const {
    holdingList,
    watchList,
    holdingMkt,
    holdingPL,
    catCounts,
    groupedByCategory,
    allFilteredPool,
  } = useMemo(() => {
    const counts = { long: 0, short: 0, tail: 0 };
    const h = [];
    const w = [];
    const groups = { long: [], short: [], tail: [] };
    const filteredPoolItems = [];
    let mkt = 0;
    let pl = 0;

    combinedStocks.forEach((s) => {
      const cat = resolveStockCategory(s);
      counts[cat] += 1;
      if (tierFilter !== 'all' && cat !== tierFilter) return;

      const p = posCalc(s);
      if (p.hasPos) {
        h.push(s);
        mkt += p.curMkt;
        pl += p.floatPL;
      } else {
        w.push(s);
      }

      const matchGroup =
        groupTab === 'all' ||
        (groupTab === 'holding' && p.hasPos) ||
        (groupTab === 'watch' && !p.hasPos);
      if (matchGroup) {
        groups[cat].push(s);
        if (!s.isTailActive) {
          filteredPoolItems.push(s);
        }
      }
    });

    return {
      holdingList: h,
      watchList: w,
      holdingMkt: mkt,
      holdingPL: pl,
      catCounts: counts,
      groupedByCategory: groups,
      allFilteredPool: filteredPoolItems,
    };
  }, [combinedStocks, tierFilter, groupTab]);

  const allFilteredCount =
    groupTab === 'holding'
      ? holdingList.length
      : groupTab === 'watch'
      ? watchList.length
      : holdingList.length + watchList.length;

  const visibleCategories = useMemo(() => {
    if (tierFilter !== 'all') return [tierFilter];
    return STOCK_CATEGORIES.filter((cat) => groupedByCategory[cat].length > 0);
  }, [tierFilter, groupedByCategory]);

  const handleToggleExpand = (code6) => {
    const next = expandedCode === code6 ? '' : code6;
    setExpandAll(false);
    setExpandedCode(next);
    if (next && onSelectStock) {
      onSelectStock(next);
    }
    if (next) {
      setTimeout(() => {
        const el = document.getElementById(`detailDrawer_${next}`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 80);
    }
  };

  const expandedStock = useMemo(() => {
    if (!expandedCode) return null;
    return pool.find((s) => String(s.code).padStart(6, '0') === expandedCode) || null;
  }, [pool, expandedCode]);

  const execPhase = useMemo(
    () =>
      resolveDailyExecutionPhase({
        now: new Date(),
        pool,
        tailActives,
        tradeLogs,
        totalAssets: totalAssetsNum,
        cash,
        posRules,
      }),
    [pool, tailActives, tradeLogs, totalAssetsNum, cash, posRules, calTick, clockTick]
  );

  return (
    <section id="secPlan" className="console-v2">
      {/* 顶排 4 格等高资金隔离 Bento 指标卡（总资产/现金直输 + 70%底仓/30%机动一键筛选 + 实时总浮盈） */}
      <div className="funding-strip">
        <div className="fund-pill asset-edit" title="点击数字即可直接输入账户总资产或可用现金">
          <span className="fp-title"><i className="fp-dot is-neutral" />账户总账</span>
          <span className="fp-meta num-mono" style={{ display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
            <span>
              总资产{' '}
              {onUpdateTotalAssets ? (
                <DirectMoneyInput
                  value={totalAssetsNum}
                  onCommit={onUpdateTotalAssets}
                  min={0}
                  allowZero={true}
                  size="sm"
                  ariaLabel="作战台总资产输入"
                  title="点击直接输入账户总资产（支持如 200000 或 20w，回车保存）"
                />
              ) : (
                <b>¥{money(totalAssetsNum)}</b>
              )}
            </span>
            <span>
              现金{' '}
              {onUpdateCash ? (
                <DirectMoneyInput
                  value={cash}
                  onCommit={onUpdateCash}
                  min={0}
                  allowZero={true}
                  size="sm"
                  tone="cash"
                  ariaLabel="作战台可用现金输入"
                  title="点击直接输入可用现金（回车或失焦自动保存）"
                />
              ) : (
                <b>¥{money(cash)}</b>
              )}
            </span>
          </span>
        </div>

        <div
          className={`fund-pill long ${tierFilter === 'long' ? 'active' : ''}`}
          onClick={() => setTierFilter((f) => (f === 'long' ? 'all' : 'long'))}
          title="点击仅看长线底仓标的（再次点击恢复全部）"
        >
          <span className="fp-title"><i className="fp-dot is-info" />长线底仓池 (70%)</span>
          <span className="fp-meta num-mono">
            {baseStocks.length}只 · 已用 <b>¥{money(baseMktVal)}</b> · 备用 <b>¥{money(baseCash)}</b>
          </span>
        </div>

        <div
          className={`fund-pill short ${tierFilter === 'short' ? 'active' : ''}`}
          onClick={() => setTierFilter((f) => (f === 'short' ? 'all' : 'short'))}
          title="点击仅看短线机动标的（再次点击恢复全部）"
        >
          <span className="fp-title"><i className="fp-dot is-warn" />短线/尾盘池 (30%)</span>
          <span className="fp-meta num-mono">
            {tacticalStocks.length}只{tailMktVal > 0 ? '+尾盘' : ''} · 持仓 <b>¥{money(tacticalMktVal)}</b> · 可用 <b>¥{money(tacticalCash)}</b>
          </span>
        </div>

        <div className="fund-pill pnl">
          <span className="fp-title"><i className="fp-dot is-accent" />持仓总盈亏</span>
          <span className={`fp-meta num-mono ${holdingPL >= 0 ? 'up' : 'down'}`}>
            市值 <b>¥{money(holdingMkt)}</b> · 浮盈 <b>{holdingPL >= 0 ? '+' : ''}¥{money(holdingPL)}</b>
          </span>
        </div>
      </div>

      {/* ⚖️ 动态仓位风控条 & 单日防上头熔断锁 */}
      <PositionRiskBar
        pool={pool}
        tailActives={tailActives}
        totalAssets={totalAssetsNum}
        cash={cash}
        initialCapital={initialCapital}
        onUpdateTotalAssets={onUpdateTotalAssets}
        onUpdateCash={onUpdateCash}
        onUpdateInitialCapital={onUpdateInitialCapital}
        sentiment={sentiment}
        posRules={posRules}
        tiltState={tiltState}
        onUpdateRules={handleUpdatePosRules}
        onUnlockTilt={onUnlockTilt}
        onRelockTilt={onRelockTilt}
        onSelectStock={handleToggleExpand}
      />

      {/* 双引擎分时作战 SOP 导航条（早盘兑现隔夜仓 -> 盘中做T磨成本 -> 尾盘清敞口+隔夜建仓） */}
      <div className="sys-sop-strip">
        <div className="sys-sop-main">
          <span className="sys-sop-phase">{execPhase.phaseLabel}</span>
          <span className="sys-sop-hint">{execPhase.sopHint}</span>
        </div>
        <div className="sys-sop-chips num-mono">
          {execPhase.pendingTailExitCount > 0 && (
            <button
              type="button"
              className={`sys-sop-chip ${execPhase.overdueTailCount > 0 ? 'is-risk' : 'is-warn'}`}
              onClick={() => {
                setGroupTab('holding');
                setTierFilter('tail');
              }}
              title="点击直达待兑现尾盘隔夜持仓"
            >
              ⚡ 待兑现尾盘 {execPhase.pendingTailExitCount} 只
              {execPhase.overdueTailCount > 0 ? ` (超时${execPhase.overdueTailCount})` : ''}
            </button>
          )}
          {execPhase.unclosedTCount > 0 && (
            <button
              type="button"
              className="sys-sop-chip is-risk"
              onClick={() => {
                setGroupTab('holding');
                setTierFilter('all');
              }}
              title="当日正T多买筹码尚未平出，14:55前须平仓防变隔夜加仓"
            >
              ⚠️ 未平T敞口 {execPhase.unclosedTCount} 只
            </button>
          )}
          {execPhase.timeStopCount > 0 && (
            <button
              type="button"
              className="sys-sop-chip is-warn"
              onClick={() => {
                setGroupTab('holding');
                setTierFilter('all');
              }}
              title={`潜伏已满 ${execPhase.ignitionMaxHoldDays || 5} 个交易日仍未起爆，建议腾笼换鸟`}
            >
              ⏰ 满{execPhase.ignitionMaxHoldDays || 5}日待换 {execPhase.timeStopCount} 只
            </button>
          )}
          {execPhase.zeroRiskCount > 0 && (
            <span className="sys-sop-chip is-safe" title="做T降本已将持仓保本价磨至硬止损线下方">
              🛡️ 零风险底仓 {execPhase.zeroRiskCount} 只
            </span>
          )}
          <span
            className={`sys-sop-chip ${execPhase.tailAmmoReady ? 'is-info' : ''}`}
            title={`为 14:30 尾盘隔夜预留的 ${execPhase.tailReservePct ?? 15}% 机动现金水位`}
          >
            尾盘弹药线({execPhase.tailReservePct ?? 15}%) ¥{money(execPhase.targetTailAmmo)} {execPhase.tailAmmoReady ? '✓' : '(现金偏紧)'}
          </span>
        </div>
      </div>

      {/* 单行紧凑作战控制栏：持仓/自选状态 Tab + 长线/短线/尾盘三类筛选 + 股池维护动作 */}
      <div className="battle-toolbar">
        <div className="bt-left-cluster">
          <div className="bt-tabs">
            <button
              type="button"
              className={`bt-tab ${groupTab === 'all' ? 'active' : ''}`}
              onClick={() => setGroupTab('all')}
            >
              全部 <span className="num-mono">{holdingList.length + watchList.length}</span>
            </button>
            <button
              type="button"
              className={`bt-tab ${groupTab === 'holding' ? 'active' : ''}`}
              onClick={() => setGroupTab('holding')}
            >
              实盘持仓 <span className="num-mono">{holdingList.length}</span>
            </button>
            <button
              type="button"
              className={`bt-tab ${groupTab === 'watch' ? 'active' : ''}`}
              onClick={() => setGroupTab('watch')}
            >
              自选观察 <span className="num-mono">{watchList.length}</span>
            </button>
          </div>

          <span className="tier-bar" style={{ marginLeft: 0 }} role="group" aria-label="策略分类筛选">
            <button
              type="button"
              className={`tier-btn ${tierFilter === 'all' ? 'cur' : ''}`}
              onClick={() => setTierFilter('all')}
            >
              全池
            </button>
            <button
              type="button"
              className={`tier-btn ${tierFilter === 'long' ? 'cur' : ''}`}
              onClick={() => setTierFilter('long')}
            >
              长线 <b className="num-mono">{catCounts.long}</b>
            </button>
            <button
              type="button"
              className={`tier-btn ${tierFilter === 'short' ? 'cur' : ''}`}
              onClick={() => setTierFilter('short')}
            >
              短线 <b className="num-mono">{catCounts.short}</b>
            </button>
            <button
              type="button"
              className={`tier-btn ${tierFilter === 'tail' ? 'cur' : ''}`}
              onClick={() => setTierFilter('tail')}
            >
              尾盘 <b className="num-mono">{catCounts.tail}</b>
            </button>
          </span>
        </div>

        <div className="bt-right">
          {allFilteredPool.length > 0 && (
            <button
              type="button"
              className="mini"
              style={{ marginLeft: 0 }}
              onClick={() => {
                setExpandAll((v) => !v);
                if (!expandAll) setExpandedCode('');
              }}
            >
              {expandAll ? '收起详情' : '全部展开'}
            </button>
          )}
          <button type="button" className="mini" style={{ marginLeft: 0 }} onClick={onAddBlank} title="定位到上方搜索框检索并添加真实 A 股标的">＋ 搜索加股</button>
          <button type="button" className="mini" style={{ marginLeft: 0 }} onClick={onSaveLocal}>保存参数</button>
          <button type="button" className="mini primary" style={{ marginLeft: 0 }} onClick={() => onRefresh(false)}>↻ 重算</button>
          <details style={{ display: 'inline-block', position: 'relative' }}>
            <summary className="mini" style={{ listStyle: 'none', cursor: 'pointer', marginLeft: 0, color: 'var(--sub)' }} title="高风险维护操作" aria-label="打开高风险维护操作菜单">⋯ 更多</summary>
            <div style={{
              position: 'absolute',
              right: 0,
              top: 'calc(100% + 4px)',
              zIndex: 40,
              minWidth: '142px',
              padding: '6px',
              borderRadius: '8px',
              background: 'var(--card)',
              border: '1px solid var(--line)',
              boxShadow: '0 6px 18px rgba(0,0,0,0.18)',
            }}>
              <button
                type="button"
                className="mini"
                style={{ width: '100%', marginLeft: 0, color: 'var(--risk-d)', borderColor: 'var(--risk-b)', background: 'var(--risk-bg)' }}
                onClick={onResetDefault}
              >
                ⚠️ 恢复默认示例池
              </button>
            </div>
          </details>
        </div>
      </div>

      {/* ===== 分类卡片区：按 长线 / 短线 / 尾盘 分区陈列 ===== */}
      {allFilteredCount === 0 || visibleCategories.length === 0 ? (
        <div className="battle-group">
          <BattleCardGrid
            stocks={[]}
            emptyTitle={
              tierFilter === 'tail'
                ? '暂无尾盘分类标的'
                : tierFilter === 'long'
                ? '暂无长线分类标的'
                : tierFilter === 'short'
                ? '暂无短线分类标的'
                : groupTab === 'holding'
                ? '暂无实盘持仓'
                : groupTab === 'watch'
                ? '自选观察池为空'
                : '当前分组暂无标的'
            }
            emptyHint={
              tierFilter === 'tail'
                ? '可前往「尾盘黑马」页面一键加入观察/建仓，或在已有卡片左上角把分类切换为「尾盘」。'
                : '可在上方搜索框添加 6 位代码或股票名称，或在任意卡片上直接切换「长线 / 短线 / 尾盘」分类。'
            }
          />
        </div>
      ) : (
        visibleCategories.map((cat) => {
          const meta = CATEGORY_META[cat];
          const catStocks = groupedByCategory[cat] || [];
          return (
            <div key={cat} className={`battle-group is-cat-${cat}`}>
              <div className="bg-header">
                <div className="bg-title">
                  <span className={`bg-cat-dot is-${cat}`} aria-hidden="true" />
                  <span>{meta.poolLabel}（{catStocks.length} 只）</span>
                  <span className="bg-desc">{meta.desc}</span>
                </div>
                {cat === 'tail' && onJumpTail && (
                  <button
                    type="button"
                    className="mini"
                    style={{ marginLeft: 0 }}
                    onClick={() => onJumpTail()}
                  >
                    尾盘扫描 →
                  </button>
                )}
              </div>
              <BattleCardGrid
                stocks={catStocks}
                tradeLogs={tradeLogs}
                totalAssets={totalAssetsNum}
                availableCash={cash}
                sentiment={sentiment}
                wbLatest={wbLatest}
                trustGates={trustGates}
                noticeRisks={noticeRisks}
                posRules={posRules}
                tiltState={tiltState}
                totalMktVal={totalMktVal}
                allowedCapPct={allowedCapPct}
                holidayReminder={holidayReminder}
                activeStockCode={activeStockCode}
                expandedCode={expandAll ? '' : expandedCode}
                onToggleExpand={handleToggleExpand}
                onUpdateStock={onUpdateStock}
                onRemoveStock={onRemoveStock}
                onOpenQuickT={onOpenQuickT}
                onJumpDiagnosis={onJumpDiagnosis}
                onJumpIgnition={onJumpIgnition}
                onJumpTail={onJumpTail}
                onMoveToReclaim={handleMoveToReclaim}
              />
            </div>
          );
        })
      )}

      {/* ===== 第四步闭环：破位离场 · 关键位收复观察池（不死扛亏损，重站稳再纳回） ===== */}
      {reclaimList.length > 0 && (
        <div
          className="card"
          style={{
            marginTop: '10px',
            padding: '10px 14px',
            borderLeft: '3px solid var(--warn)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '8px' }}>
            <div style={{ fontSize: '12.5px' }}>
              <b>👁️ 破位离场 · 关键位收复观察池（{reclaimList.length} 只）</b>
              <span style={{ color: 'var(--sub)', marginLeft: '8px', fontSize: '11.5px' }}>
                跌破止损先隔离静默防情绪死扛；现价重新站稳关键位自动亮灯提醒
              </span>
            </div>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {reclaimList.map((it) => {
              const poolMatch = pool.find((p) => String(p.code).padStart(6, '0') === it.code);
              const qObj = reclaimQuotes[tcodeFromCode(it.code)];
              const curPx = poolMatch?.price || qObj?.price || 0;
              const reclaimed = curPx > 0 && curPx >= it.reclaimPx;
              const diffPct = curPx > 0 && it.reclaimPx > 0 ? ((curPx - it.reclaimPx) / it.reclaimPx) * 100 : null;
              return (
                <div
                  key={it.code}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '6px 10px',
                    borderRadius: '7px',
                    fontSize: '12px',
                    background: reclaimed ? 'var(--up-bg)' : 'var(--surface)',
                    border: `1px solid ${reclaimed ? 'var(--up-b)' : 'var(--line2)'}`,
                  }}
                >
                  <b>{it.name}</b>
                  <span className="num-mono" style={{ color: 'var(--mute)', fontSize: '11px' }}>{it.code}</span>
                  <span className="num-mono">
                    现价 <b>{curPx > 0 ? `¥${f2(curPx)}` : '—'}</b> / 关键收复位 <b>¥{f2(it.reclaimPx)}</b>
                    {diffPct != null && ` (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(1)}%)`}
                  </span>
                  {reclaimed ? (
                    <button
                      type="button"
                      className="mini primary"
                      style={{ marginLeft: 0, padding: '2px 8px', fontSize: '11px' }}
                      onClick={() => handleRestoreFromReclaim(it)}
                    >
                      🔔 已站稳·纳回观察
                    </button>
                  ) : (
                    <span style={{ fontSize: '11px', color: 'var(--mute)' }}>⏳ 未收复·按兵不动</span>
                  )}
                  <button
                    type="button"
                    className="mini"
                    style={{ marginLeft: 0, padding: '1px 6px', fontSize: '11px' }}
                    onClick={() => persistReclaim(reclaimList.filter((x) => x.code !== it.code))}
                    title="移出破位观察池"
                  >
                    ✕
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ===== 点击卡片后展开的完整做T执行面板 ===== */}
      {!expandAll && expandedStock && (
        <div id={`detailDrawer_${String(expandedStock.code).padStart(6, '0')}`} className="battle-detail-drawer">
          <div className="bdd-bar">
            <div className="bdd-title">
              <span>📋 完整作战面板：</span>
              <b>{expandedStock.name}</b>
              <span className="bdd-code">{String(expandedStock.code).padStart(6, '0')}</span>
            </div>
            <div className="bdd-acts">
              <button
                type="button"
                className="mini"
                onClick={() => onJumpDiagnosis && onJumpDiagnosis(expandedStock.code)}
              >
                🩺 全景诊股
              </button>
              <button
                type="button"
                className="mini"
                onClick={() => onJumpIgnition && onJumpIgnition(expandedStock.code)}
              >
                🚀 起爆体检
              </button>
              <button
                type="button"
                className="mini primary"
                onClick={() => setExpandedCode('')}
              >
                ✕ 收起详情
              </button>
            </div>
          </div>

          <div id="pool" data-view="all">
            <StockCard
              key={expandedStock.code}
              stock={expandedStock}
              index={pool.indexOf(expandedStock)}
              isCur={true}
              tradeLogs={tradeLogs}
              tiltState={tiltState}
              sentiment={sentiment}
              wbLatest={wbLatest}
              trustGates={trustGates}
              availableCash={cash}
              posRules={posRules}
              totalAssets={totalAssetsNum}
              totalMktVal={totalMktVal}
              allowedCapPct={allowedCapPct}
              holidayReminder={holidayReminder}
              isTailAlertTime={isTailAlertTime}
              simTailAlert={simTailAlert}
              onUpdateStock={onUpdateStock}
              onBuyStock={onBuyStock}
              onRemoveStock={onRemoveStock}
              onOpenQuickT={onOpenQuickT}
              onOpenReason={onOpenReason}
              onRefreshSingle={onRefreshSingle}
              onCopySinglePlan={onCopySinglePlan}
              fastRefresh={fastRefresh}
              onToggleFastRefresh={onToggleFastRefresh}
            />
          </div>
        </div>
      )}

      {/* 全部展开模式 */}
      {expandAll && allFilteredPool.length > 0 && (
        <div id="pool" data-view="all" style={{ marginTop: '16px' }}>
          {allFilteredPool.map((s) => (
            <StockCard
              key={s.code}
              stock={s}
              index={pool.indexOf(s)}
              isCur={true}
              tradeLogs={tradeLogs}
              tiltState={tiltState}
              sentiment={sentiment}
              wbLatest={wbLatest}
              trustGates={trustGates}
              availableCash={cash}
              posRules={posRules}
              totalAssets={totalAssetsNum}
              totalMktVal={totalMktVal}
              allowedCapPct={allowedCapPct}
              holidayReminder={holidayReminder}
              isTailAlertTime={isTailAlertTime}
              simTailAlert={simTailAlert}
              onUpdateStock={onUpdateStock}
              onBuyStock={onBuyStock}
              onRemoveStock={onRemoveStock}
              onOpenQuickT={onOpenQuickT}
              onOpenReason={onOpenReason}
              onRefreshSingle={onRefreshSingle}
              onCopySinglePlan={onCopySinglePlan}
              fastRefresh={fastRefresh}
              onToggleFastRefresh={onToggleFastRefresh}
            />
          ))}
        </div>
      )}
    </section>
  );
}
