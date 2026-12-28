'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { PROJECT_ROOT, ENGINE_DIR, DATA_DIR, todayStr, isTradeDay, prevTradeDay } = require('./common');

const python = ['Scripts/python.exe', 'bin/python']
  .map(file => path.join(PROJECT_ROOT, 'backend', '.venv', file)).find(f => fs.existsSync(f))
  || (process.platform === 'win32' ? 'python' : 'python3');
const stamp = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 19) + '+08:00';

function pool(dir, day) {
  const read = file => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const latest = read(path.join(dir, 'latest.json'));
  const out = dir === DATA_DIR ? path.join(ENGINE_DIR, 'out') : dir;
  const tail = read(path.join(out, 'tail-' + day + '.json'));
  const rows = tail.date && tail.date !== day ? [] : [...(tail.picks || [])];
  if (latest.tradeDate === day) rows.push(...(latest.tail || []), ...(latest.candidates || []));
  const signals = read(path.join(dir, 'strategy_ledger.json')).signals || {};
  rows.push(...Object.values(signals).filter(s => s.signalDate === day && s.strategy === 'tail'));
  return [...new Set(rows.map(x => String(x.code || x).match(/[0-9]{6}/)?.[0]).filter(Boolean))];
}

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(9000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res;
}

async function liveQuote(code, cutoff, clockMs) {
  // An exchange-stamped feed can supply exact observations even after the landing grace starts.
  if (process.env.TSTOCK_INTRADAY_QUOTE_URL) {
    const url = new URL(process.env.TSTOCK_INTRADAY_QUOTE_URL);
    url.searchParams.set('code', code);
    url.searchParams.set('sourceAt', stamp(cutoff));
    const row = await (await get(url)).json();
    if (row.code !== code || !row.sourceAt || !row.flowStart || !row.flowEnd) throw new Error('行情凭据不全');
    return row;
  }
  const market = /^6/.test(code) ? 'sh' : /^(4|8|92)/.test(code) ? 'bj' : 'sz';
  const secid = (market === 'sh' ? '1.' : '0.') + code;
  const day = stamp(cutoff).slice(0, 10);
  const auction = stamp(cutoff).slice(11, 16) < '09:30';
  const [quote, flow] = await Promise.all([
    get('https://qt.gtimg.cn/q=' + market + code).then(r => r.text()),
    get('https://push2.eastmoney.com/api/qt/stock/fflow/kline/get?secid=' + secid +
      '&klt=1&lmt=240&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56').then(r => r.json())
      .catch(err => { if (!auction) throw err; return null; }),
  ]);
  const f = quote.split('~');
  const raw = f[30] || '';
  const quoteMs = Date.parse(day + 'T' + raw.slice(8, 10) + ':' + raw.slice(10, 12) + ':' + raw.slice(12) + '+08:00');
  if (f[2] !== code || !/^\d{14}$/.test(raw) || raw.slice(0, 8) !== day.replaceAll('-', '') ||
      !Number.isFinite(quoteMs) || quoteMs < cutoff - 15000 || quoteMs > cutoff + 180000 ||
      (clockMs != null && quoteMs > clockMs + 5000))
    throw new Error('五档行情时间或代码不符');

  // Cumulative main flow starts at the open. Only a single preceding minute is admissible.
  const data = flow?.data;
  if (data?.code != null && data.code !== code) throw new Error('资金流代码不符');
  const values = new Map();
  for (const line of data?.klines || []) {
    const [time, value] = line.split(',');
    if (value?.trim() && Number.isFinite(+value)) values.set(time, +value);
  }
  const at = ms => values.get(stamp(ms).slice(0, 16).replace('T', ' '));
  const minute = ms => at(ms) ?? at(ms - 60000);
  const start = cutoff - 1800000;
  const baseline = stamp(start).slice(11, 16) <= '09:30' ? 0 : minute(start);
  const current = auction ? (at(cutoff) ?? 0) : minute(cutoff);
  const netFlow30m = current - baseline;
  if (!Number.isFinite(netFlow30m) || (!auction && data?.code !== code)) throw new Error('缺少同一时点资金流');

  const price = +f[3], amount = +f[37] * 10000, volume = +f[36] * 100;
  if (!(Number.isFinite(price) && price > 0)) throw new Error('无有效成交价');
  let vwap = +f[51];
  if (!(vwap > 0) && volume > 0) vwap = amount / volume;
  if (!(vwap > 0) && auction) vwap = price;
  if (!(Number.isFinite(vwap) && vwap > 0)) throw new Error('无有效成交均价');
  return { price, bid1: +f[9], ask1: +f[19], amount, vwap,
    limitUpPrice: +f[47], limitDownPrice: +f[48], netFlow30m };
}

