'use client';

import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import SideRail from './components/SideRail.jsx';
import TopNav from './components/TopNav.jsx';
import AuthScreen from './components/AuthScreen.jsx';
import AccountManageModal from './components/AccountManageModal.jsx';
import TradePage from './views/TradePage.jsx';
import TailPage from './views/TailPage.jsx';
import AccountPage from './views/AccountPage.jsx';
import LedgerPage from './views/LedgerPage.jsx';
import RulesPage from './views/RulesPage.jsx';
import DiagnosisPage from './views/DiagnosisPage.jsx';
import BoardPage from './views/BoardPage.jsx';
import IgnitionPage from './views/IgnitionPage.jsx';
import PerfPage from './views/PerfPage.jsx';
import { QuickTModal, StockReasonModal, TradingClockModal, ToastHost, OvernightBanner, AlertCenterModal, P0EmergencyBanner } from './components/Modals.jsx';
import PostMarketModal from './components/PostMarketModal.jsx';
import BrokerImportModal from './components/BrokerImportModal.jsx';
import QuickSearchModal from './components/QuickSearchModal.jsx';
import PwaInstallModal, { usePwaManager, PwaInstallBanner } from './components/PwaInstallModal.jsx';

import { SITE_META, APP_PAGE_TITLE, STORAGE_KEYS, DEFAULT_POOL } from './data/site.js';
import useRoute from './router/useRoute.js';
import { todayStr, nowTimeHHMM, f2, money, toast, toastOk, toastWarn, toastErr, setToastListener, copyPlain, getTodayTStatus, calculateAShareFees, isValidAShareLot } from './services/utils.js';
import { getAShareMarketStatus, isAShareTradeDay, getCNClock, getUpcomingHolidayReminder, syncRemoteTradeCalendar } from './services/calendar.js';
import {
  AUTH_LAST_USER_KEY,
  fetchAuthStatus,
  postLogout,
  clearAuthToken,
  saveLocalTrackedCodes,
  loadStock,
  loadChart,
  loadResearch,
  loadMarket,
  fetchQuotes,
  tcodeFromCode,
  calc,
  addByQuery,
  resolveStockInput,
  selfTest,
  checkPriceAlerts,
  checkReclaimWatchAlerts,
  loadReclaimWatchPool,
  checkIntradayAnomalies,
  checkMarketAlerts,
  simulateIntradayAnomaly,
  simulateLeadingResonanceAlert,
  refreshSingleFastRt,
  isAShareTradingNow,
  isAShareLiveWatchNow,
  fetchUserVault,
  saveUserVault,
  fetchCoachReview,
  fetchStrategyPerf,
  fetchLimitUpPool,
  triggerStrategySnapshot,
  MKT,
} from './services/api.js';
import { syncRuntimeState, setAccountTotalAssets } from './services/state.js';
import { registerChartLoader } from './services/chart.js';
import { getTailBuyCandidates } from './services/tail.js';
import { auditTradeExecution } from './services/ledger.js';
import {
  loadEodArchives,
  saveEodArchives,
  isPostMarketWindowNow,
  inspectPostMarketPositions,
  buildPostMarketSnapshot,
  buildEodBriefMarkdown,
  buildDailyBattlePlanText,
} from './services/eod.js';
import {
  loadPosRules,
  savePosRules,
  getAllowedPosCap,
  loadTiltOverride,
  saveTiltOverride,
  computeDailyTiltState,
  evaluatePreTradeDisciplineGuard,
} from './services/risk.js';

function isLocalDevHost() {
  if (typeof window === 'undefined') return false;
  const h = window.location.hostname || '';
  return h === 'localhost' || h === '127.0.0.1' || window.location.protocol === 'file:';
}

