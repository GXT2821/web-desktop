#!/usr/bin/env node
/**
 * 标签页生命周期端到端回归（P1-1 WebContentsView 迁移的门禁脚本）。
 *
 * 用法：
 *   node scripts/e2e-tabs.js                       # 默认 webview 模式
 *   DOCVAULT_VIEW_MODE=wcv node scripts/e2e-tabs.js # WebContentsView 模式
 *
 * 为什么需要它：现有的 e2e-vault / e2e-autounlock 只覆盖 U盾与数据迁移，不打开网页标签；
 * 而标签生命周期（打开/切换/加载态/休眠上限/关闭/会话恢复）正是 P1-1 改造的核心回归面。
 * 脚本自带一个本地 HTTP 服务（127.0.0.1，随机端口），不访问外网。
 *
 * 覆盖场景：
 *   1. 打开收藏文档 → 标签出现、地址栏显示 URL、加载结束（busy 消失）
 *   2. 再开一个 → 两个标签，切回第一个地址仍是第一条的 URL
 *   3. 连开 8 个 → 存活视图数不超过上限（wcv 查主进程，webview 数 DOM 元素）
 *   4. 关闭一个标签 → 标签数下降、视图数下降
 *   5. 页内点击链接 → 地址栏跟着变
 *   6. 重启应用 → 会话恢复出同样数量的标签
 *
 * 退出码 0 = 全部通过。任何一步失败都会打印具体步骤并以非 0 退出。
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '.tmp-e2e-tabs');
const DATA = path.join(ROOT, 'data');
const PORT_CDP = 9229;
const MODE = process.env.DOCVAULT_VIEW_MODE === 'wcv' ? 'wcv' : 'webview';
const MAX_LIVE = 6;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (s) => fs.writeSync(1, `[tabs:${MODE}] ${s}\n`);

let electronProc = null;
const sockets = new Set();
let server = null;
let baseUrl = '';

function cleanup() {
  for (const ws of sockets) {
    try { ws.close(); } catch { /* 忽略 */ }
  }
  sockets.clear();
  if (electronProc && !electronProc.killed) {
    try { electronProc.kill(); } catch { /* 忽略 */ }
  }
  if (server) {
    try { server.close(); } catch { /* 忽略 */ }
  }
}
function finish(code) {
  cleanup();
  setTimeout(() => process.exit(code), 300);
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });

// ---------- 本地站点 ----------

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const name = (req.url || '/').replace(/^\//, '').split('?')[0] || 'a';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const autoNav = name === 'auto'
        ? `<script>setTimeout(() => { location.href = '/after-auto'; }, 400);</script>`
        : '';
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>页面 ${name.toUpperCase()}</title></head>
<body style="font:16px system-ui;padding:24px">
<h1>页面 ${name.toUpperCase()}</h1>
<p id="mark">e2e-tabs</p>
<a id="next" href="/next-${name}">去下一页</a>
${autoNav}
</body></html>`);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
}

// ---------- 造数据 ----------

function seedLibrary(count) {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(DATA, { recursive: true });
  const docs = [];
  // 第一条专门用来验证"页内导航会让地址栏跟着变"（服务端 400ms 后自动跳转）
  docs.push({
    id: 'd_auto',
    title: '自动跳转页',
    url: `${baseUrl}/auto`,
    folderId: null,
    tags: [],
    note: '',
    star: false,
    titleAuto: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    openedAt: null,
    openCount: 0,
  });
  for (let i = 0; i < count; i += 1) {
    docs.push({
      id: `d_tab${i}`,
      title: `本地文档 ${i}`,
      url: `${baseUrl}/${String.fromCharCode(97 + (i % 26))}${i}`,
      folderId: null,
      tags: [],
      note: '',
      star: false,
      titleAuto: false,
      createdAt: Date.now() - i * 1000,
      updatedAt: Date.now() - i * 1000,
      openedAt: null,
      openCount: 0,
    });
  }
  fs.writeFileSync(
    path.join(DATA, 'library.json'),
    `${JSON.stringify({ version: 1, folders: [], docs }, null, 2)}\n`,
    { encoding: 'utf-8', mode: 0o600 }
  );
}

// ---------- CDP ----------

async function targets() {
  const res = await fetch(`http://127.0.0.1:${PORT_CDP}/json/list`);
  return res.json();
}

