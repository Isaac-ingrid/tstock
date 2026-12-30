import React, { useState, useMemo, useEffect, useRef } from 'react';
import { calc, posCalc, computeLeadingMomentum } from '../services/api.js';
import {
  f2,
  money,
  getTodayTStatus,
  copyPlain,
  toastWarn,
  STOCK_CATEGORIES,
  CATEGORY_META,
  resolveStockCategory,
  applyStockCategory,
} from '../services/utils.js';
import { getUpcomingHolidayReminder } from '../services/calendar.js';
import { evaluateChannelHoldingDiscipline, evaluatePreTradeHolidayGuard } from '../services/risk.js';
import { evaluateHoldingLifecycle, computeOneRSizing, resolvePositionRMultiplier } from '../services/tradingSystem.js';

/**
 * 根据「自选观察」vs「实盘持仓」分别生成清晰、直白的买卖点判定结论：
 * - 自选（shares === 0）：明确回答「现在是不是买点？」+ 目标低吸价/止损价
 * - 持仓（shares > 0）：明确回答「现在是卖点、买点、止损还是持股观望？」+ 浮盈与触发价
 * - 统一联动全市场情绪红灯总阀、盘前公告高危排雷、盘中分时异动（急拉/跳水/冲板回落）、单日防上头熔断锁与双通道持仓铁律
 */
