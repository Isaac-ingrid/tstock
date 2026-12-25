/* ============================================================
   双引擎个人实战交易系统统一出口 (tradingSystem.js)
   模块已按职责拆分至 positionSizing.js 与 tradingLifecycle.js
   ============================================================ */

export {
  resolveStockTradePlan,
  deriveRotationGateFromSentiment,
  evaluateIgnitionAuctionGate,
  resolvePositionRMultiplier,
  maxAffordableLotsByCash,
  computeOneRSizing,
} from './positionSizing.js';

export {
  countHeldTradeDays,
  evaluateHoldingLifecycle,
  resolveDailyExecutionPhase,
  computeDualEngineScorecard,
} from './tradingLifecycle.js';
