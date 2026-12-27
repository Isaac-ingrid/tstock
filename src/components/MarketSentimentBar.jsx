import React, { useState, useEffect, useCallback, useRef } from 'react';
import { fetchLimitUpPool } from '../services/api.js';
import { isAShareLiveWatchNow } from '../services/calendar.js';
import { deriveRotationGateFromSentiment } from '../services/positionSizing.js';

/**
 * 全市场超短情绪温度计 & 炸板率风控总阀（Phase 3 紧凑 Bento 指标卡版）
 * 默认浓缩为单行高密度遥测卡，与 PreMarketPanel 等高并排；点击「指令 ▾」展开完整做T/打板可做与禁止细则
 */
export default function MarketSentimentBar({
  externalSentiment = null,
  compact = false,
  onSentimentChange = null,
}) {
  const [sentiment, setSentiment] = useState(externalSentiment);
  const [coverage, setCoverage] = useState(null);
  const [loading, setLoading] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const onSentimentChangeRef = useRef(onSentimentChange);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    onSentimentChangeRef.current = onSentimentChange;
  }, [onSentimentChange]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadSentiment = useCallback(async (silent = false) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    if (!silent && mountedRef.current) setLoading(true);
    try {
      const res = await fetchLimitUpPool();
      if (!mountedRef.current) return;
      if (onSentimentChangeRef.current?.(res) === false) {
        setSentiment(null);
        return;
      }
      if (res && res.ok && res.sentiment) {
        setSentiment(res.sentiment);
        setCoverage(res.evaluationCoverage || null);
      }
    } catch (_) {
      if (mountedRef.current) onSentimentChangeRef.current?.(null);
    } finally {
      inFlightRef.current = false;
      if (!silent && mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (externalSentiment) {
      setSentiment(externalSentiment);
      return undefined;
    }
    loadSentiment(true);
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!isAShareLiveWatchNow()) return;
      loadSentiment(true);
    }, 60000);
    return () => clearInterval(timer);
  }, [externalSentiment, loadSentiment]);

  if (!sentiment) {
    return (
      <div className="msb-card is-loading" aria-busy="true">
        <span className="msb-loading-txt">市场情绪风控总阀同步中…</span>
      </div>
    );
  }

  const {
    temperature = 50,
    cyclePhase = '震荡',
    riskValve = 'GREEN',
    valveLabel = '正常',
    valveAction = '',
    doAction = '',
    dontAction = '',
    limitUpCount = 0,
    brokenBoardCount = 0,
    brokenRate = 0,
    limitDownCount = 0,
    upCount = 0,
    downCount = 0,
    upRatio = null,
    maxLadder = 0,
    yesterdayPremiumMean,
    yesterdayPremiumMedian,
    promotionRate,
    promotionSample,
    macroTiming = null,
    rotationGate = null,
  } = sentiment;

  // 复用 positionPolicy.js 单一真源，杜绝 upRatio 默认 0 误报 BROAD_SELLOFF 与多处五态规则漂移
  const effRotationGate = (() => {
    if (rotationGate && typeof rotationGate === 'object') return rotationGate;
    if (!macroTiming) return null;
    const { rotGate } = deriveRotationGateFromSentiment(sentiment, null);
    if (!rotGate) return null;
    const shortOpen = Boolean(rotGate.shortGateOpen);
    return {
      ...rotGate,
      shortGateLabel:
        rotGate.shortGateLabel ||
        (shortOpen
          ? rotGate.fiveState === 'BROAD_RALLY'
            ? '✅ 短线顺风放行'
            : '✅ 分化短线门禁放行'
          : rotGate.fiveState === 'STRUCTURAL_ROTATION'
          ? '🟠 分化短线收紧'
          : '🛑 短线接力暂停'),
      ignitionRuleHint:
        rotGate.ignitionRuleHint || '起爆严选：主线或 RS5d≥+1.5% + 评分≥80 + (震仓点火或 RS5d≥+0.8%)',
    };
  })();

  const isDanger = riskValve === 'RED' || macroTiming?.posture === 'HOLD_FIRE';
  const isWarn = riskValve === 'YELLOW';
  const toneCls = isDanger ? 'tone-danger' : isWarn ? 'tone-warn' : 'tone-safe';

  return (
    <div className={`msb-card ${toneCls} ${compact ? 'is-compact' : ''}`}>
      <div className="msb-main-row">
        <div className="msb-left">
          <span className={`msb-valve-pill ${toneCls}`}>{valveLabel}</span>

          <span className="msb-temp num-mono" title="全市场超短综合情绪温度 (0~100)">
            <b>{Math.round(temperature)}°</b>
            <em>{cyclePhase}</em>
          </span>

          <div className="msb-metrics num-mono">
            <span title="上涨家数 : 下跌家数">
              涨跌 <b className="c-up">{upCount}</b>:<b className="c-down">{downCount}</b>
              <small>({upRatio !== null && upRatio !== undefined && Number.isFinite(Number(upRatio)) ? `${Number(upRatio).toFixed(0)}%` : '—'})</small>
            </span>
            <span className="msb-dot" aria-hidden="true" />
            <span title={`涨停 ${limitUpCount} 家 / 炸板 ${brokenBoardCount} 家`}>
              炸板{' '}
              <b className={brokenRate >= 40 ? 'c-up' : brokenRate >= 30 ? 'c-warn' : 'c-down'}>
                {Number(brokenRate || 0).toFixed(0)}%
              </b>
            </span>
            <span className="msb-dot" aria-hidden="true" />
            <span title={`跌停 ${limitDownCount} 家 · 最高连板 ${maxLadder} 板`}>
              高标 <b className="c-info">{maxLadder}板</b>
              {limitDownCount >= 10 && <em className="msb-dt-warn"> · 跌停{limitDownCount}</em>}
            </span>
            {macroTiming && (
              <>
                <span className="msb-dot" aria-hidden="true" />
                <span
                  title={`${macroTiming.anchorName || '上证'} ${macroTiming.structureLabel || ''} ｜ BOLL 支撑 ${macroTiming.bollLower || '—'} / 中轨 ${macroTiming.bollMid || '—'} / 压力 ${macroTiming.bollUpper || '—'} ｜ ${macroTiming.reason || ''}`}
                  style={{ fontWeight: 700 }}
                >
                  天时{' '}
                  <b
                    className={
                      macroTiming.posture === 'FULL_ATTACK'
                        ? 'c-up'
                        : macroTiming.posture === 'HOLD_FIRE'
                        ? 'c-down'
                        : 'c-warn'
                    }
                  >
                    {macroTiming.structureLabel}·{macroTiming.rangeText}
                  </b>
                  {macroTiming.topDivergence && (
                    <em style={{ color: 'var(--up)', marginLeft: '4px', fontStyle: 'normal', fontWeight: 800 }}>
                      ⚠️顶背离
                    </em>
                  )}
                  {macroTiming.bottomDivergence && (
                    <em style={{ color: 'var(--down-d)', marginLeft: '4px', fontStyle: 'normal', fontWeight: 800 }}>
                      🎯底背离
                    </em>
                  )}
                </span>
                {macroTiming.oneilRegime?.primary?.distributionDays?.available && (
                  <>
                    <span className="msb-dot" aria-hidden="true" />
                    <span
                      title={`${macroTiming.oneilRegime.summary || ''}（${macroTiming.oneilRegime.note || ''}）`}
                      style={{ fontSize: '11.5px', fontWeight: 700 }}
                    >
                      {macroTiming.oneilRegime.primary.distributionDays.riskLabel}
                      {macroTiming.oneilRegime.primary.ftd?.available &&
                        macroTiming.oneilRegime.primary.ftd.state !== 'UPTREND_INTACT' && (
                          <em style={{ fontStyle: 'normal', marginLeft: '5px', color: 'var(--accent)' }}>
                            {macroTiming.oneilRegime.primary.ftd.stateLabel}
                          </em>
                        )}
                    </span>
                  </>
                )}
              </>
            )}
            {effRotationGate && (
              <>
                <span className="msb-dot" aria-hidden="true" />
                <span
                  title={`${effRotationGate.fiveStateLabel} ｜ ${effRotationGate.shortGateReason} ｜ ${effRotationGate.ignitionRuleHint || ''}`}
                  style={{
                    fontSize: '11px',
                    padding: '1px 6px',
                    borderRadius: '4px',
                    fontWeight: 700,
                    background: effRotationGate.shortGateOpen ? 'var(--safe-bg)' : 'var(--warn-bg)',
                    color: effRotationGate.shortGateOpen ? 'var(--safe-d)' : 'var(--warn-d)',
                    border: `1px solid ${effRotationGate.shortGateOpen ? 'var(--safe-b)' : 'var(--warn-b)'}`,
                  }}
                >
                  {effRotationGate.shortGateLabel}
                </span>
              </>
            )}
            {coverage && coverage.verdict !== 'complete' && (
              <>
                <span className="msb-dot" aria-hidden="true" />
                <span
                  title={coverage.summaryText}
                  style={{
                    fontSize: '10.5px',
                    padding: '1px 6px',
                    borderRadius: '4px',
                    background: 'var(--warn-bg)',
                    border: '1px solid var(--warn-b)',
                    color: 'var(--warn)',
                    fontWeight: 700,
                  }}
                >
                  ⚠️ 覆盖降级 {coverage.evaluated}/{coverage.universe_size}
                </span>
              </>
            )}
          </div>
        </div>

        <div className="msb-right">
          {!externalSentiment && (
            <button
              type="button"
              className="msb-btn"
              onClick={() => loadSentiment(false)}
              disabled={loading}
              title="刷新全市场情绪与炸板率"
              aria-label="刷新全市场情绪与炸板率"
            >
              {loading ? '…' : '↻'}
            </button>
          )}
          <button
            type="button"
            className={`msb-btn ${detailOpen || isDanger ? 'active' : ''}`}
            onClick={() => setDetailOpen((v) => !v)}
            aria-expanded={detailOpen}
          >
            {detailOpen ? '收起 ▴' : '指令 ▾'}
          </button>
        </div>
      </div>

      {/* 红灯退潮总阀默认直出简短警示，平时按需点击「指令 ▾」展开 */}
      {(detailOpen || isDanger) && (
        <div className="msb-drawer">
          <div className="msb-cmd-line">
            <b>总阀指令：</b>
            <span>{valveAction}</span>
            {yesterdayPremiumMean != null && (
              <span className="num-mono msb-extra-stat">
                · 昨涨停溢价{' '}
                <b className={yesterdayPremiumMean >= 0 ? 'c-up' : 'c-down'}>
                  {yesterdayPremiumMean >= 0 ? '+' : ''}
                  {Number(yesterdayPremiumMean).toFixed(2)}%
                </b>
                {yesterdayPremiumMedian != null && ` (中位 ${Number(yesterdayPremiumMedian).toFixed(2)}%)`}
              </span>
            )}
            {promotionRate != null && (
              <span className="num-mono msb-extra-stat">
                · 晋级率 <b>{Number(promotionRate).toFixed(1)}%</b> ({promotionSample || '0/0'})
              </span>
            )}
          </div>
          {macroTiming && (
            <div className="msb-cmd-line" style={{ marginTop: '5px', fontSize: '11.5px' }}>
              <b>🧭 第一步·顺天时（{macroTiming.postureLabel} · 建议仓位 {macroTiming.rangeText}）：</b>
              <span>{macroTiming.reason}</span>
              {macroTiming.bollMid > 0 && (
                <span className="num-mono msb-extra-stat">
                  {' '}｜ 上证 BOLL 下轨支撑 <b>{macroTiming.bollLower}</b> · 中轨 <b>{macroTiming.bollMid}</b> · 上轨压力 <b>{macroTiming.bollUpper}</b>
                </span>
              )}
              {macroTiming.oneilRegime?.summary && (
                <div style={{ marginTop: '3px', color: 'var(--sub)' }}>
                  <b>📐 O&apos;Neil 派发日与 FTD 状态机：</b>
                  <span>{macroTiming.oneilRegime.summary}</span>
                  <span style={{ color: 'var(--mute)', marginLeft: '6px' }}>（技术启发式预警，非校准胜率概率）</span>
                </div>
              )}
            </div>
          )}
          {effRotationGate && (
            <div className="msb-cmd-line" style={{ marginTop: '4px', fontSize: '11.5px', color: 'var(--text)' }}>
              <b>🔬 五态分化严选门禁（{effRotationGate.fiveStateLabel}）：</b>
              <span style={{ color: effRotationGate.shortGateOpen ? 'var(--safe-d)' : 'var(--warn-d)', fontWeight: 700 }}>
                {effRotationGate.shortGateLabel}
              </span>
              <span> — {effRotationGate.shortGateReason}。</span>
              {effRotationGate.ignitionRuleHint && (
                <span style={{ color: 'var(--sub)', marginLeft: '6px' }}>｜ {effRotationGate.ignitionRuleHint}</span>
              )}
            </div>
          )}
          {(doAction || dontAction) && (
            <div className="msb-do-dont">
              {doAction && <span className="msb-pill-do">宜：{doAction}</span>}
              {dontAction && <span className="msb-pill-dont">忌：{dontAction}</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
