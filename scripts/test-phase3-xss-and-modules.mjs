import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { escapeHtml, parseInlineBold } from '../src/services/utils.js';
import { getChartLegendItems, getChartStatItems, chartLegendHTML, chartStat } from '../src/services/chart.js';
import * as authApi from '../src/services/authApi.js';
import * as backendApi from '../src/services/backendApi.js';
import * as api from '../src/services/api.js';

function walkJsx(dir, acc = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsx(full, acc);
    else if (/\.(jsx?|tsx?)$/.test(ent.name)) acc.push(full);
  }
  return acc;
}

test('前端组件与视图层已彻底清零 dangerouslySetInnerHTML', () => {
  const roots = [
    path.resolve('src/components'),
    path.resolve('src/views'),
    path.resolve('src/app'),
  ].filter((p) => fs.existsSync(p));
  const hits = [];
  for (const r of roots) {
    for (const file of walkJsx(r)) {
      const content = fs.readFileSync(file, 'utf8');
      if (content.includes('dangerouslySetInnerHTML')) {
        hits.push(path.relative(process.cwd(), file));
      }
    }
  }
  assert.deepEqual(hits, [], `仍存在 dangerouslySetInnerHTML: ${hits.join(', ')}`);
});

test('parseInlineBold 与 escapeHtml 严格将恶意 HTML 标签降级为纯文本', () => {
  const payload = '支撑 <b>12.34</b> <img src=x onerror=alert(1)> <script>evil()</script>';
  const segs = parseInlineBold(payload);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs[0], { text: '支撑 ', bold: false });
  assert.deepEqual(segs[1], { text: '12.34', bold: true });
  assert.equal(segs[2].bold, false);
  assert.ok(segs[2].text.includes('<img src=x onerror=alert(1)>'));

  const escaped = escapeHtml('<script>"a"&\'b\'</script>');
  assert.equal(escaped, '&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;');
});

test('getChartLegendItems / getChartStatItems 输出纯数据数组且旧版 HTML 出口转义恶意字符', () => {
  const stock = {
    p: 'rt',
    price: 10.5,
    prevClose: 10.0,
    cost: 10.2,
    vr: 1.5,
    _k: {
      rt: {
        kind: 'line',
        min: {
          prev: 10.0,
          pts: [{ price: 10.5, avg: 10.3, vol: 1200 }],
        },
      },
    },
    _rtSignals: { benchName: '<img src=x onerror=alert(1)>', alphaPct: 1.2 },
    _distRadar: { badge: '<b>警惕</b>', color: '#dc2626', level: 'danger' },
  };
  const legendItems = getChartLegendItems(stock);
  assert.ok(Array.isArray(legendItems) && legendItems.length >= 5);
  assert.ok(legendItems.every((it) => typeof it.label === 'string' && typeof it.color === 'string'));

  const statItems = getChartStatItems(stock);
  assert.ok(Array.isArray(statItems) && statItems.length >= 3);
  assert.ok(statItems.every((it) => typeof it.label === 'string' && typeof it.value === 'string'));

  const legacyLegendHtml = chartLegendHTML(stock);
  assert.ok(!legacyLegendHtml.includes('<img '), 'chartLegendHTML 必须转义外部字段中的原始标签');
  assert.ok(legacyLegendHtml.includes('&lt;img '));

  const legacyStatHtml = chartStat(stock);
  assert.ok(!legacyStatHtml.includes('<img '), 'chartStat 必须转义外部字段中的原始标签');
});

test('authApi.js 与 backendApi.js 已独立拆分并由 api.js 100% 兼容再导出', () => {
  const expectedAuth = [
    'STOCK_API_BASE',
    'AUTH_LAST_USER_KEY',
    'getAuthToken',
    'setAuthToken',
    'clearAuthToken',
    'authHeaders',
    'fetchAuthStatus',
    'postSetupOwner',
    'postLoginWithProof',
    'postLogout',
  ];
  for (const name of expectedAuth) {
    assert.ok(name in authApi, `authApi 缺少导出 ${name}`);
    assert.equal(api[name], authApi[name], `api.${name} 与 authApi.${name} 引用不一致`);
  }

  const expectedBackend = [
    'resolveUrl',
    'fetchT',
    'fetchStockDiagnosis',
    'fetchLimitUpPool',
    'fetchStrategyPerf',
    'triggerStrategySnapshot',
    'fetchIgnitionPool',
    'fetchUserVault',
    'saveUserVault',
    'fetchCoachReview',
  ];
  for (const name of expectedBackend) {
    assert.ok(name in backendApi, `backendApi 缺少导出 ${name}`);
    assert.equal(api[name], backendApi[name], `api.${name} 与 backendApi.${name} 引用不一致`);
  }
});

test('data/latest.json 已完成瘦身压缩且核心运行字段完整', () => {
  const p = path.resolve('data/latest.json');
  const stat = fs.statSync(p);
  assert.ok(stat.size < 512 * 1024, `data/latest.json 体积应 < 512KB，当前 ${(stat.size / 1024).toFixed(1)}KB`);
  const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.ok(Array.isArray(parsed.candidates));
  assert.ok(Array.isArray(parsed.steady));
  assert.ok(Array.isArray(parsed.tail));
  assert.ok(parsed.env && typeof parsed.env === 'object');
  assert.ok(parsed.counts && typeof parsed.counts === 'object');
  assert.ok(Array.isArray(parsed.recommendations) && parsed.recommendations.length <= 20);
  assert.equal(parsed.archiveFile, 'latest_archive.json');
});
