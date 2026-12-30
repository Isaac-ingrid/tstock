import React, { useState, useEffect } from 'react';
import { f2, pct, money, money$, fmtIn, GRID, TIER_LABEL, AUTO_FIELDS, AUTO_FIELD_LABELS, STOCK_CATEGORIES, CATEGORY_META, resolveStockCategory, applyStockCategory, toastOk, toastErr, calcTBreakeven, getTodayTStatus, todayStr, isValidAShareLot, calculateAShareFees, parseInlineBold } from '../services/utils.js';
import { isAShareTradeDay, getCNClock, getUpcomingHolidayReminder } from '../services/calendar.js';
import { calc, posCalc, computeTA, rsCalc, drawRS, computeExperimentalATRGrid, computeExperimentalStockDNA } from '../services/api.js';
import { getAuctionTier, computeAuctionPattern, computeLimitUpRigidity, computeNextDayExitDecision } from '../services/auction.js';
import ChartCanvas from './ChartCanvas.jsx';
import TechAndResearchSection from './TechAndResearchSection.jsx';
import RiskConfirmCard from './RiskConfirmCard.jsx';
import { evaluateChannelHoldingDiscipline, evaluatePreTradeHolidayGuard, evaluatePreTradeDisciplineGuard } from '../services/risk.js';
import { computeOneRSizing } from '../services/positionSizing.js';

export const MODE_BADGE = {
  BUY: ['buy', '正T'],
  REV: ['rev', '倒T'],
  CUT: ['cut', '只减'],
  WAIT: ['wait', '观望']
};