function fixtures(input) {
  const data = JSON.parse(fs.existsSync(input) ? fs.readFileSync(input, 'utf8') : input);
  const rows = data.quotes || data;
  return Array.isArray(rows) ? rows : rows.code ? [rows] :
    Object.entries(rows).map(([code, row]) => ({ ...row, code }));
}

async function run() {
  const { values: args } = parseArgs({ options: Object.fromEntries(
    ['point', 'now', 'data-dir', 'quote-fixture'].map(k => [k, { type: 'string' }])) });
  const { point, now } = args;
  const fixture = args['quote-fixture'];
  const dir = path.resolve(args['data-dir'] || process.env.TSTOCK_DATA_DIR || DATA_DIR);
  if ((now || fixture) && dir.toLowerCase() === DATA_DIR.toLowerCase()) throw new Error('模拟采集须隔离数据目录');
  if (!['14:30','14:40','14:50','09:25','09:30','09:35','10:00'].includes(point)) throw new Error('无效时点');
  if (now && (!/(Z|[+-]\d\d:\d\d)$/.test(now) || !Number.isFinite(Date.parse(now))))
    throw new Error('--now 需提供带时区的 ISO 时间');
  const clock = () => now ? Date.parse(now) : Date.now();
  const day = todayStr(new Date(clock()));
  const signalDate = point.startsWith('14') ? day : prevTradeDay(day);
  const cutoff = Date.parse(day + 'T' + point + ':00+08:00');
  const inWindow = () => clock() >= cutoff && clock() <= cutoff + 180000;
  function miss(reason, code) {
    const folder = path.join(dir, 'intraday_paper', signalDate);
    fs.mkdirSync(folder, { recursive: true });
    const line = JSON.stringify({ signalDate, point, code, observedAt: stamp(clock()), reason });
    fs.appendFileSync(path.join(folder, '_missed.jsonl'), line + '\n');
    console.error(line);
    process.exitCode = 1;
  }
  if (!isTradeDay(day) || !inWindow()) return miss('非交易日或错过采集窗口，禁止补造');
  let codes, quotes;
  try {
    codes = pool(dir, signalDate);
    quotes = fixture && fixtures(fixture);
    if (!codes.length && quotes) codes = quotes.map(q => q.code);
  } catch (err) { return miss(err.message); }
  // At 14:30 the parallel tail scan may not yet have published its dated picks.
  while (!codes.length && !now && !fixture && point === '14:30' && clock() < cutoff + 170000) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    try { codes = pool(dir, signalDate); } catch (err) { return miss(err.message); }
  }
  if (!codes.length) return miss('无对应交易日候选');
  await Promise.all(codes.map(async code => {
    try {
      const quote = quotes ? quotes.find(q => q.code === code) : await liveQuote(code, cutoff, clock());
      if (!quote || !inWindow()) throw new Error('行情缺失或超时');
      const row = { sourceAt: stamp(cutoff), flowStart: stamp(cutoff - 1800000), flowEnd: stamp(cutoff),
        ...quote, code, signalDate, point };
      const result = spawnSync(python, ['-m', 'backend.intraday_capture', ...(now ? ['--now', now] : [])], {
        cwd: PROJECT_ROOT, env: { ...process.env, TSTOCK_DATA_DIR: dir, PYTHONUTF8: '1' },
        input: JSON.stringify(row), encoding: 'utf8', windowsHide: true, timeout: 15000,
      });
      if (result.error) throw result.error;
      if (result.status) throw new Error(result.stderr.trim().split('\n').pop());
      console.log(result.stdout.trim());
    } catch (err) { miss(err.message, code); }
  }));
}

module.exports = { liveQuote };
if (require.main === module) run().catch(err => { console.error(err.message); process.exitCode = 1; });
