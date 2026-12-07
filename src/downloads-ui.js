// 下载面板的纯逻辑（无 DOM）：体积格式化、状态文案、进度百分比、列表结构签名。
//
// 为什么单独抽出来：shell.js 里的下载面板要"进度推送只更新对应行、结构变化才重建"，
// 判定依据（结构签名）与文案生成都是纯函数，抽出来才能脱离 Electron 直接单测
// （见 test/downloads-ui.test.js）。UMD 写法：主进程里 require，渲染层挂 window。

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DownloadsUi = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function formatSize(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  function stateText(entry) {
    if (entry.state === 'progressing') {
      const done = formatSize(entry.received);
      const total = formatSize(entry.total);
      return total ? `下载中 ${done} / ${total}` : `下载中 ${done}`;
    }
    if (entry.state === 'completed') return `已完成 · ${formatSize(entry.received) || '已保存'}`;
    if (entry.state === 'cancelled') return '已取消';
    return '下载失败';
  }

  // 进度百分比；总大小未知时返回 null（界面用不定进度条）
  function percentOf(entry) {
    if (!entry || !(entry.total > 0)) return null;
    return `${Math.min(100, Math.round((entry.received / entry.total) * 100))}%`;
  }

  // 列表结构签名：只有签名变化（增删、状态切换、可打开状态变化、顺序变化）才需要重建行。
  // 进度推进不改变签名 → 只更新进度条宽度与状态文字。
  function structureOf(list) {
    if (!Array.isArray(list)) return '';
    return list
      .map((entry) => `${entry.id}:${entry.state}:${entry.exists ? 1 : 0}`)
      .join('|');
  }

  // 正在下载的条数（用于按钮高亮与角标）
  function activeCount(list) {
    if (!Array.isArray(list)) return 0;
    return list.filter((entry) => entry.state === 'progressing').length;
  }

  return { formatSize, stateText, percentOf, structureOf, activeCount };
});