export default function StockCard({
  stock,
  index,
  isCur = true,
  tradeLogs,
  tiltState = null,
  sentiment = null,
  wbLatest = null,
  trustGates = null,
  availableCash = null,
  posRules = null,
  totalAssets = 100000,
  totalMktVal = null,
  allowedCapPct = 80,
  holidayReminder = undefined,
  isTailAlertTime = false,
  simTailAlert = false,
  onUpdateStock,
  onBuyStock,
  onRemoveStock,
  onOpenQuickT,
  onOpenReason,
  onRefreshSingle,
  onCopySinglePlan,
  fastRefresh = true,
  onToggleFastRefresh,
}) {
  const [quoteFoldOpen, setQuoteFoldOpen] = useState(false);
  const [chartFoldOpen, setChartFoldOpen] = useState(stock._fo !== undefined ? !!stock._fo : true);
  const [manualValues, setManualValues] = useState(stock.manual || {});

  // 买入/加仓输入状态
  const [buyQtyStr, setBuyQtyStr] = useState('');
  const [buyPxStr, setBuyPxStr] = useState(() => (stock.price ? String(f2(stock.price)) : ''));
  const [buyRiskGate, setBuyRiskGate] = useState(null);
  // 底仓校准开关与状态（供纠错或对齐券商底仓，不记录买入流水）
  const [isCalibrating, setIsCalibrating] = useState(false);
  const [calibSharesStr, setCalibSharesStr] = useState(() => (stock.shares ? String(stock.shares) : ''));
  const [calibCostStr, setCalibCostStr] = useState(() => (stock.cost ? String(stock.cost) : ''));

  useEffect(() => {
    setCalibSharesStr(stock.shares ? String(stock.shares) : '');
    setCalibCostStr(stock.cost ? String(stock.cost) : '');
  }, [stock.shares, stock.cost, stock.code]);

  const c = calc(stock);
  const cls = c.chg >= 0 ? 'up' : 'down';
  const pos = posCalc(stock);
  const ta = computeTA(stock);
  const mbd = MODE_BADGE[c.mode] || MODE_BADGE.WAIT;
  const stockCategory = resolveStockCategory(stock);
  const isShortTier = stockCategory !== 'long';
  const aucPattern = computeAuctionPattern(stock);
  const limitRig = computeLimitUpRigidity(stock);
  const exitDecision = computeNextDayExitDecision(stock);
  const atrExp = computeExperimentalATRGrid(stock);
  const dnaExp = computeExperimentalStockDNA(stock);

  const handleConvertToLongT = () => {
    onUpdateStock(applyStockCategory(stock, 'long'));
    toastOk(`已成功将 ${stock.name || stock.code} 转入长线稳健底仓池！打板浮盈已锁定，后续建议按分时均价波段高抛低吸。`);
  };

  // 获取今日做T台账与未平仓持仓状态
  const effectiveTradeLogs = tradeLogs || (() => {
    try {
      const raw = localStorage.getItem('t-system-log');
      return raw ? JSON.parse(raw) : [];
    } catch (_) {
      return [];
    }
  })();
  const todayT = getTodayTStatus(stock, effectiveTradeLogs);
  const channelDisc = evaluateChannelHoldingDiscipline(stock, {
    tradeLogs: effectiveTradeLogs,
    mktLevel: c.mktLevel,
  });

  // 14:40 尾盘清T预警触发判定 (交易日北京时间 14:40~15:00 或开启演练模拟，排除法定节假日)
  const isTailRiskTime = (() => {
    if (simTailAlert) return true;
    if (isTailAlertTime) return true;
    const now = new Date();
    const { mins } = getCNClock(now);
    return isAShareTradeDay(now) && mins >= 880 && mins < 900;
  })();

  // 做T保本价计算器状态（未手动改价时自动跟随当前标的与正/倒T模式，避免切换标的或深跌后残留过期保本线）
  const [beCalcOpen, setBeCalcOpen] = useState(false);
  const [beManual, setBeManual] = useState(false);
  const [beMode, setBeMode] = useState(() => (c.mode === 'REV' || c.mode === 'CUT' ? 'REV' : 'BUY'));
  const [beEntryPxStr, setBeEntryPxStr] = useState(() => {
    if (c.mode === 'REV' || c.mode === 'CUT') {
      return c.outA ? String(f2(c.outA)) : (stock.price ? String(f2(stock.price)) : '');
    }
    return c.inA ? String(f2(c.inA)) : (stock.price ? String(f2(stock.price)) : '');
  });
  const [beQtyStr, setBeQtyStr] = useState(() => (
    stock.shares && stock.shares > 0 ? String(Math.min(stock.shares, 1000)) : (stock.tier === 'short' ? '1000' : '500')
  ));
  const [beCommRate, setBeCommRate] = useState(0.00025); // 万2.5
  const [beHasMin5, setBeHasMin5] = useState(true); // 默认五元起收
  const [beSlippage, setBeSlippage] = useState(0); // 滑点 0 / 1 / 2 分

  useEffect(() => {
    setBeManual(false);
  }, [stock.code]);

  // 响应行情或建议点位更新计算器开仓默认值（若未手动微调）
  useEffect(() => {
    if (beManual && beEntryPxStr) return;
    const nextMode = (c.mode === 'REV' || c.mode === 'CUT' || c.intradayDistLock || c.brokenLock) ? 'REV' : 'BUY';
    setBeMode(nextMode);
    if (nextMode === 'REV') {
      setBeEntryPxStr(c.outA ? String(f2(c.outA)) : (stock.price ? String(f2(stock.price)) : ''));
    } else {
      setBeEntryPxStr(c.inA ? String(f2(c.inA)) : (stock.price ? String(f2(stock.price)) : ''));
    }
  }, [stock.code, c.mode, c.intradayDistLock, c.brokenLock, c.inA, c.outA, stock.price, beManual]);

  const pxNow = +stock.price || 0;
  const beResult = calcTBreakeven({
    mode: beMode,
    entryPx: parseFloat(beEntryPxStr) || pxNow || 10,
    qty: parseInt(beQtyStr, 10) || 1000,
    commRate: beCommRate,
    hasMin5: beHasMin5,
    stampTax: 0.0005,
    transferRate: 0.00001,
    slippageTicks: beSlippage
  });
  stock.bePrice = beResult.targetPx;
  stock.beSpread = beResult.spread;
  stock.bePctDiff = beResult.pctDiff;

  // 评估保本所需点差与全天振幅匹配可行性
  const ampCur = c.amp || 0;
  const beAmpRatio = ampCur > 0 ? (beResult.pctDiff / ampCur) * 100 : 0;
  let beFeasibility = {
    status: 'safe',
    icon: '🟢',
    title: '空间充裕 · 做T良机',
    color: 'var(--down)',
    bg: 'var(--down-bg)',
    border: 'var(--down-b)',
    desc: `保本仅需点差 ¥${f2(beResult.spread)} (+${beResult.pctDiff.toFixed(2)}%)，仅占今日振幅的 ${beAmpRatio.toFixed(0)}%，规费摩擦可被充分覆盖。`
  };
  if (ampCur > 0 && beResult.pctDiff >= ampCur) {
    beFeasibility = {
      status: 'danger',
      icon: '🚨',
      title: '空间死锁 · 严禁开T',
      color: 'var(--up-d)',
      bg: 'var(--up-bg)',
      border: 'var(--up-b)',
      desc: `保本所需涨幅 (${beResult.pctDiff.toFixed(2)}%) ≥ 今日全天振幅 (${ampCur.toFixed(2)}%)！规费摩擦严重吃光空间，开T必被手续费反噬！`
    };
  } else if (ampCur > 0 && beResult.pctDiff >= ampCur * 0.45) {
    beFeasibility = {
      status: 'warn',
      icon: '⚠️',
      title: '空间偏紧 · 容错率低',
      color: 'var(--warn-d)',
      bg: 'var(--warn-bg)',
      border: 'var(--warn-b)',
      desc: `保本需消耗今日振幅的 ${beAmpRatio.toFixed(0)}%，利润空间狭窄，严禁追高，需严格在日内极值支撑位轻仓试T。`
    };
  }

  const openGap = (stock.open > 0 && stock.prevClose > 0)
    ? ((stock.open - stock.prevClose) / stock.prevClose) * 100
    : null;
  const aucTier = openGap != null ? getAuctionTier(openGap) : null;

  const handleToggleTier = () => {
    const idx = STOCK_CATEGORIES.indexOf(stockCategory);
    const nextCat = STOCK_CATEGORIES[(idx + 1) % STOCK_CATEGORIES.length];
    onUpdateStock(applyStockCategory(stock, nextCat));
  };

  const handleManualChange = (k, val) => {
    const nextMan = { ...manualValues, [k]: val === '' ? undefined : +val };
    if (val === '') delete nextMan[k];
    setManualValues(nextMan);
    onUpdateStock({
      ...stock,
      [k]: val === '' ? stock[k] : +val,
      manual: nextMan
    });
  };

  const handleClearManual = () => {
    setManualValues({});
    const clean = { ...stock, manual: {} };
    onUpdateStock(clean);
  };

  const oldShares = stock.shares || 0;
  const oldCost = stock.cost || 0;
  const inputBuyQty = parseInt(buyQtyStr, 10);
  const inputBuyPx = parseFloat(buyPxStr);
  const isBuyInputValid = !isNaN(inputBuyQty) && inputBuyQty > 0 && !isNaN(inputBuyPx) && inputBuyPx > 0;

  let trialNewShares = 0;
  let trialNewCost = 0;
  let trialCostDiff = 0;
  let trialTotalCapital = 0;

  if (isBuyInputValid) {
    trialNewShares = oldShares + inputBuyQty;
    const oldCap = oldShares * oldCost;
    const addedCap = inputBuyQty * inputBuyPx;
    trialTotalCapital = addedCap;
    trialNewCost = Math.round(((oldCap + addedCap) / trialNewShares) * 100) / 100;
    trialCostDiff = trialNewCost - oldCost;
  }

  const effectiveCurrentMkt = totalMktVal != null ? Number(totalMktVal) : (pos?.curMkt || 0);
  const preBuyHolidayGuard = evaluatePreTradeHolidayGuard({
    currentMkt: effectiveCurrentMkt,
    buyAmt: isBuyInputValid ? trialTotalCapital : 0,
    unitPrice: isBuyInputValid ? inputBuyPx : pxNow,
    totalAssets,
    emotionCapPct: allowedCapPct,
    holidayReminder: holidayReminder !== undefined ? holidayReminder : getUpcomingHolidayReminder(new Date()),
    stockName: stock.name || stock.code,
  });

  const isTiltLocked = Boolean(tiltState?.isLocked);

  const commitBuyWithTags = (overrideTags = []) => {
    if (onBuyStock) {
      const ok = onBuyStock({
        stock,
        qty: inputBuyQty,
        buy: inputBuyPx,
        overrideConfirmed: true,
        extraMistakeTags: Array.from(new Set(overrideTags)),
      });
      if (ok === false) return;
    } else {
      return toastErr('交易门卫未连接，暂停买入');
    }
    setBuyRiskGate(null);
    setBuyQtyStr('');
  };

  // 执行买入建仓或加仓（物理规则硬拦截 + 单卡聚审应用内风控确认卡）
  const handleExecuteBuy = () => {
    setBuyRiskGate(null);
    if (isTiltLocked) {
      toastErr('🔒 防上头熔断保护中：已拦截新开仓/加仓买单（卖出止损与倒T不受影响）');
      return;
    }
    const hardErrors = [];
    if (!isBuyInputValid) hardErrors.push('请输入有效的买入股数与买入价格');
    if (isBuyInputValid && !isValidAShareLot(inputBuyQty)) hardErrors.push('买入股数必须为 100 股整数倍（A股整手规则）');
    const estBuyAmt = isBuyInputValid ? Math.round((inputBuyQty * inputBuyPx) * 100) / 100 : 0;
    const estFee = isBuyInputValid ? calculateAShareFees({ side: 'buy', buyAmt: estBuyAmt }).buyFee : 0;
    const estNeed = Math.round((estBuyAmt + estFee) * 100) / 100;
    if (isBuyInputValid && availableCash !== null && Number.isFinite(Number(availableCash)) && estNeed > Number(availableCash) + 0.01) {
      hardErrors.push(`可用现金不足：本次含费需 ¥${money(estNeed)}，当前可用现金 ¥${money(availableCash)}，请先校准现金或缩减股数`);
    }
    if (hardErrors.length) {
      setBuyRiskGate({ hardErrors, warnings: [], overrideTags: [] });
      return;
    }

    const warnings = [];
    const overrideTags = [];
    if (c.brokenLock) {
      warnings.push(`技术形态已破位（${c.breakDesc || '失守支撑'}），当前严禁逆势抄底接飞刀`);
      overrideTags.push('falling_knife_buy');
    } else if (c.intradayDistLock) {
      warnings.push(`分时处于均线破位反压/OBV持续派发状态（偏离均线 ${c.vsAvg != null ? c.vsAvg.toFixed(2) : '—'}%），系统已锁定抄底买点，严禁盲目接飞刀`);
      overrideTags.push('falling_knife_buy');
    }
    if (oldShares > 0 && channelDisc?.forbidAddPosition) {
      warnings.push(channelDisc.forbidReason);
      overrideTags.push('averaging_down');
    } else if (oldShares > 0 && channelDisc?.warn3Red) {
      warnings.push(channelDisc.warn3RedReason);
      overrideTags.push('hold_past_3red');
    }
    if (preBuyHolidayGuard.willExceedCap) {
      warnings.push(preBuyHolidayGuard.inlineWarnText || preBuyHolidayGuard.confirmPromptText);
      overrideTags.push('pre_holiday_overcap');
    }
    const preDiscGuard = evaluatePreTradeDisciplineGuard({
      stock,
      buyAmt: estBuyAmt,
      totalAssets,
      currentMktVal: effectiveCurrentMkt,
      allowedCapPct,
      posRules,
      stopPrice: c?.stop || stock?.manual?.stop || 0,
      logs: tradeLogs,
    });
    if (preDiscGuard.needsConfirm) {
      warnings.push(...preDiscGuard.violations);
      overrideTags.push(...preDiscGuard.violationTags);
    }

    // 与 QuickTModal 同源：强制接入「L0~L3 策略可信度 × 五态市场分化门禁 × 起爆09:25竞价红开门禁」三因子校验
    const buySizing = computeOneRSizing({
      stock,
      calcSnap: c,
      entryPrice: inputBuyPx,
      stopPrice: c?.stop || stock?.manual?.stop || stock?.stopPrice || 0,
      totalAssets,
      availableCash,
      currentMktVal: effectiveCurrentMkt,
      allowedCapPct,
      posRules,
      sentiment,
      wbLatest,
      trustGates,
    });
    if (buySizing.rPolicy?.hasContext) {
      if (buySizing.effectiveR <= 0) {
        return setBuyRiskGate({ hardErrors: [buySizing.rPolicy.reason || '0R 暂停新开仓'], warnings: [], overrideTags: [] });
      } else {
        const qEval = buySizing.evalForQty(inputBuyQty);
        if (qEval?.exceedsEffectiveR) {
          warnings.push(
            `【准入系数超限】当前建议上限 ${buySizing.effectiveR}R（约 ${buySizing.recommendedShares} 股），本次输入 ${inputBuyQty} 股风险达 ${qEval.actualRiskR}R`
          );
          overrideTags.push('overcap');
        }
      }
    }

    if (warnings.length) {
      setBuyRiskGate({ hardErrors: [], warnings, overrideTags: Array.from(new Set(overrideTags)) });
      return;
    }
    commitBuyWithTags([]);
  };

  // 保存直接校准底仓（不生成买入交易流水，仅校准持仓）
  const handleSaveCalibration = () => {
    const sVal = parseInt(calibSharesStr, 10);
    const cVal = parseFloat(calibCostStr);
    const newShares = isNaN(sVal) || sVal < 0 ? 0 : sVal;
    const newCost = isNaN(cVal) || cVal < 0 ? 0 : Math.round(cVal * 100) / 100;

    if (onBuyStock) {
      onBuyStock({
        stock,
        isCalibration: true,
        newSharesOverride: newShares,
        newCostOverride: newCost
      });
    } else {
      onUpdateStock({ ...stock, shares: newShares, cost: newCost });
      toastOk(`✅ 已成功校准【${stock.name}】底仓：${newShares} 股，成本均价 ¥${f2(newCost)}`);
    }
    setIsCalibrating(false);
  };

  // 12-tier Table rows
  const hasHoldings = (stock.shares || 0) > 0 && (stock.cost || 0) > 0;
  const floatProfit = hasHoldings ? (pxNow - stock.cost) * stock.shares : 0;
  const floatRate = hasHoldings ? ((pxNow - stock.cost) / stock.cost) * 100 : 0;
  const curMarketVal = (stock.shares || 0) * pxNow;

  const buyLockedNow = Boolean(c.brokenLock || c.intradayDistLock || c.bear);
  const rows = [
    [6, '禁止新开正T区', 'none'],
    [5, '强势区·只减', 'sell'],
    [4, '倒T第二减仓位', 'sell'],
    [3, '倒T第一减仓位', 'sell'],
    [2, '倒T观察位', 'none'],
    [1, '正T止盈上限', 'sell'],
    [0, '基准·正T止盈位', 'buy'],
    [-1, '浅回踩观察', 'none'],
    [-2, '正T第一买点', 'buy'],
    [-3, '正T第二买点', 'buy'],
    [-4, '深水区·需缩量企稳', 'none'],
    [-6, '破位·停止做T', 'none']
  ].map(([k, label, act]) => {
    const effAct = (act === 'buy' && buyLockedNow) ? 'locked' : act;
    const p = c.pc * (1 + k * GRID / 100);
    const isNow = pxNow ? Math.abs(pxNow - p) <= c.pc * GRID / 800 : false;
    const dNow = pxNow ? ((p - pxNow) / pxNow) * 100 : null;
    const pill = effAct === 'buy' ? <span className="pill p-buy">买点</span>
      : effAct === 'sell' ? <span className="pill p-sell">卖点</span>
        : effAct === 'locked' ? <span className="pill p-none" title="均线反压/破位期间已锁买">锁买</span>
          : <span className="pill p-none">观察</span>;

    return (
      <tr key={k} className={effAct === 'buy' ? 'act-buy' : effAct === 'sell' ? 'act-sell' : ''}>
        <td style={{ color: 'var(--sub)' }}>{k > 0 ? '+' : ''}{(k * GRID).toFixed(2)}%</td>
        <td style={{ fontFamily: 'ui-monospace,Consolas,monospace', color: effAct === 'buy' ? 'var(--sig-buy-d)' : effAct === 'sell' ? 'var(--sig-sell-d)' : 'var(--text)' }}>
          {f2(p)}
        </td>
        <td style={{ textAlign: 'right', fontFamily: 'ui-monospace,Consolas,monospace', color: dNow == null ? 'var(--sub)' : dNow > 0 ? 'var(--up)' : dNow < 0 ? 'var(--down)' : 'var(--text)' }}>
          {dNow == null ? '—' : (dNow >= 0 ? '+' : '') + dNow.toFixed(2) + '%'}
        </td>
        <td>
          {label}{isNow && <b style={{ color: 'var(--info)', marginLeft: '4px' }}>◀现价</b>}
        </td>
        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
          {pill}
          {(effAct === 'buy' || effAct === 'sell') && (
            <button
              className="pill-act"
              title={`以此价格 ${f2(p)} 快速记一笔做T`}
              onClick={() => onOpenQuickT(stock, effAct === 'buy' ? '正T' : '倒T', f2(p))}
            >
              ⚡ 记T
            </button>
          )}
        </td>
      </tr>
    );
  });

  const gNow = c.chg / GRID;
  const kLo = Math.floor(gNow), kHi = kLo + 1;
  const pLo = c.pc * (1 + kLo * GRID / 100), pHi = c.pc * (1 + kHi * GRID / 100);
  const dLo = pxNow ? ((pLo - pxNow) / pxNow) * 100 : null;
  const dHi = pxNow ? ((pHi - pxNow) / pxNow) * 100 : null;

  return (
    <div
      className={`card m-${mbd[0]} ${isCur ? 'is-cur' : ''}`}
      id={`stockCard_${stock.code}`}
      data-card-code={stock.code}
      data-card-index={index}
      data-tier={stock.tier || 'short'}
    >
      {/* 头部信息 */}
      <div className="card-hd">
        <span className="nm">{stock.name}</span>
        <span className="cd">{stock.code}</span>
        <span
          className={`tier-tag t-${stockCategory}`}
          onClick={handleToggleTier}
          title={`当前分类：${CATEGORY_META[stockCategory].poolLabel}，点击切换（长线 / 短线 / 尾盘）`}
          style={{ cursor: 'pointer' }}
        >
          {CATEGORY_META[stockCategory].label}
        </span>
        <span className={`mg ${mbd[0]}`}>{mbd[1]}</span>
        {c.brokenLock && (
          <span
            className="snap-tag"
            style={{ background: 'var(--up-bg)', borderColor: 'var(--up-b)', color: 'var(--up-d)', fontWeight: 700 }}
            title="技术形态破位防套锁已触发，严禁正T低吸接飞刀"
          >
            ⛔ 破位防套锁
          </span>
        )}
        {!c.brokenLock && c.intradayDistLock && (
          <span
            className="snap-tag"
            style={{ background: 'var(--up-bg)', borderColor: 'var(--up-b)', color: 'var(--up-d)', fontWeight: 700 }}
            title="分时均线破位反压/OBV持续派发，已锁定正T买入建议，仅允许逢反抽倒T减仓"
          >
            🚨 均线反压锁买
          </span>
        )}
        {(stock.strategyTag === '起爆' || stock.planStrategy === 'ignition') && (
          <span
            className="snap-tag"
            style={{ background: 'var(--warn-bg)', borderColor: 'var(--warn-b)', color: 'var(--warn-d)', fontWeight: 700 }}
            title={stock.ignitionMeta ? `起爆策略跟踪 ｜ 参考买价 ¥${stock.ignitionMeta.refPrice || '—'} ｜ 防守底线 ¥${stock.ignitionMeta.stopPrice || '—'}` : '起爆挖掘策略跟踪标的'}
          >
            🚀 起爆试盘跟踪
          </span>
        )}
        {(stock.strategyTag === '抄底' || stock.planStrategy === 'bottom') && (
          <span
            className="snap-tag"
            style={{ background: 'var(--down-bg)', borderColor: 'var(--down-b)', color: 'var(--down-d)', fontWeight: 700 }}
            title={stock.ignitionMeta ? `抗跌抄底策略跟踪 ｜ 参考买价 ¥${stock.ignitionMeta.refPrice || '—'} ｜ 止损 ¥${stock.ignitionMeta.stopPrice || '—'}` : '抗跌抄底策略跟踪标的'}
          >
            🛟 抗跌抄底跟踪
          </span>
        )}
        {c.ignitionActive && (
          <span
            className="snap-tag"
            style={{ background: 'var(--sig-hold-bg)', borderColor: 'var(--sig-hold-b)', color: 'var(--sig-hold-d)', fontWeight: 700 }}
            title="日线放量突破背景，仅供参考，不自动跳过分时买区与卖出保护"
          >
            ◆ 放量突破背景
          </span>
        )}
        {c.reversalActive && !c.brokenLock && !c.ignitionActive && (
          <span
            className="snap-tag"
            style={{ background: 'var(--teal-bg)', borderColor: 'var(--teal-b)', color: 'var(--teal)', fontWeight: 700 }}
            title="阴跌后缩量止跌十字星，空头竭尽准备试T"
          >
            👀 {c.reversalTag || '止跌十字星'}
          </span>
        )}
        {isShortTier && aucPattern && aucPattern.isWeakToStrong && (
          <span
            className="snap-tag"
            style={{ background: 'var(--up-bg)', borderColor: 'var(--up-b)', color: 'var(--up)', fontWeight: 700 }}
            title={aucPattern.desc}
          >
            🚀 弱转强逆转
          </span>
        )}
        {limitRig && limitRig.isLimitUp && (
          <span
            className="snap-tag"
            style={{ background: limitRig.badgeBg, borderColor: limitRig.badgeColor, color: limitRig.badgeColor, fontWeight: 700 }}
            title={`涨停封死 · 硬度得分 ${limitRig.hardnessScore}/100 ｜ 封成比 ${limitRig.sealRatio.toFixed(2)}倍 ｜ 封单额 ¥${money$(limitRig.sealAmtYuan)}`}
          >
            {limitRig.label}
          </span>
        )}
        {limitRig && limitRig.isBroken && (
          <span
            className="snap-tag tail-alert-pulse"
            style={{ background: 'var(--up-bg)', borderColor: '#ff4d4f', color: 'var(--up)', fontWeight: 800 }}
            title={`曾涨停已被砸开，当前自涨停回落 ${Math.abs(limitRig.brokenDrop).toFixed(1)}%！严禁盲目打板！`}
          >
            🚨 曾炸板回落
          </span>
        )}
        {limitRig && limitRig.isNearLimit && !limitRig.isLimitUp && !limitRig.isBroken && (
          <span
            className="snap-tag"
            style={{ background: 'var(--info-bg)', borderColor: 'var(--info-b)', color: 'var(--info-d)', fontWeight: 700 }}
            title={`今日涨幅接近涨停（现价距涨停仅差 ${limitRig.distCeiling.toFixed(1)}%），处于打板排单观察期`}
          >
            ⚡ 逼近涨停 ({limitRig.chg >= 0 ? '+' : ''}${limitRig.chg.toFixed(1)}%)
          </span>
        )}
        {limitRig && limitRig.hadPrevLimitUp && !limitRig.isLimitUp && !limitRig.isBroken && (
          <span
            className="snap-tag"
            style={{ background: 'var(--down-bg)', borderColor: 'var(--down-b)', color: 'var(--down-d)', fontWeight: 700 }}
            title="前一天收盘涨停，今日具备连板接力观察背景"
          >
            🎯 昨涨停连板标的
          </span>
        )}
        {todayT.isFirstDayLocked && (
          <span
            className="snap-tag"
            style={{ background: 'var(--surface2)', borderColor: 'var(--line2)', color: 'var(--sub)', fontWeight: 700 }}
            title={`A股 T+1 冻结：今日新买 ${todayT.t1LockedShares} 股当日无法卖出（明日开盘后才可卖或做T，今日绝不误报尾盘清T）`}
          >
            🔒 T+1锁仓 (可卖0股)
          </span>
        )}
        {isTailRiskTime && todayT.hasUnclosed && todayT.sellableShares > 0 && (
          <span
            className="snap-tag tail-alert-pulse"
            style={{ background: 'var(--up-bg)', borderColor: '#ff4d4f', color: 'var(--up)', fontWeight: 800 }}
            title="14:40尾盘强制风控：今日尚有做T未平仓！请在14:55前平仓！"
          >
            🚨 尾盘清T ({todayT.unclosedShares}股)
          </span>
        )}
        {hasHoldings && channelDisc?.alert && (
          <span
            className="snap-tag"
            style={{
              background:
                channelDisc.alert.kind === 'danger'
                  ? 'var(--up-bg)'
                  : channelDisc.alert.kind === 'warn'
                  ? 'var(--warn-bg)'
                  : 'var(--down-bg)',
              borderColor:
                channelDisc.alert.kind === 'danger'
                  ? 'var(--up-b)'
                  : channelDisc.alert.kind === 'warn'
                  ? 'var(--warn-b)'
                  : 'var(--down-b)',
              color:
                channelDisc.alert.kind === 'danger'
                  ? 'var(--up-d)'
                  : channelDisc.alert.kind === 'warn'
                  ? 'var(--warn-d)'
                  : 'var(--down-d)',
              fontWeight: 700,
              fontSize: '11px',
            }}
            title={channelDisc.alert.text}
          >
            {channelDisc.alert.badge}
          </span>
        )}
        <span
          className="snap-tag"
          style={{
            background: hasHoldings ? 'rgba(9,105,218,.08)' : 'var(--surface2)',
            borderColor: hasHoldings ? 'rgba(9,105,218,.25)' : 'var(--line)',
            color: hasHoldings ? 'var(--accent)' : 'var(--mute)',
            fontWeight: 700,
            fontSize: '11px',
            lineHeight: '18px'
          }}
          title={hasHoldings ? `总持仓 ${stock.shares}股（今日可卖 ${todayT.sellableShares}股 / 今日新买T+1冻结 ${todayT.t1LockedShares}股）` : '底仓配置状态'}
        >
          {hasHoldings ? `持仓 ${Number(stock.shares).toLocaleString()}股 · 成本 ¥${f2(stock.cost)}` : '未设底仓'}
        </span>

        <div className="card-hd-acts">
          <button type="button" className="mini primary" onClick={() => onOpenQuickT(stock)}>⚡ 快捷记T</button>
          <button
            type="button"
            className="mini"
            style={{ color: '#d97706', borderColor: 'var(--warn-b)', background: 'var(--warn-bg)', fontWeight: 700 }}
            onClick={() => setBeCalcOpen(prev => !prev)}
            title="展开/收起做T保本价计算器与规费滑点测算"
          >
            💰 保本计算器
          </button>
          <button
            type="button"
            className="mini"
            style={{
              color: channelDisc?.forbidAddPosition ? 'var(--up-d)' : 'var(--sig-buy-d)',
              borderColor: channelDisc?.forbidAddPosition ? 'var(--up-b)' : 'var(--sig-buy-b)',
              background: channelDisc?.forbidAddPosition ? 'var(--up-bg)' : 'var(--sig-buy-bg)',
              fontWeight: 700,
            }}
            onClick={() => onOpenQuickT(stock, '直接买入', f2(stock.price), hasHoldings ? 500 : 1000)}
            title={channelDisc?.forbidAddPosition ? channelDisc.forbidReason : '直接买入建仓或加仓（自动计算加权平均持仓成本）'}
          >
            {channelDisc?.forbidAddPosition ? '🚫 禁逆势补仓' : `📥 买入${hasHoldings ? '/加仓' : ''}`}
          </button>
          {hasHoldings && (
            todayT.sellableShares > 0 ? (
              <button
                type="button"
                className="mini"
                style={{ color: 'var(--sig-sell-d)', borderColor: 'var(--sig-sell-b)', background: 'var(--sig-sell-bg)', fontWeight: 700 }}
                onClick={() => onOpenQuickT(stock, '直接卖出', f2(stock.price), todayT.sellableShares)}
                title={`今日可用可卖 ${todayT.sellableShares} 股（已自动扣除今日新买 T+1 冻结股份）`}
              >
                📤 卖出
              </button>
            ) : (
              <button
                type="button"
                className="mini"
                style={{ color: 'var(--mute)', borderColor: 'var(--line2)', background: 'var(--surface)', fontWeight: 600, cursor: 'not-allowed' }}
                onClick={() => toastErr(`受 A 股 T+1 交易制度限制：【${stock.name}】当前股份全部为今日新买入，当日不可卖出（明日开盘解锁可用）`)}
                title="今日新买入股份处于 T+1 锁仓期，今日可卖 0 股"
              >
                🔒 T+1不可卖
              </button>
            )
          )}
          <button type="button" className="mini" onClick={() => onOpenReason(stock, true)}>🔍 逻辑与利空</button>
          <button
            type="button"
            className="mini"
            style={{ color: 'var(--teal)', borderColor: 'var(--teal-b)', background: 'var(--teal-bg)', fontWeight: 600 }}
            onClick={() => {
              window.location.hash = `#/diagnosis?code=${stock.code}`;
            }}
            title="跳转至全景体检报告（排雷、题材风口、套牢筹码与做T自救）"
          >
            🩺 全景体检
          </button>
          <button type="button" className="mini" onClick={() => onRefreshSingle(stock)}>⟳ 取数</button>
          <button type="button" className="mini" onClick={() => onCopySinglePlan(stock)}>📋 计划</button>
          {stock.manual && Object.keys(stock.manual).length > 0 && (
            <button type="button" className="mini" onClick={handleClearManual} title="恢复由行情自动刷新">⟲ 恢复行情值</button>
          )}
          <button type="button" className="mini" onClick={() => onRemoveStock(index)}>移除</button>
        </div>

        <div className="card-hd-snap">
          <span className="snap-px">
            <b className={cls}>{f2(+stock.price)}</b> <b className={cls}>{pct(c.chg)}</b>
          </span>
          <span className="snap-tag" title="日内振幅与折合格数">振幅 {c.amp.toFixed(2)}% ({c.grid.toFixed(1)}格)</span>
          <span className="snap-tag" title="开盘至当前量比">量比 {f2(c.vr)}</span>
          {ta && ta.turnover != null && <span className="snap-tag">换手 {ta.turnover.toFixed(2)}%</span>}
          {ta && ta.volProgress != null && (
            <span className={`snap-tag vq vq-${ta.volState}`}>时段量能 {(ta.volProgress * 100).toFixed(0)}%</span>
          )}
          {stock._dd && stock._dd.dd && (
            <span className="snap-tag">
              主力 <b className={stock._dd.dd.main.net >= 0 ? 'up' : 'down'}>{stock._dd.dd.main.net >= 0 ? '+' : ''}{money$(stock._dd.dd.main.net)}</b>
            </span>
          )}
          <span className="snap-tag tag-trend">日线{c.trend}</span>
          {aucTier && (
            <span
              className="snap-tag"
              style={{
                borderColor: aucTier.color,
                color: aucTier.color,
                background: aucTier.bg,
                fontWeight: 700
              }}
              title={`09:25 集合竞价定盘：开盘跳空 ${openGap >= 0 ? '+' : ''}${openGap.toFixed(2)}% · ${aucTier.tag}\n今开: ¥${f2(stock.open)} / 昨收: ¥${f2(stock.prevClose)}\n历史大样本：平均冲高空间 ${aucTier.space}%，+2% 触及率 ${aucTier.hit2}%\n操作指引：${aucTier.advice}`}
            >
              竞价 {openGap >= 0 ? '+' : ''}{openGap.toFixed(2)}% · {aucTier.tag}
            </span>
          )}
          {stock._t && <span className="snap-time">更新于 {stock._t}</span>}
        </div>
      </div>

      {/* 主体区 */}
      <div className="card-bd">
        {/* 🚨 14:40 尾盘清T紧急风控预警（仅当昨日有可用可卖底仓 sellableShares > 0 且今日有未平做T仓时触发；首日新买 T+1 冻结绝不触发） */}
        {isTailRiskTime && todayT.hasUnclosed && todayT.sellableShares > 0 && (
          <div
            className="tail-alert-pulse"
            style={{
              padding: '11px 16px',
              borderRadius: '8px',
              background: 'var(--up-bg)',
              border: '1.5px solid #ff4d4f',
              color: 'var(--up)',
              marginBottom: '12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '10px'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span style={{ fontSize: '24px' }}>🚨</span>
              <div>
                <div style={{ fontWeight: 800, fontSize: '13.5px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>【14:40 尾盘清T紧急风控】今日尚有 {todayT.unclosedShares} 股T仓未平仓！</span>
                  <span style={{ background: '#cf1322', color: '#fff', fontSize: '11px', padding: '1px 6px', borderRadius: '4px' }}>
                    绝不过夜变加仓
                  </span>
                </div>
                <div style={{ fontSize: '12px', color: 'var(--sub)', marginTop: '2px' }}>
                  做T第一铁律：日内买入必须用昨日可卖底仓（当前可用 {todayT.sellableShares} 股）日内平仓！请在 14:55 前果断挂卖平仓。
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="mini"
                style={{
                  background: 'var(--card)',
                  color: 'var(--mute)',
                  border: '1px solid var(--line2)',
                  borderRadius: '6px',
                  padding: '6px 10px',
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: 'pointer'
                }}
                onClick={() => {
                  onUpdateStock({ ...stock, unclosedTQty: 0, ignoreTailTDate: todayStr() });
                  toastOk(`已将【${stock.name}】今日买入设为长期加仓持仓，已关闭今日尾盘平T提醒`);
                }}
                title="如果今日买入是为了主动中长线加仓（并非做日内T），点击取消今日尾盘平T警示"
              >
                📌 转为长期加仓(不平T)
              </button>
              <button
                type="button"
                style={{
                  background: 'var(--sig-sell)',
                  color: '#fff',
                  border: 'none',
                  borderRadius: '6px',
                  padding: '7px 14px',
                  fontSize: '12.5px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  boxShadow: '0 2px 8px rgba(37, 99, 235, 0.3)'
                }}
                onClick={() => onOpenQuickT(stock, '直接卖出', f2(pxNow), todayT.unclosedShares)}
                title={`一键挂单卖出昨日可用底仓 ${todayT.unclosedShares} 股以平T`}
              >
                📤 立即平仓卖出 ({todayT.unclosedShares}股)
              </button>
            </div>
          </div>
        )}

        {/* 📈 分时图 / K线 / 实时五档盘口与做T点位主图区（默认置顶展开） */}
        <details
          className="chart-fold"
          open={chartFoldOpen}
          style={{ marginBottom: '12px', borderRadius: '8px', border: '1px solid var(--line)' }}
          onToggle={e => {
            setChartFoldOpen(e.target.open);
            stock._fo = e.target.open ? 1 : 0;
          }}
        >
          <summary>📈 分时 / K线 / 实时五档盘口与买卖点位（默认展开 · 点击可折叠）</summary>
          {chartFoldOpen && (
            <div style={{ padding: '0 10px 10px' }}>
              <ChartCanvas
                stock={stock}
                poolIndex={index}
                tradeLogs={tradeLogs}
                onOpenQuickT={onOpenQuickT}
                onUpdateStock={onUpdateStock}
                fastRefresh={fastRefresh}
                onToggleFastRefresh={onToggleFastRefresh}
              />
            </div>
          )}
        </details>

        {/* 🎯 打板/连板次日卖出决策雷达与止盈/转做T指引 */}
        {exitDecision && (
          <div
            style={{
              padding: '10px 14px',
              borderRadius: '8px',
              background: exitDecision.auctionVerdict.bg,
              border: `1.5px solid ${exitDecision.auctionVerdict.border}`,
              color: exitDecision.auctionVerdict.color,
              marginBottom: '12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '10px',
              boxShadow: '0 2px 8px rgba(0,0,0,0.04)'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: '1 1 260px', minWidth: 0 }}>
              <span style={{ fontSize: '20px' }}>🎯</span>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '13px', fontWeight: 800 }}>
                    【打板次日卖出决策雷达】{exitDecision.auctionVerdict.title}
                  </span>
                  <span style={{
                    fontSize: '11px',
                    padding: '1px 6px',
                    borderRadius: '4px',
                    fontWeight: 700,
                    background: exitDecision.auctionVerdict.color,
                    color: '#fff'
                  }}>
                    {exitDecision.auctionVerdict.badge}
                  </span>
                </div>
                <div style={{ fontSize: '12px', color: 'var(--text)', marginTop: '4px', lineHeight: '1.4' }}>
                  <b>实战操作：</b>{exitDecision.auctionVerdict.action}
                </div>
                <div style={{ fontSize: '11.5px', color: 'var(--sub)', marginTop: '3px' }}>
                  💡 {exitDecision.intradayAdvice}
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              {exitDecision.canConvertToT && (
                <button
                  type="button"
                  className="mini"
                  style={{
                    background: '#0958d9',
                    color: '#fff',
                    border: 'none',
                    fontWeight: 700,
                    padding: '5px 10px',
                    borderRadius: '5px',
                    cursor: 'pointer'
                  }}
                  onClick={handleConvertToLongT}
                  title="将超短打板机动仓位转入稳健底仓池，锁定利润并开启做T保本计算"
                >
                  🔄 一键转为底仓做T
                </button>
              )}
              {todayT.isFirstDayLocked ? (
                <span
                  style={{
                    fontSize: '11.5px',
                    background: 'var(--surface2)',
                    color: 'var(--sub)',
                    border: '1px solid var(--line2)',
                    fontWeight: 700,
                    padding: '4px 10px',
                    borderRadius: '5px'
                  }}
                  title="今日首次买入受 A 股 T+1 冻结，今日无法卖出，以上攻略供明日开盘使用"
                >
                  🔒 T+1 锁定中 (明日生效)
                </span>
              ) : (
                <button
                  type="button"
                  className="mini"
                  style={{
                    background: 'var(--sig-sell)',
                    color: '#fff',
                    border: 'none',
                    fontWeight: 700,
                    padding: '5px 10px',
                    borderRadius: '5px',
                    cursor: 'pointer'
                  }}
                  disabled={!todayT.sellableShares}
                  onClick={() => onOpenQuickT(stock, '直接卖出', f2(pxNow), todayT.sellableShares)}
                  title="执行快速市价挂单止盈/抢跑"
                >
                  📤 快速卖出止盈
                </button>
              )}
            </div>
          </div>
        )}

        {/* 破位防套锁 / 止跌十字星 / 爆发点实时警报横幅 */}
        {c.brokenLock && (
          <div style={{
            padding: '9px 14px',
            borderRadius: '8px',
            background: 'var(--up-bg)',
            border: '1px solid var(--up-b)',
            color: 'var(--up-d)',
            fontSize: '12.5px',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            marginBottom: '12px'
          }}>
            <span style={{ fontSize: '15px' }}>🚨</span>
            <div>
              <span>【技术破位防套锁】已{c.breakDesc || '跌破关键技术支撑'}！下方支撑彻底失效转化为强阻力。</span>
              <span style={{ fontWeight: 400, color: 'var(--text)', marginLeft: '6px' }}>已拦截正T买入建议，防止阴跌深套；仅允许反弹抽到均线阻力时做倒T减仓避险。</span>
            </div>
          </div>
        )}
        {!c.brokenLock && c.intradayDistLock && (
          <div style={{
            padding: '9px 14px',
            borderRadius: '8px',
            background: 'var(--up-bg)',
            border: '1px solid var(--up-b)',
            color: 'var(--up-d)',
            fontSize: '12.5px',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            marginBottom: '12px'
          }}>
            <span style={{ fontSize: '15px' }}>🚨</span>
            <div>
              <span>【分时均线反压防接飞刀锁】股价持续受制于分时均线下方{c.intradayObvBear ? '且OBV同步下沉派发' : ''}！</span>
              <span style={{ fontWeight: 400, color: 'var(--text)', marginLeft: '6px' }}>已全面锁定正T低吸与倒T盲目接回；仅允许反抽均线 ¥{f2(+stock.avg || c.outA)} 或压力带遇阻时先减仓避险。</span>
            </div>
          </div>
        )}
        {c.ignitionActive && (
          <div style={{
            padding: '9px 14px',
            borderRadius: '8px',
            background: 'var(--sig-hold-bg)',
            border: '1px solid var(--sig-hold-b)',
            color: 'var(--sig-hold-d)',
            fontSize: '12.5px',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            marginBottom: '12px'
          }}>
            <span style={{ fontSize: '15px' }}>◆</span>
            <div>
              <span>【放量突破趋势背景】日线出现放量突破关键均线特征！</span>
              <span style={{ fontWeight: 400, color: 'var(--text)', marginLeft: '6px' }}>仅作趋势强弱背景参考，仍须严格服从分时买区、回落保护与风控门控，不自动强制看买。</span>
            </div>
          </div>
        )}
        {c.reversalActive && !c.brokenLock && (
          <div style={{
            padding: '9px 14px',
            borderRadius: '8px',
            background: 'var(--teal-bg)',
            border: '1px solid var(--teal-b)',
            color: 'var(--teal)',
            fontSize: '12.5px',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            marginBottom: '12px'
          }}>
            <span style={{ fontSize: '15px' }}>👀</span>
            <div>
              <span>【阴跌探底止跌信号】{c.reversalTag || '止跌十字星·地量蓄势'}！</span>
              <span style={{ fontWeight: 400, color: 'var(--text)', marginLeft: '6px' }}>空头抛压耗尽，多空达动态平衡，允许在止跌低点附近以极轻仓试探性正T。</span>
            </div>
          </div>
        )}

        {/* 分区与战法面板：短线机动区(区分普通短线与涨停打板标的) vs 底仓做T区 */}
        {isShortTier ? (
          limitRig && limitRig.isBoardTarget ? (
            /* 标的符合【前一天有涨停 (连板接力)】或【今日逼近/封死/曾炸板涨停】，激活涨停与打板监控 */
            <div style={{
              background: 'var(--surface)',
              border: '1.5px solid #ffbb96',
              borderRadius: '10px',
              padding: '12px 14px',
              marginBottom: '12px',
              boxShadow: '0 2px 6px rgba(255, 122, 69, 0.08)'
            }}>
              {/* 顶部标题与硬度总览 */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '13.5px', fontWeight: 800, color: 'var(--up-d)', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <span>🔥 涨停与打板监控（{limitRig.label}）</span>
                  </span>
                  {aucPattern && (
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 700,
                        padding: '2px 8px',
                        borderRadius: '4px',
                        background: aucPattern.bg,
                        color: aucPattern.color,
                        border: '1px solid',
                        borderColor: aucPattern.border
                      }}
                      title={aucPattern.desc}
                    >
                      {aucPattern.tag} (量比 {f2(aucPattern.vr)})
                    </span>
                  )}
                  <span
                    style={{
                      fontSize: '11px',
                      fontWeight: 800,
                      padding: '2px 8px',
                      borderRadius: '4px',
                      background: limitRig.badgeBg,
                      color: limitRig.badgeColor,
                      border: '1px solid',
                      borderColor: limitRig.badgeColor
                    }}
                  >
                    {limitRig.label} {limitRig.isLimitUp ? `· 硬度 ${limitRig.hardnessScore}分` : ''}
                  </span>
                </div>
                <div style={{ fontSize: '11px', color: 'var(--up-d)', fontWeight: 600 }}>
                  🛡️ 短线机动仓位 · 严禁挪用底仓资金
                </div>
              </div>

              {/* 炸板特大风险横幅 */}
              {limitRig.isBroken && (
                <div style={{
                  padding: '8px 12px',
                  borderRadius: '6px',
                  background: 'var(--up-bg)',
                  border: '1px solid var(--up-b)',
                  color: 'var(--up)',
                  fontSize: '12px',
                  fontWeight: 700,
                  marginBottom: '10px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px'
                }}>
                  <span>🚨</span>
                  <span>【炸板大面风险警报】今日曾涨停（¥{f2(limitRig.ceiling)}），已被大单砸开！现价回落 {Math.abs(limitRig.brokenDrop).toFixed(1)}%！严禁盲目打板，谨防次日核按钮暴跌！</span>
                </div>
              )}

              {/* 双核量化数据看板: 09:25 弱转强 + 9:40 涨停硬度 */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '8px', marginBottom: '10px' }}>
                {/* 模块1: 09:25 竞价定盘弱转强 */}
                <div style={{ padding: '8px 10px', background: 'var(--card)', borderRadius: '6px', border: '1px solid #ffd8bf' }}>
                  <div style={{ fontSize: '11.5px', fontWeight: 700, color: 'var(--up-d)', marginBottom: '4px' }}>
                    🌅 09:25 集合竞价定盘与形态
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--text)', lineHeight: 1.5 }}>
                    <div>
                      竞价跳空: <b style={{ color: (aucPattern?.gap || 0) >= 0 ? 'var(--up)' : 'var(--down)', fontFamily: 'monospace' }}>
                        {(aucPattern?.gap || 0) >= 0 ? '+' : ''}{(aucPattern?.gap || 0).toFixed(2)}%
                      </b> ｜ 竞价量比: <b style={{ fontFamily: 'monospace' }}>{f2(aucPattern?.vr || 1)} 倍</b>
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--sub)', marginTop: '2px' }}>
                      {aucPattern ? aucPattern.desc : '等待 09:25 集合竞价定盘数据'}
                    </div>
                  </div>
                </div>

                {/* 模块2: 9:40 涨停与冲板硬度追踪 */}
                <div style={{ padding: '8px 10px', background: 'var(--card)', borderRadius: '6px', border: '1px solid #ffd8bf' }}>
                  <div style={{ fontSize: '11.5px', fontWeight: 700, color: 'var(--up)', marginBottom: '4px', display: 'flex', justifyContent: 'space-between' }}>
                    <span>🎯 涨停硬度与冲板追踪</span>
                    {limitRig.isLimitUp && (
                      <span style={{ fontSize: '10.5px', color: 'var(--up)', fontWeight: 800 }}>
                        硬度 {limitRig.hardnessScore} / 100
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--text)', lineHeight: 1.5 }}>
                    <div>
                      涨停价: <b style={{ fontFamily: 'monospace', color: 'var(--up)' }}>¥{f2(limitRig.ceiling)}</b>
                      {limitRig.isLimitUp ? (
                        <>
                          {' ｜ '}买一封单: <b style={{ color: 'var(--up)', fontFamily: 'monospace' }}>{money$(limitRig.sealAmtYuan)}</b>
                          {' '}(<b style={{ fontFamily: 'monospace' }}>{Number(limitRig.b1_v).toLocaleString()}</b> 手)
                        </>
                      ) : limitRig.isNearLimit ? (
                        <span style={{ color: '#1677ff', marginLeft: '6px', fontWeight: 700 }}>
                          （距涨停仅差 {limitRig.distCeiling.toFixed(1)}%，现价 ¥{f2(pxNow)}）
                        </span>
                      ) : limitRig.hadPrevLimitUp ? (
                        <span style={{ color: 'var(--down-d)', marginLeft: '6px', fontWeight: 700 }}>
                          （昨日涨停收盘，今日连板接力博弈中）
                        </span>
                      ) : (
                        <span style={{ color: 'var(--mute)', marginLeft: '6px' }}>（距涨停差 {f2(Math.max(0, limitRig.ceiling - pxNow))} 元）</span>
                      )}
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--sub)', marginTop: '2px' }}>
                      {limitRig.isLimitUp ? (
                        <span>封成比: <b style={{ color: limitRig.sealRatio >= 1.5 ? 'var(--up)' : 'var(--text)' }}>{limitRig.sealRatio.toFixed(2)}倍</b> ({limitRig.sealRatio >= 1.5 ? '坚如磐石' : limitRig.sealRatio >= 0.8 ? '封单正常' : '封单偏弱需防炸'})</span>
                      ) : (
                        <span>{limitRig.desc}</span>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* 资金防混淆与操盘纪律约束条 */}
              <div style={{
                padding: '6px 10px',
                background: 'var(--warn-bg)',
                borderRadius: '6px',
                border: '1px dashed #ffbb96',
                fontSize: '11.5px',
                color: 'var(--up-d)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '6px'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span>🛡️ <b>打板纪律：</b></span>
                  <span>打板仅动用 30% 机动资金，严禁在打板或冲板受挫被套时挪用底仓资金补仓加码！</span>
                </div>
                <span style={{ fontWeight: 700, fontSize: '11px', color: 'var(--up)' }}>
                  次日不板果断撤退 · 绝不留恋做股东
                </span>
              </div>
            </div>
          ) : (
            /* 普通短线标的：昨日未涨停，今日也未逼近涨停，不滥扣“打板”帽子，纯粹短线机动做T */
            <div style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '7px 12px',
              borderRadius: '8px',
              background: 'var(--surface)',
              border: '1px solid var(--warn-b)',
              fontSize: '12px',
              color: 'var(--text)',
              marginBottom: '12px',
              flexWrap: 'wrap',
              gap: '6px'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span style={{ fontSize: '14px' }}>⚡</span>
                <b style={{ color: 'var(--warn-d)' }}>【短线机动区标的】</b>
                <span style={{ color: 'var(--sub)' }}>
                  常规短线震荡标的（非涨停连板股），按分时均线与七格箱体执行日内灵活正倒T。
                </span>
              </div>
              {aucPattern && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span style={{ fontSize: '11px', color: 'var(--mute)' }}>09:25 竞价:</span>
                  <span
                    style={{
                      fontSize: '11px',
                      fontWeight: 700,
                      padding: '1px 6px',
                      borderRadius: '4px',
                      background: aucPattern.bg,
                      color: aucPattern.color,
                      border: `1px solid ${aucPattern.border}`
                    }}
                    title={aucPattern.desc}
                  >
                    {aucPattern.gap >= 0 ? '+' : ''}{aucPattern.gap.toFixed(2)}% ({aucPattern.tag} · 量比 {f2(aucPattern.vr)})
                  </span>
                </div>
              )}
            </div>
          )
        ) : (
          <div style={{
            background: 'var(--info-bg)',
            border: '1px solid var(--info-b)',
            borderRadius: '8px',
            padding: '7px 12px',
            marginBottom: '12px',
            fontSize: '12px',
            color: 'var(--info-d)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '6px'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span>🛡️</span>
              <b>【底仓做T区标的】</b>
              <span>70% 底仓专用仓位，基于 MA5/MA20 趋势与七格箱体执行高抛低吸，严禁冲动追高！</span>
            </div>
            <span style={{ fontSize: '11px', color: '#1677ff', fontWeight: 600 }}>
              七底三仓 · 稳健降本
            </span>
          </div>
        )}

        {/* 我的持仓与交易操作面板（支持买入建仓、买入加仓加权均价核算、减仓清仓与底仓校准） */}
        <div
          className="card-holdings-setup"
          style={{
            padding: '12px 14px',
            background: hasHoldings ? 'var(--surface)' : '#fffbf0',
            border: hasHoldings ? '1px solid var(--line2)' : '1px dashed var(--warn)',
            borderRadius: '10px',
            marginBottom: '12px'
          }}
        >
          {/* 上半部分：当前持仓概况与校准入口 */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text)' }}>
                💼 当前持仓:
              </span>
              {hasHoldings ? (
                <>
                  <span style={{ fontSize: '12.5px', color: 'var(--sub)' }}>
                    持仓 <b>{Number(stock.shares).toLocaleString()}</b> 股
                  </span>
                  <span style={{ color: 'var(--line2)' }}>|</span>
                  <span style={{ fontSize: '12.5px', color: 'var(--sub)' }}>
                    成本均价 <b>¥{f2(stock.cost)}</b>
                  </span>
                  <span style={{ color: 'var(--line2)' }}>|</span>
                  <span style={{ fontSize: '12.5px', color: 'var(--sub)' }}>
                    持仓市值 <b>¥{money(curMarketVal)}</b>
                  </span>
                  <span
                    style={{
                      fontSize: '12px',
                      fontWeight: 700,
                      padding: '2px 8px',
                      borderRadius: '4px',
                      background: floatProfit >= 0 ? 'var(--up-bg)' : 'var(--down-bg)',
                      color: floatProfit >= 0 ? 'var(--up)' : 'var(--down)',
                      border: '1px solid',
                      borderColor: floatProfit >= 0 ? 'var(--up-b)' : 'var(--down-b)',
                      fontFamily: 'ui-monospace,Consolas,monospace'
                    }}
                    title={`浮动盈亏 = (现价 ¥${f2(pxNow)} - 成本均价 ¥${f2(stock.cost)}) × ${stock.shares} 股`}
                  >
                    浮动盈亏: {floatProfit >= 0 ? '+' : ''}¥{money(floatProfit)} ({floatRate >= 0 ? '+' : ''}{floatRate.toFixed(2)}%)
                  </span>
                </>
              ) : (
                <span style={{ fontSize: '12.5px', color: 'var(--warn-d)', fontWeight: 600 }}>
                  0 股（空仓待建仓 · 录入买入股数与价格即可建仓，多次买入将自动计算加权加仓成本）
                </span>
              )}
            </div>

            {/* 校准底仓开关 */}
            <button
              type="button"
              className="mini"
              onClick={() => setIsCalibrating(!isCalibrating)}
              style={{
                fontSize: '11px',
                color: isCalibrating ? '#1677ff' : 'var(--sub)',
                borderColor: isCalibrating ? 'var(--info-b)' : 'var(--line)',
                background: isCalibrating ? 'var(--info-bg)' : 'transparent',
                padding: '2px 7px',
                cursor: 'pointer'
              }}
              title="若需直接修改/对齐券商软件中的初始持仓股数与成本，可切换至校准模式"
            >
              {isCalibrating ? '返回买入模式' : '✏️ 校准底仓'}
            </button>
          </div>

          {/* 下半部分：操作区域 */}
          {isCalibrating ? (
            /* ===== 校准底仓模式 ===== */
            <div style={{
              display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
              padding: '8px 10px', background: 'var(--surface2)', borderRadius: '6px', border: '1px dashed var(--line)'
            }}>
              <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--text)' }}>⚙️ 直接校准底仓数据:</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                <label style={{ fontSize: '11.5px', color: 'var(--sub)' }}>总持仓股数</label>
                <input
                  type="text"
                  inputMode="numeric"
                  placeholder="如 1000"
                  value={calibSharesStr}
                  onChange={e => setCalibSharesStr(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') handleSaveCalibration(); }}
                  style={{ width: '85px', padding: '4px 8px', fontSize: '12.5px', fontFamily: 'monospace', borderRadius: '5px', border: '1px solid var(--line2)', background: 'var(--card)' }}
                />
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                <label style={{ fontSize: '11.5px', color: 'var(--sub)' }}>成本单价</label>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="如 30.50"
                  value={calibCostStr}
                  onChange={e => setCalibCostStr(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') handleSaveCalibration(); }}
                  style={{ width: '85px', padding: '4px 8px', fontSize: '12.5px', fontFamily: 'monospace', borderRadius: '5px', border: '1px solid var(--line2)', background: 'var(--card)' }}
                />
              </div>
              <button
                type="button"
                className="mini primary"
                onClick={handleSaveCalibration}
                style={{ padding: '4px 10px', fontSize: '11.5px', fontWeight: 700, cursor: 'pointer' }}
              >
                💾 保存校准
              </button>
              <button
                type="button"
                className="mini"
                onClick={() => setIsCalibrating(false)}
                style={{ padding: '4px 8px', fontSize: '11.5px', cursor: 'pointer' }}
              >
                取消
              </button>
              <span style={{ fontSize: '11px', color: 'var(--mute)', marginLeft: '4px' }}>
                （仅用于纠正或对齐初始持仓，不记入买入流水）
              </span>
            </div>
          ) : (
            /* ===== 标准交易模式：买入 / 加仓 / 减仓 / 清仓 ===== */
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                {/* 股数输入 */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <label style={{ fontSize: '11.5px', color: 'var(--sub)', fontWeight: 600 }}>
                    {hasHoldings ? '加仓股数' : '买入股数'}
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder={hasHoldings ? '例如 500' : '例如 1000'}
                    value={buyQtyStr}
                    onChange={e => setBuyQtyStr(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') handleExecuteBuy(); }}
                    style={{
                      width: '90px',
                      padding: '4px 8px',
                      fontSize: '12.5px',
                      fontFamily: 'ui-monospace,Consolas,monospace',
                      borderRadius: '5px',
                      border: '1px solid var(--line2)',
                      background: 'var(--card)'
                    }}
                  />
                </div>

                {/* 快捷股数点选 */}
                <div style={{ display: 'flex', gap: '3px', alignItems: 'center' }}>
                  {(hasHoldings ? [100, 500, 1000] : [500, 1000, 2000]).map(q => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => setBuyQtyStr(String(q))}
                      style={{
                        padding: '2px 5px', fontSize: '10.5px', borderRadius: '3px',
                        border: '1px solid var(--line)', background: 'var(--card)', cursor: 'pointer', color: 'var(--sub)'
                      }}
                    >
                      +{q}
                    </button>
                  ))}
                  {hasHoldings && oldShares > 0 && (
                    <button
                      type="button"
                      onClick={() => setBuyQtyStr(String(oldShares))}
                      style={{
                        padding: '2px 5px', fontSize: '10.5px', borderRadius: '3px',
                        border: '1px solid var(--line)', background: 'var(--card)', cursor: 'pointer', color: 'var(--sub)'
                      }}
                      title="加仓等同于当前持仓的股数（翻倍仓）"
                    >
                      +1倍仓
                    </button>
                  )}
                </div>

                {/* 买入价格输入 */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <label style={{ fontSize: '11.5px', color: 'var(--sub)', fontWeight: 600 }}>买入价格</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    placeholder="例如 30.50"
                    value={buyPxStr}
                    onChange={e => setBuyPxStr(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') handleExecuteBuy(); }}
                    style={{
                      width: '85px',
                      padding: '4px 8px',
                      fontSize: '12.5px',
                      fontFamily: 'ui-monospace,Consolas,monospace',
                      borderRadius: '5px',
                      border: '1px solid var(--line2)',
                      background: 'var(--card)'
                    }}
                  />
                </div>

                {/* 快捷填入价格 */}
                <button
                  type="button"
                  className="mini"
                  onClick={() => setBuyPxStr(f2(pxNow))}
                  title={`将当前实时现价 ¥${f2(pxNow)} 填入`}
                  style={{ padding: '3px 7px', fontSize: '11px', cursor: 'pointer' }}
                >
                  ⚡ 现价 {f2(pxNow)}
                </button>

                {c && c.inA > 0 && (
                  <button
                    type="button"
                    className="mini"
                    onClick={() => setBuyPxStr(f2(c.inA))}
                    title={`将正T买入低吸价 ¥${f2(c.inA)} 填入`}
                    style={{ padding: '3px 7px', fontSize: '11px', cursor: 'pointer', color: 'var(--sig-buy-d)', borderColor: 'var(--sig-buy-b)', background: 'var(--sig-buy-bg)' }}
                  >
                    低吸位 {f2(c.inA)}
                  </button>
                )}

                {/* 核心买入/加仓按钮（熔断期前置提示禁用，避免白填表单被清空） */}
                <button
                  type="button"
                  className="mini primary"
                  disabled={isTiltLocked}
                  onClick={handleExecuteBuy}
                  title={isTiltLocked
                    ? `防上头熔断锁定中：${(tiltState?.reasons || []).join('；')}`
                    : (hasHoldings ? "确认买入加仓：将自动合并股数并按加权平均重新计算持仓均价" : "确认买入建仓")}
                  style={{
                    padding: '4px 12px',
                    fontSize: '12px',
                    fontWeight: 700,
                    cursor: isTiltLocked ? 'not-allowed' : 'pointer',
                    background: isTiltLocked ? 'var(--mute)' : 'var(--sig-buy-fill)',
                    borderColor: isTiltLocked ? 'var(--mute)' : 'var(--sig-buy-fill)',
                    color: 'var(--on-primary)',
                    opacity: isTiltLocked ? 0.75 : 1
                  }}
                >
                  {isTiltLocked ? '🔒 熔断禁买' : (hasHoldings ? '📥 买入加仓' : '📥 买入建仓')}
                </button>

                {/* 卖出/减仓/清仓按钮：减仓默认带入半仓可用股数，清仓带入全部可用股数 */}
                {hasHoldings && (() => {
                  const availSell = todayT.sellableShares;
                  if (!availSell) return null;
                  const halfSell = availSell >= 200 ? Math.floor(availSell / 200) * 100 : availSell;
                  return (
                  <>
                    <button
                      type="button"
                      className="mini"
                      onClick={() => onOpenQuickT(stock, '直接卖出', f2(pxNow), halfSell)}
                      title={`减仓卖出：默认带入可用底仓一半 (${halfSell} 股)，可在弹窗自由调整（今日可卖 ${todayT.sellableShares} 股）`}
                      style={{
                        padding: '4px 10px',
                        fontSize: '11.5px',
                        fontWeight: 700,
                        cursor: 'pointer',
                        background: 'var(--sig-sell-bg)',
                        color: 'var(--sig-sell-d)',
                        borderColor: 'var(--sig-sell-b)'
                      }}
                    >
                      📤 卖出 / 减仓
                    </button>
                    <button
                      type="button"
                      className="mini"
                      onClick={() => onOpenQuickT(stock, '直接卖出', f2(pxNow), availSell)}
                      title={`一键清仓：带入全部可用可卖股数 (${availSell} 股，总持仓 ${stock.shares} 股)`}
                      style={{
                        padding: '4px 8px',
                        fontSize: '11.5px',
                        cursor: 'pointer',
                        background: 'var(--surface2)',
                        color: 'var(--sub)',
                        borderColor: 'var(--line)'
                      }}
                    >
                      🗑️ 清仓
                    </button>
                  </>
                  );
                })()}
              </div>

              {buyRiskGate && (
                <RiskConfirmCard
                  title={`⚠️ 盘前纪律红线确认 · ${stock.name || stock.code}`}
                  hardErrors={buyRiskGate.hardErrors}
                  warnings={buyRiskGate.warnings}
                  onCancel={() => setBuyRiskGate(null)}
                  onConfirmOverride={() => commitBuyWithTags(buyRiskGate.overrideTags)}
                />
              )}

              {/* 实时预演说明条 */}
              {isBuyInputValid && (
                <div style={{
                  marginTop: '8px',
                  padding: '5px 10px',
                  background: 'var(--sig-buy-bg)',
                  border: '1px solid var(--sig-buy-b)',
                  borderRadius: '6px',
                  fontSize: '11.5px',
                  color: 'var(--sig-buy-d)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  flexWrap: 'wrap'
                }}>
                  {hasHoldings ? (
                    <>
                      <span>💡 <b>加仓试算预演:</b> 加仓 {inputBuyQty} 股 @ ¥{f2(inputBuyPx)} ➔</span>
                      <span>总持仓由 <b>{oldShares}</b> 增至 <b>{trialNewShares}</b> 股</span>
                      <span>均价由 ¥{f2(oldCost)} 变为 <b>¥{f2(trialNewCost)}</b>
                        <b style={{ marginLeft: '4px', color: trialCostDiff <= 0 ? 'var(--down)' : 'var(--up)' }}>
                          ({trialCostDiff <= 0 ? `摊薄 -¥${Math.abs(trialCostDiff).toFixed(2)}` : `抬高 +¥${trialCostDiff.toFixed(2)}`} / 股)
                        </b>
                      </span>
                      <span>｜ 预计动用资金: ¥{money(trialTotalCapital)}</span>
                    </>
                  ) : (
                    <>
                      <span>💡 <b>首次建仓预演:</b> 买入 {inputBuyQty} 股 @ ¥{f2(inputBuyPx)} ➔</span>
                      <span>初始底仓: <b>{trialNewShares}</b> 股 ｜ 成本价: <b>¥{f2(trialNewCost)}</b> ｜ 动用资金: <b>¥{money(trialTotalCapital)}</b></span>
                    </>
                  )}
                </div>
              )}

              {/* 连续≥3天长假前1-2个交易日：新开仓/加仓超节前上限实时黄牌提醒条 */}
              {isBuyInputValid && preBuyHolidayGuard.willExceedCap && (
                <div
                  style={{
                    marginTop: '8px',
                    padding: '6px 10px',
                    background: 'var(--warn-bg)',
                    border: '1px solid #f59e0b',
                    borderRadius: '6px',
                    fontSize: '11.5px',
                    lineHeight: 1.5,
                    color: 'var(--warn-d)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    flexWrap: 'wrap',
                  }}
                >
                  <span>
                    🟨 <b>节前控仓黄牌：</b>距<b>{preBuyHolidayGuard.holidayName}</b>（连休
                    {preBuyHolidayGuard.closedDays}天）仅剩 <b>{preBuyHolidayGuard.remainingTradeDays}</b> 个交易日，
                    本笔买入后总仓将由 <b>{preBuyHolidayGuard.beforePosPct.toFixed(1)}%</b> 升至{' '}
                    <b>{preBuyHolidayGuard.afterPosPct.toFixed(1)}%</b>，超{preBuyHolidayGuard.capSourceLabel}{' '}
                    <b>{preBuyHolidayGuard.overPct}%</b>（{preBuyHolidayGuard.safeCapHint}）
                  </span>
                  {preBuyHolidayGuard.maxSafeShares >= 100 && (
                    <button
                      type="button"
                      className="mini"
                      onClick={() => setBuyQtyStr(String(preBuyHolidayGuard.maxSafeShares))}
                      style={{
                        background: 'var(--warn-bg)',
                        borderColor: '#f59e0b',
                        color: 'var(--warn-d)',
                        fontWeight: 700,
                        padding: '2px 8px',
                        fontSize: '11px',
                        cursor: 'pointer',
                      }}
                    >
                      填入节前上限 {preBuyHolidayGuard.maxSafeShares} 股
                    </button>
                  )}
                </div>
              )}

              {/* 今日做T盯盘与 T+1 可用底仓监控条 */}
              <div style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '8px',
                padding: '6px 10px',
                background: todayT.hasUnclosed ? 'var(--warn-bg)' : todayT.isFirstDayLocked ? 'var(--surface)' : 'var(--surface2)',
                border: todayT.hasUnclosed ? '1px solid var(--warn-b)' : todayT.isFirstDayLocked ? '1px solid var(--line2)' : '1px solid var(--line)',
                borderRadius: '6px',
                fontSize: '11.5px',
                marginTop: '8px'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 700, color: todayT.hasUnclosed ? 'var(--warn-d)' : todayT.isFirstDayLocked ? 'var(--sub)' : 'var(--text)' }}>
                    ⏱️ 今日做T与T+1状态:
                  </span>
                  {todayT.isFirstDayLocked ? (
                    <span style={{ color: 'var(--sub)', fontWeight: 600 }}>
                      🔒 今日新买建仓 <b>{todayT.t1LockedShares}</b> 股（T+1 锁仓冻结，今日可卖 0 股，绝不误报尾盘清T · 明日解锁可卖/做T）
                    </span>
                  ) : todayT.hasUnclosed ? (
                    <>
                      <span style={{ color: 'var(--warn-d)', fontWeight: 600 }}>
                        ⚠️ 今日加仓/开T {todayT.addBoughtQty} 股（昨日可卖底仓 {todayT.sellableShares} 股），尚有 <b>{todayT.unclosedShares}</b> 股待平T！
                      </span>
                      <button
                        type="button"
                        className="mini"
                        onClick={() => onOpenQuickT(stock, '直接卖出', f2(pxNow), todayT.unclosedShares)}
                        style={{ color: 'var(--sig-sell-d)', borderColor: 'var(--sig-sell-b)', background: 'var(--sig-sell-bg)', fontWeight: 700, padding: '1px 7px', fontSize: '11px', cursor: 'pointer' }}
                        title={`立即卖出昨日可用底仓 ${todayT.unclosedShares} 股以平T`}
                      >
                        ⚡ 立即平仓
                      </button>
                      <button
                        type="button"
                        className="mini"
                        onClick={() => {
                          onUpdateStock({ ...stock, unclosedTQty: 0, ignoreTailTDate: todayStr() });
                          toastOk(`已将【${stock.name}】设为长期加仓（不触发尾盘清T）`);
                        }}
                        style={{ color: 'var(--mute)', borderColor: 'var(--line2)', background: 'var(--card)', fontWeight: 600, padding: '1px 6px', fontSize: '11px', cursor: 'pointer' }}
                        title="如果今日买入是为了主动长期加仓，点击取消今日平T提醒"
                      >
                        📌 长期加仓
                      </button>
                    </>
                  ) : todayT.closedTCount > 0 ? (
                    <span style={{ color: 'var(--down-d)', fontWeight: 600 }}>
                      ✅ 今日做T已全部平仓了结（累计 {todayT.closedTCount} 笔已记账 ｜ 剩余可卖底仓 {todayT.sellableShares} 股）
                    </span>
                  ) : (
                    <span style={{ color: 'var(--mute)' }}>
                      {todayT.sellableShares > 0
                        ? `昨日可用可卖底仓 ${todayT.sellableShares} 股 · 今日暂无待平T仓`
                        : '当前暂无底仓（请先买入建仓，次日即可开展日内做T）'}
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                  {todayT.sellableShares > 0 && (
                    <button
                      type="button"
                      className="mini"
                      onClick={() => {
                        const nextQty = (stock.unclosedTQty || 0) > 0 ? 0 : Math.min(todayT.sellableShares, stock.shares && stock.shares >= 500 ? 500 : todayT.sellableShares);
                        onUpdateStock({ ...stock, unclosedTQty: nextQty });
                        toastOk(nextQty > 0 ? `已标记【${stock.name}】今日开T ${nextQty} 股待平仓` : `已清除【${stock.name}】未平仓标记`);
                      }}
                      style={{ fontSize: '10.5px', padding: '1px 6px', color: 'var(--sub)', cursor: 'pointer' }}
                      title="快速手工标记或取消日内做T待平仓股数，用于测试或手工跟单"
                    >
                      {(stock.unclosedTQty || 0) > 0 ? '清除待平仓标记' : '标记开T待平仓'}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 判定条与买卖点指令（融合到价预备与分时右侧拐头确认双门禁） */}
        <div className={`verdict ${c.vcls || `v-${mbd[0]}`}`}>
          <div className="dot"></div>
          <div className="txt" style={{ flex: 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginBottom: '3px' }}>
              <span style={{ fontWeight: 700, fontSize: '13px' }}>{c.title}</span>
              {c.channelShiftTag && (
                <span style={{ fontSize: '11px', padding: '1px 6px', borderRadius: '4px', background: 'var(--info-bg)', color: 'var(--info-d)', fontWeight: 600 }}>
                  {c.channelShiftTag}
                </span>
              )}
              {c.buyGate?.label && (
                <span style={{
                  fontSize: '11px',
                  padding: '1px 7px',
                  borderRadius: '4px',
                  fontWeight: 700,
                  background: c.buyGate.confirmed
                    ? 'var(--sig-buy-bg)'
                    : (c.buyGate.stage === 'DIST_LOCKED' || c.buyGate.stage === 'SELL_PROTECT_LOCK')
                    ? 'var(--risk-bg)'
                    : 'var(--warn-bg)',
                  color: c.buyGate.confirmed
                    ? 'var(--sig-buy-d)'
                    : (c.buyGate.stage === 'DIST_LOCKED' || c.buyGate.stage === 'SELL_PROTECT_LOCK')
                    ? 'var(--risk-d)'
                    : 'var(--warn-d)',
                  border: `1px solid ${c.buyGate.confirmed
                    ? 'var(--sig-buy-b)'
                    : (c.buyGate.stage === 'DIST_LOCKED' || c.buyGate.stage === 'SELL_PROTECT_LOCK')
                    ? 'var(--risk-b)'
                    : 'var(--warn-b)'}`,
                }}>
                  {c.buyGate.label}
                </span>
              )}
              {c.sellGate?.label && (
                <span style={{
                  fontSize: '11px',
                  padding: '1px 7px',
                  borderRadius: '4px',
                  fontWeight: 700,
                  background: c.sellGate.confirmed ? 'var(--sig-sell-bg)' : c.sellGate.stage === 'STRONG_HOLD_RUN' ? 'var(--sig-hold-bg)' : 'var(--warn-bg)',
                  color: c.sellGate.confirmed ? 'var(--sig-sell-d)' : c.sellGate.stage === 'STRONG_HOLD_RUN' ? 'var(--sig-hold-d)' : 'var(--warn-d)',
                  border: `1px solid ${c.sellGate.confirmed ? 'var(--sig-sell-b)' : c.sellGate.stage === 'STRONG_HOLD_RUN' ? 'var(--sig-hold-b)' : 'var(--warn-b)'}`,
                }}>
                  {c.sellGate.label}
                </span>
              )}
            </div>
            {(c.buyGate?.desc || c.sellGate?.desc) && (
              <div style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--text)', marginBottom: '3px' }}>
                🎯 分时双门禁：{
                  c.sellGate?.confirmed
                    ? (c.buyGate?.desc ? `${c.sellGate.desc} ｜ ${c.buyGate.desc}` : c.sellGate.desc)
                    : (c.buyGate?.desc && c.sellGate?.desc ? `${c.buyGate.desc} ｜ ${c.sellGate.desc}` : (c.buyGate?.desc || c.sellGate?.desc))
                }
              </div>
            )}
            {c.detail ? (
              <div style={{ fontSize: '12px', lineHeight: 1.6, opacity: 0.95 }}>
                {parseInlineBold(c.detail).map((seg, segIdx) => (
                  seg.bold ? <strong key={segIdx}>{seg.text}</strong> : <React.Fragment key={segIdx}>{seg.text}</React.Fragment>
                ))}
              </div>
            ) : (
              c.desc && <div style={{ fontSize: '12px' }}>{c.desc}</div>
            )}
          </div>
        </div>

        {/* 六格价位卡 */}
        <div className="levels">
          <div className={`lv buy ${c.mode === 'BUY' && !buyLockedNow ? '' : 'off'}`}>
            <div className="k">
              <span>正T 买入区（{buyLockedNow ? '🚫 已锁买禁抄底' : (c.buyGate?.confirmed ? '已右侧确认' : '到价等拐头')}）</span>
              {!buyLockedNow && (
                <button className="pill-act" onClick={() => onOpenQuickT(stock, '正T', f2(c.inA))}>⚡ 记买</button>
              )}
            </div>
            <div className="v">{buyLockedNow ? '已锁定' : `${f2(c.inA)} — ${f2(c.inB)}`}</div>
            <div className="d">{buyLockedNow ? '均线反压/破位期间禁止正T低吸' : '第一份 / 第二份挂单价'}</div>
          </div>
          <div className={`lv sell ${c.mode === 'BUY' && !buyLockedNow ? '' : 'off'}`}>
            <div className="k">
              <span>正T 有效止盈（扣税费净利垫）</span>
              {!buyLockedNow && (
                <button className="pill-act" disabled={!todayT.sellableShares} onClick={() => onOpenQuickT(stock, '直接卖出', f2(c.tp1), todayT.sellableShares >= 200 ? Math.floor(todayT.sellableShares / 200) * 100 : todayT.sellableShares)}>⚡ 记止盈</button>
              )}
            </div>
            <div className="v">{f2(c.tp1)} / {f2(c.tp2)}</div>
            <div className="d">约 +{c.gain1.toFixed(1)}% ~ +{c.gain2.toFixed(1)}%{c.tValidOutPx > 0 ? ` · 保底净赚线 ¥${f2(c.tValidOutPx)}` : ''}</div>
          </div>
          <div className={`lv stop ${c.mode === 'BUY' && !buyLockedNow ? '' : 'off'}`}>
            <div className="k">
              <span>正T 止损（动态ATR防守）</span>
              {!buyLockedNow && (
                <button className="pill-act" disabled={!todayT.sellableShares} onClick={() => onOpenQuickT(stock, '直接卖出', f2(c.slA), todayT.sellableShares)}>⚡ 记止损</button>
              )}
            </div>
            <div className="v">{f2(c.slA)} / {f2(c.slB)}</div>
            <div className="d">对应上面两个买点</div>
          </div>
          <div className={`lv sell ${(c.mode === 'REV' || c.mode === 'CUT' || c.sellGate?.confirmed || c.causalState?.sellArmed || hasHoldings) ? '' : 'off'}`}>
            <div className="k">
              <span>{buyLockedNow ? '反抽减仓/卖区' : '倒T 卖出区'}（{c.sellGate?.confirmed ? '滞涨确认兑现' : '反抽遇阻先卖'}）</span>
              <button className="pill-act" onClick={() => onOpenQuickT(stock, '倒T', f2(c.outA))}>⚡ 记卖</button>
            </div>
            <div className="v">{f2(c.outA)} — {f2(c.outB)}</div>
            <div className="d">{buyLockedNow ? `反抽分时均线 ¥${f2(+stock.avg || c.outA)} / 压力区优先减仓` : '无量冲高/破均线减T仓'}</div>
          </div>
          <div className={`lv buy ${(c.mode === 'REV' || c.mode === 'CUT') && !buyLockedNow ? '' : 'off'}`}>
            <div className="k">
              <span>{buyLockedNow ? '倒T 接回位（🚫 派发期禁盲接）' : '倒T 接回位'}</span>
              {!buyLockedNow && (
                <button className="pill-act" onClick={() => onOpenQuickT(stock, '倒T', f2(c.bkA))}>⚡ 记接回</button>
              )}
            </div>
            <div className="v">{buyLockedNow ? '暂不接回' : `${f2(c.bkA)} / ${f2(c.bkB)}`}</div>
            <div className="d">{buyLockedNow ? '单边派发期只减不接，等放量站回分时均线再看' : '回落缩量后再接'}</div>
          </div>
          <div className={`lv stop ${(c.mode === 'REV' || c.mode === 'CUT') ? '' : 'off'}`}>
            <div className="k">
              <span>卖飞线（不得追高）</span>
            </div>
            <div className="v">{f2(c.fly)}</div>
            <div className="d">放量突破此价即认卖飞，不接</div>
          </div>
        </div>

        {/* 现价处于第几格条 */}
        <div className="nowline">
          现价 <b>{f2(pxNow)}</b>（<b className={cls}>{pct(c.chg)}</b>）
          　│　位于 <b>{kLo > 0 ? '+' : ''}{(kLo * GRID).toFixed(2)}% → {f2(pLo)}</b> 与 <b>{kHi > 0 ? '+' : ''}{(kHi * GRID).toFixed(2)}% → {f2(pHi)}</b> 两格之间
          {dLo != null && `　│　距下格 ${dLo >= 0 ? '+' : ''}${dLo.toFixed(2)}%、距上格 ${dHi >= 0 ? '+' : ''}${dHi.toFixed(2)}%`}
        </div>

        {/* 🧪 实验性辅助：ATR 自适应动态网格对照（弱参考，不改变主决策与挂单区） */}
        {atrExp && (
          <details
            style={{
              margin: '8px 0 10px',
              padding: '7px 12px',
              borderRadius: '8px',
              background: 'var(--surface)',
              border: '1px dashed var(--line2)',
              fontSize: '11.5px',
              color: 'var(--sub)'
            }}
          >
            <summary style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px', userSelect: 'none' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <span style={{ background: 'var(--accent-bg)', color: 'var(--accent-d)', padding: '1px 6px', borderRadius: '4px', fontSize: '10.5px', fontWeight: 700 }}>
                  🧪 实验 · 弱参考
                </span>
                <span>
                  <b>ATR(14) 动态自适应网格：</b>
                  近{atrExp.sampleDays}日均幅 <b style={{ fontFamily: 'monospace' }}>{atrExp.avgIntraAmp14.toFixed(2)}%</b>
                </span>
                <span style={{ padding: '1px 6px', borderRadius: '4px', background: atrExp.volBg, color: atrExp.volColor, fontWeight: 700 }}>
                  {atrExp.volType}
                </span>
                <span>
                  ｜ 自适应格距 <b style={{ fontFamily: 'monospace', color: 'var(--accent-d)' }}>{atrExp.adaptiveGrid.toFixed(2)}%</b>
                  <span style={{ color: 'var(--mute)', marginLeft: '4px' }}>(标准 {atrExp.standardGrid.toFixed(2)}%)</span>
                </span>
              </span>
              <span style={{ fontSize: '11px', color: 'var(--accent-d)', fontWeight: 600 }}>
                ▾ 展开实验对照点位
              </span>
            </summary>

            <div style={{ marginTop: '8px', paddingTop: '8px', borderTop: '1px dashed var(--line)' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '8px', marginBottom: '6px' }}>
                <div style={{ padding: '6px 8px', background: 'var(--card)', borderRadius: '6px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>ATR(14) 真实波幅</div>
                  <div style={{ fontSize: '12.5px', fontWeight: 700, fontFamily: 'monospace' }}>
                    ¥{f2(atrExp.atr14)} ({atrExp.atrPct.toFixed(2)}%)
                  </div>
                </div>
                <div style={{ padding: '6px 8px', background: 'var(--card)', borderRadius: '6px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>实验动态步长 vs 标准</div>
                  <div style={{ fontSize: '12.5px', fontWeight: 700, fontFamily: 'monospace', color: 'var(--accent-d)' }}>
                    {atrExp.adaptiveGrid.toFixed(2)}% <span style={{ color: 'var(--mute)', fontWeight: 400 }}>/ {atrExp.standardGrid.toFixed(2)}%</span>
                  </div>
                </div>
                <div style={{ padding: '6px 8px', background: 'var(--sig-buy-bg)', borderRadius: '6px', border: '1px solid var(--sig-buy-b)' }}>
                  <div style={{ fontSize: '10.5px', color: 'var(--sig-buy-d)' }}>▲ ATR 实验低吸格位</div>
                  <div style={{ fontSize: '12.5px', fontWeight: 700, fontFamily: 'monospace', color: 'var(--sig-buy-d)' }}>
                    ¥{f2(atrExp.expIn1)} — ¥{f2(atrExp.expIn2)}
                  </div>
                </div>
                <div style={{ padding: '6px 8px', background: 'var(--sig-sell-bg)', borderRadius: '6px', border: '1px solid var(--sig-sell-b)' }}>
                  <div style={{ fontSize: '10.5px', color: 'var(--sig-sell-d)' }}>▼ ATR 实验高抛格位</div>
                  <div style={{ fontSize: '12.5px', fontWeight: 700, fontFamily: 'monospace', color: 'var(--sig-sell-d)' }}>
                    ¥{f2(atrExp.expOut1)} — ¥{f2(atrExp.expOut2)}
                  </div>
                </div>
              </div>
              <div style={{ fontSize: '11.5px', color: 'var(--sub)', lineHeight: 1.5 }}>
                💡 <b>股性观察：</b>{atrExp.volDesc}
                <span style={{ color: '#94a3b8', marginLeft: '6px' }}>（⚠️ 仅供实验性对照弱参考，主挂单仍严格以系统 1.33% 七格与分时均线为准）</span>
              </div>
            </div>
          </details>
        )}

        {/* 🧬 实验性辅助：个股历史基因概率统计（近120日回溯，弱参考，不作为强下单依据） */}
        {dnaExp && (
          <details
            style={{
              margin: '0 0 12px',
              padding: '7px 12px',
              borderRadius: '8px',
              background: 'var(--surface)',
              border: '1px dashed var(--line2)',
              fontSize: '11.5px',
              color: 'var(--sub)'
            }}
          >
            <summary style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px', userSelect: 'none' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <span style={{ background: 'var(--info-bg)', color: 'var(--accent-d)', padding: '1px 6px', borderRadius: '4px', fontSize: '10.5px', fontWeight: 700 }}>
                  🧬 实验 · 弱参考
                </span>
                <span>
                  <b>历史基因({dnaExp.sampleDays}日回溯)：</b>
                </span>
                <span style={{ padding: '1px 6px', borderRadius: '4px', background: dnaExp.dnaBg, color: dnaExp.dnaColor, fontWeight: 700 }}>
                  {dnaExp.dnaTag}
                </span>
                <span>
                  ｜ 振幅≥3%占比 <b style={{ fontFamily: 'monospace' }}>{dnaExp.tFriendly3Pct}%</b>
                  ｜ 深水低吸反抽胜率 <b style={{ fontFamily: 'monospace', color: dnaExp.dipWinRate >= 55 ? '#16a34a' : '#dc2626' }}>{dnaExp.dipWinRate}%</b>
                </span>
              </span>
              <span style={{ fontSize: '11px', color: 'var(--accent-d)', fontWeight: 600 }}>
                ▾ 展开历史胜率详单
              </span>
            </summary>

            <div style={{ marginTop: '8px', paddingTop: '8px', borderTop: '1px dashed var(--line)' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))', gap: '8px', marginBottom: '6px' }}>
                <div style={{ padding: '6px 8px', background: 'var(--card)', borderRadius: '6px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>做T日内弹性达标率</div>
                  <div style={{ fontSize: '12px', fontWeight: 700, fontFamily: 'monospace' }}>
                    ≥3%: <b style={{ color: 'var(--accent)' }}>{dnaExp.tFriendly3Pct}%</b> · ≥4%: <b>{dnaExp.tFriendly4Pct}%</b>
                  </div>
                </div>
                <div style={{ padding: '6px 8px', background: 'var(--card)', borderRadius: '6px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>深跌(≤-1.8%)反抽≥1.2%胜率</div>
                  <div style={{ fontSize: '12px', fontWeight: 700, fontFamily: 'monospace', color: dnaExp.dipWinRate >= 55 ? '#16a34a' : '#dc2626' }}>
                    {dnaExp.dipTotal > 0 ? `${dnaExp.dipWinRate}% (${dnaExp.dipWin}/${dnaExp.dipTotal}次 · 均抽+${dnaExp.dipAvgRebound}%)` : '样本不足'}
                  </div>
                </div>
                <div style={{ padding: '6px 8px', background: 'var(--card)', borderRadius: '6px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>高开砸盘率 (收阴占比)</div>
                  <div style={{ fontSize: '12px', fontWeight: 700, fontFamily: 'monospace', color: dnaExp.gapUpSmashRate >= 60 ? '#dc2626' : 'var(--sub)' }}>
                    {dnaExp.gapUpTotal > 0 ? `${dnaExp.gapUpSmashRate}% (${dnaExp.gapUpSmash}/${dnaExp.gapUpTotal}次高开收阴)` : '近期极少高开'}
                  </div>
                </div>
                <div style={{ padding: '6px 8px', background: 'var(--card)', borderRadius: '6px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>同今日开盘[{dnaExp.curBucketLabel}]</div>
                  <div style={{ fontSize: '12px', fontWeight: 700, fontFamily: 'monospace' }}>
                    {dnaExp.matchTotal > 0 ? `收涨${dnaExp.matchUpRate}% · 均冲+${dnaExp.matchAvgSurge}% / 探${dnaExp.matchAvgDip}%` : '同档样本较少'}
                  </div>
                </div>
              </div>
              <div style={{ fontSize: '11.5px', color: 'var(--sub)', lineHeight: 1.5 }}>
                🧬 <b>基因特征总结：</b>{dnaExp.dnaDesc}
                <span style={{ color: '#94a3b8', marginLeft: '6px' }}>（⚠️ 基于历史 {dnaExp.sampleDays} 日纯统计学回顾，不代表未来必然重复，仅作弱参考）</span>
              </div>
            </div>
          </details>
        )}

        {/* 💰 做T保本价计算器与规费滑点空间测算 */}
        <div
          className="card-be-calc"
          style={{
            margin: '12px 0',
            background: 'var(--surface)',
            border: '1px solid var(--line2)',
            borderRadius: '10px',
            padding: '12px 14px',
            boxShadow: '0 1px 3px rgba(0,0,0,0.02)'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text)', display: 'flex', alignItems: 'center', gap: '4px' }}>
                <span>💰 做T保本价计算器</span>
              </span>
              <span
                style={{
                  fontSize: '11px',
                  padding: '2px 7px',
                  borderRadius: '4px',
                  background: beMode === 'BUY' ? 'var(--sig-buy-bg)' : 'var(--sig-sell-bg)',
                  color: beMode === 'BUY' ? 'var(--sig-buy-d)' : 'var(--sig-sell-d)',
                  fontWeight: 700
                }}
              >
                {beMode === 'BUY' ? '正T (先买后卖)' : '倒T (先卖后买)'}
              </span>
              <span style={{ fontSize: '12px', color: 'var(--sub)' }}>
                开仓: <b style={{ fontFamily: 'monospace' }}>¥{f2(beResult.entryPx)}</b> ➔ 保本{beMode === 'BUY' ? '卖出' : '接回'}: <b style={{ color: beMode === 'BUY' ? 'var(--sig-sell-d)' : 'var(--sig-buy-d)', fontFamily: 'monospace' }}>¥{f2(beResult.targetPx)}</b>
                （需点差 <b style={{ fontFamily: 'monospace' }}>{beMode === 'BUY' ? '+' : '-'}{f2(beResult.spread)}元 / {beMode === 'BUY' ? '+' : '-'}{beResult.pctDiff.toFixed(2)}%</b>）
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <button
                type="button"
                className="mini"
                onClick={() => setBeCalcOpen(prev => !prev)}
                style={{ fontSize: '11px', color: 'var(--sub)', padding: '2px 8px', cursor: 'pointer' }}
              >
                {beCalcOpen ? '▾ 收起计算器' : '▸ 展开微调'}
              </button>
            </div>
          </div>

          {beCalcOpen && (
            <div style={{ marginTop: '12px', borderTop: '1px solid var(--line)', paddingTop: '10px' }}>
              {/* 1. 模式与基本参数输入 */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '10px' }}>
                {/* 正T / 倒T 切换 */}
                <div style={{ display: 'flex', borderRadius: '6px', overflow: 'hidden', border: '1px solid var(--line2)' }}>
                  <button
                    type="button"
                    onClick={() => {
                      setBeManual(true);
                      setBeMode('BUY');
                      if (c.inA) setBeEntryPxStr(String(f2(c.inA)));
                      else if (stock.price) setBeEntryPxStr(String(f2(stock.price)));
                    }}
                    style={{
                      padding: '4px 10px',
                      fontSize: '11.5px',
                      fontWeight: 700,
                      cursor: 'pointer',
                      border: 'none',
                      background: beMode === 'BUY' ? 'var(--sig-buy-fill)' : 'var(--surface2)',
                      color: beMode === 'BUY' ? 'var(--on-primary)' : 'var(--sub)'
                    }}
                  >
                    正T (先买后卖)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setBeManual(true);
                      setBeMode('REV');
                      if (c.outA) setBeEntryPxStr(String(f2(c.outA)));
                      else if (stock.price) setBeEntryPxStr(String(f2(stock.price)));
                    }}
                    style={{
                      padding: '4px 10px',
                      fontSize: '11.5px',
                      fontWeight: 700,
                      cursor: 'pointer',
                      border: 'none',
                      background: beMode === 'REV' ? 'var(--sig-sell-fill)' : 'var(--surface2)',
                      color: beMode === 'REV' ? 'var(--on-primary)' : 'var(--sub)'
                    }}
                  >
                    倒T (先卖后买)
                  </button>
                </div>

                {/* 开仓价格 */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <label style={{ fontSize: '11.5px', color: 'var(--sub)', fontWeight: 600 }}>
                    {beMode === 'BUY' ? '买入价格' : '卖出价格'}:
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={beEntryPxStr}
                    onChange={e => { setBeManual(true); setBeEntryPxStr(e.target.value); }}
                    style={{
                      width: '85px',
                      padding: '3px 7px',
                      fontSize: '12px',
                      fontFamily: 'monospace',
                      borderRadius: '5px',
                      border: '1px solid var(--line2)',
                      background: 'var(--card)'
                    }}
                  />
                  <button
                    type="button"
                    className="mini"
                    onClick={() => setBeEntryPxStr(f2(pxNow))}
                    title={`填入现价 ¥${f2(pxNow)}`}
                    style={{ fontSize: '10.5px', padding: '2px 5px' }}
                  >
                    现价
                  </button>
                  {beMode === 'BUY' ? (
                    <>
                      {c.inA && (
                        <button
                          type="button"
                          className="mini"
                          onClick={() => setBeEntryPxStr(f2(c.inA))}
                          title={`填入正T买点A ¥${f2(c.inA)}`}
                          style={{ fontSize: '10.5px', padding: '2px 5px', color: 'var(--sig-buy-d)' }}
                        >
                          买点A
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      {c.outA && (
                        <button
                          type="button"
                          className="mini"
                          onClick={() => setBeEntryPxStr(f2(c.outA))}
                          title={`填入倒T卖点A ¥${f2(c.outA)}`}
                          style={{ fontSize: '10.5px', padding: '2px 5px', color: 'var(--sig-sell-d)' }}
                        >
                          卖点A
                        </button>
                      )}
                    </>
                  )}
                </div>

                {/* 做T股数 */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <label style={{ fontSize: '11.5px', color: 'var(--sub)', fontWeight: 600 }}>做T股数:</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={beQtyStr}
                    onChange={e => setBeQtyStr(e.target.value)}
                    style={{
                      width: '80px',
                      padding: '3px 7px',
                      fontSize: '12px',
                      fontFamily: 'monospace',
                      borderRadius: '5px',
                      border: '1px solid var(--line2)',
                      background: 'var(--card)'
                    }}
                  />
                  {[500, 1000].map(q => (
                    <button
                      key={q}
                      type="button"
                      className="mini"
                      onClick={() => setBeQtyStr(String(q))}
                      style={{ fontSize: '10.5px', padding: '2px 5px' }}
                    >
                      {q}
                    </button>
                  ))}
                  {stock.shares > 0 && (
                    <button
                      type="button"
                      className="mini"
                      onClick={() => setBeQtyStr(String(stock.shares))}
                      style={{ fontSize: '10.5px', padding: '2px 5px' }}
                      title={`全部底仓 ${stock.shares} 股`}
                    >
                      底仓
                    </button>
                  )}
                </div>

                {/* 费率与滑点快捷设置 */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginLeft: 'auto' }}>
                  <label style={{ fontSize: '11.5px', color: 'var(--sub)', display: 'flex', alignItems: 'center', gap: '3px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={beHasMin5}
                      onChange={e => setBeHasMin5(e.target.checked)}
                    />
                    <span>最低5元佣金</span>
                  </label>
                  <label style={{ fontSize: '11.5px', color: 'var(--sub)', display: 'flex', alignItems: 'center', gap: '2px' }}>
                    <span>滑点:</span>
                    <select
                      value={beSlippage}
                      onChange={e => setBeSlippage(+e.target.value)}
                      style={{ fontSize: '11px', padding: '1px 4px', borderRadius: '4px', border: '1px solid var(--line)' }}
                    >
                      <option value={0}>0分 (限价)</option>
                      <option value={1}>1分钱 (冲单)</option>
                      <option value={2}>2分钱 (急单)</option>
                    </select>
                  </label>
                </div>
              </div>

              {/* 2. 四格指标核心结果看板 */}
              <div style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))',
                gap: '8px',
                marginBottom: '10px'
              }}>
                <div style={{ padding: '8px 10px', background: 'var(--surface2)', borderRadius: '6px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '11px', color: 'var(--sub)' }}>保本目标价</div>
                  <div className="num-mono" style={{ fontSize: '15px', fontWeight: 800, fontFamily: 'monospace', color: beMode === 'BUY' ? 'var(--sig-sell-d)' : 'var(--sig-buy-d)', marginTop: '2px' }}>
                    ¥{f2(beResult.targetPx)}
                  </div>
                  <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>{beMode === 'BUY' ? '必须高于此价卖出' : '必须低于此价接回'}</div>
                </div>

                <div style={{ padding: '8px 10px', background: 'var(--surface2)', borderRadius: '6px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '11px', color: 'var(--sub)' }}>保本所需点差</div>
                  <div style={{ fontSize: '15px', fontWeight: 800, fontFamily: 'monospace', color: 'var(--text)', marginTop: '2px' }}>
                    {beMode === 'BUY' ? '+' : '-'}{f2(beResult.spread)} 元
                    <span style={{ fontSize: '11.5px', fontWeight: 600, marginLeft: '4px', color: beMode === 'BUY' ? 'var(--up)' : 'var(--down)' }}>
                      ({beMode === 'BUY' ? '+' : '-'}{beResult.pctDiff.toFixed(2)}%)
                    </span>
                  </div>
                  <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>需跨越 {Math.round(beResult.spread / 0.01)} 个价位 Tick</div>
                </div>

                <div style={{ padding: '8px 10px', background: 'var(--surface2)', borderRadius: '6px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '11px', color: 'var(--sub)' }}>双边规费损耗</div>
                  <div style={{ fontSize: '15px', fontWeight: 800, fontFamily: 'monospace', color: 'var(--warn-d)', marginTop: '2px' }}>
                    ¥{f2(beResult.totalFee)} 元
                  </div>
                  <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>
                    买 ¥{f2(beResult.feeBuy)} + 卖 ¥{f2(beResult.feeSell)} (含税)
                  </div>
                </div>

                <div style={{ padding: '8px 10px', background: 'var(--surface2)', borderRadius: '6px', border: '1px solid var(--line)' }}>
                  <div style={{ fontSize: '11px', color: 'var(--sub)' }}>1分钱波动敏度</div>
                  <div style={{ fontSize: '15px', fontWeight: 800, fontFamily: 'monospace', color: '#1677ff', marginTop: '2px' }}>
                    ¥{f2(beResult.tickValue)} / 分
                  </div>
                  <div style={{ fontSize: '10.5px', color: 'var(--mute)' }}>做T规模: {beResult.qty} 股</div>
                </div>
              </div>

              {/* 3. 振幅与可行性智能评估条 */}
              <div style={{
                padding: '7px 12px',
                borderRadius: '6px',
                background: beFeasibility.bg,
                border: '1px solid',
                borderColor: beFeasibility.border,
                color: beFeasibility.color,
                fontSize: '12px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '6px'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span>{beFeasibility.icon}</span>
                  <span style={{ fontWeight: 700 }}>【{beFeasibility.title}】</span>
                  <span>{beFeasibility.desc}</span>
                </div>
                <button
                  type="button"
                  className="mini"
                  style={{
                    background: 'var(--card)',
                    color: 'var(--text)',
                    fontWeight: 700,
                    borderColor: beFeasibility.border,
                    padding: '2px 8px',
                    cursor: 'pointer'
                  }}
                  onClick={() => {
                    onOpenQuickT(
                      stock,
                      beMode === 'BUY' ? '正T' : '倒T',
                      f2(beResult.targetPx),
                      beResult.qty
                    );
                  }}
                  title="将测算结果带入快捷记T弹窗"
                >
                  ⚡ 以此保本价快速记T
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 12档阶梯表格（限高 185px 纵向滚动，表头吸顶） */}
        <div className="tbl-scroll">
          <table>
            <thead>
              <tr>
                <th>相对昨收</th>
                <th>价格</th>
                <th style={{ textAlign: 'right' }}>距现价</th>
                <th>含义</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>{rows}</tbody>
          </table>
        </div>

        {/* 底部持仓数据概览 */}
        <div className="pos-row" style={{ marginTop: '10px' }}>
          <div>持仓股数: <b>{stock.shares ? Number(stock.shares).toLocaleString() : 0}</b> 股</div>
          <div>成本价: <b>¥{stock.cost ? f2(stock.cost) : '0.00'}</b> 元</div>
          <div>占用资金: <b>¥{money(curMarketVal)}</b> 元</div>
          {hasHoldings ? (
            <div style={{ color: floatProfit >= 0 ? 'var(--up)' : 'var(--down)', fontWeight: 700, fontSize: '12px' }}>
              浮动盈亏: {floatProfit >= 0 ? '+' : ''}¥{money(floatProfit)} ({floatRate >= 0 ? '+' : ''}{floatRate.toFixed(2)}%)
            </div>
          ) : (
            <div style={{ color: 'var(--mute)', fontSize: '12px' }}>当前空仓</div>
          )}
        </div>

        {/* 行情参数微调折叠 */}
        <details className="quote-fold" open={quoteFoldOpen} onToggle={e => setQuoteFoldOpen(e.target.open)}>
          <summary>⚙️ 行情参数与手工微调（10项指标已由行情接口自动同步 · 点击展开微调/压力推演）</summary>
          <div className="quote-bd">
            <div className="ig">
              {AUTO_FIELDS.map(k => (
                <div key={k} className="fld">
                  <label>{AUTO_FIELD_LABELS[k] || k}</label>
                  <input
                    value={manualValues[k] !== undefined ? manualValues[k] : fmtIn(stock[k])}
                    onChange={e => handleManualChange(k, e.target.value)}
                    className={manualValues[k] !== undefined ? 'man' : ''}
                  />
                </div>
              ))}
            </div>
          </div>
        </details>
      </div>

      {/* 底部深度指标与估值研报折叠区 */}
      <details className="chart-fold">
        <summary>▾ 展开深度技术指标与估值·板块·强弱详情</summary>
        <div style={{ padding: '0 14px 14px' }}>
          <TechAndResearchSection
            stock={stock}
            poolIndex={index}
          />
        </div>
      </details>
    </div>
  );
}
