/* ============================================================
   A股做T执行台 · 分时信号永久只追加不可变事件账本 (rtSignalLedger.js)
   职责：
   1. 安全访问 sessionStorage（兼容隐私模式 / 沙箱 SecurityError / 满配额降级）
   2. 严格保留当日与当前查看日账本，绝不因查看停牌/昨图股误清空今日全池账本
   3. 同分钟 t 一旦确认并落盘，永不删除、永不覆写、永不反转为相反方向
   ============================================================ */

import { todayStr } from './utils.js';
import { normalizeSessionDate, hhmmToSortKey, hhmmToSlot241 } from './rtMinuteSnapshot.js';

export const RT_SIG_LEDGER_KEY = 't-rt-signal-ledger-v4';
const LEGACY_RT_SIG_LEDGER_KEYS = [
  't-rt-signal-ledger-v1',
  't-rt-signal-ledger-v2',
  't-rt-signal-ledger-v3',
];
export const RT_STRATEGY_VERSION = 'v4';

const _rtLedgerMem = {};
const _rtLedgerInitialized = new Set();

function _getSessionStorage() {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.sessionStorage) {
      return globalThis.sessionStorage;
    }
  } catch (_) {}
  return null;
}

function _normCode6(code) {
  return String(code || '').replace(/\D/g, '').padStart(6, '0');
}

function _ledgerKey(sessionDate, code6) {
  const ds = normalizeSessionDate(sessionDate) || todayStr();
  return `${ds}|${_normCode6(code6)}|${RT_STRATEGY_VERSION}`;
}

export function isRtLedgerSessionInitialized(sessionDate, code6) {
  return _rtLedgerInitialized.has(_ledgerKey(sessionDate, code6));
}

function _readStorageLedgers(keepSessionDate) {
  const storage = _getSessionStorage();
  if (!storage) return null;
  try {
    LEGACY_RT_SIG_LEDGER_KEYS.forEach((legacyKey) => {
      if (storage.getItem(legacyKey)) {
        storage.removeItem(legacyKey);
      }
    });
    const all = JSON.parse(storage.getItem(RT_SIG_LEDGER_KEY) || '{}');
    if (!all || typeof all !== 'object' || Array.isArray(all)) return {};

    // 仅清理严格早于 min(today, keepSessionDate) 的历史过期键：
    // 绝不因加载停牌股/昨图股（keepSessionDate < today）而反向误删今日全池正常股票的锁定账本！
    const today = todayStr();
    const normKeep = normalizeSessionDate(keepSessionDate) || today;
    const minKeepDate = normKeep < today ? normKeep : today;
    let pruned = false;
    Object.keys(all).forEach((k) => {
      const keyDate = k.slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(keyDate) && keyDate < minKeepDate) {
        delete all[k];
        pruned = true;
      }
    });
    if (pruned) {
      storage.setItem(RT_SIG_LEDGER_KEY, JSON.stringify(all));
    }
    return all;
  } catch (_) {
    return null;
  }
}

export function loadRtSignalLedger(sessionDate, code6) {
  const key = _ledgerKey(sessionDate, code6);
  if (_rtLedgerMem[key]) return _rtLedgerMem[key];
  const all = _readStorageLedgers(sessionDate);
  if (all && all[key] && Array.isArray(all[key].events)) {
    _rtLedgerMem[key] = {
      anchorSnapshot: all[key].anchorSnapshot || null,
      events: all[key].events.map((e) => ({
        ...e,
        slot241: Number.isFinite(e.slot241) ? e.slot241 : hhmmToSlot241(e.t),
      })),
    };
    _rtLedgerInitialized.add(key);
    return _rtLedgerMem[key];
  }
  return { anchorSnapshot: null, events: [] };
}

/**
 * 严格只追加写入：
 * - 永远保留既有事件（即使本次行情临时缺行也不会删除既有事件）
 * - 同分钟 `t` 已存在任何已确认事件时，严格拒绝覆盖或反手写入反向事件
 */
export function appendRtSignalLedger(sessionDate, code6, incomingEvents = [], anchorSnapshot = null) {
  const normSession = normalizeSessionDate(sessionDate) || todayStr();
  const c6 = _normCode6(code6);
  const key = _ledgerKey(normSession, c6);
  const current = loadRtSignalLedger(normSession, c6);
  const existingEvents = Array.isArray(current.events) ? current.events.map((e) => ({ ...e })) : [];
  const lockedTimes = new Set(existingEvents.map((e) => e.t));

  let changed = false;
  const nextAnchor = current.anchorSnapshot || anchorSnapshot || null;
  if (!current.anchorSnapshot && nextAnchor) changed = true;

  for (let i = 0; i < incomingEvents.length; i++) {
    const ev = incomingEvents[i];
    if (!ev || !ev.t || !ev.confirmed) continue;
    if (lockedTimes.has(ev.t)) continue;
    lockedTimes.add(ev.t);
    existingEvents.push({
      ...ev,
      slot241: Number.isFinite(ev.slot241) ? ev.slot241 : hhmmToSlot241(ev.t),
      eventId: ev.eventId || `${normSession}|${c6}|${ev.t}|${ev.type}`,
      confirmed: true,
      locked: true,
      strategyVersion: RT_STRATEGY_VERSION,
      publishedAt: ev.publishedAt || Date.now(),
    });
    changed = true;
  }

  existingEvents.sort((a, b) => hhmmToSortKey(a.t) - hhmmToSortKey(b.t));

  const record = { anchorSnapshot: nextAnchor, events: existingEvents };
  _rtLedgerMem[key] = record;
  _rtLedgerInitialized.add(key);

  if (changed) {
    const storage = _getSessionStorage();
    if (storage) {
      try {
        const all = _readStorageLedgers(normSession) || {};
        all[key] = record;
        storage.setItem(RT_SIG_LEDGER_KEY, JSON.stringify(all));
      } catch (_) {}
    }
  }
  return record;
}

export function clearRtSignalLedger(code = null) {
  const storage = _getSessionStorage();
  if (!code) {
    Object.keys(_rtLedgerMem).forEach((k) => delete _rtLedgerMem[k]);
    _rtLedgerInitialized.clear();
    if (storage) {
      try {
        storage.removeItem(RT_SIG_LEDGER_KEY);
        LEGACY_RT_SIG_LEDGER_KEYS.forEach((legacyKey) => storage.removeItem(legacyKey));
      } catch (_) {}
    }
    return;
  }
  const code6 = _normCode6(code);
  Object.keys(_rtLedgerMem).forEach((k) => {
    if (k.includes(`|${code6}|`)) delete _rtLedgerMem[k];
  });
  Array.from(_rtLedgerInitialized).forEach((k) => {
    if (k.includes(`|${code6}|`)) _rtLedgerInitialized.delete(k);
  });
  if (storage) {
    try {
      const all = JSON.parse(storage.getItem(RT_SIG_LEDGER_KEY) || '{}') || {};
      Object.keys(all).forEach((k) => {
        if (k.includes(`|${code6}|`)) delete all[k];
      });
      storage.setItem(RT_SIG_LEDGER_KEY, JSON.stringify(all));
    } catch (_) {}
  }
}
