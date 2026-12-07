/**
 * 下载面板纯逻辑测试（下载进度增量更新的判定依据）
 *
 * 关键不变量：
 * - 进度推进不改变"结构签名"（否则每 300ms 都会整表重建，增量更新就失效了）；
 * - 增删/状态切换/可打开状态变化/顺序变化必须改变签名；
 * - 总大小未知时不给出百分比（界面用不定进度条）。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const ui = require('../src/downloads-ui');

const entry = (over = {}) => ({
  id: 'dl_1',
  filename: 'report.pdf',
  state: 'progressing',
  received: 0,
  total: 0,
  exists: false,
  ...over,
});

test('structureOf：进度推进不改变签名（增量更新成立的前提）', () => {
  const before = ui.structureOf([entry({ received: 100, total: 1000 })]);
  const after = ui.structureOf([entry({ received: 900, total: 1000 })]);
  assert.equal(before, after);
});

test('structureOf：新增/删除/状态切换/可打开状态变化/顺序变化都会改变签名', () => {
  const base = [entry()];
  assert.notEqual(ui.structureOf(base), ui.structureOf([...base, entry({ id: 'dl_2' })]));
  assert.notEqual(ui.structureOf(base), ui.structureOf([]));
  assert.notEqual(
    ui.structureOf(base),
    ui.structureOf([entry({ state: 'completed', exists: true })])
  );
  assert.notEqual(
    ui.structureOf([entry({ id: 'a' }), entry({ id: 'b' })]),
    ui.structureOf([entry({ id: 'b' }), entry({ id: 'a' })])
  );
  // exists 翻转（下载完成后文件可打开）也要重建行：按钮组变了
  assert.notEqual(
    ui.structureOf([entry({ state: 'completed', exists: false })]),
    ui.structureOf([entry({ state: 'completed', exists: true })])
  );
});

test('percentOf：有总大小时夹到 0–100%，未知总大小时返回 null', () => {
  assert.equal(ui.percentOf(entry({ received: 50, total: 200 })), '25%');
  assert.equal(ui.percentOf(entry({ received: 200, total: 200 })), '100%');
  assert.equal(ui.percentOf(entry({ received: 300, total: 200 })), '100%');
  assert.equal(ui.percentOf(entry({ received: 10, total: 0 })), null);
  assert.equal(ui.percentOf(null), null);
});

test('stateText：四种状态的文案', () => {
  assert.equal(ui.stateText(entry({ received: 1024, total: 2048 })), '下载中 1 KB / 2 KB');
  assert.equal(ui.stateText(entry({ received: 512 })), '下载中 512 B');
  assert.equal(ui.stateText(entry({ state: 'completed', received: 2 * 1024 * 1024 })), '已完成 · 2.0 MB');
  assert.equal(ui.stateText(entry({ state: 'cancelled' })), '已取消');
  assert.equal(ui.stateText(entry({ state: 'interrupted' })), '下载失败');
});

test('activeCount：只统计进行中的条目', () => {
  assert.equal(ui.activeCount([]), 0);
  assert.equal(ui.activeCount([entry(), entry({ id: 'b', state: 'completed' })]), 1);
  assert.equal(ui.activeCount(null), 0);
});
