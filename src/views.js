// 网页视图管理（Electron WebContentsView 路径，P1-1）
//
// 背景：`<webview>` 是 Electron 官方明确不推荐的遗留 API，项目为它写了三处补偿 hack
// （合成鼠标移出、display:none 节流、6 个活跃上限休眠）。这里用 Electron 30+ 稳定的
// WebContentsView（本项目 Electron 45，见 node_modules/electron/electron.d.ts 的
// `class WebContentsView extends View`）替代：
//   - 每个标签一个 WebContentsView，挂在 win.contentView 下；
//   - 只有"当前显示的标签"挂在 contentView 上（等价于原来的 display:none 隐藏），
//     其余视图保留在内存里（等价于原来的 <webview> 隐式隐藏），超出上限由渲染层销毁；
//   - 视图不在宿主 DOM 里，隐藏即不接收事件，原来的 sendMouseLeave hack 不再需要。
//
// 与旧实现的边界保持一致：不给 guest 任何 preload / Node 能力；
// window.open 交给 setWindowOpenHandler → 应用内新标签；导航只允许 http/https；
// 快捷键（w/r/n/1-9）由 bindGuestShortcuts 转回渲染层。
//
// 坐标：渲染层上报的是页面 CSS px（与窗口内容区 DIP 一致）；窗口缩放（Ctrl+±）时
// CSS px 与 DIP 会不一致，这里按 zoomFactor 折算，避免视图错位。

const { WebContentsView } = require('electron');
const { buildCleanUA } = require('./user-agent');
const { bindGuestShortcuts } = require('./shortcuts');

// 同时存活的视图上限（与渲染层 MAX_LIVE_WEBVIEWS 一致，作为主进程侧兜底）
const MAX_LIVE_VIEWS = 6;

function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const x = Math.round(Number(rect.x));
  const y = Math.round(Number(rect.y));
  const width = Math.round(Number(rect.width));
  const height = Math.round(Number(rect.height));
  if (![x, y, width, height].every(Number.isFinite)) return null;
  return { x, y, width: Math.max(0, width), height: Math.max(0, height) };
}

class ViewManager {
  /**
   * @param {object} deps
   * @param {(url: string) => boolean} deps.isOpenable 只允许 http/https
   * @param {(win, payload: {tabId: string, type: string, [key: string]: any}) => void} deps.emit 事件回传
   * @param {(contents) => void} deps.bindDevtools 开发调试快捷键
   */
  constructor({ isOpenable, emit, bindDevtools }) {
    this.isOpenable = isOpenable || (() => false);
    this.emit = emit || (() => {});
    this.bindDevtools = bindDevtools || (() => {});
    this.views = new Map(); // tabId → { view, win, lastActiveAt }
    this.activeId = null;
    this.boundTimer = null;
    this.pendingBounds = null;
  }

