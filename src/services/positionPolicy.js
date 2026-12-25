/* ============================================================
   三因子仓位准入与五态分化策略引擎 (positionPolicy.js)
   单一真源：五态市场派生、横盘起爆 09:25 竞价门禁、L0~L3 × 五态 × 竞价系数解析
   ============================================================ */

import { getCNClock, isAShareTradeDay } from './calendar.js';
import { resolveFiniteNum, resolveStockTradePlan, round2 } from './positionPlan.js';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 单一真源：从实时 sentiment（优先）或昨日静态 wbLatest 派生五态市场阶段与分化短线门禁。
 * 规则：仅当实时 sentiment.macroTiming.structure 与 posture 均缺失时，才回退读取昨日静态 wbLatest.env.regimeMode，
 * 杜绝昨日 BEAR_STRICT 静态文件在次日反转行情中劫持实时多头 sentiment。
 */
export function deriveRotationGateFromSentiment(sentiment = null, wbLatest = null) {
  let rotGate =
    sentiment?.rotationGate && typeof sentiment.rotationGate === 'object' ? sentiment.rotationGate : null;
  const wbEnvLevel = String(wbLatest?.env?.level || '').toUpperCase();
  const liveStruct = String(sentiment?.macroTiming?.structure || '').toUpperCase();
  const livePosture = String(sentiment?.macroTiming?.posture || '').toUpperCase();
  const hasLiveMacro = Boolean(liveStruct || livePosture);
  const isMacroDowntrend = hasLiveMacro
    ? Boolean(liveStruct === 'DOWNTREND' || livePosture === 'HOLD_FIRE')
    : String(wbLatest?.env?.regimeMode || '').toUpperCase() === 'BEAR_STRICT';

  const fallbackValve =
    wbEnvLevel === 'BAD' || wbEnvLevel === 'UNKNOWN'
      ? 'RED'
      : wbEnvLevel === 'WARN'
      ? 'YELLOW'
      : 'GREEN';
  const valve = String(sentiment?.riskValve || fallbackValve).toUpperCase();

  if (!rotGate && sentiment) {
    const oneil = sentiment.macroTiming?.oneilRegime || {};
    const shDd = String(
      oneil.primary?.distributionDays?.riskLevel || oneil.worstDistributionRisk || 'UNAVAILABLE'
    ).toUpperCase();
    const worstDd = String(oneil.worstDistributionRisk || shDd).toUpperCase();
    const rawUp = sentiment.upRatio;
    const hasUp =
      rawUp !== null &&
      rawUp !== undefined &&
      rawUp !== '' &&
      Number.isFinite(Number(rawUp));
    const upPct = hasUp ? Number(rawUp) : null;
    const topDiv = Boolean(sentiment.macroTiming?.topDivergence);
    const botDiv = Boolean(sentiment.macroTiming?.bottomDivergence);

    let fiveState = 'STRUCTURAL_ROTATION';
    let fiveStateLabel = '🎯 结构分化期';
    if (botDiv && (valve === 'RED' || isMacroDowntrend) && upPct !== null && upPct >= 50) {
      fiveState = 'WASHOUT_BOUNCE';
      fiveStateLabel = '🛟 冰点修复期';
    } else if (valve === 'RED' || isMacroDowntrend || (upPct !== null && upPct <= 28)) {
      fiveState = 'BROAD_SELLOFF';
      fiveStateLabel = botDiv ? '🛟 冰点止跌观察' : '🌧️ 普跌退潮期';
    } else if (worstDd === 'HIGH' || worstDd === 'SEVERE' || topDiv) {
      fiveState = 'CLIMAX_TRANSITION';
      fiveStateLabel = '⚠️ 高潮拐点期';
    } else if (upPct !== null && upPct >= 65 && valve === 'GREEN') {
      fiveState = 'BROAD_RALLY';
      fiveStateLabel = '🔥 普涨共振期';
    }
    const ddNormal = shDd === 'NORMAL';
    const breadthGe48 = upPct !== null && upPct >= 48;
    const shortGateOpen =
      fiveState === 'BROAD_RALLY'
        ? true
        : fiveState === 'STRUCTURAL_ROTATION'
        ? Boolean(valve !== 'RED' && !isMacroDowntrend && ddNormal && breadthGe48)
        : false;
    rotGate = {
      fiveState,
      fiveStateLabel,
      upRatioPct: upPct,
      shDistributionRisk: shDd,
      ddNormal,
      breadthGe48,
      shortGateOpen,
      shortGateReason: shortGateOpen
        ? ''
        : `分化期短线门禁未放行（派发日 ${shDd}${upPct !== null ? ` · 上涨占比 ${upPct.toFixed(1)}%` : ' · 广度数据缺失'}）`,
    };
  }

  if (!rotGate && wbLatest?.env) {
    if (wbLatest.env.rotationGate && typeof wbLatest.env.rotationGate === 'object') {
      rotGate = wbLatest.env.rotationGate;
    } else if (wbEnvLevel === 'BAD' || wbEnvLevel === 'UNKNOWN') {
      rotGate = {
        fiveState: 'BROAD_SELLOFF',
        fiveStateLabel: wbEnvLevel === 'UNKNOWN' ? '🛑 环境未知防守' : '🌧️ 大盘下行否决',
        shortGateOpen: false,
        shortGateReason: wbLatest.env.text || '大盘破位下行或环境未知，禁止新开正T/短线追涨',
      };
    } else if (wbEnvLevel === 'WARN') {
      rotGate = {
        fiveState: 'STRUCTURAL_ROTATION',
        fiveStateLabel: '⚖️ 震荡弱势分歧',
        shortGateOpen: false,
        shortGateReason: wbLatest.env.text || '大盘震荡分歧期收紧仓位',
      };
    }
  }

  // 即使上游 rotationGate 未显式纳入大盘下行结构，仍在实时定仓层兜底强制降级为普跌防守态
  if (rotGate && isMacroDowntrend && rotGate.fiveState !== 'BROAD_SELLOFF' && rotGate.fiveState !== 'WASHOUT_BOUNCE') {
    rotGate = {
      ...rotGate,
      fiveState: 'BROAD_SELLOFF',
      fiveStateLabel: '🌧️ 大盘下行结构防守',
      shortGateOpen: false,
      shortGateReason: '大盘处于下行结构/暂停开火态，暂停短线进攻开仓 (0R)',
    };
  }

  return { rotGate, valve, isMacroDowntrend };
}

