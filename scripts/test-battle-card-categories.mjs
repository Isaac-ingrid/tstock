import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  STOCK_CATEGORIES,
  CATEGORY_META,
  resolveStockCategory,
  resolveStockTier,
  applyStockCategory,
} from '../src/services/utils.js';

test('resolveStockCategory 准确区分 长线 / 短线 / 尾盘 且不破坏 70/30 资金分层', () => {
  assert.deepEqual(STOCK_CATEGORIES, ['long', 'short', 'tail']);
  assert.equal(CATEGORY_META.long.label, '长线');
  assert.equal(CATEGORY_META.short.label, '短线');
  assert.equal(CATEGORY_META.tail.label, '尾盘');

  // 长线识别（含历史「稳健」标记）
  assert.equal(resolveStockCategory({ code: '002050', tier: 'long', poolTag: '稳健' }), 'long');
  assert.equal(resolveStockCategory({ code: '600519', poolTag: '长线' }), 'long');
  assert.equal(resolveStockTier({ code: '002050', tier: 'long' }), 'long');

  // 短线识别（含起爆/抄底等主线策略）
  assert.equal(resolveStockCategory({ code: '605128', tier: 'short', poolTag: '短线' }), 'short');
  assert.equal(resolveStockCategory({ code: '300001', strategyTag: '起爆' }), 'short');
  assert.equal(resolveStockTier({ code: '605128', tier: 'short' }), 'short');

  // 尾盘识别（pool 尾盘标记、尾盘策略、或活跃尾盘隔夜仓）
  assert.equal(resolveStockCategory({ code: '002100', tier: 'short', strategyTag: '尾盘' }), 'tail');
  assert.equal(resolveStockCategory({ code: '002101', planStrategy: 'tail' }), 'tail');
  assert.equal(resolveStockCategory({ code: '002102', isTailActive: true }), 'tail');
  assert.equal(resolveStockCategory({ code: '002103', ignitionMeta: { strategy: 'tail' } }), 'tail');
  assert.equal(resolveStockTier({ code: '002100', strategyTag: '尾盘' }), 'short');
});

test('applyStockCategory 支持长线/短线/尾盘无残留切换', () => {
  const base = { code: '002100', name: '测试标的', tier: 'short', poolTag: '短线', strategyTag: '尾盘', planStrategy: 'tail', ignitionMeta: { strategy: 'tail' } };

  const asTail = applyStockCategory(base, 'tail');
  assert.equal(resolveStockCategory(asTail), 'tail');
  assert.equal(asTail.poolTag, '尾盘');
  assert.equal(asTail.tier, 'short');

  const asLong = applyStockCategory(asTail, 'long');
  assert.equal(resolveStockCategory(asLong), 'long');
  assert.equal(resolveStockTier(asLong), 'long');
  assert.equal(asLong.poolTag, '长线');
  assert.equal(asLong.strategyTag, '');
  assert.equal(asLong.ignitionMeta?.strategy, 'long');

  const asShort = applyStockCategory(asLong, 'short');
  assert.equal(resolveStockCategory(asShort), 'short');
  assert.equal(resolveStockTier(asShort), 'short');
  assert.equal(asShort.poolTag, '短线');

  // 保留非尾盘策略标如「起爆」在转入尾盘再转回短线时不丢或合理清理
  const ignStock = { code: '300111', strategyTag: '起爆', planStrategy: 'ignition' };
  const ignToTail = applyStockCategory(ignStock, 'tail');
  assert.equal(resolveStockCategory(ignToTail), 'tail');
  assert.equal(ignToTail.strategyTag, '起爆');
});

test('BattleCardGrid 与 ConsoleSection 符合无嵌套按钮、右上角移除、就地展开与分类筛选契约', () => {
  const gridSrc = fs.readFileSync(path.resolve('src/components/BattleCardGrid.jsx'), 'utf8');
  const consoleSrc = fs.readFileSync(path.resolve('src/components/ConsoleSection.jsx'), 'utf8');

  // 不得再使用 <div role="button"> 包裹内部按钮
  assert.equal(gridSrc.includes('role="button"'), false, 'BattleCardGrid 不应再使用 div[role="button"] 包裹卡片');
  assert.ok(gridSrc.includes('bc-card-surface-btn'), '应使用平级全卡点击按钮打开详情抽屉');
  assert.ok(gridSrc.includes('bc-remove-btn'), '卡片右上角应包含移除按钮');
  assert.ok(gridSrc.includes('aria-expanded={isInlineExpanded}'), '展开按钮应绑定 aria-expanded');
  assert.ok(gridSrc.includes('skipConfirm: !hasPos'), '自选观察直删、持仓需二次确认');
  assert.ok(consoleSrc.includes('onRemoveStock={onRemoveStock}'), 'ConsoleSection 应将 onRemoveStock 传入 BattleCardGrid');
  assert.ok(consoleSrc.includes("tierFilter === 'tail'"), 'ConsoleSection 工具栏应支持尾盘筛选');
});