export function buildActionSignal(stock, { sentiment = null, noticeRisk = null, tiltState = null, tradeLogs = [] } = {}) {
  const pc = +stock.prevClose || 0;
  const px = +stock.price || pc;
  const chg = pc > 0 ? ((px - pc) / pc) * 100 : 0;
  const pos = posCalc(stock);
  const c = calc(stock);
  const leadMom = computeLeadingMomentum(stock);
  const hasPos = pos.sh > 0;
  const channelDisc = evaluateChannelHoldingDiscipline(stock, {
    tradeLogs,
    sentiment,
    mktLevel: c.mktLevel,
  });

  const hasRedNotice = noticeRisk?.riskLevel === '高风险' && (noticeRisk.redFlags || []).length > 0;
  const redNoticeTag = hasRedNotice ? (noticeRisk.redFlags[0]?.tag || '高危公告') : '';
  const isRedSentiment = sentiment?.riskValve === 'RED';
  const isTiltLocked = Boolean(tiltState?.isLocked);

  const now = Date.now();
  const activeAnomaly =
    stock._anomaly && (!stock._anomaly.at || now - stock._anomaly.at <= 12 * 60 * 1000)
      ? stock._anomaly
      : null;

  const distBuyPct = px > 0 && c.inA > 0 ? ((px - c.inA) / px) * 100 : null;
  const distSellPct = px > 0 && c.outA > 0 ? ((c.outA - px) / px) * 100 : null;

  let kind = 'wait'; // 'buy' | 'sell' | 'hold' | 'stop' | 'warn' | 'wait'
  let badge = '⏳ 暂观望';
  let headline = '信号未明，先看戏不动';
  let triggerText = c.inA > 0 ? `参考低吸 ¥${f2(c.inA)} · 压力 ¥${f2(c.outA)}` : '等待行情同步';

  if (!hasPos) {
    if (hasRedNotice) {
      kind = 'stop';
      badge = `🚫 非买点 · 公告雷(${redNoticeTag})`;
      headline = `近35天检出高危利空【${redNoticeTag}】，一票否决买入`;
      triggerText = '点击下方「🩺 诊股」核查公告明细，排除前严禁建仓';
    } else if (activeAnomaly?.type === 'limit_broken' || activeAnomaly?.type === 'waterfall_down') {
      kind = 'stop';
      badge = activeAnomaly.type === 'limit_broken' ? '🚫 非买点 · 冲板炸板' : '🚫 非买点 · 分时跳水';
      headline = activeAnomaly.summary;
      triggerText = `等分时缩量走平后再评估低吸位 ¥${f2(c.inA)}`;
    } else if (isTiltLocked) {
      kind = 'stop';
      badge = '🚫 熔断期 · 暂停新开仓';
      headline = '已触发单日防上头熔断锁，禁止情绪化追单换股，管住手保本金';
      triggerText = `参考观察位 ¥${f2(c.inA)} · 今日仅复盘不新买`;
    } else if (c.brokenLock || c.bear || c.intradayDistLock) {
      kind = 'stop';
      badge = c.intradayDistLock && !c.brokenLock ? '🚫 非买点 · 均线反压派发' : '🚫 非买点 · 禁接飞刀';
      headline = c.brokenLock
        ? `形态破位（${c.breakDesc || '失守支撑'}），严禁抄底`
        : c.intradayDistLock
        ? '分时均线破位反压（主力派发），严禁盲目接飞刀抄底'
        : '日线空头反压，暂不建仓';
      triggerText = c.intradayDistLock
        ? `观望等放量收回分时均线，上方反压 ¥${f2(+stock.avg || c.outA)}`
        : `观望等重新站稳均线，上方压力 ¥${f2(c.outA)}`;
    } else if (c.sellGate?.confirmed || c.causalState?.sellPullbackActive) {
      kind = 'warn';
      badge = '⚠️ 冲高回落 · 切勿追高';
      headline = c.sellGate?.desc || '当前处于高位冲高回落保护期，自选股严禁半山腰追买';
      triggerText = `耐心等回落企稳至低吸位 ¥${f2(c.inA)} 再评估`;
    } else if (isRedSentiment || c.mktLevel === 'BAD') {
      kind = 'warn';
      badge = isRedSentiment ? '🚫 非买点 · 情绪红灯熔断' : '🚫 非买点 · 大盘否决';
      headline = isRedSentiment
        ? `全市场红灯退潮（炸板率 ${sentiment.brokenRate ?? '—'}%），暂停新开仓`
        : '指数破位日暂停新开仓，管住手';
      triggerText = `等情绪转黄/绿灯或指数收回 MA20 后再看 ¥${f2(c.inA)}`;
    } else if (activeAnomaly?.type === 'rocket_up' && chg >= 4.0) {
      kind = 'warn';
      badge = '⚠️ 放量急拉 · 切忌半路追高';
      headline = `分时5分钟爆量急拉 +${activeAnomaly.deltaPct}%，追高易吃日内回落面`;
      triggerText = `等回踩分时均线 ¥${f2(+stock.avg || c.inA)} 不破再接`;
    } else if (c.mode === 'BUY') {
      const bgStage = c.buyGate?.stage || 'IDLE';
      if (bgStage === 'FALLING_HOLD') {
        kind = 'warn';
        badge = '⚠️ 到买区未止跌 · 禁接飞刀';
        headline = c.buyGate.desc;
        triggerText = `观察位 ¥${f2(c.inA)} 等分时缩量拐头再挂单 · 止损 ¥${f2(c.slA)}`;
      } else if (bgStage === 'CONFIRMED_BUY') {
        kind = 'buy';
        badge = c.ignitionActive ? '▲ B 右侧确认买点 · 主升趋势' : '▲ B 右侧确认买点 · 可执行';
        headline = `${c.buyGate.desc}${c.channelShiftTag ? `（${c.channelShiftTag}）` : ''}`;
        triggerText = `一买 ¥${f2(c.inA)} / 二买 ¥${f2(c.inB)} → 净利止盈 ¥${f2(c.tp1)} · 止损 ¥${f2(c.slA)}`;
      } else if (bgStage === 'AT_ZONE_WATCH') {
        kind = 'wait';
        badge = '⏳ 已入买区 · 待拐头确认';
        headline = c.buyGate.desc;
        triggerText = `买区 ¥${f2(c.inA)}~${f2(c.inB)} · 确认企稳后再入场`;
      } else {
        const isNearBuy = distBuyPct != null && distBuyPct <= 1.2;
        kind = 'buy';
        badge = isNearBuy ? '▲ 临近买区 · 预备盯盘' : '▲ 偏买趋势 · 挂单等回踩';
        headline = isNearBuy
          ? `缩量回踩接近低吸带（距 ¥${f2(c.inA)} 差 ${Math.abs(distBuyPct || 0).toFixed(2)}%），等到位止跌确认`
          : `缩量回踩趋势良好，关注回踩第一买点 ¥${f2(c.inA)}${c.channelShiftTag ? `（${c.channelShiftTag}）` : ''}`;
        triggerText = `一买 ¥${f2(c.inA)} / 二买 ¥${f2(c.inB)} · 止损 ¥${f2(c.slA)}`;
      }
    } else if (c.mode === 'CUT' || chg >= 5.0 || (c.vsAvg != null && c.vsAvg >= 2.5)) {
      kind = 'warn';
      badge = '⚠️ 非买点 · 偏高勿追';
      headline = `日内涨幅/乖离偏大（${chg >= 0 ? '+' : ''}${chg.toFixed(1)}%），切忌追高接盘`;
      triggerText = `耐心等回踩分时均线 ¥${f2(+stock.avg || c.inA)} 再考虑`;
    } else if (c.mode === 'REV') {
      kind = 'warn';
      badge = '⚠️ 非买点 · 无量拉升';
      headline = '上方无量拉升易回落，自选股切勿追买';
      triggerText = `等回落至 ¥${f2(c.inA)} 缩量企稳再看`;
    } else {
      kind = 'wait';
      badge = c.ignitionActive ? '⏳ 强势背景 · 等回踩买区' : '⏳ 非买点 · 空间不足';
      headline = c.ignitionActive
        ? '日线放量多头背景，切忌半路追高，耐心等回踩均线或低吸区确认'
        : c.grid < 3
        ? `日内振幅仅 ${c.amp.toFixed(1)}%（不足3格），缺乏博弈空间`
        : '量价方向未明，继续观察等待明确低吸点';
      triggerText = `关注低吸位 ¥${f2(c.inA)} · 止损 ¥${f2(c.slA)}`;
    }
  } else {
    const hitStop = c.slA > 0 && px > 0 && px <= c.slA && (c.customStopPx > 0 || (pos.floatPct != null && pos.floatPct <= -3.5));
    if (hitStop || (c.brokenLock && pos.floatPct != null && pos.floatPct < 0)) {
      kind = 'stop';
      badge = c.customStopPx > 0 && px <= c.slA ? '⛔ 跌破硬止损线 · 果断离场' : '⛔ 卖点 · 破位减仓/止损';
      headline = c.customStopPx > 0 && px <= c.slA
        ? `现价已跌破预设止损线 ¥${f2(c.slA)}，严格执行第四步纪律果断离场，等重站关键位再纳回观察`
        : c.brokenLock
        ? `形态已破位（${c.breakDesc || '失守生命线'}），反抽即减仓`
        : `触及止损参考线 ¥${f2(c.slA)}，严防深套`;
      triggerText = `跌破 ¥${f2(c.slA)} 不死扛离场 · 可点下方「👁️ 破位观察」移入收复观察池`;
    } else if (activeAnomaly?.type === 'limit_broken') {
      kind = 'sell';
      badge = '▼ S 卖点 · 炸板回落锁盈';
      headline = activeAnomaly.summary;
      triggerText = `优先减仓锁住利润，严禁在炸板回落途中补仓`;
    } else if (c.sellGate?.confirmed || c.mode === 'CUT' || c.sellFlyTriggered || (activeAnomaly?.type === 'rocket_up' && px >= c.outA * 0.995)) {
      kind = 'sell';
      badge = c.sellGate?.confirmed
        ? '▼ S 确认卖点 · 果断高抛'
        : activeAnomaly?.type === 'rocket_up'
        ? '▼ S 急拉卖区 · 分批高抛'
        : '▼ S 已入卖区 · 盯紧滞涨兑现';
      headline = c.sellGate?.confirmed
        ? c.sellGate.desc
        : activeAnomaly?.type === 'rocket_up'
        ? `分时爆量急拉 +${activeAnomaly.deltaPct}% 逼近压力区，顺势分批倒T高抛`
        : c.sellFlyTriggered
        ? '已逼近/越过卖飞线，冲高滞涨分批锁盈（不追回）'
        : `进入 6 格以上亢奋区（${chg >= 0 ? '+' : ''}${chg.toFixed(1)}%），逢滞涨只减不接`;
      triggerText = `第一卖点 ¥${f2(c.outA)} / 第二卖点 ¥${f2(c.outB)}${c.tValidOutPx > 0 ? ` · 净赚0.8%线 ¥${f2(c.tValidOutPx)}` : ''}`;
    } else if (c.sellGate?.stage === 'STRONG_HOLD_RUN') {
      // 严禁把强势持有映射成 kind='buy' 红色买点！使用独立紫色 HOLD 态并明确标示回撤保护线
      kind = 'hold';
      badge = '◆ 强势持有观察 · 守回撤防回吐';
      headline = c.sellGate.desc;
      triggerText = `峰值 ¥${f2(c.sellGate.peakPx || px)} · 回撤防线 ¥${f2(c.sellGate.protectPx || +stock.avg || c.outA)}（暂不新增买入）`;
    } else if (c.mode === 'REV') {
      const isNearSell = distSellPct != null && distSellPct <= 1.2;
      kind = 'sell';
      badge = c.sellGate?.confirmed
        ? '▼ S 确认卖点 · 倒T高抛'
        : c.intradayDistLock
        ? '▼ S 均线反压 · 逢反抽减仓'
        : isNearSell
        ? '▼ 已入卖区 · 等滞涨高抛'
        : '▼ 偏卖点 · 反弹先卖';
      headline = c.intradayDistLock
        ? '分时均线破位反压（主力派发），严禁正T补仓，逢反抽均线/压力区果断倒T减仓'
        : c.bear
        ? '日线空头压制，反弹到压力区先倒T降仓'
        : (c.sellGate?.desc || '无量拉升/分时顶背离，先高抛再等回落接回');
      triggerText = c.intradayDistLock
        ? `反抽均线 ¥${f2(+stock.avg || c.outA)} / 压力 ¥${f2(c.outA)} 优先减仓 · 严禁接飞刀`
        : `高抛 ¥${f2(c.outA)} / ¥${f2(c.outB)} → 接回 ¥${f2(c.bkA)}`;
    } else if (activeAnomaly?.type === 'waterfall_down') {
      kind = 'warn';
      badge = '⚠️ 分时跳水 · 暂禁接飞刀';
      headline = activeAnomaly.summary;
      triggerText = `严禁急跌中补仓，等5分钟缩量止跌后再看 ¥${f2(c.inA)}`;
    } else if (channelDisc?.isFirstYinAfterStreak) {
      kind = 'sell';
      badge = `▼ S 卖点 · 连红${channelDisc.prevRedStreak}天首阴清仓`;
      headline = `下跌通道前 ${channelDisc.prevRedStreak} 日连红后今日转阴（首阴），严防盈利大幅回撤，收盘果断清仓`;
      triggerText = `优先市价/反抽 ¥${f2(c.outA)} 锁润清仓 · 严禁补仓`;
    } else if (channelDisc?.warn3Red) {
      kind = 'sell';
      badge = `▼ S 卖点 · 连红${channelDisc.redStreak}天必减仓`;
      headline = `弱势通道已连红 ${channelDisc.redStreak} 天进入高潮衰竭区，主动减仓 50%+ 防第4天闷杀跌停`;
      triggerText = `分批止盈 ¥${f2(c.outA)} / ¥${f2(c.outB)} · 禁追高加仓`;
    } else if (channelDisc?.isT1Day && channelDisc.liveChg <= -0.25 && channelDisc.isNearOrAfterClose) {
      kind = 'stop';
      badge = '⛔ 卖点 · T+1收绿果断砍仓';
      headline = '下跌通道建仓次日收盘仍下跌，拒绝幻想第 3 天反包，果断止损换票（下跌无踏空）';
      triggerText = `尾盘/收盘纪律离场 · 严禁向下补仓摊平`;
    } else if (c.mode === 'BUY') {
      if (hasRedNotice) {
        kind = 'stop';
        badge = `🚫 公告雷(${redNoticeTag}) · 禁正T补仓`;
        headline = `近35天有【${redNoticeTag}】利空，锁定正T买入，逢反抽优先减仓`;
        triggerText = `反抽 ¥${f2(c.outA)} 减仓避险 · 勿向下补仓`;
      } else if (isTiltLocked) {
        kind = 'warn';
        badge = '🚫 熔断期 · 禁正T仅可减仓';
        headline = '已触发单日防上头熔断锁，锁定正T低吸加仓，仅允许减仓或倒T高抛';
        triggerText = `反抽压力 ¥${f2(c.outA)} · 止损防守 ¥${f2(c.slA)}`;
      } else if (channelDisc?.forbidAddPosition) {
        kind = 'warn';
        badge = '🚫 浮亏禁补 · 严防深套';
        headline = `弱势通道当前浮亏 ${channelDisc.floatPct.toFixed(1)}%，严禁逆势向下补仓摊平（防一路跌一路补）`;
        triggerText = `反抽 ¥${f2(c.outA)} 先倒T降仓 · 跌破 ¥${f2(c.slA)} 止损`;
      } else if (isRedSentiment) {
        kind = 'warn';
        badge = '🚫 情绪红灯 · 禁正T仅倒T';
        headline = `全市场红灯退潮（炸板率 ${sentiment.brokenRate ?? '—'}%），暂停正T低吸`;
        triggerText = `逢反抽 ¥${f2(c.outA)} 先倒T降仓`;
      } else if (c.buyGate?.stage === 'FALLING_HOLD') {
        kind = 'warn';
        badge = '⚠️ 到买区未止跌 · 暂缓正T';
        headline = c.buyGate.desc;
        triggerText = `等分时缩量止跌拐头再挂 ¥${f2(c.inA)} · 止损 ¥${f2(c.slA)}`;
      } else {
        const isConfirmed = Boolean(c.buyGate?.confirmed);
        const isAtZone = c.buyGate?.stage === 'AT_ZONE_WATCH';
        kind = isAtZone ? 'wait' : 'buy';
        badge = isConfirmed
          ? (channelDisc?.channelMode === 'UP' ? '▲ B 上升通道 · 确认加仓/正T' : '▲ B 右侧确认买点 · 执行正T')
          : isAtZone
          ? '⏳ 已入买区 · 待拐头确认'
          : channelDisc?.channelMode === 'UP'
          ? '▲ 上升通道 · 挂单等回踩'
          : '▲ 偏买点 · 挂单等回踩';
        headline = isConfirmed
          ? `${c.buyGate.desc}${c.channelShiftTag ? `（${c.channelShiftTag}）` : ''}`
          : isAtZone
          ? c.buyGate.desc
          : channelDisc?.channelMode === 'UP'
          ? '大盘上升通道趋势完好，逢缩量回踩顺势加仓或正T，拉长格局扩大战果'
          : '缩量回踩支撑，可轻仓低吸做日内正T（14:50前必平，勿变隔夜加仓）';
        triggerText = `低吸 ¥${f2(c.inA)} → 净利止盈 ¥${f2(c.tp1)} · 止损 ¥${f2(c.slA)}`;
      }
    } else {
      kind = hasRedNotice || isTiltLocked || channelDisc?.forbidAddPosition ? 'warn' : (channelDisc?.channelMode === 'UP' ? 'hold' : 'wait');
      badge = hasRedNotice
        ? `⚠️ 持仓预警 · 公告(${redNoticeTag})`
        : isTiltLocked
        ? '🚫 熔断观察 · 禁买可卖'
        : channelDisc?.forbidAddPosition
        ? '🚫 弱势浮亏 · 禁补等反抽'
        : channelDisc?.channelMode === 'UP'
        ? '◆ 上升通道 · 持仓格局'
        : '⏳ 持股观望 · 区间震荡';
      headline = hasRedNotice
        ? `近35天检出【${redNoticeTag}】，切勿加仓，反抽择机减仓`
        : isTiltLocked
        ? '单日防上头熔断保护中，底仓只设止损/止盈不加仓'
        : channelDisc?.forbidAddPosition
        ? `弱势通道浮亏 ${channelDisc.floatPct.toFixed(1)}%，严禁补仓摊平，反抽压力位优先减仓`
        : channelDisc?.channelMode === 'UP'
        ? '大盘上升通道沿 MA5/MA10 拿稳底仓，冲高入卖区按回撤防线锁盈'
        : (c.grid < 3
          ? `振幅仅 ${c.amp.toFixed(1)}%，差价难覆盖税费，底仓不动`
          : '未触发买卖阈值，持仓等待触及上下格位');
      triggerText = `低吸 ¥${f2(c.inA)} ｜ 高抛 ¥${f2(c.outA)}`;
    }
  }

  return {
    kind,
    badge,
    headline,
    triggerText,
    c,
    pos,
    chg,
    px,
    hasPos,
    hasRedNotice,
    redNoticeTag,
    activeAnomaly,
    isTiltLocked,
    channelDisc,
    leadMom,
  };
}

