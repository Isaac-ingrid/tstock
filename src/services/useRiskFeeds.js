import { useCallback, useEffect, useState } from 'react';
import { fetchLimitUpPool, fetchStrategyPerf, fetchReadinessAudit } from './api.js';
import { feedMeta, FEED_TTL } from './preTradeGuard.js';

const empty = { degradationLevel: 'BLOCKED', loaded: false, loading: false, lastUpdatedAt: 0, error: '', value: null };
const validSentiment = value => ['GREEN', 'YELLOW', 'RED'].includes(value?.riskValve);
const validTrust = value => value && Object.values(value).some(item => Number.isFinite(item?.recR));

const loadAudit = async () => ({ ok: true, audit: await fetchReadinessAudit() });
const validAudit = audit => ['READY_FOR_LIMITED_PILOT', 'PAPER_ONLY', 'BLOCKED'].includes(audit?.overallVerdict)
  && audit.ttlSeconds === 300 && Number.isFinite(Date.parse(audit.evaluatedAt));

function validateResponse(res, field, validate) {
  const proof = res?.dataProvenance;
  const level = proof?.degradationLevel;
  const limited = field === 'sentiment' && level === 'LIMITED_SENTIMENT' && proof.breadthVerified === true;
  if (!limited && (proof?.degraded === true || (level != null && level !== 'NORMAL') ||
      (field === 'sentiment' && proof?.breadthVerified === false))) {
    throw new Error('数据源降级，暂停新增风险');
  }
  if (res?.ok !== true || !validate(res[field])) throw new Error('数据缺失或无效');
  return { value: res[field], degradationLevel: limited ? 'LIMITED_SENTIMENT' : 'NORMAL' };
}

function useFeed(enabled, fetcher, field, validate, refreshKey = 0) {
  const [state, set] = useState(() => enabled && typeof document !== 'undefined' && !document.hidden
    ? { ...empty, scope: enabled, loading: true } : empty);
  const fail = useCallback(err => {
    set(prev => ({
      ...(prev.scope === enabled ? prev : empty),
      scope: enabled, loading: false, degradationLevel: 'BLOCKED', error: err?.message || '拉取失败',
    }));
  }, [enabled]);
  const accept = useCallback(res => {
    try {
      const result = validateResponse(res, field, validate);
      set({
        ...result, scope: enabled, loaded: true, loading: false, error: '',
        lastUpdatedAt: field === 'audit' ? Date.parse(result.value.evaluatedAt) : Date.now(),
      });
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  }, [field, validate, fail, enabled]);

  useEffect(() => {
    if (!enabled) { set(empty); return; }
    let cancelled = false;
    let pending = false;
    let retry;
    async function refresh() {
      if (pending || document.hidden) return;
      pending = true;
      set(prev => {
        const current = prev.scope === enabled ? prev : empty;
        return current.loaded || current.error || current.loading
          ? current : { ...empty, scope: enabled, loading: true };
      });
      try {
        const result = await fetcher();
        if (!cancelled) {
          clearTimeout(retry);
          if (!accept(result)) retry = setTimeout(refresh, 30000);
        }
      } catch (err) {
        if (!cancelled) {
          fail(err);
          clearTimeout(retry);
          retry = setTimeout(refresh, 30000);
        }
      } finally { pending = false; }
    }
    refresh();
    const timer = setInterval(refresh, 180000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      cancelled = true;
      clearTimeout(retry);
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [enabled, fetcher, accept, fail, refreshKey]);
  useEffect(() => {
    if (!enabled || !state.loaded || state.error || !state.value) return;
    const deadline = state.lastUpdatedAt + FEED_TTL;
    const expire = () => {
      if (Date.now() >= deadline) set(prev => prev === state ? { ...prev, value: null } : prev);
    };
    const timer = setTimeout(expire, Math.max(0, deadline - Date.now()));
    document.addEventListener('visibilitychange', expire);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', expire);
    };
  }, [enabled, state]);
  const meta = feedMeta(enabled && state.scope === enabled ? state : empty, Date.now());
  return [meta.isStale ? null : state.value, accept, meta];
}

export function useRiskFeeds(enabled, fetchContract, account = enabled) {
  const [liveSentiment, setLiveSentiment, sentimentMeta] =
    useFeed(enabled, fetchLimitUpPool, 'sentiment', validSentiment);
  const [strategyTrustGates, setStrategyTrustGates, trustGateMeta] =
    useFeed(enabled, fetchStrategyPerf, 'trustGates', validTrust);
  const [auditTick, setAuditTick] = useState(0);
  const refreshReadiness = useCallback(() => setAuditTick(t => t + 1), []);
  const [readinessAudit, , readinessMeta] = useFeed(enabled && account, loadAudit, 'audit', validAudit, auditTick);
  useEffect(() => {
    if (!enabled) return;
    fetchContract();
    const timer = setInterval(() => { if (!document.hidden) fetchContract(); }, 180000);
    return () => clearInterval(timer);
  }, [enabled, fetchContract]);
  return { readinessAudit, readinessMeta, refreshReadiness, liveSentiment, setLiveSentiment, sentimentMeta, strategyTrustGates, setStrategyTrustGates, trustGateMeta };
}