async function connectTo(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  sockets.add(ws);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0;
  const pending = new Map();
  ws.onclose = () => {
    for (const [, p] of pending) p.reject(new Error('target closed'));
    pending.clear();
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(`cdp: ${m.error.message}`));
      else if (m.result && m.result.exceptionDetails) {
        const d = m.result.exceptionDetails;
        p.reject(new Error(`page: ${(d.exception && d.exception.description) || d.text}`));
      } else p.resolve(m.result && m.result.result ? m.result.result.value : null);
    }
  };
  const evaluate = (expression) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('evaluate timeout'));
    }, 20000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
  });
  // 通用 CDP 调用（快捷键注入等）
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timeout`));
    }, 15000);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params }));
  });
  return { ws, evaluate, send };
}

async function connect(match) {
  const list = await targets();
  const page = list.find((t) => t.type === 'page' && t.url.includes(match));
  if (!page) throw new Error(`no target: ${match}`);
  return connectTo(page);
}

const IS_MAC = process.platform === 'darwin';

async function waitFor(fn, timeout = 25000, step = 150) {
  const end = Date.now() + timeout;
  let lastErr;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(step);
  }
  throw new Error(`waitFor timeout${lastErr ? `: ${lastErr.message}` : ''}`);
}

// ---------- 启动/关闭应用 ----------

async function launch() {
  const electronBin = require('electron');
  const env = {
    ...process.env,
    DOCVAULT_DATA_DIR: DATA,
    DOCVAULT_VIEW_MODE: MODE,
    // 只在 e2e 里打开按键注入通道（主进程据此注册 view:test-key）
    DOCVAULT_E2E_HOOKS: '1',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.DOCVAULT_LAUNCH_ARGS;
  const args = ['.', `--remote-debugging-port=${PORT_CDP}`];
  if (process.env.DOCVAULT_LAUNCH_ARGS) {
    args.push(...process.env.DOCVAULT_LAUNCH_ARGS.split(/\s+/).filter(Boolean));
  }
  electronProc = spawn(electronBin, args, { cwd: path.join(__dirname, '..'), env, stdio: 'ignore' });
  await waitFor(async () => {
    try { await targets(); return true; } catch { return null; }
  }, 40000);
  const shell = await connect('shell.html');
  await waitFor(() => shell.evaluate(`document.querySelector('.side-foot').textContent.includes('条记录')`), 40000);
  return shell;
}

function killApp() {
  if (electronProc && !electronProc.killed) {
    try { electronProc.kill(); } catch { /* 忽略 */ }
  }
  electronProc = null;
  for (const ws of sockets) {
    try { ws.close(); } catch { /* 忽略 */ }
  }
  sockets.clear();
}

// 已打开的网页标签数（不含固定的「文档库」标签）
const TAB_COUNT = `document.querySelectorAll('.tab:not(.tab-fixed)').length`;
// 存活视图数：wcv 查主进程，webview 数 DOM 元素（两种模式都要真的能数出来，不能恒为 0）
const LIVE_COUNT = `(async () => {
  let mode = 'webview';
  try { mode = await window.api.viewMode(); } catch { /* 按默认模式处理 */ }
  if (mode === 'wcv') {
    const ids = await window.api.viewLive();
    return Array.isArray(ids) ? ids.length : 0;
  }
  return document.querySelectorAll('webview').length;
})()`;

// 按文档 id 点开（比按下标稳：排序/分批渲染都不影响定位）
async function openDocById(shell, docId) {
  const ok = await shell.evaluate(`(() => {
    const card = document.querySelector('.doc-card[data-id="${docId}"]');
    if (!card) return false;
    card.click();
    return true;
  })()`);
  if (!ok) throw new Error(`找不到文档卡片 ${docId}（窗口化只渲染首屏，需滚动或减少初始文档数）`);
}

async function waitLoaded(shell, urlPart) {
  await waitFor(() => shell.evaluate(`(() => {
    const addr = document.getElementById('addr').textContent || '';
    const busy = document.querySelectorAll('.tab.busy').length;
    return addr.includes(${JSON.stringify(urlPart)}) && busy === 0;
  })()`));
}

async function main() {
  await startServer();
  log(`本地站点：${baseUrl}`);
  // 只放 8 条，保证全部落在首屏批次里（可被脚本直接点击）
  seedLibrary(8);

  let shell = await launch();
  log('应用已启动');

  // 1. 打开第一条（会自动跳转的页面）
  await openDocById(shell, 'd_auto');
  await waitFor(() => shell.evaluate(`${TAB_COUNT} === 1`));
  await waitLoaded(shell, '/auto');
  log('打开文档 → 标签与地址栏正确 ✓');

  // 2. 页内导航（服务端脚本 400ms 后跳转）→ 地址栏必须跟着变
  await waitFor(() => shell.evaluate(`(document.getElementById('addr').textContent || '').includes('/after-auto')`), 15000);
  log('页内导航 → 地址栏更新 ✓');

  // 3. 再开一个，切回第一个（此时地址是跳转后的地址）
  await openDocById(shell, 'd_tab0');
  await waitFor(() => shell.evaluate(`${TAB_COUNT} === 2`));
  await waitLoaded(shell, '/a0');
  await shell.evaluate(`document.querySelectorAll('.tab:not(.tab-fixed)')[0].click()`);
  await waitLoaded(shell, '/after-auto');
  log('切换标签 → 地址栏回到第一条（含页内跳转后的地址）✓');

  // 4. 连开 8 个 → 休眠上限
  const ids = ['d_tab1', 'd_tab2', 'd_tab3', 'd_tab4', 'd_tab5', 'd_tab6', 'd_tab7'];
  for (let i = 0; i < ids.length; i += 1) {
    await openDocById(shell, ids[i]);
    await waitFor(() => shell.evaluate(`${TAB_COUNT} === ${i + 3}`));
  }
  const live = await shell.evaluate(LIVE_COUNT);
  if (live > MAX_LIVE) throw new Error(`存活视图 ${live} 超过上限 ${MAX_LIVE}`);
  log(`开满 8 个标签 → 存活视图 ${live}（上限 ${MAX_LIVE}）✓`);

  // 5. 关闭一个标签
  await shell.evaluate(`(() => {
    const tab = document.querySelectorAll('.tab:not(.tab-fixed)')[0];
    tab.querySelector('.tab-close').click();
    return true;
  })()`);
  await waitFor(() => shell.evaluate(`${TAB_COUNT} === 8`));
  const liveAfter = await shell.evaluate(LIVE_COUNT);
  if (liveAfter > MAX_LIVE) throw new Error(`关闭后存活视图 ${liveAfter} 超过上限`);
  log(`关闭标签 → 剩 8 个，存活视图 ${liveAfter} ✓`);

  // 6. 重启 → 会话恢复
  await sleep(900); // 等会话防抖落盘（500ms）
  killApp();
  await sleep(600);
  shell = await launch();
  const restored = await waitFor(() => shell.evaluate(`${TAB_COUNT}`), 20000);
  if (restored !== 8) throw new Error(`会话恢复出的标签数 ${restored} != 8`);
  await waitLoaded(shell, '127.0.0.1');
  log('重启后会话恢复 8 个标签 ✓');

  // 7. wcv 专属：弹窗打开时原生视图必须让位（原生视图永远盖在 HTML 之上）
  if (MODE === 'wcv') {
    await shell.evaluate(`Library.aboutDialog()`);
    const paused = await waitFor(() => shell.evaluate(`window.api.viewLive().then(async (ids) => {
      const states = await Promise.all(ids.map((id) => window.api.viewState(id)));
      return states.filter((s) => s && s.attached).length === 0;
    })`), 8000);
    if (!paused) throw new Error('弹窗打开后原生视图仍然挂在窗口上（会盖住弹窗）');
    await shell.evaluate(`document.querySelector('.modal-backdrop').click()`);
    const resumed = await waitFor(() => shell.evaluate(`window.api.viewLive().then(async (ids) => {
      const states = await Promise.all(ids.map((id) => window.api.viewState(id)));
      return states.filter((s) => s && s.attached).length > 0;
    })`), 8000);
    if (!resumed) throw new Error('弹窗关闭后原生视图没有恢复');
    log('弹窗遮挡处理：视图隐藏/恢复 ✓');
  }

  // 8. 应用级快捷键（焦点在网页视图里）：Cmd/Ctrl+W 关标签、Cmd/Ctrl+1 回文档库
  if (MODE === 'wcv') {
    // 焦点在原生视图里时，Cmd/Ctrl+W、Cmd/Ctrl+1 必须仍然生效。
    // 注入方式：主进程 webContents.sendInputEvent（DOCVAULT_E2E_HOOKS=1 时才开这个通道），
    // 与真实按键同一条 before-input-event → bindGuestShortcuts → 渲染层 链路。
    // 不用 CDP Input.dispatchKeyEvent：实测它到不了 before-input-event（只有 keyUp 能过）。
    const tabsBeforeShortcut = await shell.evaluate(`${TAB_COUNT}`);
    const mod = IS_MAC ? 'meta' : 'control';

    // 先确认焦点视图是网页（Cmd+1 会切回文档库，必须从网页标签出发才有意义）
    await shell.evaluate(`document.querySelectorAll('.tab:not(.tab-fixed)')[0].click()`);
    await waitLoaded(shell, baseUrl);
    const keyResult = await shell.evaluate(`window.api.viewTestKey('1', [${JSON.stringify(mod)}])`);
    if (!keyResult || keyResult.ok !== true) throw new Error(`按键注入失败：${JSON.stringify(keyResult)}`);
    await waitFor(
      () => shell.evaluate(`document.querySelector('.tab-fixed').classList.contains('active')`),
      10000
    );
    log(`快捷键 ${IS_MAC ? 'Cmd' : 'Ctrl'}+1 → 切回文档库标签 ✓`);

    // Cmd/Ctrl+W 关闭当前标签
    await shell.evaluate(`document.querySelectorAll('.tab:not(.tab-fixed)')[0].click()`);
    await waitLoaded(shell, baseUrl);
    await shell.evaluate(`window.api.viewTestKey('w', [${JSON.stringify(mod)}])`);
    await waitFor(() => shell.evaluate(`${TAB_COUNT} === ${tabsBeforeShortcut - 1}`), 10000);
    log(`快捷键 ${IS_MAC ? 'Cmd' : 'Ctrl'}+W → 关闭当前标签（${tabsBeforeShortcut} → ${tabsBeforeShortcut - 1}）✓`);
  }

  log('标签生命周期 E2E 全部通过 ✅');
  finish(0);
}

main().catch((err) => {
  log(`FAIL: ${err && err.stack ? err.stack : err}`);
  finish(1);
});