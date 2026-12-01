'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { f2 } from '../services/utils.js';
import { resolveStockInput } from '../services/api.js';

/**
 * 全局 Ctrl+K / Cmd+K 键盘精灵搜股与快捷导航面板
 */
export default function QuickSearchModal({
  open = false,
  pool = [],
  onClose,
  onSelectStock,
  onAddStock,
  onJumpDiagnosis,
  onJumpIgnition,
  onOpenBrokerImport,
  onNavigate,
}) {
  const [query, setQuery] = useState('');
  const [remoteItems, setRemoteItems] = useState([]);
  const [searching, setSearching] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setRemoteItems([]);
      setActiveIdx(0);
      setTimeout(() => inputRef.current?.focus(), 30);
    }
  }, [open]);

  const poolByCode = useMemo(() => {
    const m = new Map();
    (pool || []).forEach((s) => {
      const c6 = String(s?.code || '').replace(/\D/g, '').padStart(6, '0');
      if (c6 && c6 !== '000000') m.set(c6, s);
    });
    return m;
  }, [pool]);

  const localMatches = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = (pool || []).filter((s) => {
      if (!s) return false;
      if (!q) return true;
      return (
        String(s.code || '').toLowerCase().includes(q) ||
        String(s.name || '').toLowerCase().includes(q)
      );
    });
    return list.slice(0, 8).map((s) => ({
      code: String(s.code || '').replace(/\D/g, '').padStart(6, '0'),
      name: s.name || s.code,
      price: +s.price || 0,
      shares: +s.shares || 0,
      inPool: true,
    }));
  }, [pool, query]);

  useEffect(() => {
    if (!open) return undefined;
    const q = query.trim();
    if (!q || q.length < 2) {
      setRemoteItems([]);
      setSearching(false);
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await resolveStockInput(q);
        if (cancelled) return;
        const cands = res?.status === 'multiple'
          ? res.candidates || []
          : res?.candidate
          ? [res.candidate]
          : [];
        const filtered = cands
          .map((c) => {
            const c6 = String(c.code || '').replace(/\D/g, '').padStart(6, '0');
            return {
              code: c6,
              name: c.name || c6,
              price: +(poolByCode.get(c6)?.price || 0),
              shares: +(poolByCode.get(c6)?.shares || 0),
              inPool: poolByCode.has(c6),
            };
          })
          .filter((x) => x.code && !localMatches.some((l) => l.code === x.code))
          .slice(0, 8);
        setRemoteItems(filtered);
      } catch (_) {
        if (!cancelled) setRemoteItems([]);
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query, poolByCode, localMatches]);

  const combined = useMemo(() => [...localMatches, ...remoteItems], [localMatches, remoteItems]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query, combined.length]);

  if (!open) return null;

  const triggerPrimary = async (item) => {
    if (!item) return;
    if (item.inPool) {
      onSelectStock?.(item.code);
      onClose?.();
    } else if (onAddStock) {
      await onAddStock(item.code, { name: item.name });
      onClose?.();
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose?.();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => (combined.length ? (i + 1) % combined.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => (combined.length ? (i - 1 + combined.length) % combined.length : 0));
    } else if (e.key === 'Enter' && combined[activeIdx]) {
      e.preventDefault();
      triggerPrimary(combined[activeIdx]);
    }
  };

  return (
    <div className="modal-mask" onClick={onClose} style={{ alignItems: 'flex-start', paddingTop: '10vh' }}>
      <div
        className="modal-box"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: '580px', width: '92vw', overflow: 'hidden' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '12px 14px', borderBottom: '1px solid var(--line)' }}>
          <span style={{ fontSize: '16px' }}>🔎</span>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="输入 6 位代码、股票名称或拼音首字母（如 600519 / 茅台 / gzmt）…"
            autoComplete="off"
            style={{
              flex: 1,
              border: 'none',
              outline: 'none',
              background: 'transparent',
              color: 'var(--text)',
              fontSize: '14px',
              fontWeight: 600,
            }}
          />
          <kbd style={{ fontSize: '10.5px', padding: '2px 6px', borderRadius: '4px', border: '1px solid var(--line)', color: 'var(--mute)' }}>
            ESC
          </kbd>
        </div>

        <div style={{ maxHeight: '360px', overflowY: 'auto', padding: '8px' }}>
          {searching && (
            <div style={{ padding: '8px 10px', fontSize: '12px', color: 'var(--mute)' }}>
              正在全市场检索 A 股标的…
            </div>
          )}

          {combined.length > 0 ? (
            combined.map((item, idx) => {
              const isSel = idx === activeIdx;
              return (
                <div
                  key={item.code}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => triggerPrimary(item)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    padding: '8px 10px',
                    borderRadius: '8px',
                    cursor: 'pointer',
                    background: isSel ? 'var(--surface2)' : 'transparent',
                    border: isSel ? '1px solid var(--line2)' : '1px solid transparent',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                    <span className="num-mono" style={{ fontSize: '12px', color: 'var(--sub)', fontWeight: 700 }}>
                      {item.code}
                    </span>
                    <b style={{ fontSize: '13.5px', color: 'var(--text)' }}>{item.name}</b>
                    {item.inPool && (
                      <span style={{ fontSize: '10.5px', padding: '1px 6px', borderRadius: '99px', background: item.shares > 0 ? 'var(--up-bg)' : 'var(--info-bg)', color: item.shares > 0 ? 'var(--up-d)' : 'var(--info-d)', fontWeight: 700 }}>
                        {item.shares > 0 ? `持仓 ${item.shares}股` : '在池'}
                      </span>
                    )}
                    {item.price > 0 && (
                      <span className="num-mono" style={{ fontSize: '12px', color: 'var(--mute)' }}>
                        ¥{f2(item.price)}
                      </span>
                    )}
                  </div>

                  <div style={{ display: 'flex', gap: '5px', flexShrink: 0 }} onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="mini primary"
                      style={{ marginLeft: 0, fontSize: '11px', padding: '3px 8px' }}
                      onClick={() => triggerPrimary(item)}
                    >
                      {item.inPool ? '⚡ 定位卡片' : '＋ 加入自选'}
                    </button>
                    {onJumpDiagnosis && (
                      <button
                        type="button"
                        className="mini"
                        style={{ marginLeft: 0, fontSize: '11px', padding: '3px 7px' }}
                        onClick={() => {
                          onJumpDiagnosis(item.code);
                          onClose?.();
                        }}
                      >
                        🩺 诊股
                      </button>
                    )}
                    {onJumpIgnition && (
                      <button
                        type="button"
                        className="mini"
                        style={{ marginLeft: 0, fontSize: '11px', padding: '3px 7px' }}
                        onClick={() => {
                          onJumpIgnition(item.code);
                          onClose?.();
                        }}
                      >
                        🚀 起爆
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          ) : (
            <div style={{ padding: '18px 10px', textAlign: 'center', fontSize: '12.5px', color: 'var(--mute)' }}>
              {query.trim() ? '未找到匹配的 A 股标的，请检查代码或简称' : '自选池为空，直接输入 6 位代码或中文名称即可搜索加股'}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', padding: '8px 12px', borderTop: '1px solid var(--line)', background: 'var(--surface2)', fontSize: '11px', color: 'var(--sub)' }}>
          <span>↑↓ 选择 · Enter 定位/加入 · Ctrl+K 随时呼出</span>
          <div style={{ display: 'flex', gap: '6px' }}>
            {onOpenBrokerImport && (
              <button
                type="button"
                className="mini"
                style={{ marginLeft: 0, fontSize: '11px', padding: '2px 8px' }}
                onClick={() => {
                  onClose?.();
                  onOpenBrokerImport('positions');
                }}
              >
                📑 券商持仓/交割单导入
              </button>
            )}
            {onNavigate && (
              <button
                type="button"
                className="mini"
                style={{ marginLeft: 0, fontSize: '11px', padding: '2px 8px' }}
                onClick={() => {
                  onClose?.();
                  onNavigate('/tail');
                }}
              >
                🌙 尾盘黑马
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
