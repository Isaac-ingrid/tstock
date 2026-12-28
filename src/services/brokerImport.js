/* ============================================================
   A股做T执行台 · 券商持仓与交割单 CSV / 剪贴板一键解析引擎 (brokerImport.js)
   支持同花顺 / 东方财富 / 通达信 / 华泰 / 中信 / 招商等常见中英文表头及 GBK/UTF-8 编码
   ============================================================ */

import { calculateAShareFees, todayStr } from './utils.js';

/**
 * 智能解码券商导出文件（A股桌面券商默认多为 GBK/GB18030 编码，优先尝试严格 UTF-8，失败自动切 GB18030）
 */
export function decodeBrokerFileBuffer(arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer || 0);
  if (!bytes.length) return '';
  // UTF-8 BOM 检测
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (_) {
    try {
      return new TextDecoder('gb18030').decode(bytes);
    } catch (__) {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}

/**
 * 解析 CSV / TSV / 空格对齐文本为二维字符串表
 */
export function parseDelimitedTable(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  const rawLines = cleaned
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  if (!rawLines.length) return [];

  // 判断主分隔符：优先制表符（券商复制/Excel粘贴），其次逗号（标准CSV），最后多空格/竖线
  let tabHits = 0;
  let commaHits = 0;
  for (const line of rawLines.slice(0, 12)) {
    if (line.includes('\t')) tabHits += 1;
    if (line.includes(',')) commaHits += 1;
  }

  const splitCsvLine = (line) => {
    const out = [];
    let cur = '';
    let inQuote = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuote && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuote = !inQuote;
        }
      } else if (ch === ',' && !inQuote) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  return rawLines.map((line) => {
    if (tabHits >= Math.max(1, commaHits) && line.includes('\t')) {
      return line.split('\t').map((c) => c.trim().replace(/^["']|["']$/g, ''));
    }
    if (commaHits > 0 && line.includes(',')) {
      return splitCsvLine(line);
    }
    if (line.includes('|')) {
      return line.split('|').map((c) => c.trim()).filter(Boolean);
    }
    return line.split(/\s+/).map((c) => c.trim()).filter(Boolean);
  });
}

function cleanNum(val) {
  if (val === null || val === undefined) return NaN;
  const s = String(val)
    .trim()
    .replace(/[,¥￥元股手%\s]/g, '')
    .replace(/^["']|["']$/g, '');
  if (!s || s === '-' || s === '--' || s === '—') return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function normalizeCode6(raw) {
  const s = String(raw || '').trim().replace(/^["'=]+|["']+$/g, '');
  // 兼容 sh600519 / 600519.SH / 000001
  const m = s.match(/(?:^|\D)(\d{6})(?:\D|$)/);
  if (!m) return '';
  const code = m[1];
  // 过滤明显非A股代码（如全0或日期8位前缀误匹配已在正则排除）
  if (code === '000000') return '';
  return code;
}

function normalizeIsoDate(raw) {
  const s = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!s) return '';
  let m = s.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) {
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }
  m = s.match(/^(\d{4})(\d{2})(\d{2})/);
  if (m) {
    return `${m[1]}-${m[2]}-${m[3]}`;
  }
  return '';
}

function normalizeTradeTime(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/) || s.match(/^(\d{2})(\d{2})(\d{2})?$/);
  if (!m || +m[1] > 23 || +m[2] > 59 || +m[3] > 59) return '10:00';
  return m[1].padStart(2, '0') + ':' + m[2] + (m[3] ? ':' + m[3] : '');
}

function findColumnIndex(headers, patterns) {
  for (const pat of patterns) {
    const idx = headers.findIndex((h) => pat.test(h));
    if (idx >= 0) return idx;
  }
  return -1;
}

function detectCashFromRaw(rawText) {
  const m = String(rawText || '').match(/(?:可用资金|可用金额|现金余额|可用现金)[\s:：,\t=￥¥]*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)/);
  if (!m) return null;
  const val = cleanNum(m[1]);
  return Number.isFinite(val) && val >= 0 ? Math.round(val * 100) / 100 : null;
}

/**
 * 解析券商持仓表（支持表头自动映射 + 无表头快捷四列粘贴）
 */
export function parseBrokerPositions(rawText, existingPool = []) {
  const rows = parseDelimitedTable(rawText);
  const detectedCash = detectCashFromRaw(rawText);
  if (!rows.length) {
    return { items: [], warnings: ['粘贴或导入内容为空'], detectedCash };
  }

  const warnings = [];
  // 在前 6 行中定位表头行
  let headerIdx = -1;
  let colMap = null;

  for (let i = 0; i < Math.min(6, rows.length); i++) {
    const h = rows[i].map((x) => String(x || '').replace(/\s+/g, ''));
    const codeIdx = findColumnIndex(h, [/证券代码/, /股票代码/, /^代码$/i, /^code$/i]);
    const sharesIdx = findColumnIndex(h, [/股票余额/, /当前持仓/, /持仓数量/, /股份余额/, /证券数量/, /持仓股数/, /^余额$/, /^持仓$/, /^股数$/, /^shares$/i]);
    const costIdx = findColumnIndex(h, [/参考成本价/, /摊薄成本价/, /成本价/, /买入均价/, /持仓成本/, /保本价/, /^成本$/, /^cost$/i]);
    if (codeIdx >= 0 && (sharesIdx >= 0 || costIdx >= 0)) {
      headerIdx = i;
      colMap = {
        code: codeIdx,
        name: findColumnIndex(h, [/证券名称/, /股票名称/, /^名称$/, /^简称$/, /^name$/i]),
        sector: findColumnIndex(h, [/行业/, /^板块$/, /^sector$/i]),
        shares: sharesIdx,
        sellable: findColumnIndex(h, [/可用余额/, /可卖数量/, /可用数量/, /可卖股数/, /^可用$/]),
        cost: costIdx,
        price: findColumnIndex(h, [/最新价/, /当前价/, /市价/, /现价/, /^price$/i]),
      };
      break;
    }
  }

  const poolByCode = new Map();
  (existingPool || []).forEach((s) => {
    if (!s) return;
    const c6 = String(s.code || '').replace(/\D/g, '').padStart(6, '0');
    if (c6 && c6 !== '000000') poolByCode.set(c6, s);
  });

  const mergedByCode = new Map();
  const dataRows = headerIdx >= 0 ? rows.slice(headerIdx + 1) : rows;

  dataRows.forEach((cols, idx) => {
    if (!cols || cols.length < 2) return;
    const joined = cols.join(' ');
    if (/^(合计|总计|汇总|小计)/.test(joined)) return;

    let code = '';
    let name = '';
    let shares = NaN;
    let sellable = NaN;
    let cost = NaN;
    let price = NaN;

    if (colMap) {
      code = normalizeCode6(cols[colMap.code]);
      name = colMap.name >= 0 ? String(cols[colMap.name] || '').trim() : '';
      shares = colMap.shares >= 0 ? cleanNum(cols[colMap.shares]) : NaN;
      sellable = colMap.sellable >= 0 ? cleanNum(cols[colMap.sellable]) : NaN;
      cost = colMap.cost >= 0 ? cleanNum(cols[colMap.cost]) : NaN;
      price = colMap.price >= 0 ? cleanNum(cols[colMap.price]) : NaN;
    } else {
      // 无表头智能兜底：寻找 6 位代码列，随后提取名称与数值（股数、成本、现价）
      const cIdx = cols.findIndex((c) => Boolean(normalizeCode6(c)));
      if (cIdx < 0) return;
      code = normalizeCode6(cols[cIdx]);
      const rest = cols.filter((_, j) => j !== cIdx);
      const nums = [];
      for (const cell of rest) {
        const n = cleanNum(cell);
        if (Number.isFinite(n)) {
          nums.push(n);
        } else if (!name && /[\u4e00-\u9fa5A-Za-z]/.test(cell)) {
          name = cell.trim();
        }
      }
      // 典型顺序：股数(整数>=100或较大整数), 成本价, [现价]
      if (nums.length >= 2) {
        const intIdx = nums.findIndex((n) => Number.isInteger(n) && n >= 100 && n % 100 === 0);
        if (intIdx >= 0) {
          shares = nums[intIdx];
          const others = nums.filter((_, j) => j !== intIdx);
          cost = others[0];
          if (others.length >= 2) price = others[1];
        } else {
          shares = nums[0];
          cost = nums[1];
          if (nums.length >= 3) price = nums[2];
        }
      }
    }

    if (!code) return;
    if (!Number.isFinite(shares) || shares < 0) {
      warnings.push(`第 ${idx + 1} 行 (${code}) 缺少有效持仓股数，已跳过`);
      return;
    }
    const cleanShares = Math.round(shares);
    const cleanCost = Number.isFinite(cost) && cost >= 0 ? Math.round(cost * 1000) / 1000 : 0;
    const cleanPrice = Number.isFinite(price) && price > 0 ? Math.round(price * 100) / 100 : 0;
    const cleanSellable = Number.isFinite(sellable) && sellable >= 0 ? Math.round(sellable) : null;

    if (mergedByCode.has(code)) {
      const prev = mergedByCode.get(code);
      const sumSh = prev.shares + cleanShares;
      const wCost = sumSh > 0 ? (prev.shares * prev.cost + cleanShares * cleanCost) / sumSh : cleanCost;
      prev.shares = sumSh;
      prev.cost = Math.round(wCost * 1000) / 1000;
      if (cleanPrice > 0) prev.price = cleanPrice;
      return;
    }

    const existing = poolByCode.get(code);
    const oldShares = existing ? Math.round(+existing.shares || 0) : 0;
    const oldCost = existing ? Math.round((+existing.cost || 0) * 1000) / 1000 : 0;
    const status = !existing
      ? 'add'
      : oldShares !== cleanShares || Math.abs(oldCost - cleanCost) >= 0.005
      ? 'update'
      : 'unchanged';

    mergedByCode.set(code, {
      code,
      name: name || existing?.name || code,
      ...(colMap?.sector >= 0 ? { hybk: cols[colMap.sector] } : {}),
      shares: cleanShares,
      sellableShares: cleanSellable,
      cost: Math.round(cleanCost * 100) / 100,
      price: cleanPrice || (+existing?.price || 0),
      oldShares,
      oldCost,
      deltaShares: cleanShares - oldShares,
      status,
      inPool: Boolean(existing),
    });
  });

  const items = Array.from(mergedByCode.values());
  if (!items.length && !warnings.length) {
    warnings.push('未能识别出有效的 A 股持仓行（请确认包含 6 位证券代码、股票余额与成本价列）');
  }
  return { items, warnings, detectedCash, headerDetected: headerIdx >= 0 };
}

function classifyTradeSide(rawSide) {
  const s = String(rawSide || '').trim();
  if (!s) return null;
  if (/撤单|废单|红利|股息|派息|利息|转入|转出|银证|申购|配号|中签|托管|税/.test(s)) return null;
  if (/买|买入|建仓|加仓|^B$/i.test(s)) return 'BUY';
  if (/卖|卖出|减仓|清仓|^S$/i.test(s)) return 'SELL';
  return null;
}

export function buildTradeFingerprint(rec) {
  const d = String(rec?.date || '').slice(0, 10);
  const c = String(rec?.code || '').replace(/\D/g, '').padStart(6, '0');
  const dir = String(rec?.dir || '');
  const b = (+rec?.buy || 0).toFixed(2);
  const s = (+rec?.sell || 0).toFixed(2);
  const q = Math.round(+rec?.qty || 0);
  return `${d}|${c}|${dir}|${b}|${s}|${q}`;
}

/**
 * 解析券商交割单/成交明细 CSV 或剪贴板文本
 * @param {string} rawText
 * @param {Array} existingLogs 现有流水（用于自动去重）
 * @param {Object} options { pairSameDayT: boolean }
 */
export function parseBrokerTrades(rawText, existingLogs = [], options = {}) {
  const { pairSameDayT = true } = options;
  const rows = parseDelimitedTable(rawText);
  if (!rows.length) {
    return { records: [], newCount: 0, upgradeCount: 0, importableCount: 0, skippedDuplicates: 0, ignoredNonTrades: 0, warnings: ['粘贴或导入内容为空'] };
  }

  const warnings = [];
  let headerIdx = -1;
  let colMap = null;

  for (let i = 0; i < Math.min(6, rows.length); i++) {
    const h = rows[i].map((x) => String(x || '').replace(/\s+/g, ''));
    const codeIdx = findColumnIndex(h, [/证券代码/, /股票代码/, /^代码$/i]);
    const sideIdx = findColumnIndex(h, [/买卖标志/, /业务名称/, /操作/, /交易方向/, /^方向$/, /^买卖$/, /^摘要$/]);
    const qtyIdx = findColumnIndex(h, [/成交数量/, /发生数量/, /^数量$/, /^股数$/]);
    const pxIdx = findColumnIndex(h, [/成交均价/, /成交价格/, /成交价/, /^价格$/, /^单价$/]);
    if (codeIdx >= 0 && (qtyIdx >= 0 || pxIdx >= 0)) {
      headerIdx = i;
      colMap = {
        date: findColumnIndex(h, [/成交日期/, /发生日期/, /委托日期/, /^日期$/]),
        time: findColumnIndex(h, [/成交时间/, /委托时间/, /^时间$/]),
        code: codeIdx,
        name: findColumnIndex(h, [/证券名称/, /股票名称/, /^名称$/, /^简称$/]),
        side: sideIdx,
        price: pxIdx,
        qty: qtyIdx,
        comm: findColumnIndex(h, [/净佣金/, /手续费/, /佣金/]),
        stamp: findColumnIndex(h, [/印花税/]),
        transfer: findColumnIndex(h, [/过户费/]),
        otherFee: findColumnIndex(h, [/其他费/, /杂费/, /交易规费/]),
        totalFee: findColumnIndex(h, [/总费用/]),
      };
      break;
    }
  }

  if (!colMap) {
    return {
      records: [], newCount: 0, upgradeCount: 0, importableCount: 0,
      skippedDuplicates: 0,
      ignoredNonTrades: 0,
      warnings: ['未能识别交割单表头（请包含：成交日期、证券代码、操作/买卖标志、成交均价、成交数量）'],
    };
  }

  const rawExecs = [];
  let ignoredNonTrades = 0;
  const fallbackDate = todayStr();

  rows.slice(headerIdx + 1).forEach((cols, idx) => {
    if (!cols || cols.length < 3) return;
    const code = normalizeCode6(cols[colMap.code]);
    if (!code) {
      ignoredNonTrades += 1;
      return;
    }
    const side = colMap.side >= 0 ? classifyTradeSide(cols[colMap.side]) : null;
    if (!side) {
      ignoredNonTrades += 1;
      return;
    }
    const price = cleanNum(cols[colMap.price]);
    const qty = Math.abs(Math.round(cleanNum(cols[colMap.qty])));
    if (!(price > 0) || !(qty > 0)) {
      warnings.push(`第 ${idx + 1} 行 (${code}) 价格或数量无效，已跳过`);
      return;
    }
    const date = (colMap.date >= 0 ? normalizeIsoDate(cols[colMap.date]) : '') || fallbackDate;
    const rawTime = normalizeTradeTime(cols[colMap.time]);
    const time = rawTime.slice(0, 5);
    const name = colMap.name >= 0 ? String(cols[colMap.name] || '').trim() : code;

    // 汇总券商显式给出的费用列；若未导出费用列则用全站统一 A 股费用公式自动补算
    let explicitFee = 0;
    let hasExplicitFee = false;
    [colMap.comm, colMap.stamp, colMap.transfer, colMap.otherFee].forEach((ci) => {
      if (ci >= 0) {
        const v = cleanNum(cols[ci]);
        if (Number.isFinite(v) && v >= 0) {
          explicitFee += v;
          if (v > 0) hasExplicitFee = true;
        }
      }
    });
    // 只有印花税、过户费不代表已提供佣金，汇总费用也不能和明细重复相加。
    const totalFee = cleanNum(cols[colMap.totalFee]);
    if (totalFee > 0) {
      explicitFee = totalFee;
      hasExplicitFee = true;
    } else if (!(cleanNum(cols[colMap.comm]) > 0)) {
      hasExplicitFee = false;
    }
    const amt = Math.round(price * qty * 100) / 100;
    const fee = hasExplicitFee
      ? Math.round(explicitFee * 100) / 100
      : calculateAShareFees({
          side: side === 'BUY' ? 'buy' : 'sell',
          buyAmt: side === 'BUY' ? amt : 0,
          sellAmt: side === 'SELL' ? amt : 0,
        }).totalFee;

    rawExecs.push({
      seq: idx, rawTime,
      date,
      time,
      code,
      name: name || code,
      side,
      price: Math.round(price * 1000) / 1000,
      qty,
      fee, feeEstimated: !hasExplicitFee,
    });
  });

  // 按时间正序排列便于同日正T/倒T配对
  rawExecs.sort((a, b) => {
    const ka = `${a.date} ${a.rawTime}`;
    const kb = `${b.date} ${b.rawTime}`;
    if (ka !== kb) return ka.localeCompare(kb);
    return a.seq - b.seq;
  });

  // 跨批次可能只重叠一条腿。先识别已导入的原始成交，再分组配对，避免旧买单配上新卖单。
  const seenLegs = new Map();
  const legacyLegs = new Map();
  const brokerSet = new Map();
  const manualPool = new Map();
  // 手工卖出的 buy 是持仓成本，不能把它当作第二条成交腿。
  const manualKey = log => {
    const code = normalizeCode6(String(log.code || '').padStart(6, '0')) ||
      normalizeCode6(String(log.stock || '').match(/[0-9]{6}/)?.[0]);
    if (['正T', '倒T'].includes(log.dir)) return buildTradeFingerprint({ ...log, code });
    return buildTradeFingerprint(+log.sell > 0
      ? { ...log, code, dir: '直接卖出', buy: 0 }
      : { ...log, code, dir: '买入建仓', sell: 0 });
  };
  const add = (map, key, count = 1) => map.set(key, (map.get(key) || 0) + count);
  function take(map, key) {
    const count = map.get(key) || 0;
    if (count < 1) return false;
    map.set(key, count - 1);
    return true;
  }
  const legacyKey = (date, code, side, price, qty) =>
    [date, code, side, Number(price), Number(qty)].join('|');
  for (const log of existingLogs || []) {
    if (!log) continue;
    // 早期无任何标识的匿名流水不能安全替换，沿用原按腿防重。
    if (log.source !== 'broker_import' && (log.id != null || log.eventId)) {
      const fp = manualKey(log);
      if (!manualPool.has(fp)) manualPool.set(fp, []);
      manualPool.get(fp).push(log);
    } else if (log.brokerLegs?.length) {
      // A single execution can appear in several partial matches. Count its allocated shares once.
      for (const leg of log.brokerLegs) add(seenLegs, leg, +log.qty || +leg.split('|').at(-1));
    } else if ((+log.buy > 0) !== (+log.sell > 0)) {
      const code = normalizeCode6(log.code || String(log.stock || '').match(/[0-9]{6}/)?.[0]);
      const buy = +log.buy > 0;
      add(legacyLegs, legacyKey(log.date, code, buy ? 'BUY' : 'SELL', buy ? log.buy : log.sell, log.qty));
    } else {
      add(brokerSet, manualKey(log));
    }
  }
  for (const [leg, shares] of seenLegs) seenLegs.set(leg, Math.ceil(shares / +leg.split('|').at(-1)));
  for (const ex of rawExecs) {
    const key = time => [ex.date, time, ex.code, ex.side, ex.price, ex.qty].join('|');
    ex.leg = key(ex.rawTime);
    ex.imported = take(seenLegs, ex.leg) || (ex.time !== ex.rawTime && take(seenLegs, key(ex.time))) ||
      take(legacyLegs, legacyKey(ex.date, ex.code, ex.side, ex.price, ex.qty));
  }
  const produced = [];
  if (pairSameDayT) {
    // 按 (date, code) 分组配对同日买卖做T
    const groups = new Map();
    rawExecs.forEach((ex) => {
      const k = `${ex.date}|${ex.code}|${ex.imported}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(ex);
    });

    groups.forEach((list) => {
      const buys = list.filter((x) => x.side === 'BUY').map((x) => ({ ...x, rem: x.qty }));
      const sells = list.filter((x) => x.side === 'SELL').map((x) => ({ ...x, rem: x.qty }));

      let bi = 0;
      let si = 0;
      while (bi < buys.length && si < sells.length) {
        const b = buys[bi];
        const s = sells[si];
        const matchQty = Math.min(b.rem, s.rem);
        if (matchQty > 0) {
          const buyFirst = b.rawTime < s.rawTime || (b.rawTime === s.rawTime && b.seq < s.seq);
          const dir = buyFirst ? '正T' : '倒T';
          const bFeeShare = b.qty > 0 ? (b.fee * matchQty) / b.qty : 0;
          const sFeeShare = s.qty > 0 ? (s.fee * matchQty) / s.qty : 0;
          const totalFee = Math.round((bFeeShare + sFeeShare) * 100) / 100;
          const gross = Math.round(((s.price - b.price) * matchQty) * 100) / 100;
          const net = Math.round((gross - totalFee) * 100) / 100;
          produced.push({
            date: b.date,
            imported: b.imported, rawTime: buyFirst ? s.rawTime : b.rawTime, brokerLegs: [b.leg, s.leg],
            time: buyFirst ? s.time : b.time,
            code: b.code,
            name: b.name || s.name,
            stock: `${b.name || s.name} (${b.code})`,
            dir,
            buy: b.price,
            sell: s.price,
            qty: matchQty,
            gross,
            fee: totalFee, feeEstimated: b.feeEstimated || s.feeEstimated,
            net,
            note: `券商交割单自动配对${dir}（买¥${b.price.toFixed(2)} / 卖¥${s.price.toFixed(2)} × ${matchQty}股）`,
          });
          b.rem -= matchQty;
          s.rem -= matchQty;
        }
        if (b.rem <= 0) bi += 1;
        if (s.rem <= 0) si += 1;
      }

      // 剩余未配对的买入/卖出作为单向建仓或卖出记录
      buys.forEach((b) => {
        if (b.rem <= 0) return;
        const feeShare = Math.round(((b.fee * b.rem) / b.qty) * 100) / 100;
        produced.push({
          date: b.date,
          imported: b.imported, rawTime: b.rawTime, brokerLegs: [b.leg],
          time: b.time,
          code: b.code,
          name: b.name,
          stock: `${b.name} (${b.code})`,
          dir: '买入建仓',
          buy: b.price,
          sell: 0,
          qty: b.rem,
          gross: 0,
          fee: feeShare, feeEstimated: b.feeEstimated,
          net: -feeShare,
          note: `券商交割单导入买入 ${b.rem} 股 @ ¥${b.price.toFixed(2)}`,
        });
      });
      sells.forEach((s) => {
        if (s.rem <= 0) return;
        const feeShare = Math.round(((s.fee * s.rem) / s.qty) * 100) / 100;
        produced.push({
          date: s.date,
          imported: s.imported, rawTime: s.rawTime, brokerLegs: [s.leg],
          time: s.time,
          code: s.code,
          name: s.name,
          stock: `${s.name} (${s.code})`,
          dir: '直接卖出',
          buy: 0,
          sell: s.price,
          qty: s.rem,
          gross: 0,
          fee: feeShare, feeEstimated: s.feeEstimated,
          net: -feeShare,
          note: `券商交割单导入卖出 ${s.rem} 股 @ ¥${s.price.toFixed(2)}`,
        });
      });
    });
  } else {
    rawExecs.forEach((ex) => {
      const isBuy = ex.side === 'BUY';
      produced.push({
        date: ex.date,
        imported: ex.imported, rawTime: ex.rawTime, brokerLegs: [ex.leg],
        time: ex.time,
        code: ex.code,
        name: ex.name,
        stock: `${ex.name} (${ex.code})`,
        dir: isBuy ? '买入建仓' : '直接卖出',
        buy: isBuy ? ex.price : 0,
        sell: isBuy ? 0 : ex.price,
        qty: ex.qty,
        gross: 0,
        fee: ex.fee, feeEstimated: ex.feeEstimated,
        net: -ex.fee,
        note: `券商交割单导入${isBuy ? '买入' : '卖出'} ${ex.qty} 股 @ ¥${ex.price.toFixed(2)}`,
      });
    });
  }

  // 与现有台账指纹去重
  let skippedDuplicates = 0;
  let upgradeCount = 0;
  const records = produced
    .sort((a, b) => `${b.date} ${b.rawTime}`.localeCompare(`${a.date} ${a.rawTime}`))
    .map(({ imported, ...rec }) => {
      const fp = buildTradeFingerprint(rec);
      const isDuplicate = imported || take(brokerSet, fp);
      const row = { ...rec, source: 'broker_import', fingerprint: fp, isDuplicate };
      if (isDuplicate) {
        skippedDuplicates += 1;
        return row;
      }
      const direct = manualPool.get(fp);
      let matches = [];
      if (direct?.length) matches = [direct.shift()];
      else if (rec.brokerLegs.length === 2) {
        // 券商部分成交按本次配对股数核销，必须同时命中买卖两条腿。
        const buy = manualPool.get(manualKey({ ...rec, dir: '买入建仓', sell: 0 }));
        const sell = manualPool.get(manualKey({ ...rec, dir: '直接卖出', buy: 0 }));
        if (buy?.length && sell?.length) matches = [buy.shift(), sell.shift()];
        else if (buy?.length || sell?.length) return { ...row, partialMatch: true };
      }
      if (!matches.length) return row;
      upgradeCount += 1;
      return { ...row, isVoucherUpgrade: true,
        replacesManualIds: matches.map(x => x.id).filter(id => id != null),
        replacesManualEventIds: matches.map(x => x.eventId).filter(Boolean),
      };
    });

  const importableCount = records.length - skippedDuplicates;
  return {
    records,
    newCount: importableCount - upgradeCount,
    upgradeCount,
    importableCount,
    skippedDuplicates,
    ignoredNonTrades,
    warnings,
  };
}