/** 卡片内置：一键下单手数 / 以损定仓 / 盈亏比计算器 */
function OrderSizingCalc({
  stock,
  sig,
  totalAssets,
  availableCash = null,
  posRules,
  totalMktVal = 0,
  allowedCapPct = 80,
  sentiment = null,
  wbLatest = null,
  trustGates = null,
  holidayReminder = undefined,
  onClose,
}) {
  const { c, px, pos } = sig;
  const assets = Math.max(1, +totalAssets || 100000);
  const singleMaxPct = posRules?.singleMaxPct ?? 30;
  const riskDefaultPct = posRules?.riskPerTradePct ?? 1.5;

  const initEntryNum = Math.max(0.01, c.inA > 0 ? c.inA : px || 1);
  const initStopNum = Math.max(0.01, c.slA > 0 ? c.slA : initEntryNum * 0.97);
  const defaultBudget = (() => {
    const initGate = computeOneRSizing({
      stock,
      calcSnap: c,
      entryPrice: initEntryNum,
      stopPrice: initStopNum,
      totalAssets: assets,
      availableCash,
      currentMktVal: totalMktVal,
      allowedCapPct,
      posRules,
      sentiment,
      wbLatest,
      trustGates,
    });
    if ((initGate.rPolicy?.hasContext && initGate.effectiveR <= 0) || Number(allowedCapPct) <= 0) {
      return 0;
    }
    if (initGate.rPolicy?.hasContext && initGate.recommendedShares >= 100) {
      return Math.round(initGate.recommendedShares * initEntryNum);
    }
    return Math.max(5000, Math.round(assets * 0.1));
  })();
  const [budget, setBudget] = useState(String(defaultBudget));
  const [entryPx, setEntryPx] = useState(() => f2(c.inA > 0 ? c.inA : px));
  const [stopPx, setStopPx] = useState(() => f2(c.slA > 0 ? c.slA : px * 0.97));
  const [targetPx, setTargetPx] = useState(() => f2(c.tp1 > 0 ? c.tp1 : px * 1.04));

  const bNum = Math.max(0, parseFloat(budget) || 0);
  const eNum = Math.max(0.01, parseFloat(entryPx) || px || 1);
  const sNum = Math.max(0.01, parseFloat(stopPx) || eNum * 0.97);
  const tNum = Math.max(0.01, parseFloat(targetPx) || eNum * 1.04);

  const shares = Math.floor(bNum / (eNum * 100)) * 100;
  const actualAmt = shares * eNum;
  const comm = actualAmt > 0 ? Math.max(5, actualAmt * 0.00025) : 0;
  const riskPerShare = Math.max(0, eNum - sNum);
  const rewardPerShare = Math.max(0, tNum - eNum);
  const maxLoss = shares * riskPerShare + comm * 2 + actualAmt * 0.0005;
  const expGain = shares * rewardPerShare - (comm * 2 + actualAmt * 0.0005);
  const rrRatio = riskPerShare > 0 ? rewardPerShare / riskPerShare : 0;
  const lossPct = eNum > 0 ? ((sNum - eNum) / eNum) * 100 : 0;
  const gainPct = eNum > 0 ? ((tNum - eNum) / eNum) * 100 : 0;

  // 买入后单票占比 & 总仓位占比风控校验（含连续≥3天长假前1-2日黄牌预检）
  const curSingleMkt = pos?.curMkt || 0;
  const afterSinglePct = ((curSingleMkt + actualAmt) / assets) * 100;
  const afterTotalPct = ((totalMktVal + actualAmt) / assets) * 100;
  const overSingle = actualAmt > 0 && afterSinglePct > singleMaxPct + 0.1;
  const overTotal = actualAmt > 0 && afterTotalPct > allowedCapPct + 0.1;
  const preHolidayGuard = evaluatePreTradeHolidayGuard({
    currentMkt: totalMktVal,
    buyAmt: actualAmt,
    unitPrice: eNum,
    totalAssets: assets,
    emotionCapPct: allowedCapPct,
    holidayReminder,
    stockName: stock.name,
  });

  const gateSizing = computeOneRSizing({
    stock,
    calcSnap: c,
    entryPrice: eNum,
    stopPrice: sNum,
    totalAssets: assets,
    availableCash,
    currentMktVal: totalMktVal,
    allowedCapPct,
    posRules,
    sentiment,
    wbLatest,
    trustGates,
  });

  // 以损定仓：默认严格叠加三因子门禁与可用现金，避免 0R/0.5R 下点击快捷按钮填入满额 1.0R
  const applyRiskSizing = (riskPct, useGateMultiplier = true) => {
    if (eNum <= 0) return;
    if (!useGateMultiplier && eNum - sNum <= 0.005) return;
    const res = computeOneRSizing({
      stock,
      calcSnap: c,
      entryPrice: eNum,
      stopPrice: eNum - sNum > 0.005 ? sNum : 0,
      totalAssets: assets,
      availableCash,
      currentMktVal: totalMktVal,
      allowedCapPct,
      posRules,
      riskPctOverride: riskPct,
      ...(useGateMultiplier ? { sentiment, wbLatest, trustGates } : {}),
    });
    const nextBudget = Math.max(0, Math.round((res.recommendedShares || 0) * eNum));
    setBudget(String(nextBudget));
  };

  const riskPresets = Array.from(new Set([1, riskDefaultPct, 2])).sort((a, b) => a - b);

  const handleCopyOrder = () => {
    const gateWarnLine =
      gateSizing.rPolicy?.hasContext && gateSizing.effectiveR < 1.0
        ? `\n三因子准入提醒：${gateSizing.rPolicy.badge}（建议 ${gateSizing.recommendedShares} 股｜${gateSizing.rPolicy.reason}）`
        : '';
    const txt = [
      `【条件单预案】${stock.name} (${String(stock.code).padStart(6, '0')})`,
      `计划挂单买入：¥${f2(eNum)} × ${shares} 股（约 ¥${Math.round(actualAmt).toLocaleString('zh-CN')}，买后单票 ${afterSinglePct.toFixed(1)}% / 总仓 ${afterTotalPct.toFixed(1)}%）`,
      `止损防守价：¥${f2(sNum)}（${lossPct.toFixed(1)}%，最大回撤约 ¥${Math.round(maxLoss)}，占总资产 ${((maxLoss / assets) * 100).toFixed(2)}%）`,
      `止盈目标价：¥${f2(tNum)}（+${gainPct.toFixed(1)}%，预期收益约 ¥${Math.round(expGain)}）`,
      `盈亏比：1 : ${rrRatio.toFixed(2)}${gateWarnLine}${preHolidayGuard.willExceedCap ? `\n节前控仓提醒：${preHolidayGuard.inlineWarnText}` : ''}${stock.memo ? `\n买入逻辑：${stock.memo}` : ''}`,
    ].join('\n');
    copyPlain(txt, `已复制 ${stock.name} 下单与条件单参数`);
  };

  return (
    <div className="bc-calc-box" onClick={(e) => e.stopPropagation()}>
      <div className="bcc-head">
        <span>🧮 下单手数 &amp; 以损定仓试算（100股整手）</span>
        <button type="button" className="bcc-close" onClick={onClose} aria-label="关闭手数计算器">✕</button>
      </div>

      <div className="bcc-presets">
        {gateSizing.rPolicy?.hasContext && (
          <button
            type="button"
            className="bcc-chip"
            style={
              gateSizing.effectiveR <= 0
                ? { background: 'var(--risk-bg)', color: 'var(--risk-d)', borderColor: 'var(--risk-b)', fontWeight: 700 }
                : gateSizing.effectiveR < 1.0
                ? { background: 'var(--warn-bg)', color: 'var(--warn-d)', borderColor: 'var(--warn-b)', fontWeight: 700 }
                : { background: 'var(--safe-bg)', color: 'var(--safe-d)', borderColor: 'var(--safe-b)', fontWeight: 700 }
            }
            onClick={() => applyRiskSizing(riskDefaultPct, true)}
            title={gateSizing.rPolicy.reason || '按当前五态分化门禁与L0~L3可信度折算建议手数'}
          >
            {gateSizing.rPolicy.badge}({gateSizing.recommendedShares}股)
          </button>
        )}
        {riskPresets.map((rp) => (
          <button
            key={`risk-${rp}`}
            type="button"
            className="bcc-chip risk"
            onClick={() => applyRiskSizing(rp)}
            title={`以损定仓：若打到止损价 ¥${f2(sNum)}，最多只亏总资产的 ${rp}%（约 ¥${Math.round((assets * rp) / 100)}）`}
          >
            🛡️ 亏{rp}%定仓
          </button>
        ))}
        {[
          { label: '1成仓', val: Math.round(assets * 0.1) },
          { label: '2成仓', val: Math.round(assets * 0.2) },
          { label: '3成仓', val: Math.round(assets * 0.3) },
        ].map((p) => (
          <button
            key={p.label}
            type="button"
            className="bcc-chip"
            onClick={() => setBudget(String(p.val))}
          >
            {p.label}
          </button>
        ))}
      </div>

      <div className="bcc-inputs">
        <label>
          <span>预算(元)</span>
          <input
            type="text"
            inputMode="decimal"
            placeholder="如 20000"
            value={budget}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setBudget(e.target.value.replace(/[¥￥,\s]/g, ''))}
          />
        </label>
        <label>
          <span>挂单价</span>
          <input
            type="text"
            inputMode="decimal"
            value={entryPx}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setEntryPx(e.target.value)}
          />
        </label>
        <label>
          <span>止损价</span>
          <input
            type="text"
            inputMode="decimal"
            value={stopPx}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setStopPx(e.target.value)}
          />
        </label>
        <label>
          <span>止盈价</span>
          <input
            type="text"
            inputMode="decimal"
            value={targetPx}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setTargetPx(e.target.value)}
          />
        </label>
      </div>

      <div className="bcc-res">
        <div>
          可买 <b>{shares} 股</b>（¥{Math.round(actualAmt).toLocaleString('zh-CN')}）
        </div>
        <div>
          盈亏比 <b className={rrRatio >= 1.8 ? 'up' : rrRatio < 1.2 ? 'warn' : ''}>1 : {rrRatio.toFixed(2)}</b>
        </div>
        <div>
          止损约 <b className="down">-¥{Math.round(Math.max(0, maxLoss))}</b> ({lossPct.toFixed(1)}%)
        </div>
        <div>
          止盈约 <b className="up">+¥{Math.round(Math.max(0, expGain))}</b> (+{gainPct.toFixed(1)}%)
        </div>
      </div>

      {gateSizing.rPolicy?.hasContext && gateSizing.effectiveR < 1.0 && (
        <div className="bcc-risk-warn" style={{ marginBottom: '6px' }}>
          <div>
            {gateSizing.rPolicy.badge}
            {gateSizing.rPolicy.fiveStateLabel ? ` · ${gateSizing.rPolicy.fiveStateLabel}` : ''}
            {gateSizing.rPolicy.reason ? `：${gateSizing.rPolicy.reason}` : ''}
          </div>
        </div>
      )}

      {(overSingle || overTotal || sig.isTiltLocked) && (
        <div className="bcc-risk-warn">
          {sig.isTiltLocked && (
            <div>🔒 当前处于「单日防上头熔断期」，仅可试算参考，系统已锁定新开仓买入</div>
          )}
          {overSingle && (
            <div>⚠️ 买入后该股仓位将达 <b>{afterSinglePct.toFixed(1)}%</b>，超过单票红线 {singleMaxPct}%</div>
          )}
          {overTotal && (
            <div>🚨 买入后总仓位将达 <b>{afterTotalPct.toFixed(1)}%</b>，超过当前情绪上限 {allowedCapPct}%</div>
          )}
        </div>
      )}

      {preHolidayGuard.willExceedCap && (
        <div className="bcc-holiday-warn">
          <div>
            🟨 <b>节前控仓黄牌提醒：</b>距<b>{preHolidayGuard.holidayName}</b>（连休
            {preHolidayGuard.closedDays}天）仅剩 <b>{preHolidayGuard.remainingTradeDays}</b> 个交易日，
            买后总仓将达 <b>{preHolidayGuard.afterPosPct.toFixed(1)}%</b>，超出
            {preHolidayGuard.capSourceLabel} <b>{preHolidayGuard.overPct}%</b>。
          </div>
          <div className="bcc-hw-row">
            <span>{preHolidayGuard.safeCapHint}</span>
            {preHolidayGuard.maxSafeShares >= 100 && (
              <button
                type="button"
                className="bcc-chip holiday-cap"
                onClick={() => setBudget(String(Math.round(preHolidayGuard.maxSafeShares * eNum)))}
              >
                按节前上限({preHolidayGuard.maxSafeShares}股)
              </button>
            )}
          </div>
        </div>
      )}

      <div className="bcc-foot">
        <span className="bcc-fee">含单边佣金约 ¥{comm.toFixed(1)} + 印花税</span>
        <button type="button" className="bc-act-btn" onClick={handleCopyOrder}>
          📋 复制条件单参数
        </button>
      </div>
    </div>
  );
}

