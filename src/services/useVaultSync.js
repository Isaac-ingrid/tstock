import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { AUTH_LAST_USER_KEY, fetchUserVault, saveUserVault } from './api.js';
import { toastWarn, toastOk } from './utils.js';
import { acknowledge, hydrationAction, mergeVault, newEventId, queueSnapshot } from './vaultSync.js';

const initial = { connected: false, syncing: false, conflict: false, guarded: false, ready: false };
const key = user => 't-vault-outbox:' + user;
const revKey = user => 't-vault-revision:' + user;
const revisionOf = res => Number(res.revision ?? res.vault?.revision ?? res.summary?.revision ?? (res.exists ? 1 : 0));

function cacheRevision(s) {
  try { localStorage.setItem(revKey(s.user), String(s.revision)); }
  catch { /* Optional hint. The server revision and pending snapshot remain authoritative. */ }
}

function persist(session, item) {
  if (item) localStorage.setItem(key(session.user), JSON.stringify(item));
  else localStorage.removeItem(key(session.user));
  session.pending = item;
}

function stage(s, snapshot) {
  const pending = queueSnapshot(s.pending, s.revision, s.base, snapshot, newEventId());
  persist(s, pending);
  return pending;
}

export function useVaultSync({ read, apply, reset, expire, refresh, signature, user }) {
  const session = useRef(null);
  const [vaultStatus, setStatus] = useState(initial);
  const vaultReadyRef = useRef(false);
  const stopVault = useCallback(() => {
    session.current = null;
    vaultReadyRef.current = false;
    setStatus(initial);
  }, []);

  const fail = useCallback((s, err) => {
    if (session.current !== s) return;
    setStatus(prev => ({ ...prev, connected: false, syncing: false, error: err.message || '同步失败' }));
    if (err.status === 401) { stopVault(); expire(); }
  }, [expire, stopVault]);

  const performVaultSync = useCallback(async function sync(force = false, notify = false, overrides = {}) {
    const s = session.current;
    if (!s?.ready || s.conflict || s.saving) {
      if (notify) toastWarn('金库未就绪、正在同步或有冲突，请先核对');
      return null;
    }
    s.saving = true;
    setStatus(prev => ({ ...prev, syncing: true }));
    let sent;
    try {
      sent = stage(s, { ...read(), ...overrides });
      const res = await saveUserVault({ ...sent.snapshot, expectedRevision: sent.baseRevision, force });
      if (session.current !== s) return null;
      if (res.guarded) {
        s.conflict = true;
        s.remote = res.vault;
        s.remoteRev = revisionOf(res);
        setStatus({ ready: true, connected: true, syncing: false, guarded: true, conflict: true,
          remoteSummary: res.existingSummary, remoteVault: s.remote });
        toastWarn(res.reason || '云端版本冲突，请先核账');
        return res;
      }
      if (!res.ok || !revisionOf(res)) throw new Error('云端未确认保存');
      s.base = sent.snapshot;
      s.revision = revisionOf(res);
      persist(s, acknowledge(s.pending, sent, s.revision));
      cacheRevision(s);
      setStatus({ ready: true, connected: true, syncing: false, pending: Boolean(s.pending), updatedAt: res.updatedAt,
        backupCount: res.backupCount, remoteSummary: res.summary, conflict: false, guarded: false });
      if (notify) toastOk('云金库同步完成');
      if (s.pending) queueMicrotask(() => { if (session.current === s) sync(); });
      return res;
    } catch (err) {
      fail(s, err);
      return null;
    } finally { s.saving = false; }
  }, [fail, read]);

  const hydrateAuthenticatedVault = useCallback(async (account, mode = 'resume') => {
    if (!account?.username) return;
    stopVault();
    const s = { user: account.username, ready: false };
    session.current = s;
    try {
      const previous = localStorage.getItem(AUTH_LAST_USER_KEY);
      const switched = (previous && previous !== s.user) || mode === 'register';
      if (switched) reset();
      localStorage.setItem(AUTH_LAST_USER_KEY, s.user);
      const raw = localStorage.getItem(key(s.user));
      if (raw !== null) {
        try {
          const pending = JSON.parse(raw);
          if (!pending?.eventId || !Array.isArray(pending.eventIds) || !Array.isArray(pending.snapshot?.logs))
            throw new Error('invalid outbox');
          s.pending = pending;
        } catch {
          // Leave the original intact until explicit recovery or an audited local change.
          Object.assign(s, { ready: true, conflict: true, corrupt: true, justHydrated: true, revision: null });
          vaultReadyRef.current = true;
          setStatus({ ...initial, ready: true, conflict: true, corrupt: true,
            error: '本地未同步缓存损坏，请先导出备份并核账，再拉取云端。' });
          return;
        }
      }
      if (s.pending) apply(s.pending.snapshot);
      const lastRevision = localStorage.getItem(revKey(s.user));
      const res = await fetchUserVault();
      if (session.current !== s) return;
      if (!res.ok || (res.exists && !res.vault)) throw new Error('无法读取云金库');
      const revision = revisionOf(res);
      const local = read();
      const action = hydrationAction({ pending: s.pending, revision, exists: res.exists, local,
        lastRevision: switched ? revision : lastRevision });
      s.revision = s.pending ? s.pending.baseRevision : revision;
      s.base = s.pending?.base ?? (action === 'pull' ? res.vault : null);
      if (action === 'conflict' && !s.pending) s.revision = null;
      s.conflict = action === 'conflict';
      s.remote = res.vault;
      s.remoteRev = revision;
      if (action === 'pull') {
        apply(res.vault);
        cacheRevision(s);
      } else if (!s.pending) stage(s, local);
      s.ready = true;
      s.justHydrated = true;
      vaultReadyRef.current = true;
      setStatus({ ...initial, ready: true, connected: true, conflict: s.conflict, guarded: s.conflict,
        updatedAt: res.summary?.updatedAt, backupCount: res.backups?.length || 0,
        remoteSummary: res.summary, remoteVault: res.vault });
      if (action === 'resume') performVaultSync();
      refresh();
    } catch (err) {
      // A failed GET must not allow subsequent reductions to disappear on retry.
      if (session.current === s && !s.ready && err.status !== 401) {
        s.revision = s.pending?.baseRevision ?? null;
        s.base = s.pending?.base ?? null;
        s.offline = true;
      }
      fail(s, err);
    }
  }, [apply, reset, read, refresh, fail, performVaultSync, stopVault]);

  // Stage before paint, including changes during an outstanding upload or conflict.
  useLayoutEffect(() => {
    const s = session.current;
    if ((!s?.ready && !s?.offline) || user !== s.user) return;
    if (s.justHydrated) {
      s.justHydrated = false;
      s.signature = signature;
      return;
    }
    if (s.signature === signature) return;
    s.signature = signature;
    if (s.pulled) {
      const pulled = s.pulled;
      s.pulled = null;
      if (pulled === JSON.stringify(read())) return;
    }
    try {
      if (s.corrupt && !s.pending) {
        const raw = localStorage.getItem(key(s.user));
        if (raw !== null) localStorage.setItem(key(s.user) + ':corrupt:' + newEventId(), raw);
      }
      stage(s, read());
      setStatus(prev => prev.pending ? prev : { ...prev, pending: true });
    }
    catch (err) { fail(s, err); return; }
    if (s.conflict || s.offline) return;
    const timer = setTimeout(() => { if (session.current === s) performVaultSync(); }, 1200);
    return () => clearTimeout(timer);
  }, [signature, user, vaultStatus.ready, read, fail, performVaultSync]);

  const resolveVault = useCallback(async action => {
    const s = session.current;
    if (!s || s.saving) return;
    if (!s.ready) return hydrateAuthenticatedVault({ username: s.user });
    if (s.corrupt && action !== 'pull') return;
    if (action === 'retry') return performVaultSync(false, true);
    const local = read();
    const pendingId = s.pending?.eventId;
    try {
      if (action === 'pull') {
        if (!window.confirm('放弃本地变更并载入云端？请先导出备份并核对交割单。')) return;
        const res = await fetchUserVault();
        if (session.current !== s) return;
        if (!res.ok || !res.vault || pendingId !== s.pending?.eventId || s.saving)
          throw new Error('云端不可用或本地已有新变更，请重新核对');
        s.revision = revisionOf(res);
        s.base = res.vault;
        persist(s, null);
        cacheRevision(s);
        s.corrupt = false;
        s.conflict = false;
        apply(res.vault);
        s.pulled = JSON.stringify(read());
        setStatus({ ...initial, ready: true, connected: true, remoteSummary: res.summary });
        refresh();
        return;
      }
      if (!s.conflict) return;
      const next = action === 'merge' ? mergeVault(s.base, local, s.remote) : local;
      if (!window.confirm(`将按云端 v${s.remoteRev} 推送${action === 'merge' ? '合并结果' : '本地快照并覆盖云端'}，共 ${next.logs.length} 笔，现金 ¥${next.availableCash}。已核对？`)) return;
      s.revision = s.remoteRev;
      s.base = s.remote;
      stage(s, next);
      if (action === 'merge') apply(next);
      s.conflict = false;
      setStatus(prev => ({ ...prev, conflict: false, guarded: false }));
      await performVaultSync(true, true);
    } catch (err) { toastWarn(err.message); }
  }, [read, apply, refresh, hydrateAuthenticatedVault, performVaultSync]);

  return { vaultReadyRef, vaultStatus, stopVault, performVaultSync, hydrateAuthenticatedVault, resolveVault };
}