export default function App() {
  /* ================= 0. 多账号会话鉴权状态 ================= */
  const [authState, setAuthState] = useState({
    checking: true,
    authenticated: false,
    needsSetup: false,
    allowOpenRegister: true,
    user: null,
    hasLegacyVault: false,
    legacySummary: null,
    offlineLocal: false,
    backendError: '',
  });
  const [accountModalOpen, setAccountModalOpen] = useState(false);

  const canEnterWorkbench = authState.authenticated || authState.offlineLocal;
  const currentUser = authState.user;

  /* ================= 1. 响应式 URL 路由与界面壳层状态 ================= */
  const { activeTab, navigate, query } = useRoute();
  const pwa = usePwaManager();
  const eodShortcutHandledRef = useRef(false);

  const [uiTheme, setUiTheme] = useState(() => {
    if (typeof window === 'undefined') return 'dark';
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.UI_THEME);
      return saved === 'light' || saved === 'dark' ? saved : 'dark';
    } catch (_) {
      return 'dark';
    }
  });

  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    if (typeof window === 'undefined') return false;
    try {
      return localStorage.getItem(STORAGE_KEYS.SIDEBAR_COLLAPSED) === '1';
    } catch (_) {
      return false;
    }
  });

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = uiTheme;
      const metaColor = uiTheme === 'dark' ? '#0b0e14' : '#ffffff';
      let meta = document.querySelector('meta[name="theme-color"]');
      if (!meta) {
        meta = document.createElement('meta');
        meta.setAttribute('name', 'theme-color');
        document.head.appendChild(meta);
      }
      meta.setAttribute('content', metaColor);
    }
    try {
      localStorage.setItem(STORAGE_KEYS.UI_THEME, uiTheme);
    } catch (_) {}
  }, [uiTheme]);

  const handleToggleTheme = useCallback(() => {
    setUiTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const handleToggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(STORAGE_KEYS.SIDEBAR_COLLAPSED, next ? '1' : '0');
      } catch (_) {}
      return next;
    });
  }, []);

  const [pool, setPool] = useState(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.POOL);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return JSON.parse(JSON.stringify(DEFAULT_POOL));
  });

  const [initialCapital, setInitialCapital] = useState(() => {
    try {
      const v = localStorage.getItem(STORAGE_KEYS.ACCOUNT_TOTAL);
      if (v && +v > 0) return +v;
    } catch (_) {}
    return 100000;
  });

  const [tradeLogs, setTradeLogs] = useState(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.TRADE_LOG);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return [];
  });

  const [tailActives, setTailActives] = useState(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.TAIL_ACTIVE);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (_) {}
    return [];
  });

  const [availableCash, setAvailableCash] = useState(() => {
    try {
      const savedCash = localStorage.getItem(STORAGE_KEYS.ACCOUNT_CASH);
      if (savedCash !== null && savedCash !== '' && Number.isFinite(+savedCash) && +savedCash >= 0) {
        return Math.round(+savedCash * 100) / 100;
      }
      const savedTotal = (() => {
        const v = localStorage.getItem(STORAGE_KEYS.ACCOUNT_TOTAL);
        return v && +v > 0 ? +v : 100000;
      })();
      let initPool = DEFAULT_POOL;
      try {
        const rawP = localStorage.getItem(STORAGE_KEYS.POOL);
        if (rawP) initPool = JSON.parse(rawP);
      } catch (_) {}
      let initTail = [];
      try {
        const rawT = localStorage.getItem(STORAGE_KEYS.TAIL_ACTIVE);
        if (rawT) {
          const pT = JSON.parse(rawT);
          if (Array.isArray(pT)) initTail = pT;
        }
      } catch (_) {}
      const costBasis =
        (initPool || []).reduce((acc, s) => acc + (+s.shares || 0) * (+s.cost || +s.price || 0), 0) +
        (initTail || []).reduce((acc, t) => acc + (t.status === 'closed' ? 0 : (+t.shares || 0) * (+t.cost || 0)), 0);
      return Math.max(0, Math.round((savedTotal - costBasis) * 100) / 100);
    } catch (_) {
      return 19900;
    }
  });

  const [snapshots, setSnapshots] = useState(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.SNAPSHOTS);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return [];
  });

  // 15:05 盘后归档简报记录（留存近30个交易日）
  const [eodArchives, setEodArchives] = useState(() => loadEodArchives());
  const [eodModalOpen, setEodModalOpen] = useState(false);
  const [eodRunning, setEodRunning] = useState(false);
  const [eodSteps, setEodSteps] = useState({});
  const [brokerImportModal, setBrokerImportModal] = useState({ open: false, defaultTab: 'positions' });
  const [quickSearchOpen, setQuickSearchOpen] = useState(false);
  const [visitedTabs, setVisitedTabs] = useState(() => new Set([activeTab]));
  useEffect(() => {
    if (!activeTab) return;
    setVisitedTabs((prev) => {
      if (prev.has(activeTab)) return prev;
      const next = new Set(prev);
      next.add(activeTab);
      return next;
    });
  }, [activeTab]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'k') {
        e.preventDefault();
        setQuickSearchOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const [posRules, setPosRules] = useState(() => loadPosRules());
  const [tiltOverride, setTiltOverride] = useState(() => loadTiltOverride());
  const [liveSentiment, setLiveSentiment] = useState(null);
  const [strategyTrustGates, setStrategyTrustGates] = useState(null);

  const [vaultStatus, setVaultStatus] = useState({
    connected: false,
    syncing: false,
    updatedAt: '',
    backupCount: 0,
    guarded: false,
    remoteSummary: null,
    remoteVault: null,
  });
  const vaultReadyRef = useRef(false);
  const vaultRevisionRef = useRef(null);
  const contractEtagRef = useRef('');
  const [isOnline, setIsOnline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine !== false : true));
  const [overnightSnoozeUntil, setOvernightSnoozeUntil] = useState(0);
  const overnightSnoozeRef = useRef(0);
  overnightSnoozeRef.current = overnightSnoozeUntil;

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onOnline = () => {
      setIsOnline(true);
      toastOk('🌐 网络已恢复连接，正在重新同步实时行情');
      handleRefreshRef.current?.(true);
    };
    const onOffline = () => {
      setIsOnline(false);
      setIsStale(true);
      toastErr('📡 网络已断开：实时行情与五档盘口已暂停更新');
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const handleUpdatePosRules = useCallback((next) => {
    setPosRules(next);
    savePosRules(next);
  }, []);

  // 将响应式状态同步至兼容层全局数组的操作移入提交后副作用，严守 React 19 渲染纯度
  useEffect(() => {
    syncRuntimeState({ pool, logs: tradeLogs, snapshots, tailActives });
  }, [pool, tradeLogs, snapshots, tailActives]);

  const [clockPhase, setClockPhase] = useState('盘中时钟');
  const [quoteStamp, setQuoteStamp] = useState('—');
  const [isStale, setIsStale] = useState(false);
  const [dbStatus, setDbStatus] = useState('');
  const [notifyActive, setNotifyActive] = useState(() => {
    return typeof Notification !== 'undefined' && Notification.permission === 'granted';
  });
  const [alertEnabled, setAlertEnabled] = useState(() => {
    try {
      const raw = localStorage.getItem('t-alert-enabled');
      return raw !== null ? JSON.parse(raw) : true;
    } catch (_) {
      return true;
    }
  });

  const [fastRefresh, setFastRefresh] = useState(() => {
    try {
      const raw = localStorage.getItem('t-fast-refresh');
      return raw !== null ? JSON.parse(raw) : true;
    } catch (_) {
      return true;
    }
  });

  const handleToggleFastRefresh = useCallback(() => {
    setFastRefresh(prev => {
      const next = !prev;
      try {
        localStorage.setItem('t-fast-refresh', JSON.stringify(next));
      } catch (_) {}
      toastOk(next ? '⚡ 已开启当前股 8 秒极速分时盯盘' : '已暂停 8 秒极速轮询（保留 60 秒常规刷新）');
      return next;
    });
  }, []);
  const [wbLatest, setWbLatest] = useState(() => {
    return typeof window !== 'undefined' ? (window.WB_LATEST || null) : null;
  });

  /* Modals 状态 */
  const [quickTModal, setQuickTModal] = useState({ open: false, stock: null });
  const [reasonModal, setReasonModal] = useState({ open: false, stock: null, inPool: false });
  const [clockModalOpen, setClockModalOpen] = useState(false);
  const [alertModalOpen, setAlertModalOpen] = useState(false);
  const [overnightBannerOpen, setOvernightBannerOpen] = useState(false);
  const [simTailAlert, setSimTailAlert] = useState(false);
  const [toasts, setToasts] = useState([]);

  const [activeStockCode, setActiveStockCode] = useState(() => (pool[0]?.code || ''));

  useEffect(() => {
    if (pool && pool.length > 0) {
      const code6 = String(activeStockCode).padStart(6, '0');
      if (!pool.some(s => String(s.code).padStart(6, '0') === code6)) {
        setActiveStockCode(String(pool[0].code).padStart(6, '0'));
      }
    } else if (pool && pool.length === 0 && activeStockCode) {
      setActiveStockCode('');
    }
  }, [pool, activeStockCode]);

  const handleSelectStock = useCallback((code) => {
    const code6 = String(code).padStart(6, '0');
    setActiveStockCode(code6);
    if (activeTab !== 'tabConsole') {
      navigate('/trade');
    }
    setTimeout(() => {
      const cardEl =
        document.getElementById(`detailDrawer_${code6}`) ||
        document.getElementById(`stockCard_${code6}`) ||
        document.getElementById(`battleCard_${code6}`) ||
        document.getElementById('secPlan');
      if (cardEl) {
        cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        cardEl.classList.remove('card-highlight-pulse');
        void cardEl.offsetWidth;
        cardEl.classList.add('card-highlight-pulse');
      }
    }, 120);
  }, [activeTab, navigate]);

  const handleJumpDiagnosis = useCallback((code) => {
    const code6 = String(code || '').trim().padStart(6, '0');
    if (!code6 || code6 === '000000') return;
    setActiveStockCode(code6);
    navigate(`/diagnosis?code=${code6}`);
  }, [navigate]);

  const handleJumpIgnition = useCallback((code) => {
    const code6 = String(code || '').trim().padStart(6, '0');
    if (!code6 || code6 === '000000') return;
    setActiveStockCode(code6);
    navigate(`/ignition?code=${code6}`);
  }, [navigate]);

  const lastSuccessStamp = useRef(Date.now());
  const importInputRef = useRef(null);

  /* 状态落盘浏览器持久化 */
  useEffect(() => {
    try {
      const slim = pool.map(s => {
        const o = {};
        Object.keys(s).forEach(k => { if (k.charAt(0) !== '_') o[k] = s[k]; });
        return o;
      });
      localStorage.setItem(STORAGE_KEYS.POOL, JSON.stringify(slim));
    } catch (_) {}
  }, [pool]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEYS.ACTIVE_TAB, activeTab); } catch (_) {}
  }, [activeTab]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEYS.ACCOUNT_TOTAL, String(initialCapital)); } catch (_) {}
  }, [initialCapital]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEYS.ACCOUNT_CASH, String(availableCash)); } catch (_) {}
  }, [availableCash]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEYS.TRADE_LOG, JSON.stringify(tradeLogs)); } catch (_) {}
  }, [tradeLogs]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEYS.TAIL_ACTIVE, JSON.stringify(tailActives)); } catch (_) {}
  }, [tailActives]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEYS.SNAPSHOTS, JSON.stringify(snapshots)); } catch (_) {}
  }, [snapshots]);

  useEffect(() => {
    saveEodArchives(eodArchives);
  }, [eodArchives]);

  /* 彻底清空本地工作区状态（用于同浏览器切换不同账号时严防数据串号） */
  const resetLocalWorkspaceClean = useCallback(() => {
    vaultReadyRef.current = false;
    setPool([]);
    poolRef.current = [];
    setTradeLogs([]);
    tradeLogsRef.current = [];
    setTailActives([]);
    tailActivesRef.current = [];
    setSnapshots([]);
    snapshotsRef.current = [];
    setEodArchives([]);
    eodArchivesRef.current = [];
    setInitialCapital(100000);
    initCapRef.current = 100000;
    setAvailableCash(100000);
    cashRef.current = 100000;
    setTiltOverride(null);
    saveTiltOverride(null);
    saveLocalTrackedCodes([]);
    try {
      localStorage.setItem(STORAGE_KEYS.POOL, '[]');
      localStorage.setItem(STORAGE_KEYS.TRADE_LOG, '[]');
      localStorage.setItem(STORAGE_KEYS.TAIL_ACTIVE, '[]');
      localStorage.setItem(STORAGE_KEYS.SNAPSHOTS, '[]');
      localStorage.setItem(STORAGE_KEYS.EOD_ARCHIVE, '[]');
      localStorage.setItem(STORAGE_KEYS.ACCOUNT_TOTAL, '100000');
      localStorage.setItem(STORAGE_KEYS.ACCOUNT_CASH, '100000');
    } catch (_) {}
  }, []);

  /* 将云端独立金库对象完整应用到 React 全站状态（支持空自选池 [] 不残留上一任账号数据） */
  const applyVaultData = useCallback((v) => {
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v.pool)) {
      setPool(v.pool);
      poolRef.current = v.pool;
    }
    if (Array.isArray(v.logs)) {
      setTradeLogs(v.logs);
      tradeLogsRef.current = v.logs;
    }
    if (Array.isArray(v.tailActives)) {
      setTailActives(v.tailActives);
      tailActivesRef.current = v.tailActives;
    }
    if (Array.isArray(v.snapshots)) {
      setSnapshots(v.snapshots);
      snapshotsRef.current = v.snapshots;
    }
    if (Array.isArray(v.eodArchives)) {
      setEodArchives(v.eodArchives);
      eodArchivesRef.current = v.eodArchives;
    }
    if (v.posRules && typeof v.posRules === 'object') {
      const mergedRules = { ...loadPosRules(), ...v.posRules };
      setPosRules(mergedRules);
      posRulesRef.current = mergedRules;
      savePosRules(mergedRules);
    }
    if (Number.isFinite(+v.initialCapital) && +v.initialCapital > 0) {
      setInitialCapital(+v.initialCapital);
      initCapRef.current = +v.initialCapital;
    }
    if (v.availableCash !== undefined && Number.isFinite(+v.availableCash)) {
      const nextC = Math.max(0, +v.availableCash);
      setAvailableCash(nextC);
      cashRef.current = nextC;
    }
  }, []);

  /* 执行一次当前账号专属云金库双写 */
  const performVaultSync = useCallback(async (force = false, showSuccessToast = false, overrides = {}) => {
    if (!authStateRef.current.authenticated) return null;
    const uname = authStateRef.current.user?.username || '';
    const srcPool = overrides.pool || poolRef.current || [];
    const slimPool = srcPool.map(s => {
      const o = {};
      Object.keys(s).forEach(k => { if (k.charAt(0) !== '_') o[k] = s[k]; });
      return o;
    });
    setVaultStatus(prev => ({ ...prev, syncing: true }));
    try {
      const payload = {
        pool: slimPool,
        logs: overrides.logs || tradeLogsRef.current || [],
        tailActives: overrides.tailActives || tailActivesRef.current || [],
        snapshots: overrides.snapshots || snapshotsRef.current || [],
        eodArchives: overrides.eodArchives || eodArchivesRef.current || [],
        posRules: posRulesRef.current || {},
        initialCapital: initCapRef.current || 100000,
        availableCash: cashRef.current || 0,
        force,
      };
      if (!force && vaultRevisionRef.current !== null && vaultRevisionRef.current !== undefined) {
        payload.expectedRevision = vaultRevisionRef.current;
      }
      const res = await saveUserVault(payload);
      if (res.guarded) {
        setVaultStatus(prev => ({
          ...prev,
          connected: true,
          syncing: false,
          guarded: true,
          conflict: Boolean(res.conflict),
          remoteSummary: res.existingSummary || prev.remoteSummary,
          remoteVault: res.vault || prev.remoteVault,
        }));
        if (res.conflict) {
          toastWarn(res.reason || '⚠️ 检测到另一设备已更新云端金库（版本冲突），已暂停自动覆盖，请先拉取云端最新数据');
        } else if (showSuccessToast) {
          toastWarn(res.reason || '已触发云金库防误覆盖保护');
        }
        return res;
      }
      if (res.revision !== undefined && res.revision !== null) {
        vaultRevisionRef.current = Number(res.revision);
      } else if (res.summary?.revision !== undefined) {
        vaultRevisionRef.current = Number(res.summary.revision);
      }
      if (uname && res.updatedTs) {
        try {
          localStorage.setItem(`t-vault-ts:${uname}`, String(res.updatedTs));
        } catch (_) {}
      }
      setVaultStatus({
        connected: true,
        syncing: false,
        updatedAt: res.updatedAt || '',
        backupCount: (res.backups || []).length,
        guarded: false,
        conflict: false,
        remoteSummary: res.summary || null,
        remoteVault: null,
      });
      vaultReadyRef.current = true;
      if (showSuccessToast) {
        toastOk(`☁️ 已同步至独立云金库 data/vaults/${uname || 'user'}.json（含按日快照备份）`);
      }
      return res;
    } catch (err) {
      setVaultStatus(prev => ({ ...prev, connected: false, syncing: false }));
      if (err?.status === 401) {
        vaultReadyRef.current = false;
        clearAuthToken();
        setAuthState(prev => ({ ...prev, authenticated: false, user: null }));
        toastWarn('登录会话已过期，请重新登录');
        return null;
      }
      if (showSuccessToast) {
        toastWarn('云金库暂未连通，数据已保存在当前浏览器本地');
      }
      return null;
    }
  }, []);

  /* 按当前登录账号加载并对齐专属金库（支持跨手机/电脑自动拉取最新云端状态 + 账号切换零串号） */
  const hydrateAuthenticatedVault = useCallback(async (user, mode = 'resume') => {
    if (!user?.username) return;
    vaultReadyRef.current = false;

    let prevUser = '';
    try {
      prevUser = localStorage.getItem(AUTH_LAST_USER_KEY) || '';
    } catch (_) {}
    const isAccountSwitch = Boolean((prevUser && prevUser !== user.username) || mode === 'register');
    if (isAccountSwitch) {
      resetLocalWorkspaceClean();
    }
    try {
      localStorage.setItem(AUTH_LAST_USER_KEY, user.username);
    } catch (_) {}

    try {
      const res = await fetchUserVault();
      const remoteTs = Number(res?.summary?.updatedTs || 0);
      let localTs = 0;
      try {
        localTs = Number(localStorage.getItem(`t-vault-ts:${user.username}`) || 0);
      } catch (_) {}

      const localEmpty =
        (tradeLogsRef.current || []).length === 0 &&
        (tailActivesRef.current || []).length === 0 &&
        (snapshotsRef.current || []).length === 0 &&
        (eodArchivesRef.current || []).length === 0;

      if (res?.exists && res?.vault) {
        const remoteRev = res.revision ?? res.vault?.revision ?? res.summary?.revision;
        if (remoteRev !== undefined && remoteRev !== null) {
          vaultRevisionRef.current = Number(remoteRev);
        }
        const shouldApplyRemote =
          isAccountSwitch ||
          mode === 'login' ||
          mode === 'setup_owner' ||
          mode === 'register' ||
          localEmpty ||
          remoteTs > localTs;

        if (shouldApplyRemote) {
          applyVaultData(res.vault);
          if (remoteTs > 0) {
            try {
              localStorage.setItem(`t-vault-ts:${user.username}`, String(remoteTs));
            } catch (_) {}
          }
          if (mode === 'setup_owner') {
            toastOk(`👑 主账号 @${user.username} 已就绪，原实盘金库已无缝接管迁移！`);
          } else if (mode === 'register') {
            toastOk(`🎉 欢迎 @${user.username}！已为你开启独立专属金库（初始资金 ¥100,000）`);
          } else if (remoteTs > localTs && localTs > 0) {
            toastOk(`☁️ 已从云端同步 @${user.username} 在其他设备上的最新持仓与台账`);
          }
        }
        setVaultStatus({
          connected: true,
          syncing: false,
          updatedAt: res.summary?.updatedAt || '',
          backupCount: (res.backups || []).length,
          guarded: false,
          remoteSummary: res.summary,
          remoteVault: res.vault,
        });
        vaultReadyRef.current = true;
        setTimeout(() => handleRefreshRef.current?.(true), 200);
      } else {
        // 服务器尚无该主理人的旧 user_vault.json 时，主动将当前浏览器的实盘数据上传建档
        setVaultStatus({
          connected: true,
          syncing: false,
          updatedAt: '',
          backupCount: 0,
          guarded: false,
          remoteSummary: null,
          remoteVault: null,
        });
        vaultReadyRef.current = true;
        setTimeout(() => performVaultSync(true, false), 150);
        setTimeout(() => handleRefreshRef.current?.(true), 250);
      }
    } catch (err) {
      if (err?.status === 401) {
        clearAuthToken();
        setAuthState(prev => ({ ...prev, authenticated: false, user: null }));
        return;
      }
      setVaultStatus(prev => ({ ...prev, connected: false, syncing: false }));
      vaultReadyRef.current = false;
    }
  }, [applyVaultData, performVaultSync, resetLocalWorkspaceClean]);

  /* 启动时检查多账号登录状态 */
  const checkInitialAuth = useCallback(async () => {
    setAuthState(prev => ({ ...prev, checking: true, backendError: '' }));
    try {
      const st = await fetchAuthStatus();
      const openReg = st?.allowOpenRegister !== false;
      if (st?.authenticated && st?.user) {
        setAuthState({
          checking: false,
          authenticated: true,
          needsSetup: false,
          allowOpenRegister: openReg,
          user: st.user,
          hasLegacyVault: false,
          legacySummary: null,
          offlineLocal: false,
          backendError: '',
        });
        hydrateAuthenticatedVault(st.user, 'resume');
      } else {
        vaultReadyRef.current = false;
        setAuthState({
          checking: false,
          authenticated: false,
          needsSetup: Boolean(st?.needsSetup),
          allowOpenRegister: openReg,
          user: null,
          hasLegacyVault: Boolean(st?.hasLegacyVault),
          legacySummary: st?.legacySummary || null,
          offlineLocal: false,
          backendError: '',
        });
      }
    } catch (err) {
      vaultReadyRef.current = false;
      // 仅在本机 localhost 开发且未启动 Python 后端时允许进入离线调式模式；线上公网一律严格门禁拦截
      if (isLocalDevHost()) {
        setAuthState({
          checking: false,
          authenticated: false,
          needsSetup: false,
          allowOpenRegister: true,
          user: null,
          hasLegacyVault: false,
          legacySummary: null,
          offlineLocal: true,
          backendError: '',
        });
        setTimeout(() => handleRefreshRef.current?.(true), 250);
      } else {
        setAuthState({
          checking: false,
          authenticated: false,
          needsSetup: false,
          allowOpenRegister: true,
          user: null,
          hasLegacyVault: false,
          legacySummary: null,
          offlineLocal: false,
          backendError: err?.message || '后端鉴权服务未响应，请确认 tstock-api 正在运行',
        });
      }
    }
  }, [hydrateAuthenticatedVault]);

  useEffect(() => {
    checkInitialAuth();
  }, [checkInitialAuth]);

  const handleAuthSuccess = useCallback((res) => {
    const user = res?.user;
    if (!user) return;
    setAuthState(prev => ({
      checking: false,
      authenticated: true,
      needsSetup: false,
      allowOpenRegister: typeof res?.allowOpenRegister === 'boolean' ? res.allowOpenRegister : prev.allowOpenRegister,
      user,
      hasLegacyVault: false,
      legacySummary: null,
      offlineLocal: false,
      backendError: '',
    }));
    hydrateAuthenticatedVault(user, res?.mode || 'login');
  }, [hydrateAuthenticatedVault]);

  const handleLogout = useCallback(async () => {
    setAccountModalOpen(false);
    if (vaultReadyRef.current && authStateRef.current.authenticated) {
      try {
        await performVaultSync(false, false);
      } catch (_) {}
    }
    vaultReadyRef.current = false;
    vaultRevisionRef.current = null;
    await postLogout();
    resetLocalWorkspaceClean();
    let latestOpenReg = authStateRef.current.allowOpenRegister;
    try {
      const st = await fetchAuthStatus();
      if (typeof st?.allowOpenRegister === 'boolean') latestOpenReg = st.allowOpenRegister;
    } catch (_) {}
    setAuthState({
      checking: false,
      authenticated: false,
      needsSetup: false,
      allowOpenRegister: latestOpenReg,
      user: null,
      hasLegacyVault: false,
      legacySummary: null,
      offlineLocal: false,
      backendError: '',
    });
    toast('已安全退出当前账号并清理本地工作区缓存', 'info');
  }, [performVaultSync, resetLocalWorkspaceClean]);

  const handleRestoreFromVault = useCallback(async () => {
    try {
      const res = await fetchUserVault();
      if (res?.exists && res?.vault) {
        const pulledRev = res.revision ?? res.vault?.revision ?? res.summary?.revision;
        if (pulledRev !== undefined && pulledRev !== null) {
          vaultRevisionRef.current = Number(pulledRev);
        }
        applyVaultData(res.vault);
        const uname = authStateRef.current.user?.username || '';
        if (uname && res.summary?.updatedTs) {
          try {
            localStorage.setItem(`t-vault-ts:${uname}`, String(res.summary.updatedTs));
          } catch (_) {}
        }
        setVaultStatus(prev => ({
          ...prev,
          connected: true,
          guarded: false,
          updatedAt: res.summary?.updatedAt || prev.updatedAt,
          backupCount: (res.backups || []).length,
        }));
        toastOk(`✓ 已从专属云金库恢复全部持仓与 ${res.summary?.logCount || 0} 笔成交流水！`);
        setTimeout(() => handleRefreshRef.current?.(true), 200);
      } else {
        toastWarn('云端尚未生成金库备份文件');
      }
    } catch (err) {
      toastErr('读取专属云金库失败：' + err.message);
    }
  }, [applyVaultData]);

  const vaultPersistSig = useMemo(() => {
    const slimP = (pool || []).map(s => ({
      code: s.code,
      name: s.name,
      shares: s.shares || 0,
      cost: s.cost || 0,
      stopPrice: s.stopPrice || 0,
      tier: s.tier || 'short',
      memo: s.memo || '',
      strategyTag: s.strategyTag || '',
      unclosedTQty: s.unclosedTQty || 0,
    }));
    return JSON.stringify({
      p: slimP,
      lLen: tradeLogs.length,
      lTop: tradeLogs[0]?.id || 0,
      lRef: (tradeLogs || []).map(x => `${x.id}:${(x.mistakeTags || []).join(',')}:${x.reflection || ''}`).join('|'),
      t: (tailActives || []).map(x => `${x.id}:${x.shares}:${x.cost}`),
      s: (snapshots || []).map(x => `${x.date}:${x.total}`),
      eod: (eodArchives || []).map(x => `${x.date}:${x.archivedAt}:${x.leadingReview?.totalCount || 0}:${x.leadingReview?.alignedCount || 0}:${x.holidayAudit?.isYellowCard ? 1 : 0}`),
      r: posRules,
      ic: initialCapital,
      ac: Math.round(availableCash * 100) / 100,
    });
  }, [pool, tradeLogs, tailActives, snapshots, eodArchives, posRules, initialCapital, availableCash]);

  useEffect(() => {
    if (!vaultReadyRef.current || !authState.authenticated) return undefined;
    const timer = setTimeout(() => {
      performVaultSync(false, false);
    }, 1200);
    return () => clearTimeout(timer);
  }, [vaultPersistSig, authState.authenticated, performVaultSync]);

  /* 读取选股引擎统一数据契约（使用条件 ETag 协商，杜绝每30秒重复拉取 2MB 全量 JSON） */
  const fetchContract = useCallback(async (forceFresh = false) => {
    try {
      const headers = {};
      if (!forceFresh && contractEtagRef.current) {
        headers['If-None-Match'] = contractEtagRef.current;
      }
      const r = await fetch('/data/latest.json', { cache: 'no-cache', headers });
      if (r.status === 304 && window.WB_LATEST) {
        return window.WB_LATEST;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const etag = r.headers.get('etag');
      if (etag) contractEtagRef.current = etag;
      const data = await r.json();
      window.WB_LATEST = data;
      setWbLatest(data);
      return data;
    } catch (error) {
      console.error('[T-Stock] 选股契约读取失败', error);
      setDbStatus('选股契约读取失败：' + error.message);
      return null;
    }
  }, []);

  useEffect(() => {
    if (!canEnterWorkbench) return undefined;
    fetchContract();
    let cancelled = false;
    let trustLoaded = false;
    let sentimentLoaded = false;

    const loadTrustGates = () =>
      fetchStrategyPerf(false)
        .then((res) => {
          if (!cancelled && res?.ok && res?.trustGates) {
            trustLoaded = true;
            setStrategyTrustGates(res.trustGates);
          }
        })
        .catch(() => {});

    const loadGlobalSentiment = () =>
      fetchLimitUpPool()
        .then((res) => {
          if (!cancelled && res?.ok && res?.sentiment) {
            sentimentLoaded = true;
            setLiveSentiment(res.sentiment);
          }
        })
        .catch(() => {});

    loadTrustGates();
    // 无论首屏从 /trade、/tail 还是 /perf 进入，均主动同步一次实时情绪总阀，避免直达 #/tail 时 liveSentiment 永为 null
    loadGlobalSentiment();
    const retryTimer = setTimeout(() => {
      if (!cancelled && !trustLoaded) loadTrustGates();
      if (!cancelled && !sentimentLoaded) loadGlobalSentiment();
    }, 8000);

    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!isAShareLiveWatchNow()) return;
      fetchContract();
      if (!trustLoaded) loadTrustGates();
      // 非交易台页面（如直达 #/tail）时由全局定时同步 liveSentiment
      if (activeTabRef.current !== 'tabConsole') {
        loadGlobalSentiment();
      }
    }, 180000);
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      clearInterval(timer);
    };
  }, [canEnterWorkbench, fetchContract]);

  /* 注册全局图表自愈装载器与 Toast 分发器 */
  useEffect(() => {
    registerChartLoader(loadChart);
    window.render = (p) => {
      if (p) setPool([...p]);
    };
    setToastListener(t => {
      setToasts(prev => [...prev, t]);
      setTimeout(() => {
        setToasts(prev => prev.filter(x => x.id !== t.id));
      }, t.ms || 3600);
    });
    return () => {
      delete window.render;
    };
  }, []);

  /* 计算真实资产、主池市值、尾盘隔夜市值与实时总仓位 */
  const poolMarketValue = pool.reduce((acc, s) => acc + (+s.shares || 0) * (+s.price || +s.cost || 0), 0);
  const tailMarketValue = tailActives.reduce(
    (acc, t) => acc + (t.status === 'closed' ? 0 : (+t.shares || 0) * (+t.price || +t.cost || 0)),
    0
  );
  const marketValue = Math.round((poolMarketValue + tailMarketValue) * 100) / 100;
  const cash = Math.max(0, Math.round(availableCash * 100) / 100);
  const totalAssets = Math.round((cash + marketValue) * 100) / 100;
  const posRate = totalAssets > 0 ? (marketValue / totalAssets) * 100 : 0;
  const { capPct: appAllowedCapPct } = getAllowedPosCap(liveSentiment, posRules);

  /* 统一账户资金直输更新通道（总资产 / 可用现金 / 初始本金） */
  const handleUpdateTotalAssets = useCallback(
    (val) => {
      const parsed = Number(val);
      if (!Number.isFinite(parsed) || parsed < 0) return;
      const targetTotal = Math.max(0, Math.round(parsed * 100) / 100);
      if (targetTotal < marketValue) {
        setAvailableCash(0);
        cashRef.current = 0;
        toastWarn(`当前持仓市值已达 ¥${money(marketValue)}，可用现金已置为 ¥0（实时总资产不低于持仓市值）`);
        return;
      }
      const nextCash = Math.max(0, Math.round((targetTotal - marketValue) * 100) / 100);
      const isCleanStart = marketValue === 0 && (tradeLogsRef.current || []).length === 0;
      if (isCleanStart && targetTotal > 0) {
        setInitialCapital(targetTotal);
        initCapRef.current = targetTotal;
        setAccountTotalAssets(targetTotal);
      }
      setAvailableCash(nextCash);
      cashRef.current = nextCash;
      toastOk(`✓ 实时总资产已更新为 ¥${money(targetTotal)}，可用现金同步为 ¥${money(nextCash)}`);
    },
    [marketValue]
  );

  const handleUpdateCash = useCallback(
    (val) => {
      const parsed = Number(val);
      if (!Number.isFinite(parsed) || parsed < 0) return;
      const nextCash = Math.max(0, Math.round(parsed * 100) / 100);
      const isCleanStart =
        marketValue === 0 &&
        (tradeLogsRef.current || []).length === 0 &&
        Math.abs((initCapRef.current || 0) - (cashRef.current || 0)) < 1;
      if (isCleanStart && nextCash > 0) {
        setInitialCapital(nextCash);
        initCapRef.current = nextCash;
        setAccountTotalAssets(nextCash);
      }
      setAvailableCash(nextCash);
      cashRef.current = nextCash;
      toastOk(`✓ 可用现金已更新为 ¥${money(nextCash)}，实时总资产同步为 ¥${money(nextCash + marketValue)}`);
    },
    [marketValue]
  );

  const handleUpdateInitialCapital = useCallback((val) => {
    const parsed = Number(val);
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    const nextInit = Math.max(100, Math.round(parsed * 100) / 100);
    setInitialCapital(nextInit);
    initCapRef.current = nextInit;
    setAccountTotalAssets(nextInit);
    toastOk(`✓ 初始投入本金已更新为 ¥${money(nextInit)}，净盈亏与总收益率已重算`);
  }, []);

  /* 实时计算单日防上头熔断状态 */
  const tiltState = useMemo(
    () =>
      computeDailyTiltState({
        tradeLogs,
        pool,
        tailActives,
        totalAssets,
        posRules,
        tiltOverride,
      }),
    [tradeLogs, pool, tailActives, totalAssets, posRules, tiltOverride]
  );

  const handleUnlockTilt = useCallback(() => {
    const ov = {
      date: todayStr(),
      unlockedAt: Date.now(),
      lossCountAtUnlock: tiltState.todayLossCount,
      lossPctAtUnlock: tiltState.effectiveLossPct,
    };
    setTiltOverride(ov);
    saveTiltOverride(ov);
    toastWarn('🧘 已进入熔断冷静观察期：若今日再新增 1 笔亏损或回撤扩大 ≥0.5%，将触发全天二次硬锁死');
  }, [tiltState]);

  const handleRelockTilt = useCallback(() => {
    setTiltOverride(null);
    saveTiltOverride(null);
    toastOk('🔒 已重新开启单日防上头熔断锁，管住手保住本金');
  }, []);

  const handleSimulateAnomaly = useCallback(() => {
    const res = simulateIntradayAnomaly(poolRef.current);
    setPool([...(poolRef.current || [])]);
    return res;
  }, []);

  const handleSimulateLeading = useCallback(() => {
    const res = simulateLeadingResonanceAlert(poolRef.current);
    setPool([...(poolRef.current || [])]);
    return res;
  }, []);

  const unclosedStocks = pool.map(s => {
    const t = getTodayTStatus(s, tradeLogs);
    return t.hasUnclosed ? { stock: s, ...t } : null;
  }).filter(Boolean);

  const liveEodPositionCheck = useMemo(
    () =>
      inspectPostMarketPositions({
        pool,
        tailActives,
        tradeLogs,
        totalAssets,
        availableCash: cash,
        allowedCapPct: appAllowedCapPct,
      }),
    [pool, tailActives, tradeLogs, totalAssets, cash, appAllowedCapPct]
  );

  const todayArchived = useMemo(
    () => (eodArchives || []).some(a => a && a.date === todayStr()),
    [eodArchives]
  );

  const nowTime = new Date();
  const currentCn = getCNClock(nowTime);
  const isTradeDayNow = isAShareTradeDay(nowTime);
  const isTailAlertTime = (isTradeDayNow && currentCn.mins >= 880 && currentCn.mins < 900);
  const isPostMarketWindow = isPostMarketWindowNow(nowTime);

  const authStateRef = useRef(authState);
  authStateRef.current = authState;
  const poolRef = useRef(pool);
  poolRef.current = pool;
  const tailActivesRef = useRef(tailActives);
  tailActivesRef.current = tailActives;
  const cashRef = useRef(cash);
  cashRef.current = cash;
  const tradeLogsRef = useRef(tradeLogs);
  tradeLogsRef.current = tradeLogs;
  const snapshotsRef = useRef(snapshots);
  snapshotsRef.current = snapshots;
  const eodArchivesRef = useRef(eodArchives);
  eodArchivesRef.current = eodArchives;
  const posRulesRef = useRef(posRules);
  posRulesRef.current = posRules;
  const allowedCapRef = useRef(appAllowedCapPct);
  allowedCapRef.current = appAllowedCapPct;
  const initCapRef = useRef(initialCapital);
  initCapRef.current = initialCapital;
  const wbLatestRef = useRef(wbLatest);
  wbLatestRef.current = wbLatest;

  /* 收盘后（交易日北京时间 15:05+，自动排除法定节假日）自动归档今日收盘净值快照 */
  const maybeAutoSnapshot = useCallback((nextPool, nextTail) => {
    const now = new Date();
    const { mins } = getCNClock(now);
    if (!isAShareTradeDay(now) || mins < 15 * 60 + 5) return;

    const pList = nextPool || poolRef.current || [];
    const tList = nextTail || tailActivesRef.current || [];
    const pMkt = pList.reduce((acc, s) => acc + (+s.shares || 0) * (+s.price || +s.cost || 0), 0);
    const tMkt = tList.reduce((acc, t) => acc + (t.status === 'closed' ? 0 : (+t.shares || 0) * (+t.price || +t.cost || 0)), 0);
    const mkt = Math.round((pMkt + tMkt) * 100) / 100;
    const curCash = Math.max(0, Math.round((cashRef.current || 0) * 100) / 100);
    const tot = Math.round((curCash + mkt) * 100) / 100;
    if (mkt <= 0 && (tradeLogsRef.current || []).length === 0) return;

    const today = todayStr();
    const rateStr = tot > 0 ? ((mkt / tot) * 100).toFixed(1) : '0.0';
    setSnapshots(prev => {
      const existing = prev.find(x => x.date === today);
      if (existing && Math.abs((+existing.total || 0) - tot) < 1) return prev;
      const snap = { date: today, total: tot, mkt, cash: curCash, rate: rateStr };
      return [snap, ...prev.filter(x => x.date !== today)];
    });
  }, []);

  /* 时钟与盘中时段更新（基于北京时间与沪深北法定节假日日历） */
  const updateClock = useCallback(() => {
    const now = new Date();
    const st = getAShareMarketStatus(now);
    const { mins, timeStr } = st;

    let phase = '已休市';
    if (!st.isTradeDay) {
      const nxtShort = st.nextTradeDate ? st.nextTradeDate.slice(5) : '';
      const rem = getUpcomingHolidayReminder(now);
      phase = st.isHoliday || rem?.phase === 'in_holiday'
        ? `休市中${nxtShort ? ` (${nxtShort}开市)` : ''}`
        : `周末休市${nxtShort ? ` (${nxtShort}开市)` : ''}`;
    } else {
      if (mins >= 555 && mins < 565) phase = '集合竞价 (09:15-09:25)';
      else if (mins >= 565 && mins < 570) phase = '竞价定盘 (09:25-09:30)';
      else if (mins >= 570 && mins < 585) phase = '情绪博弈期 (09:30-09:45 严禁追高)';
      else if (mins >= 585 && mins < 630) phase = '做T黄金窗口 (09:45-10:30 低吸正T)';
      else if (mins >= 630 && mins < 690) phase = '震荡巩固 (10:30-11:30)';
      else if (mins >= 690 && mins < 780) phase = '午间休市 (11:30-13:00)';
      else if (mins >= 780 && mins < 840) phase = '缩量垃圾时间 (13:00-14:00 管住手)';
      else if (mins >= 840 && mins < 880) phase = '变盘预警 (14:00-14:40 警惕跳水)';
      else if (mins >= 880 && mins < 895) phase = '🚨 14:40 尾盘清T平仓 (14:40-14:55 绝不过夜)';
      else if (mins >= 895 && mins < 900) phase = '尾盘定盘 (14:55-15:00)';
      else if (mins >= 900 && mins < 960) phase = '🏁 15:05 收盘复盘归档窗口';
    }
    setClockPhase(`${timeStr} ${phase}`);

    if (st.isTradeDay && mins >= 880 && mins < 895 && Date.now() >= overnightSnoozeRef.current) {
      const hasUnclosed = (poolRef.current || []).some(item => getTodayTStatus(item, tradeLogs).hasUnclosed);
      if (hasUnclosed) setOvernightBannerOpen(true);
    }
  }, [tradeLogs]);

  /* 行情全量刷新 */
  const handleRefresh = useCallback(async (silent = false) => {
    fetchContract();
    const currentPool = poolRef.current || [];
    const currentTail = tailActivesRef.current || [];

    if (!currentPool.length && !currentTail.length) {
      setDbStatus('自选池是空的 —— 在上方输入 6 位代码或股票名称加入池。');
      return;
    }

    if (!silent) setDbStatus('正在获取全市场实时行情与前复权K线…');

    const errs = [];
    const mktTask = loadMarket(false).catch(() => null);

    const stockTasks = currentPool.map(async s => {
      try {
        await loadStock(s);
        await loadChart(s, true);
        await loadResearch(s, false);
        return null;
      } catch (e) {
        return (s.name || s.code) + ' (' + e.message + ')';
      }
    });

    const tailTask = (async () => {
      if (!currentTail.length) return null;
      const tcodes = Array.from(
        new Set(
          currentTail
            .map(t => t.tcode || tcodeFromCode(String(t.code || '').padStart(6, '0')))
            .filter(Boolean)
        )
      );
      if (!tcodes.length) return null;
      try {
        const qMap = await fetchQuotes(tcodes);
        const nextTail = currentTail.map(t => {
          const tc = t.tcode || tcodeFromCode(String(t.code || '').padStart(6, '0'));
          const q = tc ? qMap[tc] : null;
          if (q && (+q.price > 0 || +q.prevClose > 0)) {
            return { ...t, tcode: tc, price: +q.price > 0 ? +q.price : +q.prevClose, prevClose: +q.prevClose || t.prevClose };
          }
          return t;
        });
        setTailActives(nextTail);
        tailActivesRef.current = nextTail;
        return nextTail;
      } catch (_) {
        return null;
      }
    })();

    const reclaimTask = (async () => {
      const rw = loadReclaimWatchPool();
      if (!rw.length) return null;
      const tcs = Array.from(new Set(rw.map(it => tcodeFromCode(String(it.code || '').padStart(6, '0'))).filter(Boolean)));
      if (!tcs.length) return null;
      try { return await fetchQuotes(tcs); } catch (_) { return null; }
    })();

    const [, updatedTail, reclaimQuoteMap, ...results] = await Promise.all([mktTask, tailTask, reclaimTask, ...stockTasks]);
    results.forEach(x => { if (x) errs.push(x); });

    // 将活跃尾盘隔夜持仓一并纳入到价止损与盘中异动监控，消除尾盘仓告警盲区
    const poolCodeSet = new Set(currentPool.map(s => String(s.code || '').replace(/\D/g, '').padStart(6, '0')));
    const activeTailForAlerts = (updatedTail || currentTail || [])
      .filter(t => t && t.status !== 'closed' && (+t.shares || 0) > 0)
      .filter(t => !poolCodeSet.has(String(t.code || '').replace(/\D/g, '').padStart(6, '0')))
      .map(t => ({
        ...t,
        manual: { ...(t.manual || {}), stop: +t.stop > 0 ? +t.stop : undefined },
      }));
    const alertTargetList = activeTailForAlerts.length ? [...currentPool, ...activeTailForAlerts] : currentPool;

    checkPriceAlerts(alertTargetList);
    checkReclaimWatchAlerts(reclaimQuoteMap, currentPool);
    checkIntradayAnomalies(alertTargetList);
    checkMarketAlerts();

    const nextPool = [...currentPool];
    setPool(nextPool);
    poolRef.current = nextPool;
    const timeStr = getCNClock().timeStr;
    const allStocksFailed = currentPool.length > 0 && errs.length >= currentPool.length && !updatedTail;
    if (allStocksFailed) {
      setIsStale(true);
      setDbStatus('❌ 全部标的行情刷新失败，价格已滞后 → ' + errs.slice(0, 3).join('；'));
      if (!silent) toastErr('行情拉取全部失败，请检查网络连接或后端状态');
    } else {
      lastSuccessStamp.current = Date.now();
      setQuoteStamp(timeStr);
      setIsStale(false);
      if (errs.length) {
        setDbStatus('部分标的行情未更新 → ' + errs.join('；'));
      } else {
        setDbStatus(`行情已更新 ${timeStr} · 来源：腾讯实时行情 + 腾讯前复权K线 + 指数环境闸门`);
      }
      if (!silent) toastOk('✓ 全市场实时行情与前复权K线已同步！');
    }
    maybeAutoSnapshot(nextPool, updatedTail || currentTail);
  }, [fetchContract, maybeAutoSnapshot]);

  const activeStockCodeRef = useRef(activeStockCode);
  activeStockCodeRef.current = activeStockCode;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const handleRefreshRef = useRef(handleRefresh);
  handleRefreshRef.current = handleRefresh;
  const updateClockRef = useRef(updateClock);
  updateClockRef.current = updateClock;

  /* 🏁 15:05 盘后五步一键收盘归档工作流 */
  const handleRunEodWorkflow = useCallback(async () => {
    if (eodRunning) return;
    setEodRunning(true);
    const today = todayStr();

    setEodSteps({
      quotes: { status: 'running', note: '正在拉取最新收盘价…' },
      audit: { status: 'idle', note: '待执行' },
      snapshot: { status: 'idle', note: '待执行' },
      brief: { status: 'idle', note: '待执行' },
      vault: { status: 'idle', note: '待执行' },
    });

    try {
      await Promise.allSettled([
        handleRefreshRef.current(true),
        triggerStrategySnapshot(),
      ]);
      setEodSteps(prev => ({
        ...prev,
        quotes: { status: 'done', note: '收盘价与前复权K线已同步' },
        audit: { status: 'running', note: '正在核查未平T与隔夜仓…' },
      }));
    } catch (_) {
      setEodSteps(prev => ({
        ...prev,
        quotes: { status: 'warn', note: '使用本地最新缓存价格继续' },
        audit: { status: 'running', note: '正在核查未平T与隔夜仓…' },
      }));
    }

    const posCheck = inspectPostMarketPositions({
      pool: poolRef.current || [],
      tailActives: tailActivesRef.current || [],
      tradeLogs: tradeLogsRef.current || [],
      availableCash: cashRef.current || 0,
      allowedCapPct: allowedCapRef.current ?? 80,
      date: today,
    });
    const unclosedCnt = posCheck.unclosedTList.length;
    const tailCnt = posCheck.overnightTailList.length;
    const holOver = posCheck.holidayGuard?.isYellowCard;
    setEodSteps(prev => ({
      ...prev,
      audit:
        unclosedCnt > 0
          ? { status: 'warn', note: `发现 ${unclosedCnt} 只未平T仓${holOver ? ' + 节前超限' : ''}` }
          : holOver
          ? { status: 'warn', note: `🟨 节前仓位超限 ${posCheck.holidayGuard.excessPct}%` }
          : { status: 'done', note: tailCnt > 0 ? `T仓清零 · 尾盘隔夜${tailCnt}只` : '全部T仓已清零无滞留' },
      snapshot: { status: 'running', note: '正在写入收盘净值快照…' },
    }));

    const snapRes = buildPostMarketSnapshot({
      date: today,
      pool: poolRef.current || [],
      tailActives: tailActivesRef.current || [],
      availableCash: cashRef.current || 0,
      initialCapital: initCapRef.current || 100000,
      prevSnapshots: snapshotsRef.current || [],
    });
    setSnapshots(snapRes.nextSnapshots);
    snapshotsRef.current = snapRes.nextSnapshots;
    setEodSteps(prev => ({
      ...prev,
      snapshot: { status: 'done', note: `总资产 ¥${money(snapRes.snapshot.total)} (${snapRes.snapshot.rate}%)` },
      brief: { status: 'running', note: '正在生成复盘与明日预案…' },
    }));

    const todayLogs = (tradeLogsRef.current || []).filter(l => l && l.date === today);
    const liveGate = MKT?.gate
      ? { level: MKT.gate.level, text: String(MKT.gate.title || '').replace(/<[^>]+>/g, '') }
      : null;
    const marketEnv = wbLatestRef.current?.env || liveGate || { level: 'OK', text: '大盘常态震荡' };

    let coachRes = null;
    if (todayLogs.length > 0) {
      try {
        coachRes = await fetchCoachReview({
          trades: todayLogs,
          date: today,
          marketEnv,
          mode: 'rule',
        });
      } catch (_) {
        coachRes = null;
      }
    }

    const briefRes = buildEodBriefMarkdown({
      date: today,
      snapshot: snapRes.snapshot,
      deltaInfo: snapRes.deltaInfo,
      todayLogs,
      pool: poolRef.current || [],
      wbLatest: wbLatestRef.current,
      positionCheck: posCheck,
      marketEnv,
      allowedCapPct: allowedCapRef.current ?? 80,
      coachReview: coachRes,
    });

    const draftArchive = {
      date: today,
      archivedAt: nowTimeHHMM(),
      snapshot: snapRes.snapshot,
      deltaInfo: snapRes.deltaInfo,
      tradeCount: todayLogs.length,
      unclosedCount: unclosedCnt,
      overnightTailCount: tailCnt,
      disciplineScore: briefRes.disciplineScore,
      grade: briefRes.grade,
      todayRealizedNet: briefRes.todayRealizedNet,
      frictionLoss: briefRes.frictionLoss,
      leadingReview: briefRes.leadingReview,
      holidayAudit: briefRes.holidayAudit,
      briefMarkdown: briefRes.briefMarkdown,
      vaultSynced: false,
    };

    const prelimArchives = [
      draftArchive,
      ...(eodArchivesRef.current || []).filter(a => a && a.date !== today),
    ].slice(0, 30);
    setEodArchives(prelimArchives);
    eodArchivesRef.current = prelimArchives;

    const leadStepHint =
      briefRes.leadingReview?.totalCount > 0
        ? ` · 先导命中 ${briefRes.leadingReview.hitCount}/${briefRes.leadingReview.totalCount}`
        : '';
    setEodSteps(prev => ({
      ...prev,
      brief: { status: 'done', note: `纪律 ${briefRes.disciplineScore}分${leadStepHint} · 简报已出炉` },
      vault: { status: 'running', note: '正在落盘独立云金库…' },
    }));

    const vaultRes = await performVaultSync(false, false, {
      snapshots: snapRes.nextSnapshots,
      eodArchives: prelimArchives,
    });
    const syncedOk = Boolean(vaultRes && vaultRes.ok);
    const finalArchive = { ...draftArchive, vaultSynced: syncedOk };
    const finalArchives = [
      finalArchive,
      ...(eodArchivesRef.current || []).filter(a => a && a.date !== today),
    ].slice(0, 30);
    setEodArchives(finalArchives);
    eodArchivesRef.current = finalArchives;
    saveEodArchives(finalArchives);

    setEodSteps(prev => ({
      ...prev,
      vault: syncedOk
        ? { status: 'done', note: '已同步专属云金库' }
        : { status: 'warn', note: '已存浏览器本地' },
    }));

    setEodRunning(false);
    toastOk(`🏁 今日 15:05 收盘归档完成！净值 ¥${money(snapRes.snapshot.total)}，纪律评分 ${briefRes.disciplineScore}/100`);
  }, [eodRunning, performVaultSync]);

  /* 一键将收盘未平T仓确认为「做T做反变加仓」并结转隔夜持仓 */
  const handleMarkOvernightT = useCallback((unclosedItem) => {
    if (!unclosedItem) return;
    const today = todayStr();
    const code6 = String(unclosedItem.code || '').padStart(6, '0');

    const nextPool = (poolRef.current || []).map(s => {
      if (String(s.code).padStart(6, '0') === code6) {
        return { ...s, unclosedTQty: 0, ignoreTailTDate: today };
      }
      return s;
    });
    setPool(nextPool);
    poolRef.current = nextPool;

    let tagged = false;
    const nextLogs = (tradeLogsRef.current || []).map(lg => {
      if (
        !tagged &&
        lg &&
        lg.date === today &&
        (String(lg.code || '').padStart(6, '0') === code6 || String(lg.stock || '').includes(code6)) &&
        (+lg.buy > 0 && !(+lg.sell > 0))
      ) {
        tagged = true;
        const tags = Array.from(new Set([...(lg.mistakeTags || []), 't_to_add']));
        return {
          ...lg,
          plan: '计划外',
          mistakeTags: tags,
          disciplineScore: Math.max(20, (lg.disciplineScore || 90) - 20),
          reflection: lg.reflection
            ? `${lg.reflection}；[收盘核查] 日内T仓未平被动过夜变加仓`
            : '[15:05收盘核查] 正T买入后未在收盘前卖出，构成做T变加仓，明日早盘冲高优先减出',
        };
      }
      return lg;
    });
    setTradeLogs(nextLogs);
    tradeLogsRef.current = nextLogs;

    toastWarn(`🏷️ 已将【${unclosedItem.name}】记入「做T做反变加仓」并结转隔夜持仓，正在刷新收盘简报…`);
    setTimeout(() => handleRunEodWorkflow(), 80);
  }, [handleRunEodWorkflow]);

  /* 盘中 10 秒全持仓+尾盘极轻量盯盘（单次腾讯批量行情 ~2KB 守护全持仓止损，聚焦页同时刷新五档与分时） */
  useEffect(() => {
    if (!canEnterWorkbench || !fastRefresh) return undefined;
    let inFlight = false;
    const timer = setInterval(async () => {
      if (inFlight || !isAShareLiveWatchNow()) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      const tab = activeTabRef.current;
      const currentPool = poolRef.current || [];
      const currentTail = tailActivesRef.current || [];
      if (!currentPool.length && !currentTail.length) return;

      const focusCode = activeStockCodeRef.current;
      const focusTarget =
        tab === 'tabConsole'
          ? (focusCode && currentPool.find((s) => String(s.code).padStart(6, '0') === String(focusCode).padStart(6, '0'))) || currentPool[0]
          : null;
      const needFocusRt = Boolean(focusTarget && (focusTarget.p || 'rt') === 'rt');

      const heldPoolItems = currentPool.filter((s) => (+s.shares || 0) > 0);
      const activeTailItems = currentTail.filter((t) => t && t.status !== 'closed' && (+t.shares || 0) > 0);
      const batchTcodes = Array.from(
        new Set([
          ...heldPoolItems.map((s) => s.tcode || tcodeFromCode(String(s.code || '').padStart(6, '0'))),
          ...activeTailItems.map((t) => t.tcode || tcodeFromCode(String(t.code || '').padStart(6, '0'))),
        ].filter(Boolean))
      );

      if (!needFocusRt && !batchTcodes.length) return;

      inFlight = true;
      try {
        const [focusOk, qMap] = await Promise.all([
          needFocusRt ? refreshSingleFastRt(focusTarget).then(() => true).catch(() => false) : Promise.resolve(false),
          batchTcodes.length ? fetchQuotes(batchTcodes).catch(() => null) : Promise.resolve(null),
        ]);

        let updatedAny = Boolean(focusOk);
        const nextPool = currentPool.map((item) => {
          if (focusOk && focusTarget && item.code === focusTarget.code) {
            return { ...focusTarget };
          }
          if (qMap) {
            const tc = item.tcode || tcodeFromCode(String(item.code || '').padStart(6, '0'));
            const q = tc ? qMap[tc] : null;
            if (q && (+q.price > 0 || +q.prevClose > 0)) {
              updatedAny = true;
              return {
                ...item,
                price: +q.price > 0 ? +q.price : item.price,
                prevClose: +q.prevClose > 0 ? +q.prevClose : item.prevClose,
                open: +q.open > 0 ? +q.open : item.open,
                high: +q.high > 0 ? +q.high : item.high,
                low: +q.low > 0 ? +q.low : item.low,
                avg: +q.avg > 0 ? +q.avg : item.avg,
              };
            }
          }
          return item;
        });

        let nextTail = currentTail;
        if (qMap && activeTailItems.length) {
          nextTail = currentTail.map((t) => {
            const tc = t.tcode || tcodeFromCode(String(t.code || '').padStart(6, '0'));
            const q = tc ? qMap[tc] : null;
            if (q && (+q.price > 0 || +q.prevClose > 0)) {
              updatedAny = true;
              return {
                ...t,
                tcode: tc,
                price: +q.price > 0 ? +q.price : +q.prevClose,
                prevClose: +q.prevClose || t.prevClose,
              };
            }
            return t;
          });
          setTailActives(nextTail);
          tailActivesRef.current = nextTail;
        }

        if (updatedAny) {
          const poolCodes = new Set(nextPool.map((s) => String(s.code || '').replace(/\D/g, '').padStart(6, '0')));
          const tailForAlerts = nextTail
            .filter((t) => t && t.status !== 'closed' && (+t.shares || 0) > 0)
            .filter((t) => !poolCodes.has(String(t.code || '').replace(/\D/g, '').padStart(6, '0')))
            .map((t) => ({ ...t, manual: { ...(t.manual || {}), stop: +t.stop > 0 ? +t.stop : undefined } }));
          const mergedAlerts = tailForAlerts.length ? [...nextPool, ...tailForAlerts] : nextPool;

          checkPriceAlerts(mergedAlerts);
          checkIntradayAnomalies(
            focusOk && focusTarget
              ? [focusTarget, ...nextPool.filter((s) => (+s.shares || 0) > 0 && s.code !== focusTarget.code), ...tailForAlerts]
              : [...nextPool.filter((s) => (+s.shares || 0) > 0), ...tailForAlerts]
          );
          setPool(nextPool);
          poolRef.current = nextPool;
          lastSuccessStamp.current = Date.now();
          setQuoteStamp(getCNClock().timeStr);
          setIsStale(false);
        }
      } catch (_) {
      } finally {
        inFlight = false;
      }
    }, 10000);
    return () => clearInterval(timer);
  }, [canEnterWorkbench, fastRefresh]);

  /* 定时任务与生命周期（含手机主屏 App 从后台切回前台秒级自动同步行情） */
  useEffect(() => {
    if (!canEnterWorkbench) return undefined;
    updateClockRef.current();
    const clockTimer = setInterval(() => updateClockRef.current(), 1000);
    const staleTimer = setInterval(() => {
      const diffMin = (Date.now() - lastSuccessStamp.current) / 60000;
      setIsStale(diffMin > 3);
    }, 5000);

    syncRemoteTradeCalendar();

    const autoRefreshTimer = setInterval(() => {
      const now = new Date();
      const { mins } = getCNClock(now);
      if (isAShareLiveWatchNow(now) || (isAShareTradeDay(now) && mins >= 905 && mins <= 920)) {
        handleRefreshRef.current(true);
      }
    }, 60000);

    const handleVisibilityResume = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        updateClockRef.current();
        if (Date.now() - lastSuccessStamp.current >= 15000) {
          handleRefreshRef.current(true);
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityResume);
    window.addEventListener('pageshow', handleVisibilityResume);

    return () => {
      clearInterval(clockTimer);
      clearInterval(staleTimer);
      clearInterval(autoRefreshTimer);
      document.removeEventListener('visibilitychange', handleVisibilityResume);
      window.removeEventListener('pageshow', handleVisibilityResume);
    };
  }, [canEnterWorkbench]);

  /* 支持手机桌面图标长按「15:05 收盘归档」快捷方式直达并自动拉起归档弹窗 */
  useEffect(() => {
    if (canEnterWorkbench && !eodShortcutHandledRef.current && query?.eod === '1') {
      eodShortcutHandledRef.current = true;
      setEodModalOpen(true);
    }
  }, [canEnterWorkbench, query]);

  /* ================= 2. 用户操作交互 ================= */
  const handleUpdateStock = (updated) => {
    setPool(prev => prev.map(s => s.code === updated.code ? updated : s));
  };

  const handleRemoveStock = (indexOrCode, options = {}) => {
    const { skipConfirm = false, silentToast = false } = options || {};
    const curList = poolRef.current || pool || [];
    const idx =
      typeof indexOrCode === 'number'
        ? indexOrCode
        : curList.findIndex(st => String(st.code || '').padStart(6, '0') === String(indexOrCode || '').padStart(6, '0'));
    const s = idx >= 0 ? curList[idx] : null;
    if (!s) return;
    const holdWarning = +s.shares > 0 ? `（当前仍有 ${s.shares} 股实盘持仓记录）` : '';
    if (skipConfirm || window.confirm(`确定要将 ${s.name} (${s.code}) 从自选池移除吗？${holdWarning}`)) {
      const code6 = String(s.code || '').padStart(6, '0');
      setPool(prev => {
        const next = prev.filter(item => String(item.code || '').padStart(6, '0') !== code6);
        poolRef.current = next;
        return next;
      });
      if (!silentToast) toast(`✓ 已将 ${s.name || code6} (${code6}) 移出自选池`, 'info');
    }
  };

  const handleAddBlank = () => {
    setQuickSearchOpen(true);
  };

  const handleResetDefault = () => {
    if (window.confirm('确定要恢复默认股票数据吗？这将覆盖当前自选池。')) {
      const resetPool = JSON.parse(JSON.stringify(DEFAULT_POOL));
      const defaultCost = resetPool.reduce((acc, s) => acc + (+s.shares || 0) * (+s.cost || 0), 0);
      setPool(resetPool);
      setAvailableCash(Math.max(0, Math.round((initialCapital - defaultCost) * 100) / 100));
      toastOk('已恢复默认自选持仓数据并同步可用现金');
      setTimeout(() => handleRefreshRef.current(true), 120);
    }
  };

  const handleSaveLocal = () => {
    performVaultSync(false, true);
  };

  const handleAddStockByQuery = async (qStr, meta = null, options = {}) => {
    const { jumpToTrade = true, silentToast = false, fromSearchBox = false } = options || {};
    const queryClean = String(qStr || '').trim();
    if (!queryClean) return null;

    try {
      const resolved = await resolveStockInput(queryClean);
      if (resolved.status === 'multiple') {
        if (fromSearchBox) {
          setDbStatus(`找到 ${resolved.candidates.length} 个匹配结果，请点击下方候选按钮加入自选：`);
          return { status: 'multiple', candidates: resolved.candidates };
        }
        resolved.candidate = resolved.candidates[0];
      }

      const cand = resolved.candidate;
      const code6 = String(cand.code || '').padStart(6, '0');
      const curList = poolRef.current || [];
      const nextStopPx = meta?.stopPrice > 0 ? Number((+meta.stopPrice).toFixed(2)) : 0;
      if (curList.some(s => String(s.code).padStart(6, '0') === code6)) {
        if (nextStopPx > 0 || meta?.strategyTag) {
          setPool(prev => {
            const updated = prev.map(st => {
              if (String(st.code).padStart(6, '0') !== code6) return st;
              return {
                ...st,
                ...(nextStopPx > 0 ? { stopPrice: nextStopPx } : {}),
                ...(meta?.targetPrice > 0 ? { tp1: Number((+meta.targetPrice).toFixed(2)) } : {}),
                ...(meta?.targetPrice2 > 0 ? { tp2: Number((+meta.targetPrice2).toFixed(2)) } : {}),
                ...(meta?.strategyTag ? { strategyTag: meta.strategyTag } : {}),
                ...(meta?.strategy ? { planStrategy: meta.strategy } : {}),
                ignitionMeta: { ...(st.ignitionMeta || {}), ...(meta || {}) },
              };
            });
            poolRef.current = updated;
            return updated;
          });
          if (!silentToast && nextStopPx > 0) {
            toastOk(`🛡️ 已同步【${cand.name || code6}】硬止损线 ¥${nextStopPx.toFixed(2)}！`);
          }
        } else if (!jumpToTrade && !silentToast) {
          toastWarn(`${cand.name || code6} 已在自选池中`);
        }
        if (jumpToTrade) {
          handleSelectStock(code6);
        }
        return { status: 'exists', code: code6 };
      }

      const seedPx = Math.max(0, +(meta?.refPrice || meta?.price || 0));
      const realMetaOpen = Number(meta?.open) > 0 ? Number(meta.open) : 0;
      const cnToday = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      const rawSigDate = String(meta?.signalDate || '').trim().slice(0, 10);
      const resolvedSigDate = /^\d{4}-\d{2}-\d{2}$/.test(rawSigDate)
        ? rawSigDate
        : meta?.strategy
        ? cnToday
        : '';
      const enrichedMeta =
        meta && (meta.strategy === 'ignition' || meta.strategy === 'bottom' || meta.refPrice || meta.stopPrice)
          ? { ...meta, ...(resolvedSigDate ? { signalDate: resolvedSigDate } : {}) }
          : null;
      const newStock = {
        name: cand.name || meta?.name || code6,
        code: code6,
        tcode: cand.tcode || tcodeFromCode(code6),
        prevClose: seedPx,
        open: realMetaOpen,
        high: seedPx,
        low: seedPx,
        price: seedPx,
        avg: seedPx,
        vr: 1,
        ma5: null,
        ma10: null,
        ma20: null,
        shares: 0,
        cost: 0,
        cap: 0,
        ...(resolvedSigDate ? { signalDate: resolvedSigDate } : {}),
        ...(nextStopPx > 0 ? { stopPrice: nextStopPx } : {}),
        ...(meta?.targetPrice > 0 ? { tp1: Number((+meta.targetPrice).toFixed(2)) } : {}),
        ...(meta?.targetPrice2 > 0 ? { tp2: Number((+meta.targetPrice2).toFixed(2)) } : {}),
        tier: meta?.tier || 'short',
        p: 'day',
        ...(meta?.strategyTag ? { strategyTag: meta.strategyTag } : {}),
        ...(meta?.strategy ? { planStrategy: meta.strategy } : {}),
        ...(enrichedMeta ? { ignitionMeta: enrichedMeta } : {}),
      };

      const optimisticNext = [...curList, newStock];
      poolRef.current = optimisticNext;
      setPool(prev => (prev.some(st => String(st.code).padStart(6, '0') === code6) ? prev : [...prev, newStock]));

      if (jumpToTrade) {
        handleSelectStock(code6);
      } else {
        setActiveStockCode(code6);
      }

      if (!silentToast) {
        toastOk(
          nextStopPx > 0
            ? `🛡️ 已将 ${newStock.name} (${code6}) 带硬止损线 ¥${nextStopPx.toFixed(2)} 加入作战池！`
            : `✓ 已将 ${newStock.name} (${code6}) 加入自选池！`
        );
      }

      // 后台异步拉取实时行情、前复权均线与板块估值，绝不阻塞按钮点击响应且零竞态覆盖
      (async () => {
        const working = { ...newStock };
        try {
          await loadStock(working);
          await loadChart(working, true);
          await loadResearch(working, false);
          setPool(prev => {
            const merged = prev.map(st => {
              if (String(st.code).padStart(6, '0') !== code6) return st;
              return {
                ...working,
                shares: st.shares ?? working.shares,
                cost: st.cost ?? working.cost,
                cap: st.cap ?? working.cap,
                stopPrice: st.stopPrice || working.stopPrice || 0,
                tp1: st.tp1 || working.tp1 || 0,
                tp2: st.tp2 || working.tp2 || 0,
                entryDate: st.entryDate || working.entryDate || '',
                initialCost: st.initialCost || working.initialCost || 0,
                tier: st.tier || working.tier,
                poolTag: st.poolTag || working.poolTag,
                strategyTag: st.strategyTag || working.strategyTag,
                planStrategy: st.planStrategy || working.planStrategy,
                ignitionMeta: st.ignitionMeta || working.ignitionMeta,
                memo: st.memo || working.memo,
                unclosedTQty: st.unclosedTQty ?? working.unclosedTQty,
                ignoreTailTDate: st.ignoreTailTDate || working.ignoreTailTDate,
              };
            });
            poolRef.current = merged;
            return merged;
          });
          setDbStatus(`已同步 ${working.name} (${code6}) 实时行情${working._maOk ? '与前复权均线' : ''}`);
        } catch (err) {
          setDbStatus(`已加入 ${code6}，实时行情稍后重试同步（${err.message}）`);
        }
      })();

      return { status: 'added', stock: newStock, code: code6 };
    } catch (e) {
      toastErr('添加标的失败：' + e.message);
      return null;
    }
  };

  const handleBatchAdd = (list, poolTag) => {
    const curList = poolRef.current || [];
    const currentCodes = new Set(curList.map(s => String(s?.code || '').padStart(6, '0')));
    const toAdd = (list || []).filter(r => r && !currentCodes.has(String(r.code).padStart(6, '0')));
    if (!toAdd.length) {
      toastWarn('所选标的均已在自选池中');
      return;
    }

    const newItems = toAdd.map(r => {
      const code6 = String(r.code).padStart(6, '0');
      const tcode = r.tcode || tcodeFromCode(code6);
      const px = +(r.price || 10);
      return {
        name: r.name || code6,
        code: code6,
        tcode,
        prevClose: px,
        open: px,
        high: px,
        low: px,
        price: px,
        avg: px,
        vr: r.volRatio || 1.2,
        ma5: px,
        ma10: px,
        ma20: px,
        shares: 0,
        cost: 0,
        cap: r.totalCap || 0,
        tier: poolTag === '短线' ? 'short' : 'long',
        poolTag,
        p: 'day',
      };
    });

    const nextPool = [...curList, ...newItems];
    poolRef.current = nextPool;
    setPool(prev => {
      const seen = new Set(prev.map(s => String(s?.code || '').padStart(6, '0')));
      const filtered = newItems.filter(it => !seen.has(it.code));
      return [...prev, ...filtered];
    });
    toastOk(`✓ 成功将 ${newItems.length} 只${poolTag}标的并入自选池！`);
    if (newItems.length === 1) {
      handleSelectStock(newItems[0].code);
    }
    setTimeout(() => handleRefreshRef.current?.(true), 80);
  };

  /* 买入建仓 / 买入加仓 / 底仓校准 */
  const handleBuyStock = ({
    stock,
    qty,
    buy,
    stopPriceOverride = 0,
    isCalibration = false,
    newCostOverride,
    newSharesOverride,
    overrideConfirmed = false,
    extraMistakeTags = [],
  }) => {
    if (!stock) return false;

    const code6 = String(stock.code || '').padStart(6, '0');
    const liveStock = (poolRef.current || []).find((s) => String(s.code || '').padStart(6, '0') === code6) || stock;

    if (isCalibration) {
      const sVal = parseInt(newSharesOverride, 10);
      const cVal = parseFloat(newCostOverride);
      const newShares = isNaN(sVal) || sVal < 0 ? 0 : sVal;
      const newCost = isNaN(cVal) || cVal < 0 ? 0 : Math.round(cVal * 100) / 100;
      const prevShares = +liveStock.shares || 0;
      const lifecyclePatch = newShares === 0
        ? { entryDate: '', initialCost: 0, unclosedTQty: 0 }
        : prevShares === 0
          ? { entryDate: liveStock.entryDate || todayStr(), initialCost: newCost }
          : {};
      handleUpdateStock({ ...liveStock, shares: newShares, cost: newCost, ...lifecyclePatch });
      toastOk(`✅ 已成功校准【${liveStock.name}】底仓：${newShares} 股，成本均价 ¥${f2(newCost)}（底仓校准不扣减可用现金）`);
      return true;
    }

    if (tiltState?.isLocked) {
      toastErr('🔒 防上头熔断保护中：已拦截新开仓/加仓买单（卖出止损与倒T不受影响）');
      return false;
    }

    const oldShares = liveStock.shares || 0;
    const oldCost = liveStock.cost || 0;
    const buyQty = Math.max(0, parseInt(qty, 10) || 0);
    const buyPx = Math.max(0, parseFloat(buy) || 0);

    if (buyQty <= 0 || buyPx <= 0) {
      toastErr('请输入有效的买入股数与买入价格');
      return false;
    }
    if (!isValidAShareLot(buyQty)) {
      toastErr('❌ 买入股数必须为 100 股整数倍（A股整手物理规则）');
      return false;
    }

    const buyAmt = Math.round((buyQty * buyPx) * 100) / 100;
    const fee = calculateAShareFees({ side: 'buy', buyAmt }).buyFee;
    const totalOutflow = Math.round((buyAmt + fee) * 100) / 100;
    if (totalOutflow > cash + 0.01) {
      toastErr(`❌ 可用现金不足（硬拦截）：本次含费需 ¥${money(totalOutflow)}，当前可用现金 ¥${money(cash)}。请先在现金栏校准银证转入资金后再下单`);
      return false;
    }

    let calcStop = 0;
    try { calcStop = calc(liveStock)?.slA || 0; } catch (_) {}
    const lockedStopPx = Math.round(
      (+(stopPriceOverride || liveStock.stopPrice || liveStock.manual?.stop || liveStock.ignitionMeta?.stopPrice || calcStop || 0)) * 100
    ) / 100;
    const discGuard = evaluatePreTradeDisciplineGuard({
      stock: liveStock,
      buyAmt,
      totalAssets,
      currentMktVal: marketValue,
      allowedCapPct: appAllowedCapPct,
      posRules,
      stopPrice: lockedStopPx,
    });
    if (!overrideConfirmed && discGuard.needsConfirm) {
      if (!window.confirm(discGuard.confirmText)) {
        return false;
      }
    }
    const mergedOverrideTags = Array.from(new Set([...(extraMistakeTags || []), ...(discGuard.violationTags || [])]));

    setAvailableCash(prev => Math.max(0, Math.round((prev - totalOutflow) * 100) / 100));

    const newShares = oldShares + buyQty;
    const totalCapital = oldShares * oldCost + buyAmt + fee;
    const newCost = Math.round((totalCapital / newShares) * 100) / 100;
    const isInitial = oldShares === 0;
    const dirName = isInitial ? '买入建仓' : '买入加仓';

    const audit = auditTradeExecution({
      stock: liveStock,
      code: liveStock.code,
      dir: dirName,
      buy: buyPx,
      sell: 0,
      qty: buyQty,
      net: -fee,
      plan: '自动判定',
      extraMistakeTags: mergedOverrideTags,
      prevLogs: tradeLogs,
      wbLatest,
      poolList: pool,
      tailActives,
      currentMktVal: marketValue,
      allowedCapPct: appAllowedCapPct,
      totalAssets,
    });

    const holAuditSuffix =
      audit.mistakeTags?.includes('pre_holiday_overcap') && audit.postBuyPosPct != null
        ? ` [🏮节前超限: 买后仓位 ${audit.postBuyPosPct}% > 上限 ${audit.holidayCapPct}%]`
        : '';

    const frozenOneR = Math.round(Math.max(100, (Number(totalAssets) || 100000) * ((posRules?.riskPerTradePct || 1.5) / 100)) * 100) / 100;
    const newLog = {
      id: Date.now(),
      date: todayStr(),
      time: nowTimeHHMM(),
      code: code6,
      stock: `${liveStock.name} (${liveStock.code})`,
      track: audit.track,
      dir: dirName,
      buy: buyPx,
      sell: 0,
      qty: buyQty,
      gross: 0,
      fee,
      net: -fee,
      oneRAmount: frozenOneR,
      plan: audit.plan,
      basis: audit.basis,
      mistakeTags: audit.mistakeTags,
      postBuyPosPct: audit.postBuyPosPct,
      holidayCapPct: audit.holidayCapPct,
      preHolidayContext: audit.preHolidayContext,
      systemBenchmark: audit.systemBenchmark,
      alphaNet: audit.alphaNet,
      buyDevPct: audit.buyDevPct,
      sellDevPct: audit.sellDevPct,
      disciplineScore: audit.disciplineScore,
      note: (isInitial
        ? `首次建仓 ${buyQty} 股，成交价 ¥${buyPx.toFixed(2)}，扣减现金 ¥${money(totalOutflow)}`
        : `买入加仓 ${buyQty} 股（成交价 ¥${buyPx.toFixed(2)}），持仓增至 ${newShares} 股，均价 ¥${newCost.toFixed(2)}`) + holAuditSuffix
    };

    setTradeLogs(prev => [newLog, ...prev]);
    const prevInitBase = +(liveStock.initialCost || oldCost || 0);
    const nextInitialCost = isInitial
      ? newCost
      : Math.round(((oldShares * prevInitBase + buyAmt + fee) / newShares) * 100) / 100;
    handleUpdateStock({
      ...liveStock,
      shares: newShares,
      cost: newCost,
      entryDate: isInitial ? todayStr() : (liveStock.entryDate || todayStr()),
      initialCost: nextInitialCost,
      ...(lockedStopPx > 0 ? { stopPrice: lockedStopPx } : {}),
    });

    if (isInitial) {
      toastOk(`🎯 【${liveStock.name}】建仓成功！买入 ${buyQty} 股，扣减现金 ¥${money(totalOutflow)}`);
    } else {
      toastOk(`🚀 【${liveStock.name}】加仓成功！总持仓 ${newShares} 股，最新均价 ¥${f2(newCost)}`);
    }
    return true;
  };

  /* 快捷记T提交 */
  const handleConfirmQuickT = ({ stock, dir, action, buy, sell, qty, remainingShares, stopPriceOverride = 0, overrideTags = [] }) => {
    const isDirectSell = action === 'sell' || dir === '直接卖出' || dir === '清仓卖出';
    const isDirectBuy = action === 'buy' || dir === '直接买入' || dir === '买入建仓' || dir === '买入加仓';
    const qNum = Math.max(0, parseInt(qty, 10) || 0);
    const buyPx = Math.max(0, Number(buy) || 0);
    const sellPx = Math.max(0, Number(sell) || 0);

    if (stock?.isTailActive && !stock?.inPool && !isDirectSell) {
      toastErr('🚫 尾盘隔夜快刀独立仓仅支持直接卖出兑现，禁止正T/倒T/加仓串味');
      return;
    }

    if (isDirectSell && stock?.isTailActive && stock?.tailActiveId) {
      const hitAct = (tailActives || []).find(t => t && t.id === stock.tailActiveId);
      if (hitAct) {
        handleExecTailExit(hitAct, sellPx, qNum);
        setQuickTModal({ open: false, stock: null });
        return;
      }
    }

    if (isDirectBuy) {
      const ok = handleBuyStock({ stock, qty, buy, stopPriceOverride, overrideConfirmed: true, extraMistakeTags: overrideTags });
      if (ok !== false) {
        setQuickTModal({ open: false, stock: null });
      }
      return;
    }

    if (!isDirectSell && dir === '正T' && tiltState?.isLocked) {
      toastErr('🔒 防上头熔断保护中：已拦截正T低吸，熔断期仅允许直接卖出减仓或倒T高抛');
      return;
    }

    const code6 = String(stock.code || '').padStart(6, '0');
    const liveStock = (poolRef.current || []).find((s) => String(s.code || '').padStart(6, '0') === code6) || stock;
    const todayTCheck = getTodayTStatus(liveStock, tradeLogs);

    if (isDirectSell) {
      if ((liveStock.shares || 0) > 0 && (todayTCheck.sellableShares <= 0 || qNum > todayTCheck.sellableShares)) {
        toastErr(`❌ 受 A 股 T+1 交易制度硬约束，今日可用可卖底仓仅 ${todayTCheck.sellableShares} 股`);
        return;
      }
    } else {
      if (!isValidAShareLot(qNum)) {
        toastErr('❌ 做T股数必须为 100 股整数倍');
        return;
      }
      if (todayTCheck.sellableShares <= 0 || qNum > todayTCheck.sellableShares) {
        toastErr(`❌ 受 A 股 T+1 交易制度硬约束，今日可用可卖底仓仅 ${todayTCheck.sellableShares} 股，无法完成 ${dir} 闭环`);
        return;
      }
    }

    // 统一全站 A 股费用核算，保证 gross - fee === net 严格自洽
    const sellFee = calculateAShareFees({ side: 'sell', sellAmt: sellPx * qNum }).sellFee;
    const roundFee = calculateAShareFees({ side: 'round', buyAmt: buyPx * qNum, sellAmt: sellPx * qNum }).totalFee;
    const finalFee = isDirectSell ? sellFee : roundFee;
    const gross = Math.round(((sellPx - buyPx) * qNum) * 100) / 100;
    const finalNet = Math.round((gross - finalFee) * 100) / 100;
    const updatedCostT = !isDirectSell && (liveStock.shares || 0) > 0
      ? Math.round((((liveStock.cost * liveStock.shares) - finalNet) / liveStock.shares) * 100) / 100
      : 0;

    const audit = auditTradeExecution({
      stock: liveStock,
      code: liveStock.code,
      dir,
      buy: buyPx,
      sell: sellPx,
      qty: qNum,
      net: finalNet,
      plan: '自动判定',
      extraMistakeTags: overrideTags,
      prevLogs: tradeLogs,
      wbLatest,
      poolList: pool,
      totalAssets,
    });

    const frozenOneR = Math.round(Math.max(100, (Number(totalAssets) || 100000) * ((posRules?.riskPerTradePct || 1.5) / 100)) * 100) / 100;
    const newLog = {
      id: Date.now(),
      date: todayStr(),
      time: nowTimeHHMM(),
      code: code6,
      stock: `${liveStock.name} (${liveStock.code})`,
      track: audit.track,
      dir,
      buy: buyPx,
      sell: sellPx,
      qty: qNum,
      gross,
      fee: finalFee,
      net: finalNet,
      oneRAmount: frozenOneR,
      plan: audit.plan,
      basis: audit.basis,
      mistakeTags: audit.mistakeTags,
      systemBenchmark: audit.systemBenchmark,
      alphaNet: audit.alphaNet,
      buyDevPct: audit.buyDevPct,
      sellDevPct: audit.sellDevPct,
      disciplineScore: audit.disciplineScore,
      note: isDirectSell
        ? `${dir} ${qNum} 股（卖出价 ¥${sellPx.toFixed(2)}，成本 ¥${buyPx.toFixed(2)}），净落袋 ¥${finalNet >= 0 ? '+' : ''}${finalNet.toFixed(2)}`
        : `快捷做T记入（纪律 ${audit.disciplineScore}分），净套利 ¥${finalNet >= 0 ? '+' : ''}${finalNet.toFixed(2)}`
    };

    setTradeLogs(prev => [newLog, ...prev]);

    if (isDirectSell) {
      const proceeds = Math.round((sellPx * qNum - sellFee) * 100) / 100;
      setAvailableCash(prev => Math.round((prev + proceeds) * 100) / 100);

      const rem = remainingShares !== undefined ? remainingShares : Math.max(0, (liveStock.shares || 0) - qNum);
      const updatedCost = rem === 0 ? 0 : liveStock.cost;
      handleUpdateStock({
        ...liveStock,
        shares: rem,
        cost: updatedCost,
        ...(rem === 0 ? { entryDate: '', initialCost: 0, unclosedTQty: 0 } : {}),
      });
      toastOk(`✓ 卖出成功：回笼现金 ¥${money(proceeds)}，净盈亏 ${finalNet >= 0 ? '+' : ''}¥${finalNet.toFixed(2)}，剩余 ${rem} 股`);
    } else {
      setAvailableCash(prev => Math.max(0, Math.round((prev + finalNet) * 100) / 100));
      if (liveStock.shares > 0 && updatedCostT > 0) {
        handleUpdateStock({ ...liveStock, cost: updatedCostT });
      }
      toastOk(`✓ 做T记录已入账（纪律 ${audit.disciplineScore}分）！净套利 ${finalNet >= 0 ? '+' : ''}¥${finalNet.toFixed(2)} 已计入可用现金`);
    }

    setQuickTModal({ open: false, stock: null });
  };

  /* 尾盘潜伏建仓 */
  const handleExecTailBuy = (cand, buyPx, buyQty, extraOverrideTags = []) => {
    if (tiltState?.isLocked) {
      toastErr('🔒 单日防上头熔断保护中：已拦截尾盘新开仓买入，防止亏损日尾盘博弈加码');
      return;
    }

    const px = Math.max(0, +buyPx || +cand.price || 0);
    const qty = Math.max(0, parseInt(buyQty, 10) || 0);
    if (px <= 0 || qty <= 0) {
      toastErr('请输入有效的尾盘买入价与股数');
      return;
    }
    if (!isValidAShareLot(qty)) {
      toastErr('❌ 尾盘买入股数必须为 100 股整数倍');
      return;
    }

    const tailBuyAmt = Math.round((px * qty) * 100) / 100;
    const buyFee = calculateAShareFees({ side: 'buy', buyAmt: tailBuyAmt }).buyFee;
    const totalOutflow = Math.round((tailBuyAmt + buyFee) * 100) / 100;
    if (totalOutflow > cash + 0.01) {
      toastErr(`❌ 可用现金不足（硬拦截）：尾盘建仓含费需 ¥${money(totalOutflow)}，当前可用现金仅 ¥${money(cash)}。请先校准现金或缩小仓位`);
      return;
    }
    const tailDiscGuard = evaluatePreTradeDisciplineGuard({
      stock: { code: cand.code, name: cand.name, shares: 0, price: px, stop: cand.stop },
      buyAmt: tailBuyAmt,
      totalAssets,
      currentMktVal: marketValue,
      allowedCapPct: appAllowedCapPct,
      posRules,
      stopPrice: cand.stop || 0,
    });
    if (tailDiscGuard.needsConfirm) {
      if (!window.confirm(tailDiscGuard.confirmText)) {
        return;
      }
    }
    setAvailableCash(prev => Math.max(0, Math.round((prev - totalOutflow) * 100) / 100));

    const code6 = String(cand.code || '').padStart(6, '0');
    const activeItem = {
      id: Date.now(),
      code: code6,
      name: cand.name,
      tcode: cand.tcode || tcodeFromCode(code6),
      cost: px,
      price: +cand.price || px,
      shares: qty,
      buyFee,
      status: 'active',
      date: todayStr(),
      tp1: cand.tp1,
      tp2: cand.tp2,
      stop: cand.stop
    };

    setTailActives(prev => [...prev, activeItem]);

    const audit = auditTradeExecution({
      stock: { ...cand, code: code6, tier: 'short' },
      code: code6,
      dir: '尾盘买入',
      track: 'short_swing',
      buy: px,
      sell: 0,
      qty,
      net: -buyFee,
      plan: '自动判定',
      extraMistakeTags: Array.from(
        new Set([
          ...(tailDiscGuard.violationTags || []),
          ...(Array.isArray(extraOverrideTags) ? extraOverrideTags : []),
        ])
      ),
      prevLogs: tradeLogs,
      wbLatest,
      poolList: pool,
      tailActives,
      currentMktVal: marketValue,
      allowedCapPct: appAllowedCapPct,
      totalAssets,
    });

    const tailHolSuffix =
      audit.mistakeTags?.includes('pre_holiday_overcap') && audit.postBuyPosPct != null
        ? ` [🏮节前超限: 买后仓位 ${audit.postBuyPosPct}% > 上限 ${audit.holidayCapPct}%]`
        : '';

    const tailFrozenOneR = Math.round(Math.max(100, (Number(totalAssets) || 100000) * ((posRules?.riskPerTradePct || 1.5) / 100)) * 100) / 100;
    const newLog = {
      id: Date.now(),
      date: todayStr(),
      time: nowTimeHHMM(),
      code: code6,
      stock: `${cand.name} (${code6})`,
      track: 'short_swing',
      dir: '尾盘买入',
      buy: px,
      sell: 0,
      qty,
      gross: 0,
      fee: buyFee,
      net: -buyFee,
      oneRAmount: tailFrozenOneR,
      plan: audit.plan,
      basis: audit.plan === '计划外' && audit.mistakeTags?.includes('pre_holiday_overcap') ? '节前尾盘博弈' : '尾盘SOP信号',
      mistakeTags: audit.mistakeTags,
      postBuyPosPct: audit.postBuyPosPct,
      holidayCapPct: audit.holidayCapPct,
      preHolidayContext: audit.preHolidayContext,
      systemBenchmark: audit.systemBenchmark,
      alphaNet: null,
      buyDevPct: audit.buyDevPct,
      sellDevPct: null,
      disciplineScore: audit.disciplineScore,
      note: `尾盘黑马潜伏建仓 ${qty} 股，扣减现金 ¥${money(totalOutflow)}，次日冲高 ¥${f2(cand.tp1)} 止盈${tailHolSuffix}`
    };

    setTradeLogs(prev => [newLog, ...prev]);
    toastOk(`🚀 【${cand.name}】尾盘建仓 ${qty} 股（扣减现金 ¥${money(totalOutflow)}），次日 09:30~10:00 冲高兑现`);
  };

  /* 尾盘平仓出局（支持全部清仓与部分分批减仓） */
  const handleExecTailExit = (act, sellPx, sellQty = null) => {
    const px = Math.max(0, +sellPx || +act.price || +act.cost || 0);
    const totalSh = Math.max(0, parseInt(act.shares, 10) || 0);
    if (totalSh <= 0) return;
    const reqSh = sellQty !== null && sellQty !== undefined && Number(sellQty) > 0
      ? parseInt(sellQty, 10)
      : totalSh;
    const sh = Math.min(totalSh, Math.max(1, reqSh));
    const remSh = Math.max(0, totalSh - sh);
    const sellFee = calculateAShareFees({ side: 'sell', sellAmt: px * sh }).sellFee;
    const fullBuyFee = act.buyFee != null
      ? +act.buyFee
      : calculateAShareFees({ side: 'buy', buyAmt: (+act.cost || 0) * totalSh }).buyFee;
    const buyFee = remSh === 0
      ? fullBuyFee
      : Math.round((fullBuyFee * (sh / totalSh)) * 100) / 100;
    const remBuyFee = Math.max(0, Math.round((fullBuyFee - buyFee) * 100) / 100);
    const proceeds = Math.round((px * sh - sellFee) * 100) / 100;
    const pnl = Math.round(((px - act.cost) * sh) * 100) / 100;
    const totalFee = Math.round((buyFee + sellFee) * 100) / 100;
    const net = Math.round((pnl - totalFee) * 100) / 100;

    setAvailableCash(prev => Math.round((prev + proceeds) * 100) / 100);
    if (remSh > 0) {
      setTailActives(prev =>
        prev.map(x => (x.id === act.id ? { ...x, shares: remSh, buyFee: remBuyFee } : x))
      );
    } else {
      setTailActives(prev => prev.filter(x => x.id !== act.id));
    }

    const code6 = String(act.code || '').padStart(6, '0');
    const audit = auditTradeExecution({
      stock: { ...act, code: code6, tier: 'short' },
      code: code6,
      dir: '尾盘平仓',
      track: 'short_swing',
      buy: act.cost,
      sell: px,
      qty: sh,
      net,
      plan: '自动判定',
      prevLogs: tradeLogs,
      wbLatest,
      poolList: pool,
      totalAssets,
    });

    const tailExitOneR = Math.round(Math.max(100, (Number(totalAssets) || 100000) * ((posRules?.riskPerTradePct || 1.5) / 100)) * 100) / 100;
    const newLog = {
      id: Date.now(),
      date: todayStr(),
      time: nowTimeHHMM(),
      code: code6,
      stock: `${act.name} (${code6})`,
      track: 'short_swing',
      dir: '尾盘平仓',
      buy: act.cost,
      sell: px,
      qty: sh,
      gross: pnl,
      fee: totalFee,
      net,
      oneRAmount: tailExitOneR,
      plan: audit.plan,
      basis: '尾盘次日交割',
      mistakeTags: audit.mistakeTags,
      systemBenchmark: audit.systemBenchmark,
      alphaNet: audit.alphaNet,
      buyDevPct: audit.buyDevPct,
      sellDevPct: audit.sellDevPct,
      disciplineScore: audit.disciplineScore,
      note: remSh > 0
        ? `隔夜黑马分批兑现 ${sh} 股（剩余 ${remSh} 股），回笼 ¥${money(proceeds)}，本批净收益 ${net >= 0 ? '+' : ''}¥${net.toFixed(2)}`
        : `隔夜黑马平仓回笼 ¥${money(proceeds)}，闭环净收益 ${net >= 0 ? '+' : ''}¥${net.toFixed(2)}`
    };

    setTradeLogs(prev => [newLog, ...prev]);
    toastOk(
      remSh > 0
        ? `✓ 【${act.name}】部分兑现 ${sh} 股（剩 ${remSh} 股），回笼 ¥${money(proceeds)}，净收益 ${net >= 0 ? '+' : ''}¥${net.toFixed(2)}`
        : `✓ 【${act.name}】平仓回笼现金 ¥${money(proceeds)}，隔夜净收益 ${net >= 0 ? '+' : ''}¥${net.toFixed(2)}`
    );
  };

  /* 券商持仓一键对齐底仓（支持新增入池、批量校准股数与成本、可选归零未上榜旧持仓与同步现金） */
  const handleApplyBrokerPositions = ({ items = [], zeroMissingHoldings = false, syncCashValue = null } = {}) => {
    if (!Array.isArray(items) || !items.length) return;
    const itemByCode = new Map();
    items.forEach((it) => {
      const c6 = String(it.code || '').replace(/\D/g, '').padStart(6, '0');
      if (c6 && c6 !== '000000') itemByCode.set(c6, it);
    });

    let addedCnt = 0;
    let updatedCnt = 0;
    let zeroedCnt = 0;
    const curPool = poolRef.current || [];
    const seen = new Set();

    const nextPool = curPool.map((s) => {
      const c6 = String(s.code || '').replace(/\D/g, '').padStart(6, '0');
      seen.add(c6);
      const hit = itemByCode.get(c6);
      if (hit) {
        const prevSh = +s.shares || 0;
        if (prevSh !== hit.shares || Math.abs((+s.cost || 0) - hit.cost) >= 0.005) {
          updatedCnt += 1;
        }
        const lifecyclePatch = hit.shares === 0
          ? { entryDate: '', initialCost: 0, unclosedTQty: 0 }
          : prevSh === 0 && hit.shares > 0
            ? { entryDate: s.entryDate || todayStr(), initialCost: hit.cost }
            : {};
        return {
          ...s,
          name: hit.name && hit.name !== c6 ? hit.name : s.name,
          shares: hit.shares,
          cost: hit.cost,
          price: hit.price > 0 ? hit.price : s.price,
          ...lifecyclePatch,
        };
      }
      if (zeroMissingHoldings && (+s.shares || 0) > 0) {
        zeroedCnt += 1;
        return { ...s, shares: 0, cost: 0, entryDate: '', initialCost: 0, unclosedTQty: 0 };
      }
      return s;
    });

    items.forEach((it) => {
      const c6 = String(it.code || '').replace(/\D/g, '').padStart(6, '0');
      if (!c6 || seen.has(c6)) return;
      addedCnt += 1;
      const px = it.price > 0 ? it.price : (it.cost > 0 ? it.cost : 10);
      nextPool.push({
        code: c6,
        tcode: tcodeFromCode(c6),
        name: it.name || c6,
        price: px,
        prevClose: px,
        open: px,
        high: px,
        low: px,
        avg: px,
        vr: 1.0,
        ma5: px,
        ma10: px,
        ma20: px,
        shares: it.shares,
        cost: it.cost,
        entryDate: it.shares > 0 ? todayStr() : '',
        initialCost: it.shares > 0 ? it.cost : 0,
        cap: 0,
        tier: 'long',
        poolTag: '稳健',
        p: 'day',
      });
    });

    setPool(nextPool);
    poolRef.current = nextPool;
    if (syncCashValue !== null && Number.isFinite(Number(syncCashValue)) && Number(syncCashValue) >= 0) {
      setAvailableCash(Math.round(Number(syncCashValue) * 100) / 100);
    }
    toastOk(
      `✅ 券商持仓对齐完成：校准 ${updatedCnt} 只，新增 ${addedCnt} 只${zeroedCnt ? `，归零 ${zeroedCnt} 只` : ''}${syncCashValue !== null ? `，可用现金同步为 ¥${money(syncCashValue)}` : ''}`
    );
    if (addedCnt > 0) {
      setTimeout(() => handleRefreshRef.current?.(true), 120);
    }
  };

  /* 券商交割单批量导入台账（自动补齐纪律评分并按时间倒序合并） */
  const handleApplyBrokerTrades = (records = []) => {
    if (!Array.isArray(records) || !records.length) return;
    const baseId = Date.now();
    const enriched = records.map((r, idx) => {
      const code6 = String(r.code || '').replace(/\D/g, '').padStart(6, '0');
      const matched = (poolRef.current || []).find((s) => String(s.code || '').padStart(6, '0') === code6) || null;
      const audit = auditTradeExecution({
        stock: matched,
        stockText: r.stock,
        code: code6,
        dir: r.dir,
        buy: r.buy || 0,
        sell: r.sell || 0,
        qty: r.qty || 0,
        net: r.net || 0,
        plan: '自动判定',
        prevLogs: tradeLogsRef.current || [],
        wbLatest,
        poolList: poolRef.current || [],
        tailActives: tailActivesRef.current || [],
        totalAssets,
        date: r.date,
      });
      return {
        id: baseId + idx,
        date: r.date,
        time: r.time || '10:00',
        code: code6,
        stock: r.stock || `${r.name || code6} (${code6})`,
        track: audit.track,
        dir: r.dir,
        buy: r.buy || 0,
        sell: r.sell || 0,
        qty: r.qty || 0,
        gross: r.gross || 0,
        fee: r.fee || 0,
        net: r.net || 0,
        plan: audit.plan,
        basis: audit.basis,
        mistakeTags: audit.mistakeTags,
        systemBenchmark: audit.systemBenchmark,
        alphaNet: audit.alphaNet,
        buyDevPct: audit.buyDevPct,
        sellDevPct: audit.sellDevPct,
        disciplineScore: audit.disciplineScore,
        note: r.note || '券商交割单导入',
      };
    });

    setTradeLogs((prev) =>
      [...enriched, ...(prev || [])].sort((a, b) => `${b.date || ''} ${b.time || ''}`.localeCompare(`${a.date || ''} ${a.time || ''}`))
    );
    toastOk(`📥 已成功导入 ${enriched.length} 笔券商交割单并完成四维纪律审计！`);
  };

  /* 导出与备份 */
  const handleExport = () => {
    const uTag = currentUser?.username ? `${currentUser.username}-` : '';
    const data = {
      version: 2,
      owner: currentUser?.username || undefined,
      exportedAt: new Date().toISOString(),
      pool,
      logs: tradeLogs,
      tailActives,
      snapshots,
      eodArchives,
      posRules,
      totalAssets,
      initialCapital,
      availableCash: cash,
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tstock-backup-${uTag}${todayStr()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toastOk('✓ 全部自选、风控参数、现金总账、台账与盘后归档已成功导出为 JSON！');
  };

  /* 导入数据 */
  const handleImportFile = (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (evt) => {
      try {
        const d = JSON.parse(evt.target.result);
        if (Array.isArray(d.pool)) setPool(d.pool);
        if (Array.isArray(d.logs)) setTradeLogs(d.logs);
        if (Array.isArray(d.tailActives)) setTailActives(d.tailActives);
        if (Array.isArray(d.snapshots)) setSnapshots(d.snapshots);
        if (Array.isArray(d.eodArchives)) setEodArchives(d.eodArchives);
        if (d.posRules && typeof d.posRules === 'object') {
          handleUpdatePosRules({ ...loadPosRules(), ...d.posRules });
        }
        if (d.initialCapital > 0) {
          setInitialCapital(+d.initialCapital);
        } else if (d.totalAssets > 0) {
          setInitialCapital(+d.totalAssets);
        }
        if (d.availableCash !== undefined && Number.isFinite(+d.availableCash)) {
          setAvailableCash(Math.max(0, +d.availableCash));
        } else if (d.totalAssets > 0) {
          const importedMkt =
            (d.pool || []).reduce((acc, s) => acc + (+s.shares || 0) * (+s.price || +s.cost || 0), 0) +
            (d.tailActives || []).reduce((acc, t) => acc + (t.status === 'closed' ? 0 : (+t.shares || 0) * (+t.price || +t.cost || 0)), 0);
          setAvailableCash(Math.max(0, Math.round((+d.totalAssets - importedMkt) * 100) / 100));
        }
        toastOk('✓ 数据已成功从备份中恢复！');
      } catch (_) {
        toastErr('导入失败：无效的 JSON 备份格式');
      }
    };
    reader.readAsText(file);
  };

  /* 复制今日作战计划（自动同步法定节假日倒计时与节前长假控仓黄牌降仓提示） */
  const handleCopyPlan = () => {
    const res = buildDailyBattlePlanText({
      pool,
      tailActives,
      totalAssets,
      cash,
      marketValue,
      posRate,
      allowedCapPct: appAllowedCapPct,
      tiltState,
    });
    copyPlain(res.text, res.toastMessage);
  };

  /* 复制单只股票计划 */
  const handleCopySinglePlan = (stock) => {
    let c = null;
    try { c = calc(stock); } catch (_) {}
    const posTag = (+stock.shares || 0) > 0 ? `持仓 ${stock.shares}股（成本 ¥${f2(stock.cost)}）` : '自选观察';
    const lines = [
      `【做T执行预案】${stock.name} (${String(stock.code).padStart(6, '0')}) · ${posTag}`,
      `现价: ¥${f2(stock.price)} ｜ 昨收: ¥${f2(stock.prevClose)} ｜ 分时均价: ¥${f2(stock.avg || stock.price)}`,
    ];
    if (c) {
      lines.push(`策略结论: ${String(c.title || '').replace(/<[^>]+>/g, '')}`);
      lines.push(`正T低吸区: ¥${f2(c.inA)}（首份）~ ¥${f2(c.inB)}（二份）`);
      lines.push(`倒T高抛区: ¥${f2(c.outA)}（首份）~ ¥${f2(c.outB)}（二份）｜ 卖飞线: ¥${f2(c.fly)}`);
      lines.push(`止盈目标位: ¥${f2(c.tp1)} (+${c.gain1.toFixed(1)}%) / ¥${f2(c.tp2)} (+${c.gain2.toFixed(1)}%)`);
      lines.push(`止损硬红线: ¥${f2(c.slA)} (-${(c.effStop * 100).toFixed(2)}%)`);
    }
    const holRem = getUpcomingHolidayReminder(new Date());
    if (holRem?.isHighAlert) {
      const effCap = Math.min(appAllowedCapPct ?? 80, Number(holRem.suggestedMaxPosPct) || (holRem.closedDays >= 7 ? 30 : 50));
      const isOver = posRate > effCap + 0.1;
      lines.push(
        isOver
          ? `🟨 节前控仓黄牌: 距${holRem.holidayName}连休${holRem.closedDays}天剩${holRem.remainingTradeDays}日，当前账户总仓${posRate.toFixed(1)}%超≤${effCap}%线，优先冲高倒T减仓`
          : `🏮 节前控仓提醒: 距${holRem.holidayName}连休${holRem.closedDays}天剩${holRem.remainingTradeDays}日（上限≤${effCap}%），${holRem.remainingTradeDays === 1 ? '收官日严禁尾盘重仓锁仓跨假' : '留意午后取现兑现抛压'}`
      );
    }
    if (stock.memo && String(stock.memo).trim()) {
      lines.push(`盘前备注: ${String(stock.memo).trim()}`);
    }
    copyPlain(lines.join('\n'), `${stock.name} 真实做T预案已复制到剪贴板！`);
  };

  /* 切换桌面通知 */
  const handleToggleNotify = () => {
    if (typeof Notification === 'undefined') {
      toastWarn('当前浏览器环境不支持桌面通知');
      return;
    }
    if (Notification.permission === 'granted') {
      toastOk('桌面通知已处于开启状态');
      setNotifyActive(true);
      return;
    }
    Notification.requestPermission().then(p => {
      if (p === 'granted') {
        toastOk('✓ 桌面通知已授权开启！');
        setNotifyActive(true);
      } else {
        toastWarn('未授权桌面通知权限');
      }
    });
  };

  /* 切换上班免打扰 / 提醒总开关 */
  const handleToggleAlertEnabled = () => {
    setAlertEnabled(prev => {
      const next = !prev;
      try {
        localStorage.setItem('t-alert-enabled', JSON.stringify(next));
        if (!next && typeof document !== 'undefined') {
          document.title = APP_PAGE_TITLE;
        }
      } catch (_) {}
      if (next) {
        toastOk('🔔 已开启盘中分时异动与到价提醒');
      } else {
        toastWarn('🔕 已开启上班免打扰：提示音、桌面弹窗及网页标题变动已全部关闭');
      }
      return next;
    });
  };

  const handleTabChange = (target) => {
    navigate(target);
  };

  /* ================= 3. 登录门禁拦截视图 ================= */
  if (authState.checking) {
    return (
      <div className="wrap">
        <div className="auth-gate-wrap">
          <div style={{ fontSize: '13.5px', color: 'var(--sub)', fontWeight: 600 }}>
            正在校验战情室登录会话…
          </div>
        </div>
        <ToastHost toasts={toasts} onDismiss={(id) => setToasts(prev => prev.filter(t => t.id !== id))} />
      </div>
    );
  }

  if (!canEnterWorkbench) {
    return (
      <div className="wrap">
        <AuthScreen
          needsSetup={authState.needsSetup}
          allowOpenRegister={authState.allowOpenRegister}
          hasLegacyVault={authState.hasLegacyVault}
          legacySummary={authState.legacySummary}
          backendError={authState.backendError}
          onRetryCheck={checkInitialAuth}
          onAuthSuccess={handleAuthSuccess}
        />
        <ToastHost toasts={toasts} onDismiss={(id) => setToasts(prev => prev.filter(t => t.id !== id))} />
      </div>
    );
  }

  const tailCount = tailActives.length > 0 ? tailActives.length : getTailBuyCandidates(wbLatest).length;

  return (
    <div className={`app-shell ${sidebarCollapsed ? 'is-collapsed' : ''}`}>
      <SideRail
        activeTab={activeTab}
        onTabChange={handleTabChange}
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleSidebar}
        theme={uiTheme}
        onToggleTheme={handleToggleTheme}
        pool={pool}
        tailCount={tailCount}
        ledgerCount={tradeLogs.length}
        clockPhase={clockPhase}
        quoteStamp={quoteStamp}
        currentUser={currentUser}
        onOpenAccountModal={() => setAccountModalOpen(true)}
        onCopyPlan={handleCopyPlan}
      />

      <div className="app-workspace">
        <TopNav
          activeTab={activeTab}
          onTabChange={handleTabChange}
          pool={pool}
          activeStockCode={activeStockCode}
          onSelectStock={handleSelectStock}
          tailCount={tailCount}
          ledgerCount={tradeLogs.length}
          totalAssets={totalAssets}
          cash={cash}
          marketValue={marketValue}
          posRate={posRate}
          allowedCapPct={appAllowedCapPct}
          onUpdateTotalAssets={handleUpdateTotalAssets}
          onUpdateCash={handleUpdateCash}
          clockPhase={clockPhase}
          quoteStamp={quoteStamp}
          isStale={isStale}
          onOpenClock={() => setClockModalOpen(true)}
          onOpenAlertModal={() => setAlertModalOpen(true)}
          onOpenEodModal={() => setEodModalOpen(true)}
          onOpenPwaModal={pwa.triggerInstall}
          isStandalone={pwa.isStandalone}
          todayArchived={todayArchived}
          isPostMarketWindow={isPostMarketWindow}
          onCopyPlan={handleCopyPlan}
          onExport={handleExport}
          onImportClick={() => importInputRef.current && importInputRef.current.click()}
          onRefresh={() => handleRefresh(false)}
          onToggleNotify={handleToggleNotify}
          notifyActive={notifyActive}
          alertEnabled={alertEnabled}
          currentUser={currentUser}
          onOpenAccountModal={() => setAccountModalOpen(true)}
          theme={uiTheme}
          onToggleTheme={handleToggleTheme}
          onOpenQuickSearch={() => setQuickSearchOpen(true)}
          onOpenBrokerImport={(tabName = 'positions') => setBrokerImportModal({ open: true, defaultTab: tabName })}
        />

        <div className="app-body">
          <PwaInstallBanner
            visible={pwa.showMobileBanner}
            canNativePrompt={pwa.canNativePrompt}
            onInstall={pwa.triggerInstall}
            onDismiss={pwa.dismissBanner}
          />

          <input
            ref={importInputRef}
            type="file"
            accept="application/json,.json"
            style={{ display: 'none' }}
            onChange={handleImportFile}
          />

      {!isOnline && (
        <div
          role="alert"
          style={{
            margin: '8px auto 0',
            maxWidth: '1280px',
            padding: '8px 14px',
            borderRadius: '8px',
            background: 'var(--risk-bg)',
            border: '1px solid var(--risk-b)',
            color: 'var(--risk-d)',
            fontSize: '12.5px',
            fontWeight: 700,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
          }}
        >
          <span>📡 网络已断开：当前行情与五档盘口已停止更新，请恢复网络后再做盘中交易决策</span>
          <button
            type="button"
            className="mini"
            onClick={() => handleRefresh(false)}
            style={{ background: 'var(--card)', borderColor: 'var(--risk-b)', color: 'var(--risk-d)' }}
          >
            重试同步
          </button>
        </div>
      )}

      <P0EmergencyBanner
        pool={pool}
        onJumpCard={handleSelectStock}
        onOpenQuickT={(stock, dir, px, qty) => setQuickTModal({ open: true, stock, defaultDir: dir, defaultPx: px, defaultQty: qty })}
      />

      <OvernightBanner
        visible={simTailAlert || ((overnightBannerOpen || (isTailAlertTime && unclosedStocks.length > 0)) && Date.now() >= overnightSnoozeUntil)}
        unclosedList={unclosedStocks}
        onClose={() => {
          setOvernightBannerOpen(false);
          setOvernightSnoozeUntil(Date.now() + 5 * 60 * 1000);
          toast('尾盘清T提醒已暂缓 5 分钟', 'info');
        }}
        onOpenQuickT={(stock, dir, px, qty) => setQuickTModal({ open: true, stock, defaultDir: dir, defaultPx: px, defaultQty: qty })}
        simTailAlert={simTailAlert}
        onToggleSimTailAlert={() => {
          setSimTailAlert(prev => {
            const next = !prev;
            if (next) setOvernightBannerOpen(true);
            return next;
          });
        }}
      />

      <main className="main-content">
        {(activeTab === 'tabConsole' || visitedTabs.has('tabConsole')) && (
          <div className={activeTab === 'tabConsole' ? 'tab-panel-active' : undefined} style={{ display: activeTab === 'tabConsole' ? 'block' : 'none' }}>
          <TradePage
            pool={pool}
            tailActives={tailActives}
            posRules={posRules}
            tiltState={tiltState}
            onUpdatePosRules={handleUpdatePosRules}
            onUnlockTilt={handleUnlockTilt}
            onRelockTilt={handleRelockTilt}
            activeStockCode={activeStockCode}
            totalAssets={totalAssets}
            cash={cash}
            initialCapital={initialCapital}
            onUpdateTotalAssets={handleUpdateTotalAssets}
            onUpdateCash={handleUpdateCash}
            onUpdateInitialCapital={handleUpdateInitialCapital}
            tradeLogs={tradeLogs}
            isTailAlertTime={isTailAlertTime}
            simTailAlert={simTailAlert}
            onSelectStock={handleSelectStock}
            wbLatest={wbLatest}
            trustGates={strategyTrustGates}
            dbStatus={dbStatus}
            onAddStock={handleAddStockByQuery}
            onBatchAdd={handleBatchAdd}
            onOpenReason={(st, have) => setReasonModal({ open: true, stock: st, inPool: have })}
            onRefresh={() => handleRefresh(false)}
            onSelfTest={async () => {
              setDbStatus('正在自检十三条数据链路…');
              const res = await selfTest();
              if (res?.items) {
                setDbStatus({ items: res.items, summaryLines: res.summaryLines || [], isErr: !res.ok });
              } else if (res?.text) {
                setDbStatus(res.text);
              }
            }}
            onJumpPerf={() => navigate('/perf')}
            onUpdateStock={handleUpdateStock}
            onBuyStock={handleBuyStock}
            onRemoveStock={handleRemoveStock}
            onAddBlank={handleAddBlank}
            onSaveLocal={handleSaveLocal}
            onResetDefault={handleResetDefault}
            onOpenQuickT={(stock, dir, px, qty) => setQuickTModal({ open: true, stock, defaultDir: dir, defaultPx: px, defaultQty: qty })}
            fastRefresh={fastRefresh}
            onToggleFastRefresh={handleToggleFastRefresh}
            onRefreshSingle={async (stock) => {
              await loadStock(stock);
              await loadChart(stock, true);
              checkPriceAlerts(pool);
              checkIntradayAnomalies([stock]);
              const nextPool = [...pool];
              setPool(nextPool);
              toastOk(`✓ ${stock.name} 行情与K线已更新！`);
            }}
            onCopySinglePlan={handleCopySinglePlan}
            onJumpDiagnosis={handleJumpDiagnosis}
            onJumpIgnition={handleJumpIgnition}
            onJumpTail={() => navigate('/tail')}
            onSentimentChange={setLiveSentiment}
          />
          </div>
        )}

        {(activeTab === 'tabIgnition' || visitedTabs.has('tabIgnition')) && (
          <div className={activeTab === 'tabIgnition' ? 'tab-panel-active' : undefined} style={{ display: activeTab === 'tabIgnition' ? 'block' : 'none' }}>
          <IgnitionPage
            pool={pool}
            initialCode={query?.code || ''}
            initialTab={query?.tab || ''}
            onAddStock={handleAddStockByQuery}
            onSelectStock={handleSelectStock}
            onJumpDiagnosis={handleJumpDiagnosis}
            onTabChange={navigate}
          />
          </div>
        )}

        {(activeTab === 'tabBoard' || visitedTabs.has('tabBoard')) && (
          <div className={activeTab === 'tabBoard' ? 'tab-panel-active' : undefined} style={{ display: activeTab === 'tabBoard' ? 'block' : 'none' }}>
          <BoardPage
            pool={pool}
            isActive={activeTab === 'tabBoard'}
            onAddStock={handleAddStockByQuery}
            onSelectStock={handleSelectStock}
            onJumpIgnition={handleJumpIgnition}
            onTabChange={navigate}
          />
          </div>
        )}

        {(activeTab === 'tabTail' || visitedTabs.has('tabTail')) && (
          <div className={activeTab === 'tabTail' ? 'tab-panel-active' : undefined} style={{ display: activeTab === 'tabTail' ? 'block' : 'none' }}>
          <TailPage
            pool={pool}
            totalAssets={totalAssets}
            cash={cash}
            currentMktVal={marketValue}
            allowedCapPct={appAllowedCapPct}
            posRules={posRules}
            actives={tailActives}
            wbLatest={wbLatest}
            sentiment={liveSentiment}
            trustGates={strategyTrustGates}
            tiltState={tiltState}
            onUpdateTotalAssets={handleUpdateTotalAssets}
            onUpdateCash={handleUpdateCash}
            onExecTailBuy={handleExecTailBuy}
            onExecTailExit={handleExecTailExit}
            onRefreshContract={fetchContract}
            onAddStock={handleAddStockByQuery}
            onSelectStock={handleSelectStock}
            onJumpIgnition={handleJumpIgnition}
            onTabChange={navigate}
          />
          </div>
        )}

        {(activeTab === 'tabDiagnosis' || visitedTabs.has('tabDiagnosis')) && (
          <div className={activeTab === 'tabDiagnosis' ? 'tab-panel-active' : undefined} style={{ display: activeTab === 'tabDiagnosis' ? 'block' : 'none' }}>
          <DiagnosisPage
            pool={pool}
            tailActives={tailActives}
            wbLatest={wbLatest}
            tradeLogs={tradeLogs}
            initialCode={query?.code || ''}
            onAddStockToPool={handleAddStockByQuery}
            onSelectStockInPool={handleSelectStock}
            onJumpIgnition={handleJumpIgnition}
            fastRefresh={fastRefresh}
            onToggleFastRefresh={handleToggleFastRefresh}
          />
          </div>
        )}

        {activeTab === 'tabPerf' && (
          <div className="tab-panel-active">
          <PerfPage
            tradeLogs={tradeLogs}
            pool={pool}
            onAddStock={handleAddStockByQuery}
            onSelectStock={handleSelectStock}
            onJumpIgnition={handleJumpIgnition}
            onTabChange={navigate}
            onTrustGatesChange={setStrategyTrustGates}
          />
          </div>
        )}

        {activeTab === 'tabAccount' && (
          <div className="tab-panel-active">
          <AccountPage
            totalAssets={totalAssets}
            initialCapital={initialCapital}
            marketValue={marketValue}
            poolMarketValue={poolMarketValue}
            tailMarketValue={tailMarketValue}
            posRate={posRate}
            allowedCapPct={appAllowedCapPct}
            cash={cash}
            pool={pool}
            tailActives={tailActives}
            tradeLogs={tradeLogs}
            snapshots={snapshots}
            onSelectStock={handleSelectStock}
            onJumpDiagnosis={handleJumpDiagnosis}
            onTabChange={navigate}
            onTakeSnapshot={() => {
              const today = todayStr();
              const snap = { date: today, total: totalAssets, mkt: marketValue, cash, rate: posRate.toFixed(1) };
              setSnapshots(prev => [snap, ...prev.filter(x => x.date !== today)]);
              toastOk('✓ 今日收盘资产快照已成功落盘！');
            }}
            onClearSnap={() => {
              if (window.confirm('确定清空所有历史收益快照吗？')) {
                setSnapshots([]);
                toast('快照已清空', 'info');
              }
            }}
            onUpdateTotalAssets={handleUpdateTotalAssets}
            onUpdateCash={handleUpdateCash}
            onUpdateInitialCapital={handleUpdateInitialCapital}
            onOpenBrokerImport={(tabName = 'positions') => setBrokerImportModal({ open: true, defaultTab: tabName })}
          />
          </div>
        )}

        {activeTab === 'tabLedger' && (
          <div className="tab-panel-active">
          <LedgerPage
            logs={tradeLogs}
            wbLatest={wbLatest}
            totalAssets={totalAssets}
            posRules={posRules}
            vaultStatus={vaultStatus}
            onForceSyncVault={(force = false) => performVaultSync(force, true)}
            onRestoreVault={handleRestoreFromVault}
            onOpenEodModal={() => setEodModalOpen(true)}
            todayArchived={todayArchived}
            onAddLog={(log) => {
              setTradeLogs(prev => [log, ...prev]);
              toastOk('✓ 交易记录已成功录入台账！');
            }}
            onUpdateLog={(updatedLog) => {
              setTradeLogs(prev => prev.map(x => (x.id === updatedLog.id ? updatedLog : x)));
              toastOk('✓ 已保存该笔成交的复盘归因与纪律评分！');
            }}
            onDeleteLog={(id) => {
              if (!window.confirm('删除流水记录不会自动回滚当前现金与持仓股数，删后请核对账户现金/底仓是否一致。确定删除该条流水吗？')) {
                return;
              }
              setTradeLogs(prev => prev.filter(x => x.id !== id));
              toast('流水记录已删除（如涉及持仓/现金变动请及时校准）', 'info');
            }}
            pool={pool}
            tailActives={tailActives}
            allowedCapPct={appAllowedCapPct}
            onExport={handleExport}
            onImportClick={() => importInputRef.current && importInputRef.current.click()}
            onOpenBrokerImport={(tabName = 'trades') => setBrokerImportModal({ open: true, defaultTab: tabName })}
            onSelectStock={handleSelectStock}
            onJumpDiagnosis={handleJumpDiagnosis}
          />
          </div>
        )}

        {activeTab === 'tabRules' && (
          <div className="tab-panel-active">
            <RulesPage onTabChange={navigate} />
          </div>
        )}
      </main>

          <footer>
            {SITE_META.footer}
          </footer>
        </div>
      </div>

      {quickTModal.open && (
        <QuickTModal
          modalData={quickTModal}
          tradeLogs={tradeLogs}
          tiltState={tiltState}
          totalAssets={totalAssets}
          availableCash={cash}
          currentMktVal={marketValue}
          allowedCapPct={appAllowedCapPct}
          posRules={posRules}
          sentiment={liveSentiment}
          wbLatest={wbLatest}
          trustGates={strategyTrustGates}
          onClose={() => setQuickTModal({ open: false, stock: null })}
          onConfirm={handleConfirmQuickT}
        />
      )}

      {reasonModal.open && (
        <StockReasonModal
          modalData={reasonModal}
          onClose={() => setReasonModal({ open: false, stock: null, inPool: false })}
          onAdd={(st) => handleBatchAdd([st], st.pool === 'steady' ? '稳健' : '短线')}
          onJumpCard={(st) => handleSelectStock(st.code)}
          onJumpDiagnosis={handleJumpDiagnosis}
          onJumpIgnition={handleJumpIgnition}
        />
      )}

      {clockModalOpen && (
        <TradingClockModal
          open={clockModalOpen}
          onClose={() => setClockModalOpen(false)}
          posRate={posRate}
          marketValue={marketValue}
          totalAssets={totalAssets}
          allowedCapPct={appAllowedCapPct}
          onJumpRules={() => {
            setClockModalOpen(false);
            navigate('/rules');
          }}
        />
      )}

      {alertModalOpen && (
        <AlertCenterModal
          open={alertModalOpen}
          onClose={() => setAlertModalOpen(false)}
          pool={pool}
          onJumpCard={handleSelectStock}
          notifyActive={notifyActive}
          onToggleNotify={handleToggleNotify}
          alertEnabled={alertEnabled}
          onToggleAlertEnabled={handleToggleAlertEnabled}
          simTailAlert={simTailAlert}
          onToggleSimTailAlert={() => {
            setSimTailAlert(prev => {
              const next = !prev;
              if (next) setOvernightBannerOpen(true);
              return next;
            });
          }}
          onSimulateAnomaly={handleSimulateAnomaly}
          onSimulateLeading={handleSimulateLeading}
          unclosedCount={unclosedStocks.length}
        />
      )}

      <QuickSearchModal
        open={quickSearchOpen}
        pool={pool}
        onClose={() => setQuickSearchOpen(false)}
        onSelectStock={handleSelectStock}
        onAddStock={handleAddStockByQuery}
        onJumpDiagnosis={handleJumpDiagnosis}
        onJumpIgnition={handleJumpIgnition}
        onOpenBrokerImport={(tabName = 'positions') => setBrokerImportModal({ open: true, defaultTab: tabName })}
        onNavigate={navigate}
      />

      <BrokerImportModal
        open={brokerImportModal.open}
        defaultTab={brokerImportModal.defaultTab}
        pool={pool}
        tradeLogs={tradeLogs}
        onClose={() => setBrokerImportModal((prev) => ({ ...prev, open: false }))}
        onApplyPositions={handleApplyBrokerPositions}
        onApplyTrades={handleApplyBrokerTrades}
      />

      <PostMarketModal
        open={eodModalOpen}
        onClose={() => setEodModalOpen(false)}
        eodArchives={eodArchives}
        isRunning={eodRunning}
        stepStates={eodSteps}
        livePositionCheck={liveEodPositionCheck}
        onRunWorkflow={handleRunEodWorkflow}
        onOpenQuickT={(stock, dir, px, qty) => setQuickTModal({ open: true, stock, defaultDir: dir, defaultPx: px, defaultQty: qty })}
        onMarkOvernightT={handleMarkOvernightT}
        onTabChange={navigate}
      />

      <PwaInstallModal
        open={pwa.installModalOpen}
        onClose={pwa.closeInstallModal}
        isStandalone={pwa.isStandalone}
        canNativePrompt={pwa.canNativePrompt}
        platform={pwa.platform}
        onTriggerNative={pwa.triggerInstall}
      />

      <AccountManageModal
        open={accountModalOpen}
        onClose={() => setAccountModalOpen(false)}
        currentUser={currentUser}
        totalAssets={totalAssets}
        cash={cash}
        initialCapital={initialCapital}
        onUpdateTotalAssets={handleUpdateTotalAssets}
        onUpdateCash={handleUpdateCash}
        onUpdateInitialCapital={handleUpdateInitialCapital}
        allowOpenRegister={authState.allowOpenRegister}
        onUpdateOpenRegister={(val) => setAuthState(prev => ({ ...prev, allowOpenRegister: Boolean(val) }))}
        vaultStatus={vaultStatus}
        onSyncVaultNow={() => performVaultSync(true, true)}
        onPullVaultNow={handleRestoreFromVault}
        onPasswordChanged={(res) => {
          if (res?.user) {
            setAuthState(prev => ({ ...prev, user: res.user }));
          }
        }}
        onLogout={handleLogout}
      />

      <ToastHost
        toasts={toasts}
        onDismiss={(id) => setToasts(prev => prev.filter(t => t.id !== id))}
      />
    </div>
  );
}