  #newView(win) {
    const view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        sandbox: true,
        webSecurity: true,
        // 后台标签要有节流：隐藏视图不渲染，但定时器/动画仍会跑
        backgroundThrottling: true,
      },
    });
    view.setBackgroundColor('#ffffff');
    const wc = view.webContents;
    wc.setUserAgent(buildCleanUA(wc.getUserAgent()));

    // 页面内 window.open / target=_blank → 不弹新窗口，改为应用内新标签
    wc.setWindowOpenHandler(({ url }) => {
      if (this.isOpenable(url)) this.emit({ type: 'open-tab', url });
      return { action: 'deny' };
    });
    // 站内点击只能跳到 http/https
    wc.on('will-navigate', (event, url) => {
      if (!this.isOpenable(url)) event.preventDefault();
    });
    wc.on('before-input-event', (event, input) => this.bindDevtools(wc, event, input));
    // 与 <webview> 路径等价的应用级快捷键（Cmd/Ctrl + W/R/N/1-9）：
    // 焦点在原生视图里时事件不会冒泡到外壳窗口，必须在这里转回渲染层。
    // 复用 src/shortcuts.js 的同一份规则（含"F 留给网页自己"的例外），不重复实现。
    bindGuestShortcuts(win, wc);
    return view;
  }

  #wireEvents(tabId, view) {
    const wc = view.webContents;
    const send = (type, payload = {}) => this.emit({ tabId, type, ...payload });
    wc.on('did-start-loading', () => send('did-start-loading'));
    wc.on('did-stop-loading', () => send('did-stop-loading'));
    wc.on('did-navigate', (_e, url) => send('did-navigate', { url }));
    wc.on('did-navigate-in-page', (_e, url) => send('did-navigate-in-page', { url }));
    wc.on('page-title-updated', (_e, title) => send('page-title-updated', { title }));
    wc.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      send('did-fail-load', { errorCode, errorDescription, validatedURL, isMainFrame });
    });
    wc.on('render-process-gone', (_e, details) => send('crashed', { reason: details && details.reason }));
    wc.on('destroyed', () => {
      if (this.views.has(tabId)) this.views.delete(tabId);
    });
  }

  // 创建并显示一个标签视图（等价于旧的 attachWebview）
  attach(win, tabId, url, rect) {
    if (!win || win.isDestroyed()) throw new Error('窗口已关闭');
    if (!this.isOpenable(url)) throw new Error('只支持 http/https 链接');
    let entry = this.views.get(tabId);
    if (!entry) {
      const view = this.#newView(win);
      entry = { view, win, lastActiveAt: Date.now(), attached: false };
      this.views.set(tabId, entry);
      this.#wireEvents(tabId, view);
      // 视图必须先加入 contentView 再 loadURL，否则首帧尺寸拿不到
      win.contentView.addChildView(view);
      entry.attached = true;
      const bounds = this.#boundsFor(win, rect);
      if (bounds) view.setBounds(bounds);
      view.webContents.loadURL(url).catch((err) => {
        this.emit({ tabId, type: 'did-fail-load', errorCode: -2, errorDescription: err.message, validatedURL: url, isMainFrame: true });
      });
    } else {
      // 已存在（例如休眠后回来但视图还在）：只重新挂上并导航到最新地址
      entry.lastActiveAt = Date.now();
      win.contentView.addChildView(entry.view);
      entry.attached = true;
      const bounds = this.#boundsFor(win, rect);
      if (bounds) entry.view.setBounds(bounds);
      if (url && entry.view.webContents.getURL() !== url) {
        entry.view.webContents.loadURL(url).catch(() => {});
      }
    }
    this.activeId = tabId;
    this.enforceLimit(tabId);
    return { id: tabId };
  }

  // 窗口缩放/侧栏折叠后重新对齐（等价于旧 <webview> 的自动跟随布局）
  setBounds(win, tabId, rect) {
    const entry = this.views.get(tabId);
    if (!entry || !win || win.isDestroyed()) return false;
    const bounds = this.#boundsFor(win, rect);
    if (!bounds) return false;
    // 合帧：一次事件循环里多次 setBounds 只应用最后一次
    this.pendingBounds = bounds;
    if (this.boundTimer) return true;
    this.boundTimer = setImmediate(() => {
      this.boundTimer = null;
      const next = this.pendingBounds;
      this.pendingBounds = null;
      if (!next || !win || win.isDestroyed()) return;
      for (const [, item] of this.views) {
        if (item.win === win) item.view.setBounds(next);
      }
    });
    return true;
  }

  show(win, tabId, rect) {
    const entry = this.views.get(tabId);
    if (!entry || !win || win.isDestroyed()) return false;
    win.contentView.addChildView(entry.view);
    entry.attached = true;
    const bounds = this.#boundsFor(win, rect);
    if (bounds) entry.view.setBounds(bounds);
    entry.lastActiveAt = Date.now();
    this.activeId = tabId;
    return true;
  }

  // 隐藏（等价于 display:none）：从 contentView 摘掉，视图仍保留在内存里
  hideAll(win) {
    if (!win || win.isDestroyed()) return;
    for (const [, entry] of this.views) {
      if (entry.win !== win) continue;
      try {
        win.contentView.removeChildView(entry.view);
      } catch {
        /* 已经不在 contentView 里 */
      }
      entry.attached = false;
    }
    this.activeId = null;
  }

  detach(tabId) {
    const entry = this.views.get(tabId);
    if (!entry) return false;
    this.views.delete(tabId);
    if (this.activeId === tabId) this.activeId = null;
    try {
      if (entry.win && !entry.win.isDestroyed()) entry.win.contentView.removeChildView(entry.view);
    } catch {
      /* 忽略 */
    }
    try {
      entry.view.webContents.destroy();
    } catch {
      /* 已销毁 */
    }
    return true;
  }

  // 工具栏/快捷键命令
  command(tabId, cmd) {
    const entry = this.views.get(tabId);
    if (!entry) return { ok: false, reason: 'not-attached' };
    const wc = entry.view.webContents;
    try {
      if (cmd === 'back') {
        if (wc.navigationHistory && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        else if (wc.canGoBack()) wc.goBack();
        return { ok: true };
      }
      if (cmd === 'reload') {
        wc.reload();
        return { ok: true };
      }
      if (cmd === 'focus') {
        wc.focus();
        return { ok: true };
      }
      if (cmd === 'open-devtools') {
        wc.toggleDevTools();
        return { ok: true };
      }
      return { ok: false, reason: 'unknown-command' };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  }

  // 测试专用：向当前激活的原生视图注入一次按键，用来验证"焦点在网页里也能用应用快捷键"。
  // 只用 webContents.sendInputEvent（与真实按键同一条 before-input-event 路径）；
  // 由 main.js 在 DOCVAULT_E2E_HOOKS=1 时才注册 IPC，正常运行不可达。
  testKey({ key, modifiers = [] } = {}) {
    const entry = this.activeId ? this.views.get(this.activeId) : null;
    if (!entry) return { ok: false, reason: 'no-active-view' };
    const wc = entry.view.webContents;
    try {
      wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers });
      wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers });
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  }

  // 状态：是否可后退、当前地址、是否已就绪（渲染层工具条用）
  state(tabId) {
    const entry = this.views.get(tabId);
    if (!entry) return null;
    const wc = entry.view.webContents;
    let canGoBack = false;
    try {
      canGoBack = wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack();
    } catch {
      canGoBack = false;
    }
    return { url: wc.getURL(), canGoBack, loading: wc.isLoading(), attached: entry.attached === true };
  }

  // 存活的视图数（渲染层据此执行休眠上限；这里兜底强制上限）
  liveIds() {
    return [...this.views.keys()];
  }

  enforceLimit(keepId) {
    const ids = [...this.views.keys()];
    if (ids.length <= MAX_LIVE_VIEWS) return;
    const victims = ids
      .filter((id) => id !== keepId)
      .sort((a, b) => (this.views.get(a).lastActiveAt || 0) - (this.views.get(b).lastActiveAt || 0))
      .slice(0, ids.length - MAX_LIVE_VIEWS);
    for (const id of victims) this.detach(id);
  }

  destroyAll() {
    for (const id of [...this.views.keys()]) this.detach(id);
  }

  #boundsFor(win, rect) {
    const bounds = normalizeRect(rect);
    if (!bounds) return null;
    // 页面缩放下 CSS px 与 DIP 不一致：按 zoomFactor 折算
    const zoom = win.webContents.getZoomFactor ? win.webContents.getZoomFactor() : 1;
    if (!zoom || zoom === 1) return bounds;
    return {
      x: Math.round(bounds.x * zoom),
      y: Math.round(bounds.y * zoom),
      width: Math.round(bounds.width * zoom),
      height: Math.round(bounds.height * zoom),
    };
  }
}

module.exports = { ViewManager, MAX_LIVE_VIEWS };