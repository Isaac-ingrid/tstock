/* ============================================================
   A股做T执行台 · 统一纯因果分时信号引擎对外门面 (rtSignalEngine.js)
   已按单一职责拆分为：
   - rtMinuteSnapshot.js : 分时标准化、单调合并、cumVol 差分校正、日K就绪校验与盘中态判定
   - rtSignalLedger.js   : 安全 sessionStorage 永久只追加事件账本
   - rtCausalEngine.js   : 纯因果网格通道递推与 SELL_ARMED 波段去重状态机
   ============================================================ */

export {
  MIN_HISTORY_DAILY_BARS,
  normalizeSessionDate,
  isValidTradeHHMM,
  hhmmToSlot241,
  hhmmToSortKey,
  normalizeMinutePts,
  mergeMinuteSnapshot,
  extractCompletedHistoryKs,
  evaluateDailyAnchorReadiness,
  isRtSessionLive,
} from './rtMinuteSnapshot.js';

export {
  RT_SIG_LEDGER_KEY,
  RT_STRATEGY_VERSION,
  isRtLedgerSessionInitialized,
  loadRtSignalLedger,
  appendRtSignalLedger,
  clearRtSignalLedger,
} from './rtSignalLedger.js';

export {
  GRID_HYSTERESIS_BAND,
  resolveCausalHysteresisChannel,
  runCausalIntradayEngine,
} from './rtCausalEngine.js';
