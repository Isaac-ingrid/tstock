'use client';

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  fetchIgnitionPool,
  postResetIgnitionBaseline,
  fetchIgnitionTracking,
  fetchIgnitionDiagnose,
  postIgnitionTrackingAction,
  loadLocalTrackedCodes,
} from '../services/api.js';
import { f2, toastOk, toastErr, copyPlain } from '../services/utils.js';
import { isAShareLiveWatchNow } from '../services/calendar.js';
import MemeRadarSection from '../components/MemeRadarSection.jsx';
import KlinePatternBadges from '../components/KlinePatternBadges.jsx';
import { BoardStockActions } from '../components/board/boardShared.jsx';
import IgnitionSessionBanner, { SESSION_STATUS_STYLE } from '../components/ignition/IgnitionSessionBanner.jsx';
import IgnitionRetiredDrawer from '../components/ignition/IgnitionRetiredDrawer.jsx';

const CUSTOM_US_KEY = 't-ignition-custom-us';
const FRESH_SCAN_MAX_AGE_SEC = 240;

function getScanAgeSeconds(scannedAtStr) {
  const s = String(scannedAtStr || '').trim();
  if (!s) return Infinity;
  const iso = `${s.replace(' ', 'T')}+08:00`;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return Infinity;
  return Math.max(0, (Date.now() - ts) / 1000);
}

const STAGE_STYLE = {
  SHAKEOUT_READY: { bg: 'var(--up-bg)', color: 'var(--up-d)', border: 'var(--up-b)' },
  CONVERGED_WAIT: { bg: 'var(--warn-bg)', color: 'var(--warn-d)', border: 'var(--warn-b)' },
  DIGESTING: { bg: 'var(--info-bg)', color: 'var(--info-d)', border: 'var(--info-b)' },
  PULLBACK_RISK: { bg: 'var(--surface2)', color: 'var(--sub)', border: 'var(--line2)' },
};

const DIP_STYLE = {
  ANTI_DROP_BOTTOM: { bg: 'var(--safe-bg)', color: 'var(--safe-d)', border: 'var(--safe-b)' },
  SHRINK_WATCH: { bg: 'var(--warn-bg)', color: 'var(--warn-d)', border: 'var(--warn-b)' },
  DIGESTING_DROP: { bg: 'var(--surface2)', color: 'var(--sub)', border: 'var(--line2)' },
  FALLING_KNIFE: { bg: 'var(--risk-bg)', color: 'var(--risk-d)', border: 'var(--risk-b)' },
};