function BattleCardItem({
  stock: s,
  tradeLogs,
  totalAssets,
  availableCash = null,
  sentiment,
  wbLatest,
  trustGates,
  noticeRisks,
  posRules,
  tiltState,
  totalMktVal,
  allowedCapPct,
  effHolidayReminder,
  activeCode6,
  expandedCode,
  isInlineExpanded,
  onToggleInline,
  editingMemoCode,
  setEditingMemoCode,
  memoDraft,
  setMemoDraft,
  onSaveMemo,
  editingStopCode,
  setEditingStopCode,
  stopDraft,
  setStopDraft,
  onSaveCustomStop,
  calcOpenCode,
  setCalcOpenCode,
  onToggleExpand,
  onUpdateStock,
  onRemoveStock,
  onOpenQuickT,
  onJumpDiagnosis,
  onJumpIgnition,
  onJumpTail,
  onMoveToReclaim,
}) {
  const code6 = String(s.code || '').padStart(6, '0');
  const cardKey = s.tailActiveId ? `tail_${s.tailActiveId}` : code6;
  const isVirtualTail = Boolean(s.isTailActive && !s.inPool);
  const category = resolveStockCategory(s);
  const catMeta = CATEGORY_META[category] || CATEGORY_META.short;
  const nextCategory = STOCK_CATEGORIES[(STOCK_CATEGORIES.indexOf(category) + 1) % STOCK_CATEGORIES.length];
  const nextCatMeta = CATEGORY_META[nextCategory] || CATEGORY_META.short;
  const isDetailOpen = !isVirtualTail && expandedCode === code6;
  const isFocused = !isVirtualTail && activeCode6 === code6;
  const noticeRisk = noticeRisks?.[code6] || null;
  const sig = buildActionSignal(s, { sentiment, noticeRisk, tiltState, tradeLogs });
  const { c, pos, chg, px, hasPos, activeAnomaly, isTiltLocked, channelDisc, leadMom } = sig;
  const chgCls = chg > 0 ? 'up' : chg < 0 ? 'down' : '';
  const prevPxRef = useRef(px);
  const [tickDir, setTickDir] = useState('');

  useEffect(() => {
    const prev = prevPxRef.current;
    prevPxRef.current = px;
    if (!(prev > 0 && px > 0 && px !== prev)) return undefined;
    setTickDir(px > prev ? 'up' : 'down');
    const timer = setTimeout(() => setTickDir(''), 850);
    return () => clearTimeout(timer);
  }, [px]);
  const tStatus = hasPos && !isVirtualTail ? getTodayTStatus(s, tradeLogs) : null;
  const lifecycle = hasPos ? evaluateHoldingLifecycle(s, { tradeLogs, calcSnap: c, posRules }) : null;
  const cardRPolicy = !hasPos
    ? resolvePositionRMultiplier({ stock: s, calcSnap: c, sentiment, wbLatest, trustGates })
    : null;
  const isZeroRWatchBlocked = Boolean(!hasPos && cardRPolicy?.hasContext && cardRPolicy.effectiveR <= 0);
  const isEditingMemo = editingMemoCode === code6;
  const isCalcOpen = calcOpenCode === code6;
  const inlinePanelId = `bcInline_${cardKey}`;

  const rawStratTag = String(s.strategyTag || '').trim();
  const showStratTag = Boolean(rawStratTag && !(category === 'tail' && rawStratTag === '尾盘'));

  const minLotHoliday = !hasPos && !isVirtualTail
    ? evaluatePreTradeHolidayGuard({
        currentMkt: totalMktVal,
        buyAmt: Math.max(100 * (px || 1), 1),
        unitPrice: px,
        totalAssets,
        emotionCapPct: allowedCapPct,
        holidayReminder: effHolidayReminder,
        stockName: s.name,
      })
    : null;
  const warnWatchHoliday = Boolean(!hasPos && !isVirtualTail && !isTiltLocked && minLotHoliday?.willExceedCap);

  const handleOpenDetail = () => {
    if (isVirtualTail) {
      if (onJumpTail) onJumpTail(code6);
      return;
    }
    if (onToggleExpand) onToggleExpand(code6);
  };

  return (
    <article
      id={`battleCard_${cardKey}`}
      data-category={category}
      className={`battle-card kind-${sig.kind} ${isDetailOpen ? 'is-expanded' : ''} ${isInlineExpanded ? 'is-inline-open' : ''} ${isFocused ? 'is-focused' : ''}`}
    >
      {/* 覆盖整张卡片底部的独立可聚焦按钮，点击卡片任意非控件区域直接进入详情（避免按钮嵌套按钮） */}
      <button
        type="button"
        className="bc-card-surface-btn"
        onClick={handleOpenDetail}
        aria-label={
          isVirtualTail
            ? `前往尾盘黑马查看 ${s.name || code6} (${code6}) 平仓详情`
            : isDetailOpen
            ? `收起 ${s.name || code6} (${code6}) 完整详情面板`
            : `点击卡片进入 ${s.name || code6} (${code6}) 完整详情面板`
        }
        title={
          isVirtualTail
            ? '点击前往尾盘黑马页面管理平仓'
            : isDetailOpen
            ? '点击收起下方完整做T详情面板'
            : '点击卡片进入完整做T详情面板（含K线、分时与交易指令）'
        }
      />

      {/* 默认极简顶部：名称代码 + 分类/持仓标签 + 现价涨跌 + 右上角 × 移除 */}
      <div className="bc-top bc-layer">
        <div className="bc-ident">
          <div className="bc-name-row">
            <span className="bc-name">{s.name || code6}</span>
            <span className="bc-code num-mono">{code6}</span>
          </div>
          <div className="bc-tags">
            <span className={`bc-role ${hasPos ? 'is-pos' : 'is-watch'}`}>
              {isVirtualTail ? `尾盘隔夜 ${pos.sh}股` : hasPos ? `持仓 ${pos.sh}股` : '自选观察'}
            </span>
            {isVirtualTail ? (
              <span className={`bc-tier cat-${category}`}>{catMeta.label}</span>
            ) : (
              <button
                type="button"
                className={`bc-cat-btn bc-interactive cat-${category}`}
                aria-label={`当前分类：${catMeta.label}，点击将 ${s.name || code6} 切换为${nextCatMeta.label}`}
                title={`当前：${catMeta.poolLabel} · 点击切换为「${nextCatMeta.label}」`}
                onClick={() => {
                  if (onUpdateStock) {
                    onUpdateStock(applyStockCategory(s, nextCategory));
                  }
                }}
              >
                {catMeta.label} ⇄
              </button>
            )}
            {showStratTag && <span className="bc-strat">{rawStratTag}</span>}
          </div>
        </div>

        <div className="bc-head-right">
          <div className="bc-price-box">
            <div className={`bc-price num-mono ${chgCls} ${tickDir === 'up' ? 'anim-flash-up' : tickDir === 'down' ? 'anim-flash-dn' : ''}`}>¥{px > 0 ? f2(px) : '—'}</div>
            <div className={`bc-chg num-mono ${chgCls}`}>
              {chg >= 0 ? '+' : ''}{chg.toFixed(2)}%
            </div>
          </div>

          {!isVirtualTail && onRemoveStock && (
            <button
              type="button"
              className="bc-remove-btn bc-interactive"
              onClick={() => onRemoveStock(code6, { skipConfirm: !hasPos })}
              aria-label={hasPos ? `移除 ${s.name || code6}（${code6}，持仓需确认）` : `移除 ${s.name || code6}（${code6}）`}
              title={hasPos ? '移除该标的（实盘持仓需二次确认）' : '直接从自选池移除'}
            >
              <span aria-hidden="true">✕</span>
            </button>
          )}
        </div>
      </div>

      {/* 默认极简核心信号（仅 1 行徽标 + 结论） */}
      <div className={`bc-verdict is-compact kind-${sig.kind} bc-layer`}>
        <div className="bc-v-head">
          <span className="bc-v-badge">{sig.badge}</span>
          <span className="bc-v-trend num-mono">
            {isVirtualTail ? '次日早盘兑现' : `日线${c.trend} · ${Number.isFinite(c.grid) ? c.grid.toFixed(1) : '—'}格`}
          </span>
        </div>
        <div className="bc-v-line">{sig.headline}</div>
      </div>

      {/* 三列价位与持仓矩阵 */}
      <div className="bc-mini-kpis bc-layer num-mono">
        {hasPos ? (
          <>
            <div className="bc-mk-item"><span className="k">持仓</span><b className="v">{pos.sh} 股</b></div>
            <div className="bc-mk-item"><span className="k">成本</span><b className="v">¥{f2(pos.cost)}</b></div>
            <div className="bc-mk-item">
              <span className="k">浮盈</span>
              <b className={`v ${pos.floatPL > 0 ? 'up' : pos.floatPL < 0 ? 'down' : ''}`}>
                {pos.floatPct != null ? `${pos.floatPct >= 0 ? '+' : ''}${pos.floatPct.toFixed(1)}%` : '—'}
              </b>
            </div>
            <div className="bc-mk-item">
              <span className="k">{isVirtualTail ? '目标一' : '低吸买点'}</span>
              <b className="v" style={{ color: isVirtualTail ? 'var(--sig-sell-d)' : 'var(--sig-buy-d)' }}>¥{f2(isVirtualTail ? s.tp1 || c.outA : c.inA)}</b>
            </div>
            <div className="bc-mk-item">
              <span className="k">{isVirtualTail ? '目标二' : '高抛卖点'}</span>
              <b className="v" style={{ color: 'var(--sig-sell-d)' }}>¥{f2(isVirtualTail ? s.tp2 || c.outB : c.outA)}</b>
            </div>
            <div className="bc-mk-item">
              <span className="k">{c.customStopPx > 0 ? '硬止损' : '止损位'}</span>
              <b className="v warn">¥{f2(isVirtualTail && s.stop ? s.stop : c.slA)}</b>
            </div>
          </>
        ) : (
          <>
            <div className="bc-mk-item">
              <span className="k">低吸买点</span>
              <b className="v" style={{ color: 'var(--sig-buy-d)' }}>¥{f2(c.inA)}</b>
            </div>
            <div className="bc-mk-item">
              <span className="k">压力止盈</span>
              <b className="v" style={{ color: 'var(--sig-sell-d)' }}>¥{f2(c.tp1)}</b>
            </div>
            <div className="bc-mk-item">
              <span className="k">{c.customStopPx > 0 ? '已划止损' : '止损位'}</span>
              <b className="v warn">¥{f2(c.slA)}</b>
            </div>
          </>
        )}
      </div>

      {/* 双引擎生命周期纪律条：持仓看「隔夜兑现窗 / 潜伏D/5日 / 做T零风险垫」，观察看「入池契约锚点」 */}
      {hasPos && lifecycle ? (
        <div className={`bc-lifecycle-strip tone-${lifecycle.tone} bc-layer num-mono`} title={lifecycle.text}>
          <span className="bcls-badge">{lifecycle.badge}</span>
          <span className="bcls-txt">{lifecycle.text}</span>
        </div>
      ) : !hasPos && (s.ignitionMeta?.stageLabel || s.stopPrice > 0) ? (
        <div className="bc-lifecycle-strip tone-neutral bc-layer num-mono">
          <span className="bcls-badge">{s.ignitionMeta?.stageLabel || s.strategyTag || '建仓契约'}</span>
          <span className="bcls-txt">
            {s.ignitionMeta?.refPrice > 0 ? `锚点 ¥${f2(s.ignitionMeta.refPrice)} · ` : ''}
            硬防守 ¥{f2(s.stopPrice || c.slA)}
            {s.tp1 > 0 ? ` · T1 ¥${f2(s.tp1)}` : ''}
          </span>
        </div>
      ) : null}

      {/* 卡片就地展开区（默认折叠：按需展开 T+1 / 通道纪律 / 背离异动先导 / 备忘 / 三宫格详价 / 工具按钮） */}
      {isInlineExpanded && (
        <div id={inlinePanelId} className="bc-inline-body bc-interactive">
          {isVirtualTail ? (
            <div className="bc-tail-expand-box">
              <div className="bc-metrics num-mono">
                <div className="bc-m">
                  <span className="k">尾盘成本 / 盈亏</span>
                  <span className={`v ${pos.floatPL >= 0 ? 'up' : 'down'}`}>¥{f2(pos.cost)}</span>
                  <span className="d">浮盈 {pos.floatPL >= 0 ? '+' : ''}¥{money(pos.floatPL)}</span>
                </div>
                <div className="bc-m">
                  <span className="k">次日止盈目标</span>
                  <span className="v" style={{ color: 'var(--sig-sell-d)' }}>¥{f2(s.tp1 || c.tp1)}</span>
                  <span className="d">二标 ¥{f2(s.tp2 || c.outB)}</span>
                </div>
                <div className="bc-m">
                  <span className="k">防守止损</span>
                  <span className="v warn">¥{f2(s.stop || c.slA)}</span>
                  <span className="d">持仓 {pos.sh} 股</span>
                </div>
              </div>
              {onJumpTail && (
                <div className="bc-expanded-tools">
                  <button
                    type="button"
                    className="bc-act-btn primary-t is-pos-t"
                    onClick={() => onJumpTail(code6)}
                  >
                    前往尾盘黑马交割平仓 →
                  </button>
                </div>
              )}
            </div>
          ) : (
            <>
              {/* 策略分类直选条（长线 / 短线 / 尾盘） */}
              <div className="bc-cat-switcher" role="group" aria-label={`设置 ${s.name || code6} 策略分类`}>
                <span className="bc-cat-sw-lbl">分类</span>
                <div className="bc-cat-sw-pills">
                  {STOCK_CATEGORIES.map((catKey) => (
                    <button
                      key={catKey}
                      type="button"
                      className={`bc-cat-sw-btn cat-${catKey} ${category === catKey ? 'active' : ''}`}
                      aria-pressed={category === catKey}
                      onClick={() => {
                        if (onUpdateStock && category !== catKey) {
                          onUpdateStock(applyStockCategory(s, catKey));
                        }
                      }}
                    >
                      {CATEGORY_META[catKey].label}
                    </button>
                  ))}
                </div>
              </div>

              {/* T+1 可卖 / 锁仓状态 */}
              {hasPos && tStatus && (
                <div className="bc-t1-row">
                  <span className={`bc-t1-pill ${tStatus.sellableShares > 0 ? 'ok' : 'lock'}`}>
                    {tStatus.isFirstDayLocked
                      ? '🔒 T+1 首日锁仓（今日可卖 0 股）'
                      : `🔓 今日可卖 ${tStatus.sellableShares} 股`}
                  </span>
                  {tStatus.t1LockedShares > 0 && !tStatus.isFirstDayLocked && (
                    <span className="bc-t1-lock">今日新买锁定 {tStatus.t1LockedShares} 股</span>
                  )}
                </div>
              )}

              {/* 上升/下跌双通道持仓纪律实时告警条 */}
              {hasPos && channelDisc?.alert && (
                <div className={`bc-inline-alert tone-${channelDisc.alert.kind || 'neutral'}`}>
                  <b>{channelDisc.alert.badge}：</b>
                  <span>{channelDisc.alert.text}</span>
                </div>
              )}

              {/* MACD 顶底背离 + 布林通道提示条 */}
              {c.divSignal && (
                <div className={`bc-inline-alert tone-${c.divSignal.type === 'top' ? 'warn' : 'ok'}`}>
                  <b>{c.divSignal.badge}：</b>
                  <span>{c.divSignal.desc}</span>
                </div>
              )}

              {/* 盘中分时异动雷达条 */}
              {activeAnomaly && (
                <div className={`bc-anomaly-bar ${activeAnomaly.level === 'surge' ? 'surge' : 'danger'}`}>
                  <span className="bc-anomaly-badge">{activeAnomaly.badge}</span>
                  <span className="bc-anomaly-txt">
                    {activeAnomaly.deltaPct > 0 ? '+' : ''}{activeAnomaly.deltaPct}%
                    {activeAnomaly.volBurst ? ` · 量能${activeAnomaly.volBurst}×` : ''}
                    {activeAnomaly.time ? ` (${activeAnomaly.time.slice(0, 5)})` : ''}
                  </span>
                </div>
              )}

              {/* 主力先导动能条 */}
              {leadMom?.ready && (
                <div className={`bc-lead-mom lv-${leadMom.level}`} title={leadMom.summary}>
                  <div className="bc-lm-row">
                    <span className="bc-lm-lbl">⚡ 先导</span>
                    <span className={`bc-lm-pill lv-${leadMom.level}`}>{leadMom.shortTag}</span>
                    <div className="lm-track">
                      {leadMom.score < 0 && (
                        <div
                          className="lm-fill-neg"
                          style={{ width: `${Math.min(50, Math.abs(leadMom.score) / 2)}%` }}
                        />
                      )}
                      {leadMom.score > 0 && (
                        <div
                          className="lm-fill-pos"
                          style={{ width: `${Math.min(50, leadMom.score / 2)}%` }}
                        />
                      )}
                      <i className="lm-zero" />
                    </div>
                    <b className={`bc-lm-val lv-${leadMom.level}`}>{leadMom.scoreTxt}</b>
                  </div>
                  {Array.isArray(leadMom.tags) && leadMom.tags.length > 1 && (
                    <div className="bc-lm-tags">
                      {leadMom.tags.map((tg) => (
                        <span key={tg} className="bc-lm-subtag">{tg}</span>
                      ))}
                    </div>
                  )}
                  {leadMom.hasNotableSignal && (
                    <div className="bc-lm-desc">{leadMom.summary}</div>
                  )}
                </div>
              )}

              {/* 买入/观察逻辑备忘锚点 */}
              <div className="bc-memo-wrap">
                {isEditingMemo ? (
                  <div className="bc-memo-edit">
                    <input
                      type="text"
                      autoFocus
                      aria-label={`编辑 ${s.name || code6} 逻辑备忘`}
                      placeholder="记一句逻辑锚：如「回踩20日线博二波，破18.2认错」"
                      value={memoDraft}
                      onChange={(e) => setMemoDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') onSaveMemo(s);
                        if (e.key === 'Escape') setEditingMemoCode('');
                      }}
                    />
                    <button type="button" className="bc-memo-save" onClick={() => onSaveMemo(s)}>
                      保存
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className={`bc-memo-btn ${s.memo ? 'has-memo' : ''}`}
                    onClick={() => {
                      setMemoDraft(s.memo || '');
                      setEditingMemoCode(code6);
                    }}
                    title="点击编辑一句话买入/观察逻辑锚"
                  >
                    <span className="bc-memo-ico">📝</span>
                    <span className="bc-memo-txt">
                      {s.memo || '记一句买入/观察逻辑（如：缩量回踩20日线低吸，破位认错）'}
                    </span>
                  </button>
                )}
              </div>

              {/* 详细三宫格关键价位 + 可编辑自定义止损 */}
              {hasPos ? (
                <div className="bc-metrics">
                  <div className="bc-m">
                    <span className="k">成本 / 浮盈</span>
                    <span className={`v ${pos.floatPL > 0 ? 'up' : pos.floatPL < 0 ? 'down' : ''}`}>
                      {pos.floatPct != null ? `${pos.floatPct >= 0 ? '+' : ''}${pos.floatPct.toFixed(1)}%` : '—'}
                    </span>
                    <span className="d">成本 ¥{f2(pos.cost)} · {pos.floatPL >= 0 ? '+' : ''}¥{money(pos.floatPL)}</span>
                  </div>
                  <div className="bc-m">
                    <span className="k">高抛 / 二卖</span>
                    <span className="v" style={{ color: 'var(--sig-sell-d)' }}>¥{f2(c.outA)}</span>
                    <span className="d">二卖 ¥{f2(c.outB)}</span>
                  </div>
                  <div className="bc-m">
                    {editingStopCode === code6 ? (
                      <>
                        <span className="k">{c.customStopPx > 0 ? '🛡️ 硬止损' : '✏️ 设定止损'}</span>
                        <input
                          type="number"
                          step="0.01"
                          value={stopDraft}
                          autoFocus
                          aria-label={`输入 ${s.name || code6} 自定义止损价`}
                          onChange={(e) => setStopDraft(e.target.value)}
                          onBlur={() => onSaveCustomStop(s)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') onSaveCustomStop(s);
                            if (e.key === 'Escape') setEditingStopCode('');
                          }}
                          className="bc-stop-input"
                        />
                      </>
                    ) : (
                      <button
                        type="button"
                        className="bc-stop-edit-btn"
                        onClick={() => {
                          setEditingStopCode(code6);
                          setStopDraft(c.slA > 0 ? String(f2(c.slA)) : '');
                        }}
                        title="点击设定或修改硬止损线（填 0 恢复系统自动止损）"
                      >
                        <span className="k">{c.customStopPx > 0 ? '🛡️ 硬止损 ✎' : '低吸 / 划止损 ✎'}</span>
                        <span className="v" style={{ color: 'var(--sig-buy-d)' }}>¥{f2(c.inA)}</span>
                      </button>
                    )}
                    <span className="d" style={c.customStopPx > 0 ? { color: 'var(--up)', fontWeight: 700 } : undefined}>
                      {c.customStopPx > 0 ? `硬止损 ¥${f2(c.slA)}` : `止损 ¥${f2(c.slA)}`}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="bc-metrics">
                  <div className="bc-m">
                    <span className="k">低吸 / 二买</span>
                    <span className="v" style={{ color: 'var(--sig-buy-d)' }}>¥{f2(c.inA)}</span>
                    <span className="d">二买 ¥{f2(c.inB)}</span>
                  </div>
                  <div className="bc-m">
                    <span className="k">压力 / 止盈</span>
                    <span className="v" style={{ color: 'var(--sig-sell-d)' }}>¥{f2(c.tp1)}</span>
                    <span className="d">{c.bollInfo?.up ? `BOLL压 ¥${f2(c.bollInfo.up)}` : `上沿 ¥${f2(c.outA)}`}</span>
                  </div>
                  <div className="bc-m">
                    {editingStopCode === code6 ? (
                      <>
                        <span className="k">{c.customStopPx > 0 ? '🛡️ 已划止损' : '✏️ 先划止损'}</span>
                        <input
                          type="number"
                          step="0.01"
                          value={stopDraft}
                          autoFocus
                          aria-label={`输入 ${s.name || code6} 自定义止损价`}
                          onChange={(e) => setStopDraft(e.target.value)}
                          onBlur={() => onSaveCustomStop(s)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') onSaveCustomStop(s);
                            if (e.key === 'Escape') setEditingStopCode('');
                          }}
                          className="bc-stop-input"
                        />
                      </>
                    ) : (
                      <button
                        type="button"
                        className="bc-stop-edit-btn"
                        onClick={() => {
                          setEditingStopCode(code6);
                          setStopDraft(c.slA > 0 ? String(f2(c.slA)) : '');
                        }}
                        title="入场前先划止损线（点击输入自定义止损价，填 0 恢复默认）"
                      >
                        <span className="k">{c.customStopPx > 0 ? '🛡️ 已划止损 ✎' : '✏️ 先划止损'}</span>
                        <span className="v warn">¥{f2(c.slA)}</span>
                      </button>
                    )}
                    <span className="d">{c.bollInfo?.dn ? `BOLL撑 ¥${f2(c.bollInfo.dn)}` : `量比 ${f2(c.vr)}`}</span>
                  </div>
                </div>
              )}

              {/* 手数 & 盈亏比计算器 */}
              {isCalcOpen && (
                <OrderSizingCalc
                  stock={s}
                  sig={sig}
                  totalAssets={totalAssets}
                  availableCash={availableCash}
                  posRules={posRules}
                  totalMktVal={totalMktVal}
                  allowedCapPct={allowedCapPct}
                  sentiment={sentiment}
                  wbLatest={wbLatest}
                  trustGates={trustGates}
                  holidayReminder={effHolidayReminder}
                  onClose={() => setCalcOpenCode('')}
                />
              )}

              {/* 展开后的联动工具条 */}
              <div className="bc-expanded-tools">
                <button
                  type="button"
                  className="bc-act-btn"
                  onClick={() => onJumpDiagnosis && onJumpDiagnosis(code6)}
                  title="跳转个股全景诊股（公告排雷 + 筹码 + 形态）"
                >
                  🩺 诊股
                </button>
                <button
                  type="button"
                  className="bc-act-btn"
                  onClick={() => onJumpIgnition && onJumpIgnition(code6)}
                  title="跳转起爆成色六维体检"
                >
                  🚀 起爆
                </button>
                <button
                  type="button"
                  className={`bc-act-btn ${isCalcOpen ? 'active' : ''}`}
                  onClick={() => setCalcOpenCode((prev) => (prev === code6 ? '' : code6))}
                  title="按资金与止损位一键测算可买整手股数与盈亏比"
                >
                  🧮 算手数
                </button>
                {onMoveToReclaim && ((px > 0 && c.slA > 0 && px <= c.slA) || c.brokenLock) && (
                  <button
                    type="button"
                    className="bc-act-btn is-reclaim-warn"
                    onClick={() => onMoveToReclaim(s, c)}
                    title="跌破止损果断离场并移入「关键位收复观察池」，待重新站稳再提醒"
                  >
                    👁️ 破位观察
                  </button>
                )}
                <button
                  type="button"
                  className={`bc-act-btn ${isDetailOpen ? 'active' : ''}`}
                  onClick={handleOpenDetail}
                  title="打开/收起下方完整K线与下单详情面板"
                >
                  {isDetailOpen ? '收起完整详情' : '完整详情 →'}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* 卡片默认精简底栏：主交易操作 + 点击进详情提示 + 就地「展开/收起」按钮 */}
      <div className="bc-foot is-compact bc-layer">
        <div className="bc-foot-left bc-interactive">
          {isVirtualTail ? (
            <button
              type="button"
              className="bc-act-btn primary-t is-pos-t"
              onClick={() => {
                if (lifecycle?.phase === 'T0_LOCKED') {
                  toastWarn('🔒 受 A 股 T+1 限制：今日尾盘新开仓当日不可卖出，请待明日 09:30~10:30 冲高兑现');
                  return;
                }
                if (onOpenQuickT) {
                  onOpenQuickT(s, '直接卖出', px, pos.sh);
                } else if (onJumpTail) {
                  onJumpTail(code6);
                }
              }}
              title={
                lifecycle?.phase === 'T0_LOCKED'
                  ? '今日尾盘新仓 T+1 锁定中，明日早盘解锁'
                  : '原位录入隔夜平仓价，一键结清尾盘仓并回笼现金'
              }
            >
              {lifecycle?.phase === 'T0_LOCKED' ? '🔒 明日兑现' : '⚡ 平仓兑现'}
            </button>
          ) : (
            <button
              type="button"
              className={`bc-act-btn primary-t ${hasPos ? 'is-pos-t' : 'is-watch-buy'} ${!hasPos && isTiltLocked ? 'is-locked' : ''} ${warnWatchHoliday ? 'is-holiday-warn' : ''}`}
              onClick={() => {
                if (!hasPos && isTiltLocked) {
                  toastWarn('🔒 单日防上头熔断保护中：已暂停新开仓买入，请先在上方风控条冷静复盘');
                  return;
                }
                if (warnWatchHoliday) {
                  toastWarn(
                    `🟨 节前控仓提醒：距${minLotHoliday.holidayName}(休${minLotHoliday.closedDays}天)仅剩${minLotHoliday.remainingTradeDays}个交易日，当前仓位 ${minLotHoliday.beforePosPct.toFixed(1)}% 已临近/超过节前上限(${minLotHoliday.effectiveCapPct}%)，确认建仓时将触发二次核验`
                  );
                }
                if (onOpenQuickT) {
                  const defaultActionDir = hasPos
                    ? category === 'tail'
                      ? '直接卖出'
                      : isTiltLocked
                      ? '倒T'
                      : '正T'
                    : '买入建仓';
                  onOpenQuickT(s, defaultActionDir, px);
                }
              }}
              title={
                !hasPos && isTiltLocked
                  ? '防上头熔断保护中，暂禁新开仓'
                  : isZeroRWatchBlocked
                  ? `${cardRPolicy.badge}：${cardRPolicy.reason || '当前策略/环境/竞价门禁建议暂停开新仓 (0R)'}（点击仍可进入弹窗复核）`
                  : warnWatchHoliday
                  ? `${minLotHoliday.inlineWarnText}（点击打开建仓弹窗，确认买入时将二次提醒）`
                  : hasPos
                  ? isTiltLocked
                    ? '熔断期仅允许记录减仓卖出或倒T高抛'
                    : '快捷记录做T或买卖流水'
                  : '记录首次买入建仓（自动转入实盘持仓）'
              }
            >
              {hasPos
                ? isTiltLocked
                  ? '⚡ 减仓/倒T'
                  : '⚡ 记T'
                : isTiltLocked
                ? '🔒 熔断禁买'
                : isZeroRWatchBlocked
                ? `🛑 ${cardRPolicy.shortTag || '0R暂停'}`
                : warnWatchHoliday
                ? '🟨 ＋建仓'
                : '＋ 建仓'}
            </button>
          )}
          <button type="button" className="bc-act-btn" onClick={handleOpenDetail}>
            {isVirtualTail ? '尾盘详情' : isDetailOpen ? '收起详情' : '详情面板'}
          </button>
          {onJumpDiagnosis && <button type="button" className="bc-act-btn" onClick={() => onJumpDiagnosis(code6)}>诊股</button>}
        </div>

        <button
          type="button"
          className={`bc-expand-btn bc-interactive ${isInlineExpanded ? 'open' : ''}`}
          aria-expanded={isInlineExpanded}
          aria-controls={inlinePanelId}
          aria-label={isInlineExpanded ? `收起 ${s.name || code6} 展开指标` : `展开 ${s.name || code6} 详细指标`}
          onClick={() => onToggleInline(cardKey)}
        >
          {isInlineExpanded ? '收起 ▴' : '展开 ▾'}
        </button>
      </div>
    </article>
  );
}

