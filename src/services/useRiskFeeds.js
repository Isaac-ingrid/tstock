import { useCallback, useEffect, useState } from 'react';
import { fetchLimitUpPool, fetchStrategyPerf } from './api.js';
import { feedMeta, FEED_TTL } from './preTradeGuard.js';

const empty = { loaded: false, lastUpdatedAt: 0, error: '', value: null };
const validSentiment = value => ['GREEN', 'YELLOW', 'RED'].includes(value?.riskValve);
const validTrust = value => value && Object.values(value).some(item => Number.isFinite(item?.recR));

function useFeed(enabled, fetcher, field, validate) {
  const [state, set] = useState(empty);
  const accept = useCallback(value => {
    if (!validate(value)) {
      set(prev => ({ ...prev, error: '数据缺失或无效' }));
      return;
    }
    set({ loaded: true, lastUpdatedAt: Date.now(), error: '', value });
  }, [validate]);

  useEffect(() => {
    if (!enabled) { set(empty); return; }
    let cancelled = false;
    let pending = false;
    let retry;
    async function refresh() {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const result = await fetcher();
        if (!result?.ok || !validate(result[field])) throw new Error('数据缺失或无效');
        if (!cancelled) {
          clearTimeout(retry);
          accept(result[field]);
        }
      } catch (err) {
        if (!cancelled) {
          set(prev => ({ ...prev, error: err.message || '拉取失败' }));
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
  }, [enabled, fetcher, field, validate, accept]);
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
  const meta = feedMeta(state, Date.now());
  return [meta.isStale ? null : state.value, accept, meta];
}

export function useRiskFeeds(enabled, fetchContract) {
  const [liveSentiment, setLiveSentiment, sentimentMeta] =
    useFeed(enabled, fetchLimitUpPool, 'sentiment', validSentiment);
  const [strategyTrustGates, setStrategyTrustGates, trustGateMeta] =
    useFeed(enabled, fetchStrategyPerf, 'trustGates', validTrust);
  useEffect(() => {
    if (!enabled) return;
    fetchContract();
    const timer = setInterval(() => { if (!document.hidden) fetchContract(); }, 180000);
    return () => clearInterval(timer);
  }, [enabled, fetchContract]);
  return { liveSentiment, setLiveSentiment, sentimentMeta, strategyTrustGates, setStrategyTrustGates, trustGateMeta };
}