/**
 * 横盘起爆 T+1 09:25 集合竞价温和红开门禁（0.0% ~ +2.5%），与 backend/contract_matcher.py 严格同口径。
 * - 默认仅对未持仓新开仓 (shares <= 0) 且处于交易日有效竞价定盘至收盘窗口 (09:25~15:00) 生效；
 * - 校验 ISO 日期避免非标准字符串绕过，并对精确 +2.50% 采用 1e-6 浮点容差防止 IEEE-754 误杀；
 * - 若显式传入 auctionOpenPct 或 ignoreSessionWindow=true（如盘前速览表展示），直接按真实开盘幅度判定。
 */
export function evaluateIgnitionAuctionGate(
  stock = null,
  {
    plan = null,
    auctionOpenPct = null,
    now = null,
    nowMins = null,
    ignoreSessionWindow = false,
  } = {}
) {
  if (!stock || typeof stock !== 'object') return null;
  const isHolding = (Number(stock.shares) || 0) > 0;
  if (isHolding) return null;

  const resolvedPlan = plan || resolveStockTradePlan(stock);
  if (resolvedPlan.strategyKey !== 'ignition') return null;

  const hasExplicitGap =
    auctionOpenPct !== null &&
    auctionOpenPct !== undefined &&
    auctionOpenPct !== '' &&
    Number.isFinite(Number(auctionOpenPct));

  let gapPct = null;
  if (hasExplicitGap) {
    gapPct = Number(auctionOpenPct);
  } else {
    const pc = resolveFiniteNum(stock.prevClose, 0);
    const openPx = resolveFiniteNum(stock.open, 0);
    if (!(pc > 0 && openPx > 0)) return null;

    if (!ignoreSessionWindow) {
      const ck = getCNClock(now || new Date());
      const hasExplicitNowMins =
        nowMins !== null && nowMins !== undefined && nowMins !== '' && Number.isFinite(Number(nowMins));
      const ckDateValid = ISO_DATE_RE.test(String(ck?.dateStr || ''));
      const ckMins = hasExplicitNowMins ? Number(nowMins) : Number(ck?.mins);
      if (!Number.isFinite(ckMins) || ckMins < 565 || ckMins > 900) return null;
      const tradeDayActive = now
        ? ckDateValid && isAShareTradeDay(ck.dateStr)
        : hasExplicitNowMins
        ? true
        : ckDateValid && isAShareTradeDay(ck.dateStr);
      if (!tradeDayActive) return null;
      const rawSigDate = String(stock.signalDate || stock.ignitionMeta?.signalDate || '').trim().slice(0, 10);
      if (ISO_DATE_RE.test(rawSigDate) && ckDateValid && rawSigDate >= ck.dateStr) return null;
    }
    gapPct = ((openPx - pc) / pc) * 100;
  }

  const roundedGap = round2(gapPct);
  if (gapPct < -1e-6) {
    return {
      status: 'SKIP_WEAK',
      pass: false,
      auctionR: 0.0,
      gapPct: roundedGap,
      tag: '🥀 绿开弱承接·放弃',
      color: 'var(--down-d)',
      border: 'var(--down-b)',
      bg: 'var(--down-bg)',
      tip: '起爆契约要求09:25竞价0%~+2.5%温和红开确认，绿开弱承接强制放弃开新仓 (0R)',
    };
  }
  if (gapPct <= 2.5 + 1e-6) {
    return {
      status: 'QUALIFIED',
      pass: true,
      auctionR: 1.0,
      gapPct: roundedGap,
      tag: '✅ 起爆红开达标',
      color: 'var(--safe-d)',
      border: 'var(--safe-b)',
      bg: 'var(--safe-bg)',
      tip: '命中09:25竞价0%~+2.5%红开甜点区，可按准入R系数在开盘承接/回踩分时均线低吸',
    };
  }
  return {
    status: 'SKIP_GAP',
    pass: false,
    auctionR: 0.0,
    gapPct: roundedGap,
    tag: '🚫 过热高开·不追',
    color: 'var(--warn-d)',
    border: 'var(--warn-b)',
    bg: 'var(--warn-bg)',
    tip: '09:25高开超+2.5%易冲高回落兑现，强制放弃追高开新仓 (0R)',
  };
}

