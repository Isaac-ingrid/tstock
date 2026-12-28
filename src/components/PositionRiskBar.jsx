import React, { useState, useEffect, useMemo } from 'react';
import { posCalc } from '../services/api.js';
import { money } from '../services/utils.js';
import { getUpcomingHolidayReminder, syncRemoteTradeCalendar } from '../services/calendar.js';
import RiskRulesModal from './RiskRulesModal.jsx';
import {
  holidayReminderForRules,
  POS_RULES_KEY,
  DEFAULT_POS_RULES,
  loadPosRules,
  savePosRules,
  getAllowedPosCap,
  evaluateHolidayPositionGuard,
} from '../services/risk.js';

export {
  POS_RULES_KEY,
  DEFAULT_POS_RULES,
  loadPosRules,
  savePosRules,
  getAllowedPosCap,
  evaluateHolidayPositionGuard,
};

export default function PositionRiskBar({
  pool = [],
  tailActives = [],
  totalAssets = 100000,
  cash = 0,
  initialCapital = 100000,
  onUpdateTotalAssets,
  onUpdateCash,
  onUpdateInitialCapital,
  sentiment = null,
  posRules = DEFAULT_POS_RULES,
  tiltState = null,
  onUpdateRules,
  onUnlockTilt,
  onRelockTilt,
  onSelectStock,
  referenceDate = null,
  rulesOpen, onRulesOpenChange, unclosedTCount = 0, entryLimit, dailyRisk,
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = rulesOpen ?? localOpen;
  const setOpen = onRulesOpenChange ?? setLocalOpen;
  const [confirmingUnlock, setConfirmingUnlock] = useState(false);
  const [calTick, setCalTick] = useState(0);

  useEffect(() => {
    let mounted = true;
    syncRemoteTradeCalendar().then(() => {
      if (mounted) setCalTick((t) => t + 1);
    });
    return () => {
      mounted = false;
    };
  }, []);

  const assets = Math.max(1, +totalAssets || 0);
  const { capPct: sentimentCap, label: capLabel } = getAllowedPosCap(sentiment, posRules);
  const capPct = entryLimit ?? sentimentCap;

  const { holdings, totalMkt, totalPosPct, overweightList } = useMemo(() => {
    const list = [];
    let mkt = 0;
    const byCode = new Map();

    (pool || []).forEach((s) => {
      const p = posCalc(s);
      if (p.hasPos) {
        const code6 = String(s.code || '').padStart(6, '0');
        mkt += p.curMkt;
        const entry = {
          key: code6,
          code6,
          name: s.name || s.code,
          mkt: p.curMkt,
          pct: (p.curMkt / assets) * 100,
          isTail: false,
          isOver: false,
        };
        byCode.set(code6, entry);
        list.push(entry);
      }
    });

    (tailActives || []).forEach((t, idx) => {
      const sh = Math.round(+t.shares || 0);
      if (sh <= 0 || t.status === 'closed') return;
      const px = +t.price || +t.cost || 0;
      const curMkt = sh * px;
      const code6 = String(t.code || '').padStart(6, '0');
      mkt += curMkt;
      if (byCode.has(code6)) {
        const existing = byCode.get(code6);
        existing.mkt += curMkt;
        existing.pct = (existing.mkt / assets) * 100;
        existing.name = existing.name.includes('⚡尾盘') ? existing.name : `${existing.name} (+⚡尾盘)`;
      } else {
        const entry = {
          key: `tail_${code6}_${t.id || idx}`,
          code6,
          name: `${t.name || t.code} (⚡尾盘)`,
          mkt: curMkt,
          pct: (curMkt / assets) * 100,
          isTail: true,
          isOver: false,
        };
        list.push(entry);
        byCode.set(code6, entry);
      }
    });

    list.forEach((item) => {
      item.isOver = item.pct > posRules.singleMaxPct;
    });
    list.sort((a, b) => b.pct - a.pct);
    return {
      holdings: list,
      totalMkt: mkt,
      totalPosPct: (mkt / assets) * 100,
      overweightList: list.filter((x) => x.isOver),
    };
  }, [pool, tailActives, assets, posRules.singleMaxPct]);

  const holidayReminder = useMemo(
    () => holidayReminderForRules(getUpcomingHolidayReminder(referenceDate || new Date()), posRules),
    [referenceDate, calTick, posRules]
  );
  const holidayGuard = useMemo(
    () =>
      evaluateHolidayPositionGuard({
        totalPosPct,
        totalMkt,
        totalAssets: assets,
        emotionCapPct: capPct,
        holidayReminder,
      }),
    [totalPosPct, totalMkt, assets, capPct, holidayReminder]
  );

  const isOverTotal = totalPosPct > capPct + 0.1;
  const excessAmt = Math.max(0, totalMkt - (assets * capPct) / 100);
  const isTiltLocked = Boolean(tiltState?.isLocked);
  return (
    <div
      className={`pos-risk-wrap ${
        isOverTotal || isTiltLocked
          ? 'is-danger'
          : holidayGuard.isYellowCard || overweightList.length > 0 || tiltState?.isWarning
          ? 'is-warn'
          : ''
      }`}
    >
      <div className="risk-summary">
        <div className="risk-exposure">
          <progress aria-label="总仓位百分比" max={100} value={Math.min(100, Math.max(0, totalPosPct))} />
          <b>仓位 {totalPosPct.toFixed(1)}% / 上限 {capPct}%</b>
        </div>
        {dailyRisk && <span>今日已用风险 <strong>{dailyRisk.missingRiskLog ? '待核对' : dailyRisk.usedTotalR.toFixed(2) + 'R / 2.00R'}</strong></span>}
        <span>单票上限 <b>{posRules.singleMaxPct}%</b></span>
        <span>可用现金 ¥{money(cash).replace('+', '')}</span>
        {unclosedTCount > 0 && <strong>未平T {unclosedTCount} 笔</strong>}
        <span>{capLabel}{entryLimit < sentimentCap && ' · 降级限仓'}</span>
        {holidayGuard.active && <span>{holidayGuard.holidayName}前 ≤ {holidayGuard.effectiveCapPct}%</span>}
        {posRules.pilotMode && <span>Pilot 限额</span>}
        <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
          <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
            <circle cx="12" cy="12" r="3" />
            <path d="M10 2h4l1 3 3 1 3-1 2 4-3 2v2l3 2-2 4-3-1-3 1-1 3h-4l-1-3-3-1-3 1-2-4 3-2v-2L1 9l2-4 3 1 3-1z" />
          </svg> 规则设置
        </button>
      </div>
      {(isOverTotal || overweightList.length > 0 || tiltState?.isWarning || tiltState?.enabled === false) && (
        <div className="position-warnings" role="alert">
          {isOverTotal && <span>总仓超限 ¥{money(excessAmt).replace('+', '')}</span>}
          {overweightList.map(h => <span key={h.key}>{h.name} 单票超限 {h.pct.toFixed(1)}% / {posRules.singleMaxPct}%</span>)}
          {tiltState?.enabled === false && <span>防上头保护已关闭</span>}
          {tiltState?.isWarning && <span>逼近熔断红线 · 连亏 {tiltState.consecLosses}/{tiltState.maxConsecLosses} 笔 · 回撤 {tiltState.effectiveLossPct.toFixed(2)}%</span>}
        </div>
      )}

      {/* 防上头熔断锁激活横幅（默认常驻，无需展开即可见） */}
      {isTiltLocked && (
        <div className="tilt-lock-banner">
          <div className="tilt-lock-main">
            <div className="tilt-lock-txt">
              <div>
                <b>🛑 已触发「单日防上头熔断锁」：</b>
                {(tiltState.reasons || []).join('；')}
              </div>
              <div style={{ marginTop: 2, fontSize: 11.5 }}>
                系统已自动锁定<b>「新开仓 / 直接买入 / 正T低吸 / 尾盘建仓」</b>，严防亏损后急于翻本越做越错；
                <b>「直接卖出 / 止损清仓 / 倒T高抛 / 尾盘平仓」不受影响，100% 保持畅通</b>。
              </div>
            </div>
            {tiltState.relockedAfterOverride ? (
              <span
                style={{
                  fontSize: 11.5,
                  fontWeight: 800,
                  color: 'var(--up-d)',
                  background: 'var(--up-bg)',
                  padding: '4px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--up-b)',
                }}
              >
                ⛔ 二次硬锁死（今日禁再解锁，明日再战）
              </span>
            ) : !confirmingUnlock ? (
              <button
                type="button"
                className="mini"
                style={{ marginLeft: 0, borderColor: 'var(--up)', color: 'var(--up-d)', background: 'var(--card)' }}
                onClick={() => setConfirmingUnlock(true)}
              >
                🧘 冷静复盘申请解锁
              </button>
            ) : null}
          </div>

          {confirmingUnlock && !tiltState.relockedAfterOverride && (
            <div className="tilt-pledge-box">
              <span>
                📋 <b>纪律确认：</b>本人已深呼吸冷静复盘，绝不报复性重仓赌反弹；解锁后若再新增 1 笔亏损或回撤扩大 ≥0.5%，接受今日二次硬锁死。
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="mini"
                  style={{ marginLeft: 0 }}
                  onClick={() => setConfirmingUnlock(false)}
                >
                  继续锁仓休息
                </button>
                <button
                  type="button"
                  className="mini primary"
                  style={{ marginLeft: 0, background: 'var(--up)', borderColor: 'var(--up)' }}
                  onClick={() => {
                    setConfirmingUnlock(false);
                    if (onUnlockTilt) onUnlockTilt();
                  }}
                >
                  确认冷静并临时解锁
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 连续≥3天长假前1-2个交易日：超建议上限自动亮黄牌常驻降仓提示条 */}
      {holidayGuard.isYellowCard && (
        <div className={`pr-holiday-warn-bar ${holidayGuard.remainingTradeDays === 1 ? 'is-final' : ''}`}>
          <div className="pr-hw-main">
            <span className="pr-hw-badge">
              🟨 {holidayGuard.remainingTradeDays === 1 ? '长假收官红牌' : '节前控仓黄牌'}
            </span>
            <span className="pr-hw-txt">
              距<b>{holidayGuard.holidayName}</b>连休 <b>{holidayGuard.closedDays}天</b>（
              {holidayGuard.closureStart.slice(5)}~{holidayGuard.closureEnd.slice(5)}，
              {holidayGuard.reopenDate.slice(5)} 开市）仅剩 <b>{holidayGuard.remainingTradeDays}</b> 个交易日：
              当前总仓 <b>{totalPosPct.toFixed(1)}%</b> 超出{holidayGuard.capSourceLabel}{' '}
              <b>{holidayGuard.excessPct}%</b>，建议逢冲高降仓约{' '}
              <b>¥{holidayGuard.excessAmt.toLocaleString('zh-CN')}</b>。
              {holidayGuard.windowNote}。
            </span>
          </div>
          <button
            type="button"
            className="mini"
            style={{ marginLeft: 0 }}
            onClick={() => setOpen(true)}
          >
            查看持仓分布
          </button>
        </div>
      )}

      {/* 冷静解锁观察期提示条 */}
      {!isTiltLocked && tiltState?.isOverridden && (
        <div className="tilt-override-bar">
          <span>
            🧘 当前处于<b>「熔断冷静解锁观察期」</b>：仅允许确定性买点轻仓试单；若今日再亏 1 笔或回撤继续恶化 ≥0.5% 将触发全天二次硬锁死。
          </span>
          <button
            type="button"
            className="mini"
            style={{ marginLeft: 0 }}
            onClick={() => onRelockTilt && onRelockTilt()}
          >
            🔒 重新上锁休息
          </button>
        </div>
      )}

      {open && <RiskRulesModal
        {...{ totalAssets, cash, initialCapital, posRules, holdings, onUpdateTotalAssets, onUpdateCash,
          onUpdateInitialCapital, onUpdateRules, onSelectStock }}
        locked={isTiltLocked}
        onClose={() => setOpen(false)}
      />}
    </div>
  );
}