function fmtSignedPct(v, digits = 2, fallback = '—') {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return fallback;
  const n = Number(v);
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}%`;
}

function chgColor(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return 'var(--sub)';
  return Number(v) >= 0 ? 'var(--up)' : 'var(--down)';
}

function boardBadge(code) {
  const c = String(code || '').padStart(6, '0');
  if (c.startsWith('30')) return { text: '创', bg: 'var(--accent-bg)', color: 'var(--accent-d)', border: 'var(--accent-b)' };
  if (c.startsWith('688')) return { text: '科', bg: 'var(--info-bg)', color: 'var(--info-d)', border: 'var(--info-b)' };
  return { text: '主', bg: 'var(--surface2)', color: 'var(--sub)', border: 'var(--line2)' };
}

function riskBadge(riskLevel) {
  if (riskLevel === '高风险') return { text: '高风险雷', bg: 'var(--risk-bg)', color: 'var(--risk-d)', border: 'var(--risk-b)' };
  if (riskLevel === '留意') return { text: '留意', bg: 'var(--warn-bg)', color: 'var(--warn-d)', border: 'var(--warn-b)' };
  if (riskLevel === '未核验') return { text: '公告未核验', bg: 'var(--surface2)', color: 'var(--sub)', border: 'var(--line2)' };
  return { text: '排雷安全', bg: 'var(--safe-bg)', color: 'var(--safe-d)', border: 'var(--safe-b)' };
}

const VALID_IGNITION_TABS = new Set(['breakout', 'dip', 'tracking', 'meme']);

export default function IgnitionPage({
  pool = [],
  initialCode = '',
  initialTab = '',
  onAddStock,
  onSelectStock,
  onJumpDiagnosis,
}) {
  const [subTab, setSubTab] = useState(() =>
    VALID_IGNITION_TABS.has(String(initialTab || '')) ? String(initialTab) : 'breakout'
  ); // 'breakout' | 'dip' | 'tracking' | 'meme'
  const lastConsumedInitTabRef = useRef('');
  useEffect(() => {
    const t = String(initialTab || '').trim();
    if (t && VALID_IGNITION_TABS.has(t) && t !== lastConsumedInitTabRef.current) {
      lastConsumedInitTabRef.current = t;
      setSubTab(t);
    }
  }, [initialTab]);
  const [diagQuery, setDiagQuery] = useState('');
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagResult, setDiagResult] = useState(null);
  const [diagError, setDiagError] = useState('');
  const [trackFilter, setTrackFilter] = useState('all'); // 'all' | 'IGNITED' | 'WAITING' | 'STOPPED'
  const [trackingRefreshing, setTrackingRefreshing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [syncingLive, setSyncingLive] = useState(false);
  const syncingLiveRef = useRef(false);
  syncingLiveRef.current = syncingLive;
  const [error, setError] = useState('');
  const [data, setData] = useState(null);
  const reqSeqRef = useRef(0);
  const dataRef = useRef(null);
  dataRef.current = data;

  const [localTrackedCodes, setLocalTrackedCodes] = useState(() => new Set(loadLocalTrackedCodes()));
  const [trackBusyCode, setTrackBusyCode] = useState('');

  // 方向一过滤（默认仅扫主板 00/60）
  const [includeCyb, setIncludeCyb] = useState(false);
  const [lookbackDays, setLookbackDays] = useState(20);
  const [stageFilter, setStageFilter] = useState('all');
  const [showRetiredDrawer, setShowRetiredDrawer] = useState(false);

  // 方向二过滤
  const [sectorDdMin, setSectorDdMin] = useState(30);
  const [stockDdMin, setStockDdMin] = useState(40);
  const [dipSignalFilter, setDipSignalFilter] = useState('all');
  const [hideKnife, setHideKnife] = useState(true);
  const [selectedBoard, setSelectedBoard] = useState('all');
  const [searchKw, setSearchKw] = useState('');

  // 自定义外盘映射
  const [showCustomEditor, setShowCustomEditor] = useState(false);
  const [customMappings, setCustomMappings] = useState(() => {
    try {
      const raw = localStorage.getItem(CUSTOM_US_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });
  const [draftTheme, setDraftTheme] = useState('');
  const [draftUsSym, setDraftUsSym] = useState('');
  const [draftKeywords, setDraftKeywords] = useState('');

  const inPoolCodes = useMemo(
    () => new Set((pool || []).map((s) => String(s.code).padStart(6, '0'))),
    [pool]
  );

  const loadScan = useCallback(
    async (forceRefresh = false, { silent = false, resetBaseline = false } = {}) => {
      const seq = ++reqSeqRef.current;
      const hasVisibleItems =
        ((dataRef.current?.breakout?.items || []).length > 0) ||
        ((dataRef.current?.dipLeaders?.items || []).length > 0);

      if (forceRefresh || resetBaseline) {
        if (!hasVisibleItems) setLoading(true);
        setSyncingLive(true);
        syncingLiveRef.current = true;
        if (!silent) setError('');
        try {
          const t0 = Date.now();
          const res = resetBaseline
            ? await postResetIgnitionBaseline({
                includeCyb,
                lookbackDays,
                sectorDdMin,
                stockDdMin,
                customMappings,
                timeoutMs: 35000,
              })
            : await fetchIgnitionPool({
                includeCyb,
                lookbackDays,
                sectorDdMin,
                stockDdMin,
                customMappings,
                refresh: true,
                timeoutMs: 35000,
              });
          if (seq !== reqSeqRef.current) return;
          if (res && res.ok) {
            setData(res);
            if (resetBaseline) {
              setStageFilter('all');
            }
            if (!silent) {
              const sec = ((res.elapsedMs || Date.now() - t0) / 1000).toFixed(1);
              toastOk(
                resetBaseline
                  ? `✓ 已重置今日起爆基准池并完成全新扫盘（耗时 ${sec}s）`
                  : `✓ 最新起爆挖掘扫盘完成（耗时 ${sec}s）`
              );
            }
          } else {
            throw new Error(res?.detail || '起爆挖掘扫盘返回异常');
          }
        } catch (err) {
          if (seq !== reqSeqRef.current) return;
          if (resetBaseline) {
            toastErr(err?.message || '重置今日基准池失败，请确认已登录账号');
          } else if (!silent || !hasVisibleItems) {
            setError(err?.message || '扫描请求失败，请确认后端 18765 已启动');
          }
        } finally {
          if (seq === reqSeqRef.current) {
            setLoading(false);
            setSyncingLive(false);
            syncingLiveRef.current = false;
          }
        }
        return;
      }

      // 入页/切换参数双阶段加载：先毫秒级垫底快照防白屏，若非45秒内最新实盘扫描则立即自动后台拉新
      if (!hasVisibleItems) setLoading(true);
      setError('');
      let paintedSnapshot = hasVisibleItems;
      let alreadyFresh = false;

      try {
        const snapRes = await fetchIgnitionPool({
          includeCyb,
          lookbackDays,
          sectorDdMin,
          stockDdMin,
          customMappings,
          refresh: false,
          fastSnapshot: true,
          timeoutMs: 6500,
        });
        if (seq !== reqSeqRef.current) return;
        if (snapRes && snapRes.ok && !snapRes.emptySnapshot) {
          setData(snapRes);
          setLoading(false);
          paintedSnapshot = true;
          const ageSec = getScanAgeSeconds(snapRes.scannedAt);
          alreadyFresh = !snapRes.isSnapshot && !snapRes.needsLiveRefresh && ageSec <= FRESH_SCAN_MAX_AGE_SEC;
        }
      } catch {
        // 快照失败不阻断后续自动实时扫盘
      }

      if (seq !== reqSeqRef.current) return;
      if (alreadyFresh) {
        setLoading(false);
        setSyncingLive(false);
        return;
      }

      setSyncingLive(true);
      try {
        const liveRes = await fetchIgnitionPool({
          includeCyb,
          lookbackDays,
          sectorDdMin,
          stockDdMin,
          customMappings,
          refresh: true,
          timeoutMs: 35000,
        });
        if (seq !== reqSeqRef.current) return;
        if (liveRes && liveRes.ok) {
          setData(liveRes);
          setError('');
        } else if (!paintedSnapshot) {
          throw new Error(liveRes?.detail || '起爆挖掘扫盘返回异常');
        }
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        if (!paintedSnapshot) {
          setError(err?.message || '扫描请求失败，请确认后端 18765 已启动');
        }
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
          setSyncingLive(false);
        }
      }
    },
    [includeCyb, lookbackDays, sectorDdMin, stockDdMin, customMappings]
  );

  useEffect(() => {
    loadScan(false);
  }, [loadScan]);

  // 切回浏览器标签页或盘中交易时段定时自动刷新最新起爆盘口（正在手动扫盘/重置时跳过防抢占）
  useEffect(() => {
    const maybeAutoRefresh = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (syncingLiveRef.current) return;
      const ageSec = getScanAgeSeconds(dataRef.current?.scannedAt);
      if (ageSec > FRESH_SCAN_MAX_AGE_SEC) {
        loadScan(true, { silent: true });
      }
    };
    const onVisChange = () => {
      if (document.visibilityState === 'visible') {
        maybeAutoRefresh();
      }
    };
    document.addEventListener('visibilitychange', onVisChange);
    const timer = setInterval(() => {
      if (isAShareLiveWatchNow()) {
        maybeAutoRefresh();
      }
    }, 90000);
    return () => {
      document.removeEventListener('visibilitychange', onVisChange);
      clearInterval(timer);
    };
  }, [loadScan]);

  const breakoutData = data?.breakout || {};
  const dipData = data?.dipLeaders || {};
  const trackingPoolData = data?.trackingPool || {};
  const breakoutItems = useMemo(() => breakoutData.items || [], [breakoutData]);
  const retiredBreakoutItems = useMemo(() => breakoutData.retiredItems || [], [breakoutData]);
  const sessionBaseline = breakoutData.stats?.sessionBaseline || null;
  const dipItems = useMemo(() => dipData.items || [], [dipData]);
  const trackingItems = useMemo(() => trackingPoolData.items || [], [trackingPoolData]);
  const trackingSummary = useMemo(() => trackingPoolData.summary || {}, [trackingPoolData]);
  const usRadar = useMemo(() => dipData.usRadar || [], [dipData]);
  const deepBoards = useMemo(() => dipData.deepBoards || [], [dipData]);

  // 合并服务端在轨池与本地缓存跟踪码，保证全页面实时同步
  const trackedCodeSet = useMemo(() => {
    const next = new Set(localTrackedCodes);
    trackingItems.forEach((it) => {
      if (it?.code) next.add(String(it.code).padStart(6, '0'));
    });
    return next;
  }, [localTrackedCodes, trackingItems]);

  const handleRefreshTracking = useCallback(async (silent = false) => {
    try {
      setTrackingRefreshing(true);
      const res = await fetchIgnitionTracking();
      if (res && res.ok) {
        setData((prev) => ({
          ...(prev || {}),
          trackingPool: res,
        }));
        if (!silent) {
          toastOk(`已毫秒刷新 ${res.items?.length || 0} 只在轨标的的现价行情与操盘SOP！`);
        }
      } else if (!silent) {
        throw new Error(res?.detail || '刷新跟踪池行情失败');
      }
    } catch (err) {
      if (!silent) toastErr(err?.message || '获取实时跟踪行情异常');
    } finally {
      setTrackingRefreshing(false);
    }
  }, []);

  const handleTrackAction = useCallback(
    async (action, stock, extra = {}) => {
      if (!stock || !stock.code) return;
      const c6 = String(stock.code).trim().padStart(6, '0');
      setTrackBusyCode(c6);
      try {
        const res = await postIgnitionTrackingAction({
          action,
          code: c6,
          name: stock.name || c6,
          hybk: extra.hybk || stock.hybk || stock.primaryBoardName || '起爆挖掘',
          price: +(extra.price || stock.price || stock.curPrice || stock.refPrice || 0),
          strategy: extra.strategy || 'ignition',
          subType: extra.subType || stock.stage || stock.dipSignal || 'MANUAL_TRACK',
          verdict: extra.verdict || stock.stageLabel || stock.dipLabel || '手动加入在轨跟踪',
        });
        if (res && res.ok) {
          setLocalTrackedCodes((prev) => {
            const next = new Set(prev);
            if (action === 'add') next.add(c6);
            else next.delete(c6);
            return next;
          });
          if (action === 'remove') {
            setData((prev) => {
              if (!prev?.trackingPool?.items) return prev;
              const nextItems = prev.trackingPool.items.filter(
                (it) => String(it.code).padStart(6, '0') !== c6
              );
              return {
                ...prev,
                trackingPool: {
                  ...prev.trackingPool,
                  items: nextItems,
                  summary: {
                    ...(prev.trackingPool.summary || {}),
                    totalCount: nextItems.length,
                  },
                },
              };
            });
          } else {
            handleRefreshTracking(true);
          }
          toastOk(
            action === 'add'
              ? `📌 已将 ${stock.name || c6} 加入在轨跟踪池（实时盯盘SOP生效）`
              : `已将 ${stock.name || c6} 移出在轨跟踪池`
          );
        }
      } catch (err) {
        toastErr(`在轨跟踪操作失败：${err.message}`);
      } finally {
        setTrackBusyCode('');
      }
    },
    [handleRefreshTracking]
  );

  // 原位加入自选池（不强制跳走，方便在长表格里连续挑选多只股票）
  const handleAddInPlace = useCallback(
    (code, meta) => {
      if (!onAddStock) return;
      onAddStock(code, meta, { jumpToTrade: false });
    },
    [onAddStock]
  );

  const matchesBreakoutKw = useCallback(
    (item) => {
      if (!searchKw.trim()) return true;
      const q = searchKw.trim().toLowerCase();
      return (
        String(item.code || '').includes(q) ||
        String(item.name || '').toLowerCase().includes(q) ||
        String(item.hybk || '').toLowerCase().includes(q) ||
        String(item.mainThemeName || '').toLowerCase().includes(q)
      );
    },
    [searchKw]
  );

  const isViewingRetiredTab = stageFilter === 'EXTENDED' || stageFilter === 'INVALIDATED';

  const filteredBreakout = useMemo(() => {
    if (isViewingRetiredTab) {
      return retiredBreakoutItems.filter(
        (item) => item.sessionStatus === stageFilter && matchesBreakoutKw(item)
      );
    }
    return breakoutItems.filter((item) => {
      if (stageFilter === 'ACTIVE_IGNITING') {
        if (item.sessionStatus !== 'ACTIVE_IGNITING') return false;
      } else if (stageFilter === 'DRAGON_4P') {
        if ((item.dragonStars || 0) < 4.0) return false;
      } else if (stageFilter === 'MAIN_THEME') {
        if (!item.isMainTheme) return false;
      } else if (stageFilter === 'RESILIENT') {
        if (!item.isResilient) return false;
      } else if (stageFilter === 'ROTATION_STRICT') {
        if (!item.rotationStrictQualified) return false;
      } else if (stageFilter === 'RIGHT_CONFIRMED') {
        if (!item.rightSideConfirm) return false;
      } else if (stageFilter !== 'all' && item.stage !== stageFilter) {
        return false;
      }
      return matchesBreakoutKw(item);
    });
  }, [breakoutItems, retiredBreakoutItems, isViewingRetiredTab, stageFilter, matchesBreakoutKw]);

  const filteredRetiredSummary = useMemo(
    () => retiredBreakoutItems.filter((item) => matchesBreakoutKw(item)),
    [retiredBreakoutItems, matchesBreakoutKw]
  );

  const filteredDip = useMemo(() => {
    return dipItems.filter((item) => {
      if (hideKnife && item.dipSignal === 'FALLING_KNIFE') return false;
      if (dipSignalFilter !== 'all' && item.dipSignal !== dipSignalFilter) return false;
      if (selectedBoard !== 'all') {
        const hit =
          (item.matchedBoards || []).some((b) => b.bkName === selectedBoard) ||
          item.primaryBoardName === selectedBoard;
        if (!hit) return false;
      }
      if (searchKw.trim()) {
        const q = searchKw.trim().toLowerCase();
        return (
          String(item.code || '').includes(q) ||
          String(item.name || '').toLowerCase().includes(q) ||
          String(item.primaryBoardName || '').toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [dipItems, hideKnife, dipSignalFilter, selectedBoard, searchKw]);

  const filteredTracking = useMemo(() => {
    return trackingItems.filter((item) => {
      if (
        trackFilter === 'IGNITED' &&
        item.trackStage !== 'IGNITED' &&
        item.trackStage !== 'TARGET_REACHED'
      ) {
        return false;
      }
      if (trackFilter === 'WAITING' && item.trackStage !== 'WAITING') return false;
      if (trackFilter === 'STOPPED' && item.trackStage !== 'STOPPED') return false;
      if (searchKw.trim()) {
        const q = searchKw.trim().toLowerCase();
        return (
          String(item.code || '').includes(q) ||
          String(item.name || '').toLowerCase().includes(q) ||
          String(item.hybk || '').toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [trackingItems, trackFilter, searchKw]);

  const handleCopySOP = (item) => {
    const sop = item.sop || {};
    const text = [
      `🎯【${item.name} (${item.code}) 专属操盘 SOP 指南】`,
      `入选时点：${item.signalDate} ｜ 当时形态：${item.verdict || item.subType}`,
      `入选基准价：¥${f2(item.refPrice)} ｜ 当前现价：¥${f2(item.curPrice)} (${fmtSignedPct(item.dayChg)})`,
      `累计收益率：${fmtSignedPct(item.gainPct)} ｜ 当前状态：${item.stageDesc}`,
      `───────────────────────────────`,
      `🛡️ 建议防守止损位：¥${f2(sop.defensePrice)} (-4.5%)`,
      `🏹 第一倒T目标位：¥${f2(sop.targetT1)} (+5.0%)`,
      `🏁 主升推进目标位：¥${f2(sop.targetT2)} (+10.0%)`,
      `⏱️ 预估观察周期：${sop.maxDays || 5} 个交易日`,
      `💡 实战操盘对策：${sop.advice || '分时缩量回踩分时均价线低吸做T，放量冲高分批倒T兑现'}`,
    ].join('\n');
    copyPlain(text, `✓ 已复制 ${item.name} 的操盘SOP方案`);
  };

  const diagQueryRef = useRef(diagQuery);
  diagQueryRef.current = diagQuery;
  const lastConsumedInitCodeRef = useRef('');

  const handleRunDiag = useCallback(
    async (customQ = null) => {
      const target = String(customQ !== null && customQ !== undefined ? customQ : diagQueryRef.current).trim();
      if (!target) {
        toastErr('请输入要体检的股票代码或名称（如 000417 或 合百集团）');
        return;
      }
      if (customQ) {
        setDiagQuery(customQ);
      }
      try {
        setDiagLoading(true);
        setDiagError('');
        const res = await fetchIgnitionDiagnose(target);
        if (res && res.ok) {
          setDiagResult(res);
          toastOk(`已完成 ${res.name} (${res.code}) 的横盘起爆成色体检！`);
        } else {
          throw new Error(res?.detail || '未查询到匹配的股票');
        }
      } catch (err) {
        setDiagError(err?.message || '起爆体检请求失败');
        toastErr(err?.message || '诊断失败');
      } finally {
        setDiagLoading(false);
      }
    },
    []
  );

  // 跨板块联动：仅当 initialCode 实际变化时消费一次，彻底消除输入检索框被旧 initialCode 锁死覆盖的死循环
  useEffect(() => {
    const c = String(initialCode || '').trim();
    if (c && c !== lastConsumedInitCodeRef.current) {
      lastConsumedInitCodeRef.current = c;
      setSubTab('breakout');
      handleRunDiag(c);
    }
  }, [initialCode, handleRunDiag]);

  const handleCopyDiagReport = useCallback((result) => {
    if (!result) return;
    const lines = [
      `🎯【${result.name} (${result.code}) 横盘起爆六维全息体检报告】`,
      `当前状态：${result.stageLabel} ｜ 综合评分：${result.ignitionScore} 分`,
      `最新现价：¥${f2(result.price)} (${fmtSignedPct(result.dayChg)}) ｜ 换手率：${result.turnover}%`,
      `──────────────────────────────────────────────`,
      `一、六维形态逐项核对：`,
      ...(result.checklist || []).map(
        (it) =>
          `  · [${it.passed === true ? '已达标' : it.passed === 'warn' ? '留　意' : '未达标'}] ${it.title}：${it.badge} (${it.val}) → ${it.detail}`
      ),
      `──────────────────────────────────────────────`,
      `二、专属操盘 SOP 预案：`,
      `  · 买入参考价：¥${f2(result.sop?.refPrice)}`,
      `  · 建议防守线：¥${f2(result.sop?.defensePrice)} (-4.5%或底座支撑)`,
      `  · 第一倒T位：¥${f2(result.sop?.targetT1)} (+5.0%)`,
      `  · 主升目标位：¥${f2(result.sop?.targetT2)} (+10.0%)`,
      `  · 观察周期：${result.sop?.maxDays || 5} 个交易日`,
      `  · 操盘指引：${result.sop?.advice || '分时回踩均价线做T低吸，冲高分批减半倒T'}`,
    ];
    copyPlain(lines.join('\n'), `✓ 已复制 ${result.name} 的起爆体检报告`);
  }, []);

  const handleAddCustomMapping = () => {
    const syms = draftUsSym
      .split(/[\s,，;]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const kws = draftKeywords
      .split(/[\s,，;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!syms.length || !kws.length) {
      toastErr('请填写至少一个美股代码（如 NVDA）与 A股板块关键词（如 CPO）');
      return;
    }
    const nextItem = {
      themeId: `custom_${Date.now()}`,
      themeName: draftTheme.trim() || `${syms[0]}↔${kws[0]}`,
      usSymbols: syms.map((s) => ({ symbol: s, label: s })),
      boardKeywords: kws,
    };
    const nextList = [...customMappings, nextItem];
    setCustomMappings(nextList);
    try {
      localStorage.setItem(CUSTOM_US_KEY, JSON.stringify(nextList));
    } catch {}
    setDraftTheme('');
    setDraftUsSym('');
    setDraftKeywords('');
    toastOk(`已添加外盘映射：${nextItem.themeName}，正在重扫…`);
  };

  const handleRemoveCustomMapping = (themeId) => {
    const nextList = customMappings.filter((x) => x.themeId !== themeId);
    setCustomMappings(nextList);
    try {
      localStorage.setItem(CUSTOM_US_KEY, JSON.stringify(nextList));
    } catch {}
  };

  const handleCopyBrief = () => {
    if (!data) return;
    const bTop = breakoutItems.slice(0, 8);
    const dTop = dipItems.filter((x) => x.dipSignal !== 'FALLING_KNIFE').slice(0, 8);
    const lines = [
      `🚀【智策战情室 · 起爆挖掘双池简报】${data.date} (扫盘于 ${data.scannedAt})`,
      `一、横盘试盘起爆（月放量+周向上+日缩量，共 ${breakoutItems.length} 只 / 震仓 ${breakoutData.stats?.counts?.shakeoutReady || 0}）：`,
      ...bTop.map(
        (x) =>
          `  · ${x.name}(${x.code}) ${x.stageLabel} | 现价¥${f2(x.price)}(${fmtSignedPct(x.chg)}) | ${x.ztDate}板后${x.daysSinceZt}天 | 月量${x.monthVolRatio}x · 日缩至${x.volShrinkPct}% · ${x.ignitionScore}分`
      ),
      '',
      `二、深跌龙头抗跌抄底（板块回撤≥${sectorDdMin}% & 个股≥${stockDdMin}%，共 ${dipItems.length} 只 / 抗跌 ${dipData.stats?.counts?.antiDrop || 0}）：`,
      ...dTop.map(
        (x) =>
          `  · ${x.name}(${x.code}) ${x.dipLabel} | ${x.primaryBoardName}(回撤${x.worstBoardDd}%) · 股回撤${x.stockDrawdownPct}% | 量枯${x.volExhaustPct}% · ${x.dipScore}分`
      ),
    ];
    copyPlain(lines.join('\n'), '✓ 已复制起爆与抄底双池复盘简报');
  };

  const bCounts = breakoutData.stats?.counts || {};
  const bRegime = breakoutData.stats?.marketRegime || null;
  const dCounts = dipData.stats?.counts || {};

  return (
    <div className="ignition-page-wrap">
      {/* 顶部终端标题条 */}
      <header className="ign-hero">
        <div className="ign-hero-main">
          <div className="ign-hero-head">
            <h1 className="ign-hero-title">起爆点挖掘</h1>
            <span className="ign-meta-chip is-info">
              交易日 {data?.date || '—'} · {data?.isSnapshot ? '快照现价已刷 · ' : ''}扫盘 {data?.scannedAt || '同步中'}
              {data?.elapsedMs ? ` (${(data.elapsedMs / 1000).toFixed(1)}s)` : ''}
            </span>
            {data?.evaluationCoverage && (
              <span
                className={`ign-meta-chip ${
                  data.evaluationCoverage.verdict === 'complete'
                    ? 'is-safe'
                    : data.evaluationCoverage.verdict === 'partial'
                      ? 'is-warn'
                      : 'is-risk'
                }`}
                title={`${data.evaluationCoverage.summaryText}${data?.dataProvenance?.notes ? ` ｜ ${data.dataProvenance.notes}` : ''}`}
              >
                {data.evaluationCoverage.verdict === 'complete'
                  ? `覆盖 ${data.evaluationCoverage.evaluated}/${data.evaluationCoverage.universe_size}`
                  : data.evaluationCoverage.summaryText}
              </span>
            )}
            {data?.breakout?.stats?.marketRegime?.oneilRegime?.summary && (
              <span
                className="ign-meta-chip"
                title={data.breakout.stats.marketRegime.oneilRegime.note || ''}
              >
                {data.breakout.stats.marketRegime.oneilRegime.summary}
              </span>
            )}
            {syncingLive && (
              <span className="ign-meta-chip is-warn">正在同步最新盘口…</span>
            )}
          </div>
          <div className="ign-hero-sub">
            多周期试盘潜伏（月放量 + 周向上 + 日缩量 + 震仓收回）· 深跌龙头抗跌拐点 · 盘中基准池锁定与原位自选跟踪
          </div>
        </div>

        <div className="ign-hero-actions">
          <button
            type="button"
            className="ign-btn"
            onClick={handleCopyBrief}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
              <path d="M10.5 5.5V3.8A1.3 1.3 0 0 0 9.2 2.5H3.8A1.3 1.3 0 0 0 2.5 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h1.7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            <span>复制简报</span>
          </button>
          <button
            type="button"
            className="ign-btn is-primary"
            disabled={loading || syncingLive}
            onClick={() => loadScan(true)}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.68M13.5 2.5v3.6H9.9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>{loading || syncingLive ? '实时扫盘同步中…' : '立即实时扫盘'}</span>
          </button>
        </div>
      </header>

      {error && (
        <div
          role="alert"
          style={{
            padding: '10px 14px',
            marginBottom: '10px',
            background: 'var(--risk-bg)',
            border: '1px solid var(--risk-b)',
            borderRadius: 'var(--radius-inner, 6px)',
            color: 'var(--risk-d)',
            fontSize: '12.5px',
          }}
        >
          <b>扫盘失败：</b>
          {error}
        </div>
      )}

      {/* 方向切换主卡 + 搜索栏 */}
      <div className="ignition-subtab-bar">
        <div className="ignition-subtabs" role="tablist" aria-label="起爆挖掘策略方向">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'breakout'}
            className={`ign-subtab-btn ${subTab === 'breakout' ? 'is-active' : ''}`}
            onClick={() => setSubTab('breakout')}
          >
            <span>方向一 · 横盘试盘起爆</span>
            <span className="ign-subtab-count">{breakoutItems.length}</span>
            {bCounts.shakeoutReady > 0 && (
              <span
                className="ign-subtab-pill"
                style={{ background: 'var(--up-bg)', color: 'var(--up-d)' }}
              >
                震仓 {bCounts.shakeoutReady}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'dip'}
            className={`ign-subtab-btn ${subTab === 'dip' ? 'is-active' : ''}`}
            onClick={() => setSubTab('dip')}
          >
            <span>方向二 · 深跌龙头抄底</span>
            <span className="ign-subtab-count">{dipItems.length}</span>
            {dCounts.antiDrop > 0 && (
              <span
                className="ign-subtab-pill"
                style={{ background: 'var(--safe-bg)', color: 'var(--safe-d)' }}
              >
                抗跌 {dCounts.antiDrop}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'tracking'}
            className={`ign-subtab-btn ${subTab === 'tracking' ? 'is-active' : ''}`}
            onClick={() => setSubTab('tracking')}
          >
            <span>在轨跟踪池</span>
            <span className="ign-subtab-count">{trackedCodeSet.size || trackingItems.length}</span>
            {trackingSummary.ignitedCount > 0 && (
              <span
                className="ign-subtab-pill"
                style={{ background: 'var(--safe-bg)', color: 'var(--safe-d)' }}
              >
                起爆 {trackingSummary.ignitedCount}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'meme'}
            className={`ign-subtab-btn ${subTab === 'meme' ? 'is-active' : ''}`}
            onClick={() => setSubTab('meme')}
          >
            <span>方向三 · 玄学模因与字辈共振</span>
          </button>
        </div>

        {subTab !== 'meme' && (
          <input
            type="search"
            className="ignition-search-input"
            aria-label="按股票代码、名称或板块筛选"
            placeholder="搜代码 / 名称 / 板块…"
            value={searchKw}
            onChange={(e) => setSearchKw(e.target.value)}
          />
        )}
      </div>

      {/* ========================= 方向一：横盘试盘起爆 ========================= */}
      {subTab === 'breakout' && (
        <div>
          {/* 紧致单行六维起爆体检条（有结果时再展开全息体检卡） */}
          <div className="ign-diag-strip">
            <div className="ign-diag-bar">
              <div className="ign-diag-form">
                <span className="ign-diag-label">
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <circle cx="7.2" cy="7.2" r="4.7" stroke="currentColor" strokeWidth="1.5" />
                    <path d="M10.8 10.8 14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                  </svg>
                  <span>单股六维体检</span>
                </span>
                <input
                  type="text"
                  className="ignition-diag-input"
                  aria-label="输入任意股票代码或名称进行六维起爆体检"
                  placeholder="输入代码 / 名称（如 000417 / 合百集团）"
                  value={diagQuery}
                  onChange={(e) => setDiagQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleRunDiag();
                  }}
                />
                <button
                  type="button"
                  className="ign-btn is-primary is-compact"
                  onClick={() => handleRunDiag()}
                  disabled={diagLoading}
                >
                  {diagLoading ? '深度体检中…' : '起爆体检'}
                </button>
                {diagResult && (
                  <button
                    type="button"
                    className="ign-btn is-compact"
                    onClick={() => setDiagResult(null)}
                  >
                    收起报告
                  </button>
                )}
              </div>

              <div className="ignition-preset-strip">
                <span style={{ fontSize: '11.5px', color: 'var(--sub)', flexShrink: 0 }}>快检:</span>
                {[
                  ...pool.slice(0, 3).map((s) => ({ q: s.code, label: s.name })),
                  { q: '000417', label: '合百集团' },
                  { q: '002187', label: '广百股份' },
                  { q: '600000', label: '浦发银行' },
                ]
                  .filter((v, i, a) => a.findIndex((t) => t.q === v.q) === i)
                  .slice(0, 5)
                  .map((item) => (
                    <button
                      key={item.q}
                      type="button"
                      className="ign-preset-chip"
                      onClick={() => handleRunDiag(item.q)}
                    >
                      {item.label}
                    </button>
                  ))}
              </div>
            </div>

            {diagError && (
              <div style={{ marginTop: '6px', fontSize: '12px', color: 'var(--risk-d)' }}>
                体检异常：{diagError}
              </div>
            )}

            {/* 诊断结果全息卡 */}
            {diagResult && (
              <div
                style={{
                  marginTop: '10px',
                  background: 'var(--card)',
                  border: '1px solid var(--line2)',
                  borderRadius: 'var(--radius-card, 10px)',
                  padding: '14px 16px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: '12px',
                    paddingBottom: '10px',
                    borderBottom: '1px solid var(--line)',
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '17px', fontWeight: 800, color: 'var(--text)' }}>
                        {diagResult.name}
                      </span>
                      <span style={{ fontFamily: 'var(--font-mono)', fontSize: '13px', color: 'var(--sub)', fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                        {diagResult.code}
                      </span>
                      <span
                        className="ign-badge-primary"
                        style={{
                          background: diagResult.badgeBg,
                          color: diagResult.badgeColor,
                          border: `1px solid ${diagResult.badgeBorder}`,
                        }}
                      >
                        {diagResult.stageLabel}
                      </span>
                      {diagResult.dragonStars != null && (
                        <span
                          className={`ign-badge-factor ${diagResult.dragonStars >= 4.0 ? 'is-strong' : ''}`}
                          title={(diagResult.dragonDims || []).map((d) => `${d.label}:${d.star}★ (${d.desc})`).join(' ｜ ')}
                        >
                          {diagResult.dragonLabel || `${diagResult.dragonStars}★`} ({diagResult.dragonStars}★)
                        </span>
                      )}
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '10px',
                        flexWrap: 'wrap',
                        marginTop: '6px',
                        fontSize: '12px',
                        fontFamily: 'var(--font-mono)',
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      <span>
                        现价 <b style={{ fontSize: '14.5px' }}>¥{f2(diagResult.price)}</b>
                      </span>
                      <span style={{ color: chgColor(diagResult.dayChg), fontWeight: 700 }}>
                        {fmtSignedPct(diagResult.dayChg)}
                      </span>
                      <span style={{ color: 'var(--sub)' }}>换手 {diagResult.turnover}%</span>
                      <span style={{ color: 'var(--sub)' }}>成交 {diagResult.amountYi}亿</span>
                      <span style={{ color: 'var(--sub)' }}>市值 {diagResult.mcapYi}亿</span>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
                    <div style={{ textAlign: 'right' }}>
                      <div style={{ fontSize: '11px', color: 'var(--sub)' }}>起爆综合评分</div>
                      <div
                        style={{
                          fontSize: '24px',
                          fontWeight: 800,
                          fontFamily: 'var(--font-mono)',
                          fontVariantNumeric: 'tabular-nums',
                          color:
                            diagResult.ignitionScore >= 75
                              ? 'var(--up)'
                              : diagResult.ignitionScore >= 60
                              ? 'var(--warn-d)'
                              : 'var(--sub)',
                        }}
                      >
                        {diagResult.ignitionScore}{' '}
                        <span style={{ fontSize: '12px', fontWeight: 500 }}>分</span>
                      </div>
                    </div>

                    <BoardStockActions
                      stock={diagResult}
                      inPoolCodes={inPoolCodes}
                      herdCodeSet={trackedCodeSet}
                      herdBusyCode={trackBusyCode}
                      onHerdAction={(act, st) =>
                        handleTrackAction(act, st, {
                          strategy: 'ignition',
                          subType: diagResult.stage,
                          verdict: diagResult.stageLabel,
                          price: diagResult.price,
                        })
                      }
                      onJumpHerd={() => setSubTab('tracking')}
                      onAddSingle={() =>
                        handleAddInPlace(diagResult.code, {
                          strategyTag: '起爆',
                          strategy: 'ignition',
                          signalDate:
                            diagResult.date ||
                            data?.date ||
                            new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10),
                          isMainTheme: Boolean(diagResult.isMainTheme),
                          mainThemeName: diagResult.mainThemeName || '',
                          rs5d: diagResult.rs5d,
                          ignitionScore: diagResult.ignitionScore,
                          stage: diagResult.stage,
                          isIntradayIgniting: Boolean(diagResult.isIntradayIgniting),
                          rotationStrictQualified: diagResult.rotationStrictQualified,
                          rotationGateTag: diagResult.rotationGateTag,
                          rotationGateReason: diagResult.rotationGateReason,
                          refPrice: diagResult.price,
                          stopPrice: diagResult.sop?.defensePrice,
                          targetPrice: diagResult.sop?.targetT1,
                          targetPrice2: diagResult.sop?.targetT2,
                          stageLabel: diagResult.stageLabel,
                          advice: diagResult.sop?.advice,
                        })
                      }
                      onSelectStock={onSelectStock}
                      allowAllBoardsTrack
                      trackTitle="加入在轨跟踪池"
                      trackedTitle="已在在轨跟踪池，点击查看SOP详情"
                      extraActions={
                        <>
                          {onJumpDiagnosis && (
                            <button
                              type="button"
                              className="board-act-btn diag"
                              onClick={() => onJumpDiagnosis(diagResult.code)}
                              title="跳转到全景诊股查看210日筹码峰并划定硬止损入池"
                            >
                              全景终审
                            </button>
                          )}
                          <button
                            type="button"
                            className="board-act-btn score"
                            onClick={() => handleCopyDiagReport(diagResult)}
                            title="复制六维体检报告"
                          >
                            复制报告
                          </button>
                        </>
                      }
                    />
                  </div>
                </div>

                {diagResult.klinePatterns && (
                  <div style={{ marginTop: '10px' }}>
                    <KlinePatternBadges klinePatterns={diagResult.klinePatterns} variant="full" />
                  </div>
                )}

                <div
                  style={{
                    marginTop: '10px',
                    padding: '8px 12px',
                    background: 'var(--surface)',
                    border: '1px solid var(--line)',
                    borderRadius: 'var(--radius-inner, 6px)',
                    fontSize: '12px',
                    lineHeight: 1.5,
                    color: 'var(--sub)',
                  }}
                >
                  <b style={{ color: 'var(--text)' }}>诊断总评：</b>
                  {diagResult.stageTip}
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(235px, 1fr))',
                    gap: '10px',
                    marginTop: '10px',
                  }}
                >
                  {(diagResult.checklist || []).map((item) => {
                    const isPass = item.passed === true;
                    const isWarn = item.passed === 'warn';
                    const icon = isPass ? '✓' : isWarn ? '!' : '×';
                    const cardBorder = isPass ? 'var(--safe-b)' : isWarn ? 'var(--warn-b)' : 'var(--risk-b)';
                    const cardBg = isPass ? 'var(--safe-bg)' : isWarn ? 'var(--warn-bg)' : 'var(--risk-bg)';
                    const badgeCls = isPass ? 'var(--safe-d)' : isWarn ? 'var(--warn-d)' : 'var(--risk-d)';
                    return (
                      <div
                        key={item.id}
                        style={{
                          padding: '10px 12px',
                          borderRadius: 'var(--radius-inner, 6px)',
                          background: cardBg,
                          border: `1px solid ${cardBorder}`,
                          fontSize: '11.5px',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            marginBottom: '4px',
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                            <span style={{ fontWeight: 800, color: badgeCls }}>{icon}</span>
                            <b style={{ color: 'var(--text)', fontSize: '12px' }}>{item.title}</b>
                          </div>
                          <span style={{ fontWeight: 700, fontSize: '11px', color: badgeCls }}>
                            {item.badge}
                          </span>
                        </div>
                        <div
                          style={{
                            fontFamily: 'var(--font-mono)',
                            fontWeight: 700,
                            fontSize: '12px',
                            color: 'var(--text)',
                            marginBottom: '3px',
                            fontVariantNumeric: 'tabular-nums',
                          }}
                        >
                          {item.val}
                        </div>
                        <div style={{ fontSize: '11.5px', color: 'var(--sub)', lineHeight: 1.45 }}>
                          {item.detail}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div
                  style={{
                    marginTop: '10px',
                    padding: '10px 14px',
                    borderRadius: 'var(--radius-inner, 6px)',
                    background: 'var(--surface)',
                    border: '1px solid var(--warn-b)',
                    fontSize: '11.5px',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: '8px',
                      marginBottom: '5px',
                    }}
                  >
                    <span style={{ fontWeight: 700, color: 'var(--warn-d)', fontSize: '12px' }}>
                      操盘 SOP 预案
                    </span>
                    <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', fontSize: '11.5px', fontVariantNumeric: 'tabular-nums' }}>
                      <span>
                        参考 <b style={{ fontFamily: 'var(--font-mono)' }}>¥{f2(diagResult.sop?.refPrice)}</b>
                      </span>
                      <span style={{ color: 'var(--risk-d)' }}>
                        止损 <b style={{ fontFamily: 'var(--font-mono)' }}>¥{f2(diagResult.sop?.defensePrice)}</b> (-4.5%)
                      </span>
                      <span style={{ color: 'var(--safe-d)' }}>
                        倒T1 <b style={{ fontFamily: 'var(--font-mono)' }}>¥{f2(diagResult.sop?.targetT1)}</b> (+5%)
                      </span>
                      <span style={{ color: 'var(--warn-d)' }}>
                        目标2 <b style={{ fontFamily: 'var(--font-mono)' }}>¥{f2(diagResult.sop?.targetT2)}</b> (+10%)
                      </span>
                    </div>
                  </div>
                  <div style={{ color: 'var(--text)', lineHeight: 1.45 }}>{diagResult.sop?.advice}</div>
                </div>
              </div>
            )}
          </div>

          {/* 合并天时模式 + 漏斗摘要 + 板块/窗口控制条 */}
          <div
            className={`ign-cmd-bar ${
              bRegime?.mode === 'BEAR_STRICT'
                ? 'is-bear'
                : bRegime?.mode === 'BULL_NORMAL'
                  ? 'is-bull'
                  : ''
            }`}
          >
            <div className="ign-cmd-left">
              <div className="ign-cmd-row">
                {bRegime && (
                  <>
                    <span
                      className={`ign-cmd-regime ${
                        bRegime.mode === 'BEAR_STRICT'
                          ? 'is-bear'
                          : bRegime.mode === 'RANGE_SELECTIVE'
                            ? 'is-range'
                            : 'is-bull'
                      }`}
                    >
                      {bRegime.label}
                    </span>
                    <span className="ign-meta-chip">
                      上证 {bRegime.indexStructureLabel || '—'} · 今日 {fmtSignedPct(bRegime.shChg1d)} · 5日 {fmtSignedPct(bRegime.shChg5d)}
                    </span>
                  </>
                )}
                <span className="ign-cmd-funnel">
                  漏斗: 近{lookbackDays}日种子 <b>{breakoutData.stats?.seedCount ?? '—'}</b> → 日缩{' '}
                  <b>{breakoutData.stats?.dailyPassedCount ?? '—'}</b> → 月放周升{' '}
                  <b>{breakoutData.stats?.rawQualifiedCount ?? breakoutItems.length}</b> → 活跃{' '}
                  <b>{breakoutItems.length}</b>
                  {((breakoutData.stats?.filteredOutCount || 0) > 0 || (breakoutData.stats?.extendedDivertedCount || 0) > 0) && (
                    <>
                      {' '}（
                      {(breakoutData.stats?.filteredOutCount || 0) > 0 && `剔弱 ${breakoutData.stats.filteredOutCount}`}
                      {(breakoutData.stats?.filteredOutCount || 0) > 0 && (breakoutData.stats?.extendedDivertedCount || 0) > 0 && ' · '}
                      {(breakoutData.stats?.extendedDivertedCount || 0) > 0 && `分流 ${breakoutData.stats.extendedDivertedCount}`}
                      ）
                    </>
                  )}
                </span>
              </div>
              {bRegime?.advice && (
                <div className="ign-cmd-advice">{bRegime.advice}</div>
              )}
              {(bRegime?.rotationRuleHint || breakoutItems.length > 0) && (
                <div
                  className="ign-cmd-advice"
                  style={{
                    marginTop: '3px',
                    fontSize: '11.5px',
                    color: bRegime?.mode === 'BULL_NORMAL' ? 'var(--sub)' : 'var(--warn-d)',
                  }}
                >
                  <b>🎯 分化严选核验（达标 {breakoutItems.filter((x) => x.rotationStrictQualified).length}/{breakoutItems.length} 只）：</b>
                  <span>
                    {bRegime?.rotationRuleHint ||
                      '聚焦热点主线或 RS5d≥+1.5%、起爆分≥80 且处于震仓点火或 RS5d≥+0.8% 的抗跌前排，规避5日时间止损磨损'}
                  </span>
                </div>
              )}
            </div>

            <div className="ign-cmd-controls">
              {bRegime?.mode === 'BEAR_STRICT' && (
                <button
                  type="button"
                  className="ign-btn is-compact"
                  onClick={() => setSubTab('dip')}
                >
                  切看方向二：深跌龙头 →
                </button>
              )}

              <label className="ign-check-label">
                <input
                  type="checkbox"
                  checked={includeCyb}
                  onChange={(e) => {
                    setIncludeCyb(e.target.checked);
                    if (stageFilter === 'EXTENDED' || stageFilter === 'INVALIDATED') setStageFilter('all');
                  }}
                />
                <span>含双创 (300/688)</span>
              </label>

              <select
                className="ign-select"
                aria-label="涨停回看天数范围"
                value={lookbackDays}
                onChange={(e) => {
                  setLookbackDays(Number(e.target.value));
                  if (stageFilter === 'EXTENDED' || stageFilter === 'INVALIDATED') setStageFilter('all');
                }}
              >
                <option value={10}>近10日涨停</option>
                <option value={20}>近20日涨停(默认)</option>
                <option value={30}>近30日涨停</option>
              </select>
            </div>
          </div>

          <IgnitionSessionBanner
            sessionBaseline={sessionBaseline}
            dataDate={data?.date}
            isSnapshot={data?.isSnapshot}
            activeFallbackCount={breakoutItems.length}
            activeFilter={stageFilter}
            onSelectFilter={(nextFilter) => setStageFilter(nextFilter)}
            disabled={loading || syncingLive}
            onResetBaseline={() => loadScan(true, { resetBaseline: true })}
          />

          {/* 特征分档过滤（盘中四态分流已上移至基准池交互条；若无基准池则自动回退展示流转胶囊） */}
          <div className="ignition-filter-pills" role="group" aria-label="按技术形态与强弱特征筛选">
            {[
              { k: 'all', label: `全部活跃 (${breakoutItems.length})` },
              ...(!sessionBaseline
                ? [
                    {
                      k: 'ACTIVE_IGNITING',
                      label: `盘中点火 (${bCounts.ignitingCount ?? breakoutItems.filter((x) => x.sessionStatus === 'ACTIVE_IGNITING').length})`,
                    },
                  ]
                : []),
              {
                k: 'ROTATION_STRICT',
                label: `🎯 分化严选 (${breakoutItems.filter((x) => x.rotationStrictQualified).length})`,
              },
              {
                k: 'RESILIENT',
                label: `逆势抗跌 (${bCounts.resilientCount ?? breakoutItems.filter((x) => x.isResilient).length})`,
              },
              {
                k: 'RIGHT_CONFIRMED',
                label: `右侧确认 (${bCounts.rightConfirmedCount ?? breakoutItems.filter((x) => x.rightSideConfirm).length})`,
              },
              {
                k: 'DRAGON_4P',
                label: `游龙 ≥4★ (${bCounts.fourPlusDragon || breakoutItems.filter((x) => (x.dragonStars || 0) >= 4).length})`,
              },
              {
                k: 'MAIN_THEME',
                label: `主线共振 (${bCounts.mainThemeResonance || breakoutItems.filter((x) => x.isMainTheme).length})`,
              },
              { k: 'SHAKEOUT_READY', label: `震仓待爆 (${bCounts.shakeoutReady || 0})` },
              { k: 'CONVERGED_WAIT', label: `均线粘合 (${bCounts.convergedWait || 0})` },
              { k: 'DIGESTING', label: `试盘消化 (${bCounts.digesting || 0})` },
              ...(!sessionBaseline && retiredBreakoutItems.length > 0
                ? [
                    {
                      k: 'EXTENDED',
                      label: `已拉升勿追 (${bCounts.extendedCount ?? retiredBreakoutItems.filter((x) => x.sessionStatus === 'EXTENDED').length})`,
                    },
                    {
                      k: 'INVALIDATED',
                      label: `盘中失效 (${bCounts.invalidatedCount ?? retiredBreakoutItems.filter((x) => x.sessionStatus === 'INVALIDATED').length})`,
                    },
                  ]
                : []),
            ].map((tab) => (
              <button
                key={tab.k}
                type="button"
                className={`ign-pill ${stageFilter === tab.k ? 'is-active' : ''}`}
                aria-pressed={stageFilter === tab.k}
                onClick={() => setStageFilter(tab.k)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="ign-table-scroll" tabIndex={0} role="region" aria-label="横盘试盘起爆标的列表">
            <div className="ign-breakout-inner">
              <div className="ign-breakout-header">
                <div>标的 / 现价 / 排雷</div>
                <div>状态分档与核心因子</div>
                <div>试盘涨停 / 前置横盘</div>
                <div>月线放量 / 周线趋势</div>
                <div>日线缩量 / 均线震仓</div>
                <div style={{ textAlign: 'right' }}>起爆分</div>
                <div style={{ textAlign: 'right' }}>快捷操作</div>
              </div>

              {loading && !data && (
                <div role="status" aria-live="polite">
                  {[0, 1, 2, 3, 4].map((sk) => (
                    <div key={`skel-${sk}`} className="ign-skeleton-row" aria-hidden="true">
                      <div style={{ display: 'grid', gap: '6px' }}>
                        <div className="ign-skel-bar" style={{ width: '78%' }} />
                        <div className="ign-skel-bar" style={{ width: '58%' }} />
                      </div>
                      <div style={{ display: 'grid', gap: '6px' }}>
                        <div className="ign-skel-bar" style={{ width: '88%' }} />
                        <div className="ign-skel-bar" style={{ width: '66%' }} />
                      </div>
                      <div className="ign-skel-bar" style={{ width: '82%' }} />
                      <div className="ign-skel-bar" style={{ width: '74%' }} />
                      <div className="ign-skel-bar" style={{ width: '84%' }} />
                      <div className="ign-skel-bar" style={{ width: '70%', marginLeft: 'auto' }} />
                      <div className="ign-skel-bar" style={{ width: '85%', marginLeft: 'auto' }} />
                    </div>
                  ))}
                  <div style={{ padding: '10px 14px', textAlign: 'center', color: 'var(--sub)', fontSize: '12px' }}>
                    正在扫描近 {lookbackDays} 日涨停池并核验月/周/日三周期共振（约 6~10 秒）…
                  </div>
                </div>
              )}

              {!loading && filteredBreakout.length === 0 && (
                <div style={{ padding: '28px', textAlign: 'center', color: 'var(--sub)', fontSize: '13px', lineHeight: 1.6 }}>
                  {stageFilter === 'EXTENDED' ? (
                    '今日暂无已大幅拉升偏离潜伏买点的流转标的。'
                  ) : stageFilter === 'INVALIDATED' ? (
                    '今日基准池标的均保持在轨，暂无盘中破位或被退潮过滤移出的标的。'
                  ) : stageFilter === 'ACTIVE_IGNITING' ? (
                    '当前活跃基准池中暂无已触发盘中放量点火/右侧确认的标的，可继续观察缩量潜伏标的。'
                  ) : bRegime?.mode === 'BEAR_STRICT' ? (
                    <>
                      当前上证处于下跌结构/退潮期，已开启<b>逆势严选宁缺毋滥过滤</b>
                      {bRegime.filteredOutCount > 0 ? `（已自动剔除 ${bRegime.filteredOutCount} 只跟跌杂毛）` : ''}。
                      当下暂无同时满足「站稳20日线 + 5日显著跑赢大盘 + 极致缩量防守」的活口，建议空仓观望或切换至「方向二：深跌龙头抄底」。
                    </>
                  ) : (
                    '当前筛选条件下暂无符合「近期涨停 + 月放量 + 周向上 + 日缩量」标的，可尝试切换分档或放宽板块范围。'
                  )}
                </div>
              )}

              {filteredBreakout.map((item, idx) => {
                const stStyle = STAGE_STYLE[item.stage] || STAGE_STYLE.DIGESTING;
                const sessStyle = SESSION_STATUS_STYLE[item.sessionStatus] || null;
                const isRetiredRow = item.sessionStatus === 'EXTENDED' || item.sessionStatus === 'INVALIDATED';
                const rowStatusCls =
                  item.sessionStatus === 'ACTIVE_IGNITING'
                    ? 'is-igniting'
                    : item.sessionStatus === 'EXTENDED'
                      ? 'is-extended'
                      : item.sessionStatus === 'INVALIDATED'
                        ? 'is-invalidated'
                        : '';
                const rk = riskBadge(item.riskLevel);
                const bd = boardBadge(item.code);
                const inT = inPoolCodes.has(item.code);
                return (
                  <div
                    key={`${item.sessionStatus || 'act'}-${item.code}`}
                    className={`ign-breakout-row ${idx % 2 === 1 ? 'is-alt' : ''} ${rowStatusCls}`}
                    style={{
                      borderBottom:
                        idx === filteredBreakout.length - 1 ? 'none' : '1px solid var(--line)',
                    }}
                  >
                    <div className="igr-col-ident">
                      <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                        <span
                          className="ign-board-tag"
                          style={{
                            background: bd.bg,
                            color: bd.color,
                            border: `1px solid ${bd.border}`,
                          }}
                        >
                          {bd.text}
                        </span>
                        <b style={{ fontSize: '13.5px', color: 'var(--text)' }}>{item.name}</b>
                        <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--sub)', fontVariantNumeric: 'tabular-nums' }}>
                          {item.code}
                        </span>
                      </div>
                      <div style={{ fontFamily: 'var(--font-mono)', fontSize: '12.5px', marginTop: '3px', fontVariantNumeric: 'tabular-nums' }}>
                        <b style={{ color: 'var(--text)' }}>¥{f2(item.price)}</b>{' '}
                        <span style={{ color: chgColor(item.chg), fontWeight: 700 }}>
                          {fmtSignedPct(item.chg)}
                        </span>
                      </div>
                      {item.firstSeenAt ? (
                        <div style={{ fontSize: '11px', color: 'var(--sub)', marginTop: '2px', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums' }}>
                          {item.isNewInSession ? '新入 ' : ''}
                          {item.firstSeenAt} ¥{f2(item.firstSeenPrice)}
                          {item.intradayDeltaPct ? (
                            <span style={{ color: chgColor(item.intradayDeltaPct), fontWeight: 700, marginLeft: '4px' }}>
                              ({fmtSignedPct(item.intradayDeltaPct, 1)})
                            </span>
                          ) : null}
                        </div>
                      ) : isRetiredRow ? (
                        <div style={{ fontSize: '11px', color: 'var(--sub)', marginTop: '2px' }}>
                          初筛偏离·未入潜伏池
                        </div>
                      ) : null}
                      <div style={{ marginTop: '3px', display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                        <span style={{ color: 'var(--info-d)', fontSize: '11px', fontWeight: 600 }}>
                          {item.hybk}
                        </span>
                        <span
                          className="ign-board-tag"
                          style={{
                            background: rk.bg,
                            color: rk.color,
                            border: `1px solid ${rk.border}`,
                          }}
                        >
                          {rk.text}
                        </span>
                      </div>
                    </div>

                    <div className="igr-col-stage">
                      {/* Tier 1: 主状态胶囊（最多 2 枚） */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                        {sessStyle && item.sessionStatusLabel && (
                          <span
                            className="ign-badge-primary"
                            style={{
                              background: sessStyle.bg,
                              color: sessStyle.color,
                              border: `1px solid ${sessStyle.border}`,
                            }}
                          >
                            {item.sessionStatusLabel}
                          </span>
                        )}
                        <span
                          className="ign-badge-primary"
                          style={{
                            background: stStyle.bg,
                            color: stStyle.color,
                            border: `1px solid ${stStyle.border}`,
                          }}
                        >
                          {item.stageLabel}
                        </span>
                        {item.retainedByHysteresis && !isRetiredRow && (
                          <span
                            className="ign-badge-factor"
                            title="该标的已在今日基准池中，当前处于临界缓冲区内，已自动滞回保留观察"
                          >
                            滞回保留
                          </span>
                        )}
                      </div>

                      {/* Tier 2: 克制因子元数据条 */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap', marginTop: '4px' }}>
                        {item.dragonStars != null && (
                          <span
                            className={`ign-badge-factor ${item.dragonStars >= 4.0 ? 'is-strong' : ''}`}
                            title={(item.dragonDims || []).map((d) => `${d.label}:${d.star}★ (${d.desc})`).join(' ｜ ')}
                          >
                            {item.dragonStars >= 4.5 ? '五星游龙' : item.dragonStars >= 4.0 ? '四星游龙' : '游龙'} {item.dragonStars}★
                          </span>
                        )}
                        {item.isMainTheme && (
                          <span
                            className="ign-badge-factor is-theme"
                            title={`命中热点主线：${item.mainThemeName} (${item.mainThemeStageLabel || ''})`}
                          >
                            主线·{item.mainThemeName}
                          </span>
                        )}
                        {item.rs5d != null && (
                          <span
                            className={`ign-badge-factor ${item.isResilient ? 'is-safe' : ''}`}
                            style={{ fontFamily: 'var(--font-mono)' }}
                            title={`近5日相对上证超额收益 ${fmtSignedPct(item.rs5d, 1)} ｜ 今日超额 ${fmtSignedPct(item.rs1d, 1)}`}
                          >
                            {item.isResilient ? '抗跌RS ' : 'RS '}
                            {fmtSignedPct(item.rs5d, 1)}
                          </span>
                        )}
                        {!isRetiredRow && item.entryModeLabel && (
                          <span className={`ign-badge-factor ${item.rightSideConfirm ? 'is-up' : ''}`}>
                            {item.entryModeLabel}
                          </span>
                        )}
                        {!isRetiredRow && item.rotationGateTag && (
                          <span
                            className={`ign-badge-factor ${item.rotationStrictQualified ? 'is-safe' : ''}`}
                            style={
                              !item.rotationStrictQualified && bRegime?.mode !== 'BULL_NORMAL'
                                ? { background: 'var(--warn-bg)', color: 'var(--warn-d)', borderColor: 'var(--warn-b)' }
                                : undefined
                            }
                            title={item.rotationGateReason || ''}
                          >
                            {item.rotationGateTag}
                          </span>
                        )}
                      </div>

                      <div style={{ fontSize: '11.5px', color: isRetiredRow ? 'var(--text)' : 'var(--sub)', marginTop: '4px', lineHeight: 1.45 }}>
                        {isRetiredRow ? (
                          <>
                            <b>流转原因：</b>
                            {item.sessionStatusReason || item.stageTip}
                          </>
                        ) : (
                          <>
                            {item.stageTip}
                            {item.conc90 ? ` · 90%筹码 ${item.conc90}%` : ''}
                          </>
                        )}
                      </div>
                    </div>

                    <div className="igr-col-zt" style={{ fontFamily: 'var(--font-mono)', fontSize: '11.5px', lineHeight: 1.55, fontVariantNumeric: 'tabular-nums' }}>
                      <div style={{ whiteSpace: 'nowrap' }}>
                        <b style={{ color: 'var(--text)' }}>{item.ztDate || '—'}</b>
                        {item.daysSinceZt != null ? (
                          <span style={{ color: 'var(--sub)' }}> ({item.daysSinceZt}天)</span>
                        ) : null}
                      </div>
                      <div>
                        距起点{' '}
                        <b style={{ color: chgColor(item.distToStartPct) }}>
                          {fmtSignedPct(item.distToStartPct)}
                        </b>
                      </div>
                      <div style={{ color: 'var(--sub)' }}>
                        板前振幅 {item.preBoxAmp != null ? `${item.preBoxAmp}%` : '—'}
                      </div>
                    </div>

                    <div className="igr-col-wm" style={{ fontSize: '11.5px', lineHeight: 1.55, fontVariantNumeric: 'tabular-nums' }}>
                      <div>
                        月放量{' '}
                        <b style={{ fontFamily: 'var(--font-mono)', color: 'var(--warn-d)' }}>
                          {item.monthVolRatio != null ? `${item.monthVolRatio}x` : '—'}
                        </b>
                        {item.monthHighWarn ? (
                          <span style={{ color: 'var(--risk-d)', marginLeft: '4px' }}>(月高位)</span>
                        ) : (
                          ''
                        )}
                      </div>
                      <div style={{ color: 'var(--safe-d)', fontWeight: 600 }}>{item.weeklyTrendDesc || '—'}</div>
                      <div style={{ color: 'var(--sub)', fontFamily: 'var(--font-mono)' }}>
                        月位 {item.monthPricePosPct != null ? `${item.monthPricePosPct}%` : '—'}
                      </div>
                    </div>

                    <div className="igr-col-daily" style={{ fontSize: '11.5px', lineHeight: 1.55, fontVariantNumeric: 'tabular-nums' }}>
                      <div>
                        缩至板{' '}
                        <b style={{ fontFamily: 'var(--font-mono)', color: 'var(--accent-d)' }}>
                          {item.volShrinkPct != null ? `${item.volShrinkPct}%` : '—'}
                        </b>
                        {item.shrinkStreak != null ? (
                          <span style={{ color: 'var(--sub)' }}> (连缩{item.shrinkStreak}日)</span>
                        ) : null}
                      </div>
                      {item.isIntradayIgniting && (
                        <div style={{ color: 'var(--up-d)', fontWeight: 700, fontFamily: 'var(--font-mono)' }}>
                          放量点火 {item.intradayVolRatio}x 昨均
                        </div>
                      )}
                      <div style={{ fontFamily: 'var(--font-mono)', color: 'var(--sub)' }}>
                        极差 {item.maSpreadPct != null ? `${item.maSpreadPct}%` : '—'} · 乖离 {fmtSignedPct(item.biasMa5, 1)}
                      </div>
                      {item.shakeoutSignals && item.shakeoutSignals.length > 0 && (
                        <div style={{ color: 'var(--up-d)', fontWeight: 600 }}>
                          {item.shakeoutSignals.join(' + ')}
                        </div>
                      )}
                      <KlinePatternBadges klinePatterns={item.klinePatterns} variant="compact" />
                    </div>

                    <div
                      className="igr-col-score"
                      style={{
                        fontSize: '16px',
                        fontWeight: 800,
                        color: item.ignitionScore >= 80 ? 'var(--up)' : 'var(--accent-d)',
                      }}
                    >
                      {item.ignitionScore}
                    </div>

                    <div className="igr-col-acts">
                      <BoardStockActions
                        stock={item}
                        inPoolCodes={inPoolCodes}
                        herdCodeSet={trackedCodeSet}
                        herdBusyCode={trackBusyCode}
                        onHerdAction={(act, st) =>
                          handleTrackAction(act, st, {
                            strategy: 'ignition',
                            subType: item.stage,
                            verdict: item.stageLabel,
                            price: Number(item.price) || 0,
                            hybk: item.hybk,
                          })
                        }
                        onJumpHerd={() => setSubTab('tracking')}
                        onAddSingle={() => {
                          const safePx = Number(item.price) || 0;
                          const safeFloor = Number(item.supportFloor) || 0;
                          handleAddInPlace(item.code, {
                            strategyTag: item.dragonStars >= 4.0 ? `游龙${item.dragonStars}★` : '起爆',
                            strategy: 'ignition',
                            signalDate:
                              item.signalDate ||
                              data?.date ||
                              new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10),
                            dragonStars: item.dragonStars,
                            isMainTheme: item.isMainTheme,
                            mainThemeName: item.mainThemeName,
                            rs5d: item.rs5d,
                            ignitionScore: item.ignitionScore,
                            isIntradayIgniting: Boolean(item.isIntradayIgniting),
                            rotationStrictQualified: item.rotationStrictQualified,
                            rotationGateTag: item.rotationGateTag,
                            rotationGateReason: item.rotationGateReason,
                            refPrice: safePx,
                            stopPrice: safePx > 0 ? Number((safeFloor > 0 ? Math.max(safeFloor * 0.985, safePx * 0.945) : safePx * 0.955).toFixed(2)) : 0,
                            targetPrice: safePx > 0 ? Number((safePx * 1.05).toFixed(2)) : 0,
                            targetPrice2: safePx > 0 ? Number((safePx * 1.1).toFixed(2)) : 0,
                            stageLabel: item.stageLabel,
                            stage: item.stage,
                            advice: item.sessionStatusReason || item.stageTip,
                          });
                        }}
                        onSelectStock={onSelectStock}
                        allowAllBoardsTrack
                        trackTitle="加入在轨跟踪池"
                        trackedTitle="已在在轨跟踪池，点击查看SOP详情"
                        compact
                      />
                    </div>

                    {/* 精简行内 SOP 栏（流转/失效标的展示风控警示） */}
                    {isRetiredRow ? (
                      <div className="igr-sop-bar is-retired">
                        <div style={{ color: item.sessionStatus === 'EXTENDED' ? 'var(--warn-d)' : 'var(--sub)', fontWeight: 600 }}>
                          {item.sessionStatus === 'EXTENDED'
                            ? '已拉升偏离潜伏买点：请勿追高接盘，已持仓者按移动止盈/倒T处理'
                            : '已触发盘中失效或严选过滤：退出潜伏观察，严禁盲目抄底'}
                        </div>
                        <button
                          type="button"
                          className="ign-btn is-compact"
                          onClick={() => handleRunDiag(item.code)}
                        >
                          单股复核体检
                        </button>
                      </div>
                    ) : (
                      <div className="igr-sop-bar">
                        {(() => {
                          const rowPx = Number(item.price) || 0;
                          const rowFloor = Number(item.supportFloor) || 0;
                          const rowStopPx = rowPx > 0
                            ? Number((rowFloor > 0 ? Math.max(rowFloor * 0.985, rowPx * 0.945) : rowPx * 0.955).toFixed(2))
                            : 0;
                          const rowStopPct = rowPx > 0 && rowStopPx > 0
                            ? (((rowStopPx - rowPx) / rowPx) * 100).toFixed(1)
                            : '-4.5';
                          return (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', color: 'var(--sub)' }}>
                              <span style={{ fontWeight: 700, color: 'var(--text)' }}>SOP</span>
                              <span>
                                参考 <b style={{ fontFamily: 'var(--font-mono)', color: 'var(--text)' }}>¥{f2(rowPx)}</b>
                              </span>
                              <span style={{ color: 'var(--risk-d)' }}>
                                止损 <b style={{ fontFamily: 'var(--font-mono)' }}>¥{f2(rowStopPx)}</b> ({rowStopPct}%)
                              </span>
                              <span style={{ color: 'var(--safe-d)' }}>
                                倒T1 <b style={{ fontFamily: 'var(--font-mono)' }}>¥{f2(rowPx * 1.05)}</b> (+5%)
                              </span>
                              <span style={{ color: 'var(--warn-d)' }}>
                                目标2 <b style={{ fontFamily: 'var(--font-mono)' }}>¥{f2(rowPx * 1.1)}</b> (+10%)
                              </span>
                            </div>
                          );
                        })()}
                        {inT && (
                          <span className="ign-meta-chip is-safe">已在自选池盯盘</span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {!isViewingRetiredTab && (
            <IgnitionRetiredDrawer
              items={filteredRetiredSummary}
              open={showRetiredDrawer}
              onToggle={() => setShowRetiredDrawer((v) => !v)}
              onRunDiag={handleRunDiag}
              onJumpFilter={(target) => setStageFilter(target)}
            />
          )}
        </div>
      )}

      {/* ========================= 方向二：深跌龙头抗跌抄底 ========================= */}
      {subTab === 'dip' && (
        <div>
          {/* 1. 外盘隔夜风向标雷达条 */}
          <div
            style={{
              padding: '10px 14px',
              marginBottom: '12px',
              background: 'var(--surface)',
              border: '1px solid var(--line)',
              borderRadius: '10px',
            }}
          >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '8px',
                marginBottom: '8px',
              }}
            >
              <div style={{ fontSize: '12.5px', fontWeight: 800, color: 'var(--text)' }}>
                🌎 外盘映射风向标雷达（识别“美股关联板块大跌 → A股龙头抗跌”利空钝化日）
              </div>
              <button
                type="button"
                className="mini"
                onClick={() => setShowCustomEditor((v) => !v)}
                style={{ marginLeft: 0, fontSize: '11px' }}
              >
                {showCustomEditor ? '收起自定义映射 ▲' : '＋ 自定义美股↔A股映射 ▼'}
              </button>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                gap: '8px',
              }}
            >
              {usRadar.map((u) => {
                const isBig = u.alertLevel === 'BIG_DROP';
                const isMod = u.alertLevel === 'MOD_DROP';
                return (
                  <div
                    key={u.themeId}
                    style={{
                      padding: '8px 10px',
                      borderRadius: '8px',
                      background: isBig ? 'var(--up-bg)' : isMod ? 'var(--warn-bg)' : 'var(--card)',
                      border: `1px solid ${isBig ? 'var(--up-b)' : isMod ? 'var(--warn-b)' : 'var(--line)'}`,
                      fontSize: '11.5px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        marginBottom: '4px',
                      }}
                    >
                      <b>{u.themeName}</b>
                      <span
                        style={{
                          fontFamily: 'monospace',
                          fontWeight: 800,
                          color: chgColor(u.usMinChg),
                        }}
                      >
                        {isBig ? '🔥 大跌测试 ' : ''}
                        {fmtSignedPct(u.usMinChg)}
                      </span>
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        gap: '6px',
                        flexWrap: 'wrap',
                        fontSize: '10.5px',
                        color: 'var(--sub)',
                      }}
                    >
                      {(u.quotes || []).slice(0, 4).map((q) => (
                        <span key={q.secid} style={{ fontFamily: 'monospace' }}>
                          {q.label}{' '}
                          <b style={{ color: chgColor(q.chg) }}>{fmtSignedPct(q.chg)}</b>
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>

            {showCustomEditor && (
              <div
                style={{
                  marginTop: '10px',
                  paddingTop: '10px',
                  borderTop: '1px dashed var(--line)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  flexWrap: 'wrap',
                  fontSize: '12px',
                }}
              >
                <input
                  type="text"
                  aria-label="自定义映射主题名称"
                  placeholder="主题名(如: 航运)"
                  value={draftTheme}
                  onChange={(e) => setDraftTheme(e.target.value)}
                  style={{
                    padding: '5px 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line2)',
                    background: 'var(--card)',
                    color: 'var(--text)',
                    width: '125px',
                  }}
                />
                <input
                  type="text"
                  aria-label="映射美股代码"
                  placeholder="美股代码(如: ZIM,MATX)"
                  value={draftUsSym}
                  onChange={(e) => setDraftUsSym(e.target.value)}
                  style={{
                    padding: '5px 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line2)',
                    background: 'var(--card)',
                    color: 'var(--text)',
                    width: '160px',
                  }}
                />
                <input
                  type="text"
                  aria-label="映射A股板块关键词"
                  placeholder="A股板块词(如: 航运,港口)"
                  value={draftKeywords}
                  onChange={(e) => setDraftKeywords(e.target.value)}
                  style={{
                    padding: '5px 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--line2)',
                    background: 'var(--card)',
                    color: 'var(--text)',
                    width: '165px',
                  }}
                />
                <button
                  type="button"
                  className="mini primary"
                  onClick={handleAddCustomMapping}
                  style={{ marginLeft: 0 }}
                >
                  添加并扫描
                </button>
                {customMappings.map((cm) => (
                  <span
                    key={cm.themeId}
                    style={{
                      padding: '2px 7px',
                      borderRadius: '99px',
                      background: 'var(--info-bg)',
                      color: 'var(--accent-d)',
                      fontSize: '11px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '5px',
                    }}
                  >
                    {cm.themeName} ({cm.usSymbols.map((s) => s.symbol).join('/')})
                    <button
                      type="button"
                      aria-label={`移除外盘映射 ${cm.themeName}`}
                      onClick={() => handleRemoveCustomMapping(cm.themeId)}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        cursor: 'pointer',
                        color: 'var(--accent-d)',
                        fontWeight: 800,
                        minHeight: '18px',
                        padding: '0 2px',
                      }}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* 2. 参数滑块与信号过滤 */}
          <div className="ign-cmd-bar is-accent">
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', color: 'var(--text)' }}>
                <b>板块回撤 ≥ {sectorDdMin}%</b>
                <input
                  type="range"
                  min={20}
                  max={55}
                  step={5}
                  value={sectorDdMin}
                  onChange={(e) => setSectorDdMin(Number(e.target.value))}
                />
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', color: 'var(--text)' }}>
                <b>个股回撤 ≥ {stockDdMin}%</b>
                <input
                  type="range"
                  min={25}
                  max={65}
                  step={5}
                  value={stockDdMin}
                  onChange={(e) => setStockDdMin(Number(e.target.value))}
                />
              </label>
              <button
                type="button"
                className="ign-btn is-compact"
                onClick={() => {
                  setSectorDdMin(50);
                  setStockDdMin(50);
                }}
                title="严格卡板块与个股腰斩级回撤"
              >
                腰斩档(50%)
              </button>
              <button
                type="button"
                className="ign-btn is-compact"
                onClick={() => {
                  setSectorDdMin(30);
                  setStockDdMin(40);
                }}
              >
                均衡默认(30/40%)
              </button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <label className="ign-check-label">
                <input
                  type="checkbox"
                  checked={hideKnife}
                  onChange={(e) => setHideKnife(e.target.checked)}
                />
                <span>屏蔽放量下杀/公告雷</span>
              </label>
            </div>
          </div>

          {/* 深跌板块胶囊 & 信号切换 */}
          <div className="ignition-filter-pills">
            {[
              { k: 'all', label: `全部信号 (${dipItems.length})` },
              { k: 'ANTI_DROP_BOTTOM', label: `利空抗跌·底部试探 (${dCounts.antiDrop || 0})` },
              { k: 'SHRINK_WATCH', label: `深跌缩量·磨底观察 (${dCounts.shrinkWatch || 0})` },
              {
                k: 'DIGESTING_DROP',
                label: `等待缩量 (${dipItems.filter((x) => x.dipSignal === 'DIGESTING_DROP').length})`,
              },
            ].map((t) => (
              <button
                key={t.k}
                type="button"
                className={`ign-pill ${dipSignalFilter === t.k ? 'is-active' : ''}`}
                aria-pressed={dipSignalFilter === t.k}
                onClick={() => setDipSignalFilter(t.k)}
              >
                {t.label}
              </button>
            ))}

            {deepBoards.length > 0 && (
              <select
                className="ign-select"
                aria-label="按深跌板块筛选"
                value={selectedBoard}
                onChange={(e) => setSelectedBoard(e.target.value)}
                style={{ maxWidth: '100%' }}
              >
                <option value="all">全部深跌板块 ({deepBoards.length})</option>
                {deepBoards.map((b) => (
                  <option key={b.bkCode} value={b.bkName}>
                    {b.bkName} (回撤 {b.boardDrawdownPct}% / 今日 {fmtSignedPct(b.chg)})
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="ign-table-scroll" tabIndex={0} role="region" aria-label="深跌龙头抄底标的列表">
            <div className="ign-dip-inner">
              <div className="ign-dip-header">
                <div>核心龙头 / 市值 / 排雷</div>
                <div>抄底信号与触发逻辑</div>
                <div>板块与个股回撤深度</div>
                <div>量能枯竭度</div>
                <div>今日对比(外盘/板块 vs 个股)</div>
                <div style={{ textAlign: 'right' }}>抄底分</div>
                <div style={{ textAlign: 'right' }}>快捷操作</div>
              </div>

              {loading && !data && (
                <div style={{ padding: '28px', textAlign: 'center', color: 'var(--mute)', fontSize: '13px' }}>
                  正在扫描深跌板块、核对美股隔夜跌幅与龙头量能枯竭度…
                </div>
              )}

              {!loading && filteredDip.length === 0 && (
                <div style={{ padding: '28px', textAlign: 'center', color: 'var(--sub)', fontSize: '13px' }}>
                  当前回撤门槛下暂无达标龙头，可适当调低“板块回撤/个股回撤”滑块或取消屏蔽开关查看。
                </div>
              )}

              {filteredDip.map((item, idx) => {
                const ds = DIP_STYLE[item.dipSignal] || DIP_STYLE.DIGESTING_DROP;
                const rk = riskBadge(item.riskLevel);
                const bd = boardBadge(item.code);
                const inT = inPoolCodes.has(item.code);
                return (
                  <div
                    key={item.code}
                    className={`ign-dip-row ${idx % 2 === 1 ? 'is-alt' : ''}`}
                    style={{
                      borderBottom: idx === filteredDip.length - 1 ? 'none' : '1px solid var(--line)',
                    }}
                  >
                    <div className="igr-col-ident">
                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
                        <span
                          style={{
                            fontSize: '10px',
                            padding: '0 4px',
                            borderRadius: '3px',
                            background: bd.bg,
                            color: bd.color,
                            border: `1px solid ${bd.border}`,
                            fontWeight: 700,
                          }}
                        >
                          {bd.text}
                        </span>
                        <b style={{ fontSize: '13.5px' }}>{item.name}</b>
                        <span style={{ fontFamily: 'monospace', fontSize: '11px', color: 'var(--mute)' }}>
                          {item.code}
                        </span>
                      </div>
                      <div style={{ fontFamily: 'monospace', fontSize: '12px', marginTop: '3px' }}>
                        <b>¥{f2(item.price)}</b>{' '}
                        <span style={{ color: chgColor(item.chg), fontWeight: 700 }}>
                          {fmtSignedPct(item.chg)}
                        </span>
                      </div>
                      <div style={{ marginTop: '3px', display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                        <span style={{ color: 'var(--mute)', fontSize: '10.5px', fontFamily: 'monospace' }}>
                          {item.mcapYi}亿
                        </span>
                        <span
                          style={{
                            fontSize: '10px',
                            padding: '1px 5px',
                            borderRadius: '3px',
                            background: rk.bg,
                            color: rk.color,
                            border: `1px solid ${rk.border}`,
                            fontWeight: 700,
                          }}
                        >
                          {rk.text}
                        </span>
                      </div>
                    </div>

                    <div className="igr-col-stage">
                      <span
                        style={{
                          display: 'inline-block',
                          fontSize: '11px',
                          fontWeight: 800,
                          padding: '2px 7px',
                          borderRadius: '4px',
                          background: ds.bg,
                          color: ds.color,
                          border: `1px solid ${ds.border}`,
                        }}
                      >
                        {item.dipLabel}
                      </span>
                      <div style={{ fontSize: '11px', color: 'var(--sub)', marginTop: '4px', lineHeight: 1.4 }}>
                        {item.dipTip}
                      </div>
                      <KlinePatternBadges klinePatterns={item.klinePatterns} variant="compact" />
                    </div>

                    <div className="igr-col-zt" style={{ fontSize: '11px', lineHeight: 1.5 }}>
                      <div>
                        <b>{item.primaryBoardName}</b>:{' '}
                        <b style={{ fontFamily: 'monospace', color: 'var(--down-d)' }}>{item.worstBoardDd}%</b>
                      </div>
                      <div>
                        个股回撤:{' '}
                        <b style={{ fontFamily: 'monospace', color: 'var(--down-d)' }}>
                          {item.stockDrawdownPct}%
                        </b>
                      </div>
                      <div style={{ color: 'var(--mute)', fontFamily: 'monospace' }}>
                        180日高 ¥{f2(item.high180)}
                      </div>
                    </div>

                    <div className="igr-col-wm" style={{ fontSize: '11px', lineHeight: 1.5 }}>
                      <div>
                        5日/峰值:{' '}
                        <b style={{ fontFamily: 'monospace', color: 'var(--accent-d)' }}>{item.volExhaustPct}%</b>
                      </div>
                      <div style={{ color: item.notNewLow ? 'var(--safe-d)' : 'var(--risk-d)', fontWeight: 700 }}>
                        {item.notNewLow ? '✓ 未破近5日低' : '✗ 仍在破位新低'}
                      </div>
                    </div>

                    <div className="igr-col-daily" style={{ fontSize: '11px', fontFamily: 'monospace', lineHeight: 1.5 }}>
                      <div>
                        板块 {fmtSignedPct(item.worstBoardChg)} → 剪刀差{' '}
                        <b style={{ color: chgColor(item.sectorAlpha) }}>
                          {fmtSignedPct(item.sectorAlpha)}
                        </b>
                      </div>
                      {item.usShock ? (
                        <div>
                          外盘({item.usShock.worstLabel}) {fmtSignedPct(item.usShock.usMinChg)} → α{' '}
                          <b style={{ color: chgColor(item.usAlpha) }}>{fmtSignedPct(item.usAlpha)}</b>
                        </div>
                      ) : (
                        <div style={{ color: 'var(--mute)' }}>无外盘映射对比</div>
                      )}
                    </div>

                    <div
                      className="igr-col-score"
                      style={{
                        fontFamily: 'monospace',
                        fontSize: '16px',
                        fontWeight: 800,
                        color: item.dipSignal === 'ANTI_DROP_BOTTOM' ? 'var(--down-d)' : 'var(--sub)',
                      }}
                    >
                      {item.dipScore}
                    </div>

                    <div className="igr-col-acts">
                      <BoardStockActions
                        stock={item}
                        inPoolCodes={inPoolCodes}
                        herdCodeSet={trackedCodeSet}
                        herdBusyCode={trackBusyCode}
                        onHerdAction={(act, st) =>
                          handleTrackAction(act, st, {
                            strategy: 'bottom',
                            subType: item.dipSignal,
                            verdict: item.dipLabel,
                            price: item.price,
                            hybk: item.primaryBoardName,
                          })
                        }
                        onJumpHerd={() => setSubTab('tracking')}
                        onAddSingle={() =>
                          handleAddInPlace(item.code, {
                            strategyTag: '抄底',
                            strategy: 'bottom',
                            refPrice: item.price,
                            stopPrice: Number((item.price * 0.94).toFixed(2)),
                            targetPrice: Number((item.price * 1.08).toFixed(2)),
                            targetPrice2: Number((item.price * 1.15).toFixed(2)),
                            dipLabel: item.dipLabel,
                            dipSignal: item.dipSignal,
                            advice: item.dipTip,
                          })
                        }
                        onSelectStock={onSelectStock}
                        allowAllBoardsTrack
                        trackTitle="加入在轨跟踪池"
                        trackedTitle="已在在轨跟踪池，点击查看SOP详情"
                        compact
                      />
                    </div>

                    <div className="igr-sop-bar">
                      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', color: 'var(--sub)' }}>
                        <span style={{ fontWeight: 700, color: 'var(--safe-d)' }}>抄底SOP</span>
                        <span>
                          建仓参考 <b style={{ fontFamily: 'var(--font-mono)', color: 'var(--text)' }}>¥{f2(item.price)}</b>
                        </span>
                        <span style={{ color: 'var(--risk-d)' }}>
                          防守线 <b style={{ fontFamily: 'var(--font-mono)' }}>¥{f2(item.price * 0.94)}</b> (-6%)
                        </span>
                        <span style={{ color: 'var(--safe-d)' }}>
                          反弹目标 <b style={{ fontFamily: 'var(--font-mono)' }}>¥{f2(item.price * 1.08)}</b> (+8%)
                        </span>
                      </div>
                      {inT && (
                        <span className="ign-meta-chip is-safe">已在自选池盯盘</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* ========================= 方向三：在轨跟踪池 & 操盘指引 ========================= */}
      {subTab === 'tracking' && (
        <div>
          <div className="ign-track-hero">
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '10px',
                marginBottom: '10px',
              }}
            >
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <h2 style={{ margin: 0, fontSize: '15px', fontWeight: 700, color: 'var(--text)' }}>
                    挖掘标的在轨全生命周期跟踪池
                  </h2>
                  <span className="ign-meta-chip is-info">起爆 · 抄底 · 字辈 · 尾盘统一汇入</span>
                </div>
                <div style={{ fontSize: '12px', color: 'var(--sub)', marginTop: '4px', lineHeight: 1.5, maxWidth: '960px' }}>
                  全天候跟踪系统自动保全与手动加入的所有在轨标的（含主板与 300/688），动态计算累计盈亏与生命周期阶段，实时生成倒T止盈与止损防守 SOP。
                </div>
              </div>
              <button
                type="button"
                className="ign-btn is-primary"
                onClick={() => handleRefreshTracking(false)}
                disabled={trackingRefreshing}
              >
                {trackingRefreshing ? '正在刷新行情…' : '刷新现价与 SOP'}
              </button>
            </div>

            <div className="ign-track-kpis">
              <div className="ign-track-kpi">
                <div className="ign-track-kpi-lab">跟踪标的总数</div>
                <div className="ign-track-kpi-val">
                  {trackingSummary.totalCount || trackingItems.length}{' '}
                  <span style={{ fontSize: '11px', fontWeight: 500, color: 'var(--sub)' }}>只</span>
                </div>
              </div>
              <div className="ign-track-kpi" style={{ borderColor: 'var(--up-b)' }}>
                <div className="ign-track-kpi-lab">放量起爆 / 大胜</div>
                <div className="ign-track-kpi-val" style={{ color: 'var(--up-d)' }}>
                  {trackingSummary.ignitedCount || 0}{' '}
                  <span style={{ fontSize: '11px', fontWeight: 500, color: 'var(--sub)' }}>只</span>
                </div>
              </div>
              <div className="ign-track-kpi" style={{ borderColor: 'var(--info-b)' }}>
                <div className="ign-track-kpi-lab">缩量蓄势中</div>
                <div className="ign-track-kpi-val" style={{ color: 'var(--info-d)' }}>
                  {trackingSummary.waitingCount || 0}{' '}
                  <span style={{ fontSize: '11px', fontWeight: 500, color: 'var(--sub)' }}>只</span>
                </div>
              </div>
              <div className="ign-track-kpi">
                <div className="ign-track-kpi-lab">触及防守线</div>
                <div className="ign-track-kpi-val" style={{ color: 'var(--sub)' }}>
                  {trackingSummary.stoppedCount || 0}{' '}
                  <span style={{ fontSize: '11px', fontWeight: 500, color: 'var(--sub)' }}>只</span>
                </div>
              </div>
              <div className="ign-track-kpi">
                <div className="ign-track-kpi-lab">历史推荐胜率</div>
                <div
                  className="ign-track-kpi-val"
                  style={{ color: (trackingSummary.winRate || 0) >= 50 ? 'var(--safe-d)' : 'var(--warn-d)' }}
                >
                  {trackingSummary.winRate != null ? `${trackingSummary.winRate.toFixed(1)}%` : '—'}
                </div>
              </div>
              <div className="ign-track-kpi">
                <div className="ign-track-kpi-lab">平均持仓盈亏</div>
                <div
                  className="ign-track-kpi-val"
                  style={{ color: (trackingSummary.avgGainPct || 0) >= 0 ? 'var(--up)' : 'var(--down)' }}
                >
                  {fmtSignedPct(trackingSummary.avgGainPct)}
                </div>
              </div>
            </div>
          </div>

          <div className="ignition-filter-pills">
            {[
              { k: 'all', label: `全部标的 (${trackingItems.length})` },
              { k: 'IGNITED', label: `放量起爆 / 大胜 (${trackingSummary.ignitedCount || 0})` },
              { k: 'WAITING', label: `缩量蓄势 (${trackingSummary.waitingCount || 0})` },
              { k: 'STOPPED', label: `触及防守 (${trackingSummary.stoppedCount || 0})` },
            ].map((tab) => (
              <button
                key={tab.k}
                type="button"
                className={`ign-pill ${trackFilter === tab.k ? 'is-active' : ''}`}
                aria-pressed={trackFilter === tab.k}
                onClick={() => setTrackFilter(tab.k)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="ign-table-scroll" tabIndex={0} role="region" aria-label="在轨跟踪池标的列表">
            <div className="ign-track-inner">
              <div className="ign-track-header">
                <div>标的 / 板块</div>
                <div>入选基准 / 形态</div>
                <div>今日现价/涨跌</div>
                <div>累计收益率</div>
                <div>生命周期状态</div>
                <div>🎯 专属操盘 SOP 对策与行动指南</div>
                <div style={{ textAlign: 'right' }}>快捷操作</div>
              </div>

              {filteredTracking.length === 0 && (
                <div style={{ padding: '36px', textAlign: 'center', color: 'var(--sub)', fontSize: '13px' }}>
                  当前分类下暂无在轨标的。你可在方向一/方向二/玄学共振或尾盘潜伏页点击「📌跟踪」手动加入。
                </div>
              )}

              {filteredTracking.map((item, idx) => {
                const bd = boardBadge(item.code);
                const sop = item.sop || {};
                return (
                  <div
                    key={item.id || item.code}
                    className={`ign-track-row ${idx % 2 === 1 ? 'is-alt' : ''}`}
                    style={{
                      borderBottom:
                        idx === filteredTracking.length - 1 ? 'none' : '1px solid var(--line)',
                    }}
                  >
                    <div className="itr-col-ident">
                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
                        <span
                          style={{
                            fontSize: '10px',
                            padding: '0 4px',
                            borderRadius: '3px',
                            background: bd.bg,
                            color: bd.color,
                            border: `1px solid ${bd.border}`,
                            fontWeight: 700,
                          }}
                        >
                          {bd.text}
                        </span>
                        <b style={{ fontSize: '13.5px' }}>{item.name}</b>
                        <span style={{ fontFamily: 'monospace', fontSize: '11px', color: 'var(--mute)' }}>
                          {item.code}
                        </span>
                      </div>
                      <div
                        style={{
                          fontSize: '11px',
                          color: 'var(--sub)',
                          marginTop: '3px',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '5px',
                          flexWrap: 'wrap',
                        }}
                      >
                        <span>{item.hybk}</span>
                        <span
                          style={{
                            padding: '1px 5px',
                            borderRadius: '4px',
                            background: 'var(--surface2)',
                            color: 'var(--sub)',
                            fontSize: '10px',
                            fontWeight: 600,
                          }}
                        >
                          {item.strategyLabel || '在轨跟踪'}
                        </span>
                      </div>
                    </div>

                    <div className="itr-col-base" style={{ fontSize: '11px', lineHeight: 1.5 }}>
                      <div style={{ fontFamily: 'monospace', color: 'var(--mute)' }}>
                        {item.signalDate} 入选
                      </div>
                      <div style={{ fontWeight: 700, color: 'var(--sub)' }}>
                        {item.verdict || item.subType}
                      </div>
                      <div>
                        基准价: <b style={{ fontFamily: 'monospace' }}>¥{f2(item.refPrice)}</b>
                      </div>
                    </div>

                    <div className="itr-col-px" style={{ fontFamily: 'monospace', fontSize: '12px', lineHeight: 1.5 }}>
                      <div style={{ fontWeight: 800, fontSize: '13px' }}>¥{f2(item.curPrice)}</div>
                      <div style={{ color: chgColor(item.dayChg), fontWeight: 700 }}>
                        {fmtSignedPct(item.dayChg)}
                      </div>
                    </div>

                    <div className="itr-col-gain" style={{ fontFamily: 'monospace', lineHeight: 1.4 }}>
                      <div style={{ fontSize: '15px', fontWeight: 800, color: chgColor(item.gainPct) }}>
                        {fmtSignedPct(item.gainPct)}
                      </div>
                      <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>
                        高点 ¥{f2(item.high)}
                      </div>
                    </div>

                    <div className="itr-col-stage">
                      <span
                        style={{
                          display: 'inline-block',
                          fontSize: '11.5px',
                          fontWeight: 800,
                          padding: '3px 8px',
                          borderRadius: '6px',
                          background: item.stageBg || 'var(--surface2)',
                          color: item.stageColor || 'var(--sub)',
                          border: `1px solid ${item.stageBorder || 'var(--line2)'}`,
                        }}
                      >
                        {item.stageDesc}
                      </span>
                    </div>

                    <div
                      className="itr-col-sop"
                      style={{
                        background:
                          item.trackStage === 'TARGET_REACHED'
                            ? 'var(--warn-bg)'
                            : item.trackStage === 'IGNITED'
                            ? 'var(--up-bg)'
                            : item.trackStage === 'STOPPED'
                            ? 'var(--surface)'
                            : 'var(--info-bg)',
                        border: `1px solid ${
                          item.trackStage === 'TARGET_REACHED'
                            ? 'var(--warn-b)'
                            : item.trackStage === 'IGNITED'
                            ? 'var(--up-b)'
                            : item.trackStage === 'STOPPED'
                            ? 'var(--line)'
                            : 'var(--info-b)'
                        }`,
                        borderRadius: '7px',
                        padding: '7px 9px',
                        fontSize: '11px',
                        lineHeight: 1.45,
                      }}
                    >
                      <div style={{ color: 'var(--text)', fontWeight: 600 }}>
                        💡 {sop.advice || '根据日内分时均价线择机做T'}
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          gap: '8px',
                          flexWrap: 'wrap',
                          marginTop: '4px',
                          fontSize: '10.5px',
                          color: 'var(--sub)',
                        }}
                      >
                        <span>
                          防守:{' '}
                          <b style={{ fontFamily: 'var(--font-mono)', color: 'var(--risk-d)' }}>
                            ¥{f2(sop.defensePrice)}
                          </b>
                        </span>
                        <span>
                          做T1:{' '}
                          <b style={{ fontFamily: 'var(--font-mono)', color: 'var(--safe-d)' }}>
                            ¥{f2(sop.targetT1)}
                          </b>
                        </span>
                        <span>
                          目标2:{' '}
                          <b style={{ fontFamily: 'var(--font-mono)', color: 'var(--warn-d)' }}>
                            ¥{f2(sop.targetT2)}
                          </b>
                        </span>
                      </div>
                    </div>

                    <div className="itr-col-acts">
                      <BoardStockActions
                        stock={{ ...item, price: item.curPrice }}
                        inPoolCodes={inPoolCodes}
                        showHerd={false}
                        onAddSingle={() =>
                          handleAddInPlace(item.code, {
                            strategyTag: item.strategyLabel?.includes('抄底')
                              ? '抄底'
                              : item.strategyLabel?.includes('尾盘')
                              ? '尾盘'
                              : '起爆',
                            strategy: item.strategy || 'ignition',
                            signalDate:
                              item.signalDate ||
                              data?.date ||
                              new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10),
                            refPrice: item.refPrice,
                            stopPrice: sop.defensePrice,
                            targetPrice: sop.targetT1,
                            targetPrice2: sop.targetT2,
                            stageDesc: item.stageDesc,
                            advice: sop.advice,
                          })
                        }
                        onSelectStock={onSelectStock}
                        compact
                        extraActions={
                          <>
                            <button
                              type="button"
                              className="board-act-btn score"
                              aria-label="复制操盘SOP指南到剪贴板"
                              onClick={() => handleCopySOP(item)}
                              title="复制操盘SOP指南到剪贴板"
                            >
                              复制
                            </button>
                            <button
                              type="button"
                              className="board-act-btn diag"
                              disabled={trackBusyCode === item.code}
                              onClick={() => handleTrackAction('remove', item)}
                              title="移出在轨跟踪池"
                            >
                              ✕移出
                            </button>
                          </>
                        }
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* ========================= 方向三：玄学模因与字辈共振 ========================= */}
      {subTab === 'meme' && (
        <MemeRadarSection
          inPoolCodes={inPoolCodes}
          trackedCodeSet={trackedCodeSet}
          trackBusyCode={trackBusyCode}
          onTrackAction={(act, st, extra) =>
            handleTrackAction(act, st, {
              strategy: 'meme',
              ...(extra || {}),
            })
          }
          onJumpTracked={() => setSubTab('tracking')}
          onAddInPlace={handleAddInPlace}
          onSelectStock={onSelectStock}
          onJumpDiagnosis={onJumpDiagnosis}
        />
      )}
    </div>
  );
}