/**
 * 解析「五态市场分化期严选门禁 × L0~L3 策略可信度 × 起爆09:25竞价红开门禁」三因子仓位系数 (1.0R / 0.5R / 0R)
 * 未传入任何环境、可信度或竞价上下文时默认返回 hasContext=false, effectiveR=1.0，保持存量单测与纯算手数完全兼容。
 */
export function resolvePositionRMultiplier({
  stock = null,
  plan = null,
  calcSnap = null,
  sentiment = null,
  wbLatest = null,
  trustGates = null,
  explicitRMultiplier = null,
  auctionOpenPct = null,
  now = null,
  nowMins = null,
} = {}) {
  const resolvedPlan = plan || resolveStockTradePlan(stock || {}, calcSnap);
  const strategyKey = resolvedPlan.strategyKey || 'short';
  const hasExplicitMult =
    explicitRMultiplier !== null &&
    explicitRMultiplier !== undefined &&
    explicitRMultiplier !== '' &&
    Number.isFinite(Number(explicitRMultiplier));
  const ignAuctionGate = evaluateIgnitionAuctionGate(stock, {
    plan: resolvedPlan,
    auctionOpenPct,
    now,
    nowMins,
  });
  const hasContext = Boolean(sentiment || wbLatest || trustGates || hasExplicitMult || ignAuctionGate);

  if (!hasContext) {
    return {
      hasContext: false,
      strategyKey,
      effectiveR: 1.0,
      trustR: 1.0,
      regimeR: 1.0,
      auctionR: 1.0,
      ignAuctionGate: null,
      trustTier: null,
      trustBadge: '',
      fiveState: null,
      fiveStateLabel: '',
      badge: '✅ 1.0R 标准定仓',
      shortTag: '1.0R标准',
      reason: '',
      isDailyProxyFallback: false,
    };
  }

  // 1. L0~L3 策略可信度系数 (trustR)
  const tg = trustGates && typeof trustGates === 'object' ? trustGates[strategyKey] || null : null;
  let trustR = 1.0;
  let trustTier = null;
  let trustBadge = '';
  let trustReason = '';
  let isDailyProxyFallback = false;

  if (tg) {
    trustTier = tg.tier || null;
    const liveN = Number(tg.liveClosedCount || 0);
    const histN = Number(tg.closedCount ?? tg.histStats?.count ?? 0);
    const histAvgR = resolveFiniteNum(tg.histStats?.avgR, null);
    const histMeanNet = resolveFiniteNum(tg.histStats?.meanNetPct, null);
    const histCausalFrozen = tg.causalHealth?.histAction === 'FREEZE';
    const histFalsified =
      tg.histFalsified === true ||
      tg.allowProxyTrial === false ||
      histCausalFrozen ||
      (histN >= 20 && ((histAvgR !== null && histAvgR <= 0) || (histMeanNet !== null && histMeanNet <= 0)));
    const liveAvgR = resolveFiniteNum(tg.liveStats?.avgR, null);
    const recentAvgR = resolveFiniteNum(tg.recentAvgR, null);
    const liveProxyBleed =
      (liveN >= 8 && ((liveAvgR !== null && liveAvgR <= -0.25) || (recentAvgR !== null && recentAvgR <= -0.3))) ||
      (recentAvgR !== null && recentAvgR <= -0.3 && histN >= 20);
    if (
      (strategyKey === 'tail' || strategyKey === 'board') &&
      tg.tier === 'L0' &&
      !histFalsified &&
      liveN < 20 &&
      !liveProxyBleed
    ) {
      trustR = 0.5;
      isDailyProxyFallback = true;
      trustBadge = `⚖️ 实盘样本外积累(${liveN}/20·0.5R)`;
      trustReason = '尚无长周期负期望证伪，实盘分时样本未满20笔且未连续失血前按 0.5R 试错控仓';
    } else {
      trustR = Math.max(0, Math.min(1, resolveFiniteNum(tg.recR, 1.0)));
      trustBadge = tg.badge || `${tg.tier || 'L1'} (${trustR}R)`;
      trustReason = tg.reason || '';
    }
  }

  // 2. 五态市场环境与 STRUCTURAL_ROTATION 分化期个股严选系数 (regimeR)
  const { rotGate, valve } = deriveRotationGateFromSentiment(sentiment, wbLatest);

  const rawDigits = String(stock?.code || '').replace(/\D/g, '');
  const code6 = rawDigits ? rawDigits.padStart(6, '0') : '';
  const wbCand =
    code6 && Array.isArray(wbLatest?.candidates)
      ? wbLatest.candidates.find((x) => {
          const xd = String(x?.code || '').replace(/\D/g, '');
          return xd && xd.padStart(6, '0') === code6;
        }) || null
      : null;
  const ignMeta = stock?.ignitionMeta || {};
  const useWbForShort = strategyKey === 'short';
  const hasStockFactorMeta = Boolean(
    (useWbForShort && wbCand) ||
      stock?.rotationStrictQualified !== undefined ||
      ignMeta?.rotationStrictQualified !== undefined ||
      (useWbForShort && stock?.rotationStrictPass !== undefined) ||
      stock?.rs5d !== undefined ||
      ignMeta?.rs5d !== undefined ||
      stock?.isMainTheme !== undefined ||
      ignMeta?.isMainTheme !== undefined
  );
  const explicitRotPass =
    strategyKey === 'ignition'
      ? stock?.rotationStrictQualified ?? ignMeta?.rotationStrictQualified ?? null
      : stock?.rotationStrictQualified ??
        ignMeta?.rotationStrictQualified ??
        stock?.rotationStrictPass ??
        wbCand?.rotationStrictPass ??
        null;
  const isMainTheme = Boolean(
    stock?.isMainTheme ||
      ignMeta?.isMainTheme ||
      (useWbForShort && wbCand?.isMainTheme) ||
      ['HOT', 'ACTIVE', 'A', 'B'].includes(
        String(stock?.sectorTier || (useWbForShort ? wbCand?.sectorTier : '') || '').toUpperCase()
      )
  );
  const rs5d = resolveFiniteNum(stock?.rs5d ?? ignMeta?.rs5d ?? (useWbForShort ? wbCand?.rs5d : null), null);
  const score = resolveFiniteNum(
    stock?.score ?? ignMeta?.ignitionScore ?? ignMeta?.score ?? (useWbForShort ? wbCand?.score : null),
    null
  );
  const hasIgnStageMeta = Boolean(
    stock?.stage !== undefined ||
      ignMeta?.stage !== undefined ||
      stock?.isIntradayIgniting !== undefined ||
      ignMeta?.isIntradayIgniting !== undefined ||
      rs5d !== null
  );
  const isIgnShakeoutReady = Boolean(
    String(stock?.stage || ignMeta?.stage || '') === 'SHAKEOUT_READY' ||
      stock?.isIntradayIgniting ||
      ignMeta?.isIntradayIgniting
  );

  let regimeR = 1.0;
  let fiveState = rotGate?.fiveState || null;
  let fiveStateLabel = rotGate?.fiveStateLabel || '';
  let regimeReason = '';

  if (rotGate) {
    if (fiveState === 'BROAD_SELLOFF') {
      if (strategyKey === 'steady') {
        regimeR = 0.5;
        regimeReason = '普跌退潮期稳健底仓限 0.5R 分批低吸';
      } else {
        regimeR = 0.0;
        regimeReason = rotGate.shortGateReason || '普跌退潮/红灯期暂停新开进攻仓 (0R)';
      }
    } else if (fiveState === 'WASHOUT_BOUNCE') {
      if (valve === 'RED' && strategyKey !== 'bottom') {
        regimeR = 0.0;
        regimeReason = '冰点红灯总阀期间仅放行抄底活口，其余策略暂停新开仓 (0R)';
      } else if (strategyKey === 'short' || strategyKey === 'board') {
        regimeR = 0.0;
        regimeReason = '冰点修复期短线接力与打板胜率偏低，暂停追买 (0R)';
      } else {
        regimeR = 0.5;
        regimeReason = '冰点超跌修复期仅按 0.5R 轻仓试错抗跌活口';
      }
    } else if (fiveState === 'CLIMAX_TRANSITION') {
      if (strategyKey === 'short' || strategyKey === 'board') {
        regimeR = 0.0;
        regimeReason = '高潮派发/强转弱拐点日暂停短线追涨与打板，防次日退潮大面 (0R)';
      } else {
        regimeR = 0.5;
        regimeReason = '高潮派发拐点期主动收缩单笔风险敞口至 0.5R';
      }
    } else if (fiveState === 'STRUCTURAL_ROTATION') {
      if (strategyKey === 'short') {
        if (rotGate.shortGateOpen === false) {
          regimeR = 0.0;
          regimeReason =
            rotGate.shortGateReason ||
            '结构分化期未满足「派发日NORMAL + 上涨占比≥48%」双门禁，暂停短线新开仓 (0R)';
        } else {
          const shortStrictOk =
            explicitRotPass === true ||
            (explicitRotPass === null &&
              (!hasStockFactorMeta ||
                ((isMainTheme || (rs5d !== null && rs5d >= 2.0)) && (score === null || score >= 81))));
          if (!shortStrictOk) {
            regimeR = 0.5;
            regimeReason = '分化期大盘放行，但个股未达短线严选(需主线或RS5d≥+2%且≥81分)，折半至 0.5R';
          } else {
            regimeR = valve === 'YELLOW' ? 0.5 : 1.0;
            regimeReason =
              regimeR < 1.0
                ? '黄灯分歧期短线严选标的限 0.5R 轻仓'
                : '满足分化期双门禁且个股主线/强RS严选达标';
          }
        }
      } else if (strategyKey === 'ignition') {
        const ignStageOk = !hasIgnStageMeta || isIgnShakeoutReady || (rs5d !== null && rs5d >= 0.8);
        const ignStrictOk =
          explicitRotPass === true ||
          (explicitRotPass === null &&
            (!hasStockFactorMeta ||
              ((isMainTheme || (rs5d !== null && rs5d >= 1.5)) &&
                (score === null || score >= 80) &&
                ignStageOk)));
        if (!ignStrictOk) {
          regimeR = 0.5;
          regimeReason = '分化期未达起爆严选(需主线或RS5d≥+1.5%、≥80分且震仓点火/RS5d≥+0.8%)，降为 0.5R';
        } else {
          regimeR = valve === 'YELLOW' ? 0.5 : 1.0;
          regimeReason =
            regimeR < 1.0 ? '黄灯分歧期起爆严选标的按 0.5R 试错' : '命中分化期起爆真主线/强RS严选标准';
        }
      } else if (strategyKey === 'board') {
        regimeR = rotGate.shortGateOpen ? 0.5 : 0.0;
        regimeReason = rotGate.shortGateOpen ? '结构分化期打板限 0.5R 轻仓前排' : '分化偏弱期暂停打板接力 (0R)';
      } else {
        regimeR = valve === 'YELLOW' && strategyKey !== 'steady' ? 0.5 : 1.0;
        regimeReason = regimeR < 1.0 ? '黄灯分歧期收缩单笔风险至 0.5R' : '适配当前结构分化环境';
      }
    } else if (fiveState === 'BROAD_RALLY' && valve !== 'RED') {
      regimeR = 1.0;
      regimeReason = '普涨共振顺风期，环境系数 1.0R';
    } else {
      // Fail-Closed：未知五态枚举或异常对象绝不默认 1.0R 放行
      regimeR = valve === 'RED' && strategyKey !== 'steady' ? 0.0 : 0.5;
      regimeReason =
        regimeR <= 0
          ? '市场环境状态未知且风控总阀偏严，暂停新开仓 (0R)'
          : '市场五态枚举缺失/未知，按保守 0.5R 轻仓防守';
    }
  }

  if (
    tg &&
    !isDailyProxyFallback &&
    fiveState &&
    tg.todayMarketState === fiveState &&
    tg.todayRecR === 0 &&
    Number(tg.todayEnvStats?.count || 0) >= 8 &&
    Number(tg.todayEnvStats?.avgR || 0) < -0.05
  ) {
    regimeR = 0.0;
    regimeReason = tg.todayAdvice || `该策略在${fiveStateLabel}历史期望为负，今日暂停 (0R)`;
  }

  const auctionR = ignAuctionGate ? ignAuctionGate.auctionR : 1.0;
  const effectiveR = hasExplicitMult
    ? round2(Math.max(0, Math.min(1.5, Number(explicitRMultiplier))))
    : round2(Math.min(trustR, regimeR, auctionR));

  const reasonParts = [];
  if (hasExplicitMult) {
    reasonParts.push(`显式指定风险系数 ${effectiveR}R`);
  } else {
    if (ignAuctionGate && !ignAuctionGate.pass) {
      reasonParts.push(
        `${ignAuctionGate.tag}（竞价 ${ignAuctionGate.gapPct >= 0 ? '+' : ''}${ignAuctionGate.gapPct.toFixed(2)}%）：${ignAuctionGate.tip}`
      );
    }
    if (regimeR <= trustR && regimeReason) reasonParts.push(regimeReason);
    if (trustR < 1.0 && trustReason) reasonParts.push(trustReason);
    if (!reasonParts.length && regimeReason) reasonParts.push(regimeReason);
    if (!reasonParts.length && trustReason) reasonParts.push(trustReason);
    if (!reasonParts.length && ignAuctionGate?.pass) reasonParts.push(ignAuctionGate.tip);
  }

  const badge =
    effectiveR <= 0
      ? ignAuctionGate && !ignAuctionGate.pass
        ? `🛑 0R ${ignAuctionGate.status === 'SKIP_WEAK' ? '竞价绿开放弃' : '竞价高开不追'}`
        : '🛑 0R 暂停开仓'
      : effectiveR <= 0.5
      ? `⚖️ ${effectiveR}R 减半试错`
      : `✅ ${effectiveR}R 标准定仓`;
  const shortTag =
    effectiveR <= 0
      ? ignAuctionGate && !ignAuctionGate.pass
        ? '0R竞价拒单'
        : '0R暂停'
      : `${effectiveR}R${trustTier ? `·${trustTier}` : '折算'}`;

  return {
    hasContext: true,
    strategyKey,
    effectiveR,
    trustR,
    regimeR,
    auctionR,
    ignAuctionGate,
    trustTier,
    trustBadge,
    fiveState,
    fiveStateLabel,
    badge,
    shortTag,
    reason: reasonParts.join('；'),
    isDailyProxyFallback,
  };
}