export default function BattleCardGrid({
  stocks = [],
  tradeLogs = [],
  totalAssets = 100000,
  availableCash = null,
  sentiment = null,
  wbLatest = null,
  trustGates = null,
  noticeRisks = {},
  posRules = null,
  tiltState = null,
  totalMktVal = 0,
  allowedCapPct = 80,
  holidayReminder = undefined,
  activeStockCode = '',
  expandedCode = '',
  onToggleExpand,
  onUpdateStock,
  onRemoveStock,
  onOpenQuickT,
  onJumpDiagnosis,
  onJumpIgnition,
  onJumpTail,
  onMoveToReclaim,
  emptyTitle = '当前分组暂无标的',
  emptyHint = '可在上方输入框添加 6 位代码或股票名称，或从起爆挖掘 / 连板天梯一键加入。',
}) {
  const [inlineExpandedCodes, setInlineExpandedCodes] = useState({});
  const [editingMemoCode, setEditingMemoCode] = useState('');
  const [memoDraft, setMemoDraft] = useState('');
  const [editingStopCode, setEditingStopCode] = useState('');
  const [stopDraft, setStopDraft] = useState('');
  const [calcOpenCode, setCalcOpenCode] = useState('');
  const effHolidayReminder = useMemo(
    () => (holidayReminder !== undefined ? holidayReminder : getUpcomingHolidayReminder(new Date())),
    [holidayReminder]
  );

  if (!stocks.length) {
    return (
      <div className="battle-empty">
        <div className="battle-empty-title">{emptyTitle}</div>
        <div className="battle-empty-hint">{emptyHint}</div>
      </div>
    );
  }

  const toggleInline = (code6) => {
    setInlineExpandedCodes((prev) => ({
      ...prev,
      [code6]: !prev[code6],
    }));
  };

  const saveMemo = (stock) => {
    if (onUpdateStock) {
      onUpdateStock({ ...stock, memo: memoDraft.trim() });
    }
    setEditingMemoCode('');
  };

  const saveCustomStop = (stock) => {
    if (onUpdateStock) {
      const num = parseFloat(stopDraft);
      onUpdateStock({
        ...stock,
        stopPrice: Number.isFinite(num) && num > 0 ? Number(num.toFixed(2)) : 0,
      });
    }
    setEditingStopCode('');
  };

  const activeCode6 = activeStockCode ? String(activeStockCode).padStart(6, '0') : '';

  return (
    <div className="battle-grid">
      {stocks.map((s) => {
        const code6 = String(s.code || '').padStart(6, '0');
        const key = s.tailActiveId ? `tail_${s.tailActiveId}` : code6;
        return (
          <BattleCardItem
            key={key}
            stock={s}
            tradeLogs={tradeLogs}
            totalAssets={totalAssets}
            availableCash={availableCash}
            sentiment={sentiment}
            wbLatest={wbLatest}
            trustGates={trustGates}
            noticeRisks={noticeRisks}
            posRules={posRules}
            tiltState={tiltState}
            totalMktVal={totalMktVal}
            allowedCapPct={allowedCapPct}
            effHolidayReminder={effHolidayReminder}
            activeCode6={activeCode6}
            expandedCode={expandedCode}
            isInlineExpanded={Boolean(inlineExpandedCodes[key])}
            onToggleInline={toggleInline}
            editingMemoCode={editingMemoCode}
            setEditingMemoCode={setEditingMemoCode}
            memoDraft={memoDraft}
            setMemoDraft={setMemoDraft}
            onSaveMemo={saveMemo}
            editingStopCode={editingStopCode}
            setEditingStopCode={setEditingStopCode}
            stopDraft={stopDraft}
            setStopDraft={setStopDraft}
            onSaveCustomStop={saveCustomStop}
            calcOpenCode={calcOpenCode}
            setCalcOpenCode={setCalcOpenCode}
            onToggleExpand={onToggleExpand}
            onUpdateStock={onUpdateStock}
            onRemoveStock={onRemoveStock}
            onOpenQuickT={onOpenQuickT}
            onJumpDiagnosis={onJumpDiagnosis}
            onJumpIgnition={onJumpIgnition}
            onJumpTail={onJumpTail}
            onMoveToReclaim={onMoveToReclaim}
          />
        );
      })}
    </div>
  );
}
