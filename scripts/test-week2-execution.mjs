import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { computeOneRSizing } from '../src/services/positionSizing.js';

const require = createRequire(import.meta.url);
const { steadyGate, readPlanEnv } = require('../选股引擎/steady.js');
const { shortZone } = require('../选股引擎/plan.js');

test('steady requires every numeric gate, short uses the rounded PIT pullback anchor', () => {
  const bars = Array.from({ length: 80 }, () => ({ open: 10, close: 10, high: 10.1, low: 9.9, amount: 1.5e8 }));
  assert.equal(steadyGate(bars, 200).passedHardGate, true);
  assert.equal(steadyGate(bars, null).passedHardGate, false);
  assert.equal(steadyGate(bars.slice(1), 300).passedHardGate, false);
  assert.ok(steadyGate(bars.map(b => ({ ...b, amount: 1e8 })), 300).eligibilityReasons.includes('AMOUNT20'));
  assert.ok(steadyGate(bars.map(b => ({ ...b, high: 11 })), 300).eligibilityReasons.includes('AMP20'));
  const falling = bars.map((b, i) => ({ ...b, close: 11 - i / 50 }));
  for (const key of ['CLOSE_MA60', 'MA20', 'MA60_SLOPE']) {
    assert.ok(steadyGate(falling, 300).eligibilityReasons.includes(key));
  }
  assert.deepEqual(shortZone(10), { buyLo: 9.79, buyHi: 9.94 });
  assert.deepEqual(shortZone(12.5), { buyLo: 12.24, buyHi: 12.43 });
});

test('steady rejects incomplete bars and tolerates a corrupt plan', t => {
  const bars = Array.from({length: 80}, () => ({open: 10, high: 10.1, low: 9.9, close: 10, vol: 200000}));
  assert.ok(steadyGate(bars, 200).passedHardGate);
  for (const input of [[], bars.slice(1), ...[{open: 0}, {vol: undefined}, {close: NaN}]
    .map(change => [...bars.slice(1), {...bars[0], ...change}])]) {
    const gate = steadyGate(input, 200);
    assert.equal(gate.passedHardGate, false);
    assert.ok(!Object.values(gate).some(Number.isNaN));
  }
  const dir = mkdtempSync(join(tmpdir(), 'steady-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'plan.json');
  assert.equal(readPlanEnv(file), null);
  writeFileSync(file, '{');
  assert.equal(readPlanEnv(file), null);
  writeFileSync(file, JSON.stringify({env: {level:'WARN'}}));
  assert.deepEqual(readPlanEnv(file), {level:'WARN'});
});

test('production risk distance and L1 lot sizing use trailing ATR and half R', () => {
  const stock = { code: '600001', planStrategy: 'steady', category: 'long', price: 10, stopPrice: 9.7,
    _ks: Array.from({length: 15}, () => ({ close: 10, high: 11, low: 9 })) };
  const sized = computeOneRSizing({ stock, totalAssets: 100000, entryPrice: 10, stopPrice: 9.7,
    availableCash: 100000, sentiment: {riskValve: 'GREEN', rotationGate: {fiveState: 'BROAD_RALLY'}},
    trustGates: {steady: {tier: 'L1', recR: 0.5}} });
  assert.equal(sized.effectiveR, .5);
  assert.equal(sized.effRiskDistPct, 10);
  assert.equal(sized.recommendedShares, 700);
});

test('PerfPage renders a new replay and an old payload with no extension fields', t => {
  const dir = mkdtempSync(join(tmpdir(), 'perf-week2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { transformSync } = require('next/dist/compiled/babel/core');
  const source = readFileSync(new URL('../src/views/PerfPage.jsx', import.meta.url), 'utf8');
  const result = transformSync(source, { babelrc: false, configFile: false,
    presets: [require('next/dist/compiled/babel/preset-react')],
    plugins: [require('next/dist/compiled/babel/plugin-transform-modules-commonjs')] });
  const exports = {};
  const deps = { react: React, '../services/api.js': { loadLocalTrackedCodes: () => [] },
    '../services/risk.js': { SYSTEM_VIOLATION_TAGS: new Set() },
    '../services/utils.js': { f2: n => Number(n).toFixed(2) },
    '../components/ReconciliationCard.jsx': () => null,
    '../components/board/boardShared.jsx': { BoardStockActions: () => null } };
  new Function('exports', 'require', result.code)(exports, name => deps[name] ?? require(name));
  const file = new URL('../data/historical_replay_ledger.json', import.meta.url);
  const archived = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const base = { ok: true, records: [], actualTradingDays: 680 };
  const missed = { ...base, records: [{ id: 'unfilled-1', strategy: 'ignition', code: '600001', name: '竞价测试',
    signalDate: '2026-12-15', refPrice: 10, retLatest: 88.88, contractEval: {
      fillStatus: 'UNFILLED_POST_AUCTION', netReturnPct: 88.88, entryPrice: 123.45 } }] };
  const htmlMissed = renderToStaticMarkup(React.createElement(exports.default,
    { initialData: { historicalReplay: missed } }));
  assert.doesNotMatch(htmlMissed, /undefined/);
  assert.match(htmlMissed, /09:30 竞价确认后未成交/);
  assert.doesNotMatch(htmlMissed, /88\.88%|入 ¥123\.45/);
  const fixture = { ...base, ...archived, records: (archived.records || []).slice(0, 30), researchProxy: true };
  writeFileSync(join(dir, 'fixture.json'), JSON.stringify(fixture));
  for (const historicalReplay of [base, JSON.parse(readFileSync(join(dir, 'fixture.json')))]) {
    const html = renderToStaticMarkup(React.createElement(exports.default, { initialData: { historicalReplay } }));
    assert.match(html, /当前口径/);
    if (historicalReplay.optimizationComparison?.core2Shadow) assert.match(html, /Core-2/);
    if (historicalReplay.researchProxy) assert.match(html, /研究代理/);
  }
});
