// 渲染进程：标签页与 webview 管理
//
// 只负责"打开/切换/关闭网页"，收藏数据的增删改在 library.js。
// 第一个标签是固定的「文档库」列表页，其余标签各对应一个 <webview>。
// 隐藏标签用 display:none（配合主进程的后台节流），未激活的页面不渲染。

(function () {
  'use strict';

  const Icons = window.Icons;
  // DOM 工厂与格式化工具来自 src/ui-kit.js（与 library.js / Android 端共用同一份实现）
  const { el, clear, hostOf } = window.UiKit;
  // 下载面板的纯逻辑（体积/文案/百分比/结构签名）：见 src/downloads-ui.js
  const DlUi = window.DownloadsUi;

  const dom = {};
  const tabs = [];
  let libraryTab = null;
  let activeTab = null;
  let lib = { folders: [], docs: [] };

  const docsById = () => new Map(lib.docs.map((doc) => [doc.id, doc]));

  // ==================== 标签页 ====================
  function createLibraryTab() {
    const label = el('span', { class: 'tab-label', text: '文档库' });
    const tabEl = el('div', { class: 'tab tab-fixed active', role: 'tab', tabindex: '0', title: '收藏列表（固定标签）' }, [
      el('span', { class: 'tab-icon' }, [Icons.node('book')]),
      label,
    ]);
    tabEl.addEventListener('click', () => activate(libraryTab));
    tabEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        activate(libraryTab);
      }
    });

    libraryTab = { kind: 'library', id: 'library', title: '文档库', tabEl, viewEl: dom.libraryView, webview: null };
    tabs.push(libraryTab);
    dom.tabbar.append(tabEl);
  }

  // 同时存活的 webview 上限。每个 <webview> 都是一个完整的渲染进程，
  // 不设上限的话开几十个标签会把内存吃满、整个程序发卡。
  // 超出上限时把最久没用的网页标签"休眠"（销毁 guest、释放内存），切回来自动重新加载。
  const MAX_LIVE_WEBVIEWS = 6;

  // ==================== 网页承载方式（P1-1） ====================
  // 'webview'（默认）：<webview> 元素挂在 DOM 里，由宿主 CSS 控制显隐；
  // 'wcv'：Electron WebContentsView，原生视图由主进程挂在窗口上，按内容区矩形定位。
  // 两条路径的对外行为（打开/切换/休眠/标题/地址/加载态）保持一致，见 src/views.js。
  let USE_WCV = false;
  // 原生视图永远盖在页面之上：弹窗/下载面板打开时先把视图藏起来，关掉再显示
  let viewPaused = false;

  function viewRectOf(item) {
    const rect = item.viewEl.getBoundingClientRect();
    return {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }

  function attachView(item) {
    if (!USE_WCV || item.live) return;
    item.live = true;
    item.loadbar.hidden = false;
    window.api
      .viewAttach({ id: item.id, url: item.currentUrl || item.url, rect: viewRectOf(item) })
      .then((result) => {
        if (result && result.state) applyViewState(item, result.state);
      })
      .catch((err) => {
        item.live = false;
        item.loadbar.hidden = true;
        showLoadError(item, {
          errorDescription: err.message,
          errorCode: -2,
          validatedURL: item.currentUrl || item.url,
        });
      });
  }

  function detachView(item) {
    if (!USE_WCV || !item.live) return;
    window.api.viewDetach(item.id).catch(noop);
    item.live = false;
    item.ready = false;
    item.loadbar.hidden = true;
    item.tabEl.classList.remove('busy');
  }

  function applyViewState(item, state) {
    if (!state) return;
    item.ready = true;
    item.canGoBack = state.canGoBack === true;
    if (state.url) {
      item.currentUrl = state.url;
      item.tabEl.title = state.url;
    }
    if (activeTab === item) updateToolbar();
  }

  function showView(item) {
    if (!USE_WCV || !item || item.kind !== 'web') return;
    // 先隐藏其它视图，再显示当前这层（等价于旧的 display:none 切换）
    window.api.viewHideAll().catch(noop);
    if (!item.live) {
      attachView(item);
      return;
    }
    window.api.viewShow({ id: item.id, rect: viewRectOf(item) }).catch(noop);
    window.api.viewCommand(item.id, 'focus').catch(noop);
    window.api
      .viewState(item.id)
      .then((state) => applyViewState(item, state))
      .catch(noop);
  }

  function hideAllViews() {
    if (USE_WCV) window.api.viewHideAll().catch(noop);
  }

  // 原生视图不跟随布局：窗口缩放、侧栏折叠、标签切换后都要按内容区矩形重新定位
  function syncBounds() {
    if (!USE_WCV || viewPaused) return;
    if (!activeTab || activeTab.kind !== 'web' || !activeTab.live) return;
    window.api.viewBounds(activeTab.id, viewRectOf(activeTab)).catch(noop);
  }

  // 弹窗/下载面板会盖在内容区上：wcv 模式下这些界面打开时先隐藏原生视图
  function setViewPaused(next) {
    if (!USE_WCV) return;
    if (next === viewPaused) return;
    viewPaused = next;
    if (viewPaused) hideAllViews();
    else if (activeTab && activeTab.kind === 'web') showView(activeTab);
  }

  function watchOverlays() {
    if (!USE_WCV) return;
    const targets = [document.getElementById('modalRoot'), document.getElementById('dlPanel')].filter(Boolean);
    const sync = () => {
      const blocked = targets.some((node) => node && !node.hidden);
      setViewPaused(blocked);
    };
    const observer = new MutationObserver(sync);
    for (const node of targets) observer.observe(node, { attributes: true, attributeFilter: ['hidden'] });
    sync();
  }

  // 主进程推上来的网页事件（wcv 模式）
  function dispatchViewEvent(payload) {
    if (!payload || !payload.tabId) return;
    const item = tabs.find((tab) => tab.id === payload.tabId);
    if (!item || !item.handleViewEvent) return;
    item.handleViewEvent(payload);
  }

  function createWebTab({ url, title, docId }) {
    // webview 惰性创建：首次激活才挂载加载（见 attachWebview / detachWebview）
    const loadbar = el('div', { class: 'loadbar', hidden: true });
    const errorBox = el('div', { class: 'view-error', hidden: true });
    const viewEl = el('div', { class: 'view webview-wrap' }, [loadbar, errorBox]);

    const label = el('span', { class: 'tab-label', text: title || hostOf(url) });
    const tabEl = el('div', { class: 'tab', role: 'tab', tabindex: '0', title: url }, [
      el('span', { class: 'tab-icon' }, [Icons.node('globe')]),
      label,
      el('button', { class: 'tab-close', type: 'button', title: '关闭标签' }, [Icons.node('close')]),
    ]);

    const item = {
      kind: 'web',
      id: `web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      title: title || hostOf(url),
      url,
      currentUrl: url,
      docId: docId || null,
      ready: false,
      lastActiveAt: 0,
      tabEl,
      viewEl,
      webview: null,
      live: false, // wcv 模式：主进程里是否已有对应的原生视图
      canGoBack: false,
      loadbar,
      errorBox,
      label,
    };

    tabEl.addEventListener('click', (event) => {
      if (event.target.closest('.tab-close')) {
        event.stopPropagation();
        closeTab(item);
        return;
      }
      activate(item);
    });
    tabEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        activate(item);
      }
    });

    // ---- 网页事件（webview 创建时才绑定） ----
    const bindWebviewEvents = (webview) => {
    webview.addEventListener('dom-ready', () => {
      item.ready = true;
      updateToolbar();
    });

    webview.addEventListener('did-start-loading', () => {
      item.loadbar.hidden = false;
      tabEl.classList.add('busy');
      if (!errorBox.hidden) errorBox.hidden = true; // 重试时先收起错误页
    });

    webview.addEventListener('did-stop-loading', () => {
      item.loadbar.hidden = true;
      tabEl.classList.remove('busy');
      updateToolbar();
    });

    const syncUrl = (event) => {
      if (!event || !event.url) return;
      item.currentUrl = event.url;
      tabEl.title = event.url;
      if (activeTab === item) updateToolbar();
    };
    webview.addEventListener('did-navigate', (event) => {
      syncUrl(event);
      saveSession(); // 页内跳转后锁定，恢复时要回到跳转后的地址
    });
    webview.addEventListener('did-navigate-in-page', (event) => {
      syncUrl(event);
      saveSession();
    });

    webview.addEventListener('page-title-updated', (event) => {
      const pageTitle = (event.title || '').trim();
      if (!pageTitle) return;
      if (item.docId) {
        // 标题还是自动占位时，用网页真实标题补全一次；标签文字仍跟随库里的标题，保持稳定
        const doc = docsById().get(item.docId);
        if (doc && doc.titleAuto) {
          window.api.autoTitle(item.docId, pageTitle).then(Library.absorb).catch(() => {});
        }
        return;
      }
      item.title = pageTitle;
      item.label.textContent = pageTitle;
      tabEl.title = item.currentUrl;
      scheduleRelayout();
      saveSession();
    });

    webview.addEventListener('did-fail-load', (event) => {
      if (event.isMainFrame === false) return;
      if (event.errorCode === -3) return; // -3 = ABORTED，通常是用户主动打断，忽略
      showLoadError(item, event);
    });
    };
    item.bindWebviewEvents = bindWebviewEvents;

    // wcv 模式：主进程把 webContents 事件转成同样的语义推过来。
    // 处理逻辑与上面的 webview 监听保持一致（标题/地址/加载态/错误页）。
    item.handleViewEvent = (payload) => {
      switch (payload.type) {
        case 'did-start-loading':
          item.loadbar.hidden = false;
          tabEl.classList.add('busy');
          if (!errorBox.hidden) errorBox.hidden = true;
          break;
        case 'did-stop-loading':
          item.loadbar.hidden = true;
          tabEl.classList.remove('busy');
          item.ready = true;
          window.api
            .viewState(item.id)
            .then((state) => applyViewState(item, state))
            .catch(noop);
          break;
        case 'did-navigate':
        case 'did-navigate-in-page':
          if (payload.url) {
            item.currentUrl = payload.url;
            tabEl.title = payload.url;
            if (activeTab === item) updateToolbar();
          }
          saveSession();
          break;
        case 'page-title-updated': {
          const pageTitle = (payload.title || '').trim();
          if (!pageTitle) break;
          if (item.docId) {
            const doc = docsById().get(item.docId);
            if (doc && doc.titleAuto) {
              window.api.autoTitle(item.docId, pageTitle).then(Library.absorb).catch(() => {});
            }
            break;
          }
          item.title = pageTitle;
          item.label.textContent = pageTitle;
          tabEl.title = item.currentUrl;
          scheduleRelayout();
          saveSession();
          break;
        }
        case 'did-fail-load':
          if (payload.isMainFrame === false) break;
          if (payload.errorCode === -3) break; // ABORTED：用户主动打断
          // 失败的视图先拆掉，让 HTML 错误页露出来（原生视图会盖住它）
          detachView(item);
          showLoadError(item, payload);
          break;
        case 'crashed':
          detachView(item);
          showLoadError(item, { errorDescription: '页面进程异常退出', errorCode: -1, validatedURL: item.currentUrl });
          break;
        default:
          break;
      }
    };

    tabs.push(item);
    scheduleRelayout();
    saveSession();
    dom.tabbar.append(tabEl);
    dom.content.append(viewEl);
    return item;
  }

  function showLoadError(item, event) {
    const url = event.validatedURL || item.currentUrl;
    clear(item.errorBox);
    item.errorBox.append(
      el('span', { class: 'err-icon' }, [Icons.node('alert')]),
      el('h2', { text: '页面加载失败' }),
      el('p', { text: `${event.errorDescription || '未知错误'}（${event.errorCode}）` }),
      el('p', { text: url }),
      el('div', { class: 'err-actions' }, [
        el('button', {
          class: 'btn-primary',
          type: 'button',
          text: '重试',
          onclick: () => {
            item.errorBox.hidden = true;
            if (USE_WCV) {
              attachView(item);
              return;
            }
            try {
              item.webview.reload();
            } catch {
              item.webview.setAttribute('src', url);
            }
          },
        }),
        el('button', {
          class: 'btn-ghost',
          type: 'button',
          text: '用浏览器打开',
          onclick: () => window.api.openExternal(url).catch((err) => Library.toast(err.message, true)),
        }),
        el('button', {
          class: 'btn-ghost',
          type: 'button',
          text: '复制链接',
          onclick: () =>
            window.api.copyText(url).then(() => Library.toast('链接已复制')).catch((err) => Library.toast(err.message, true)),
        }),
      ])
    );
    item.errorBox.hidden = false;
    item.loadbar.hidden = true;
    item.tabEl.classList.remove('busy');
    if (activeTab === item) updateToolbar();
  }

  // 网页里的悬浮卡片（文档信息之类）靠 hover 定时器弹出，mouseleave 时取消。
  // 但标签用 display:none 隐藏，Chromium 不会把 mouseleave 送给被隐藏的页面，
  // 于是「鼠标扫过标题→立刻切走」时定时器没人取消，卡片在幕后弹出；
  // 用户切回来一看——"我没碰它怎么弹了"。
  // 这里补一次"鼠标移出页面"：把合成指针挪到视口外，沿途的 mouseleave 会把
  // 所有 hover 定时器掐掉。注意不能用 sendInputEvent 的 mouseLeave——实测它
  // 不产生任何 DOM 事件；也不能挪到页面内某个点，那会唤醒别的悬浮 UI。
  function sendMouseLeave(tab) {
    if (!tab || tab.kind !== 'web' || !tab.webview) return;
    try {
      tab.webview.sendInputEvent({ type: 'mouseMove', x: -500, y: -500 });
    } catch {
      /* guest 未就绪时忽略 */
    }
  }

  // 惰性创建 webview：首次激活（或休眠后回来）才真正加载页面
  function attachWebview(item) {
    if (item.webview) return item.webview;
    const webview = document.createElement('webview');
    webview.setAttribute('src', item.currentUrl || item.url);
    // 允许 popup 才能让 window.open 走到主进程的 setWindowOpenHandler（改为应用内新标签）
    webview.setAttribute('allowpopups', '');
    item.webview = webview;
    item.viewEl.insertBefore(webview, item.loadbar);
    item.loadbar.hidden = false;
    item.bindWebviewEvents(webview);
    return webview;
  }

  // 休眠：销毁 guest 释放内存。标签、标题、当前链接都保留，切回来自动重载
  function detachWebview(item) {
    if (!item.webview) return;
    try {
      item.webview.remove();
    } catch {
      /* 忽略 */
    }
    item.webview = null;
    item.ready = false;
    item.loadbar.hidden = true;
    item.tabEl.classList.remove('busy');
  }

  // 超出上限时，把最久没激活的网页标签休眠掉
  function enforceLiveLimit() {
    const live = tabs.filter((t) => (USE_WCV ? t.live : t.webview));
    const excess = live.length - MAX_LIVE_WEBVIEWS;
    if (excess <= 0) return;
    live
      .filter((t) => t !== activeTab)
      .sort((a, b) => (a.lastActiveAt || 0) - (b.lastActiveAt || 0))
      .slice(0, excess)
      .forEach((t) => (USE_WCV ? detachView(t) : detachWebview(t)));
  }

  // ---- 标签溢出：不滚动、不显示滚动条；最早的隐藏，右上下拉按钮里找回 ----
  const TAB_GAP = 6;
  // 标签宽度缓存：tab → { label, width }（label 变了或窗口/字体变化时失效）
  const tabWidthCache = new Map();
  const invalidateTabWidths = () => tabWidthCache.clear();
  let overflowHidden = [];
  let overflowMenuEl = null;
  let overflowCleanup = null;
  let relayoutQueued = false;

  function scheduleRelayout() {
    if (relayoutQueued) return;
    relayoutQueued = true;
    requestAnimationFrame(() => {
      relayoutQueued = false;
      relayoutTabs();
    });
  }

  function closeOverflowMenu() {
    if (overflowCleanup) {
      overflowCleanup();
      overflowCleanup = null;
    }
    if (overflowMenuEl) {
      overflowMenuEl.remove();
      overflowMenuEl = null;
    }
  }

  function openOverflowMenu() {
    closeOverflowMenu();
    if (!overflowHidden.length) return;
    const menu = el('div', { class: 'select-menu tab-overflow-menu', role: 'listbox' });
    // 最近打开的排前面，方便点回
    for (const item of [...overflowHidden].reverse()) {
      const row = el('button', {
        class: 'select-menu-item',
        role: 'option',
        type: 'button',
        title: item.currentUrl || item.url,
        text: item.title,
      });
      row.addEventListener('click', () => {
        closeOverflowMenu();
        activate(item);
      });
      menu.append(row);
    }
    document.body.append(menu);
    const r = dom.tabOverflowBtn.getBoundingClientRect();
    menu.style.top = `${Math.round(r.bottom + 6)}px`;
    menu.style.left = `${Math.round(Math.max(8, r.right - menu.offsetWidth))}px`;
    overflowMenuEl = menu;

    // 关闭时机两条：
    // 1) 点菜单/按钮以外的地方（宿主 DOM 内）；
    // 2) 指针离开菜单+按钮区域一小段时间——点进网页（webview）不会给宿主
    //    发 pointerdown，"点外面关闭"对网页区无效，只能靠移开即关兜底。
    let leaveTimer = null;
    const cancel = () => {
      clearTimeout(leaveTimer);
      leaveTimer = null;
    };
    const arm = () => {
      clearTimeout(leaveTimer);
      leaveTimer = setTimeout(() => closeOverflowMenu(), 300);
    };
    const onAway = (event) => {
      if (event.target.closest('.tab-overflow-menu') || event.target.closest('#tabOverflowBtn')) return;
      closeOverflowMenu();
    };
    const cleanup = () => {
      clearTimeout(leaveTimer);
      document.removeEventListener('pointerdown', onAway, true);
      menu.removeEventListener('pointerenter', cancel);
      menu.removeEventListener('pointerleave', arm);
      dom.tabOverflowBtn.removeEventListener('pointerenter', cancel);
      dom.tabOverflowBtn.removeEventListener('pointerleave', arm);
    };
    overflowCleanup = cleanup;
    menu.addEventListener('pointerenter', cancel);
    menu.addEventListener('pointerleave', arm);
    dom.tabOverflowBtn.addEventListener('pointerenter', cancel);
    dom.tabOverflowBtn.addEventListener('pointerleave', arm);
    document.addEventListener('pointerdown', onAway, true);
    // 注意：这里不预启动计时。只有指针真的离开按钮/菜单区域才开始计时，
    // 否则指针停在按钮上不动菜单也会自己关。
  }

  function relayoutTabs() {
    closeOverflowMenu();
    for (const tab of tabs) tab.tabEl.classList.remove('tab-hidden');
    const web = tabs.filter((t) => t.kind === 'web');
    if (!web.length) {
      dom.tabOverflowBtn.hidden = true;
      overflowHidden = [];
      return;
    }

    // 宽度缓存：标签宽度只取决于标题文字（固定字号/内边距），标题不变就不用再量。
    // 每次重排都读 offsetWidth 会强制一次同步布局（E16），开/关标签、切视图都触发。
    // 缓存失效时机：标题变化（page-title-updated/库标题同步）、窗口/字体变化（见下方监听）。
    const widths = new Map();
    const needMeasure = [];
    for (const tab of tabs) {
      const cached = tabWidthCache.get(tab);
      if (cached && cached.label === tab.label.textContent) widths.set(tab, cached.width);
      else needMeasure.push(tab);
    }

    if (needMeasure.length) {
      // 量宽度期间禁止 flex 压缩，否则挤在一起时量到的是"被压扁的宽度"，
      // 排布结果就会偏；隐藏态宽度为 0，所以先全部显示再量
      dom.tabbar.classList.add('measuring');
      for (const tab of needMeasure) {
        const width = tab.tabEl.offsetWidth + TAB_GAP;
        widths.set(tab, width);
        tabWidthCache.set(tab, { label: tab.label.textContent, width });
      }
      dom.tabbar.classList.remove('measuring');
    }

    // 可用宽度就是标签区自身（下拉按钮是它的兄弟节点，不占它的宽度，不能再扣一次）
    const budget = dom.tabbar.clientWidth;

    // 固定标签与当前标签必占位；其余从最新往旧排：
    // 放得下按自然宽度放；只剩零头时宁可塞一个让它收缩显示（不整条藏起来，
    // 否则会出现"右边一大片空白却在隐藏标签"）；零头都不够才隐藏。
    const MIN_FIT = 96; // 再窄连标题都看不清，就不硬塞了
    const pick = () => {
      let used = libraryTab ? widths.get(libraryTab) : 0;
      if (activeTab && activeTab.kind === 'web') used += widths.get(activeTab);
      const hidden = [];
      for (const t of [...web].reverse()) {
        if (t === activeTab) continue;
        const w = widths.get(t);
        if (used + w <= budget) {
          used += w;
        } else if (used + MIN_FIT <= budget) {
          used = budget; // 塞进零头，靠 flex 收缩显示
        } else {
          hidden.push(t);
        }
      }
      return hidden.reverse();
    };

    const hidden = pick();
    for (const t of hidden) t.tabEl.classList.add('tab-hidden');
    overflowHidden = hidden;
    dom.tabOverflowBtn.hidden = hidden.length === 0;
    dom.tabOverflowCount.textContent = hidden.length ? String(hidden.length) : '';
  }

  function activate(item) {
    if (!item) return;
    activeTab = item;
    // 必须在隐藏之前发：display:none 之后 webContents 收不到输入事件。
    // wcv 模式下视图直接从窗口上摘掉、不接收事件，不需要这个补偿。
    if (!USE_WCV) {
      for (const tab of tabs) {
        if (tab !== item) sendMouseLeave(tab);
      }
    }
    for (const tab of tabs) {
      tab.tabEl.classList.toggle('active', tab === item);
      tab.viewEl.classList.toggle('active', tab === item);
    }
    updateToolbar();
    if (item.kind === 'web') {
      item.lastActiveAt = Date.now();
      if (USE_WCV) {
        showView(item);
      } else {
        try {
          attachWebview(item);
          item.webview.focus();
        } catch {
          /* guest 还没准备好时忽略 */
        }
      }
    } else if (USE_WCV) {
      hideAllViews(); // 回到文档库列表：把网页视图全部摘下
    }
    enforceLiveLimit();
    item.tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    scheduleRelayout();
    saveSession();
  }

  // 恢复完成前不要保存：启动时 activate(文档库) 会先触发一次保存，
  // 那一次会把主进程里待恢复的会话覆盖成空。
  let sessionReady = false;

  // 把当前打开着的网页标签同步给主进程（仅内存），锁定/重建窗口时恢复。
  // 只在网页标签增删、切换、标题变化时调用。
  function saveSession() {
    if (!sessionReady) return;
    try {
      const list = tabs.filter((t) => t.kind === 'web');
      window.api.saveSession({
        tabs: list.map((t) => ({ url: t.currentUrl || t.url, title: t.title, docId: t.docId })),
        // 当前停在「文档库」标签时 indexOf 为 -1：原样上报，恢复时才能回到列表页。
        // 之前 Math.max(0, …) 把它抹成 0，锁定前明明看着列表，恢复后却跳进第一个网页
        activeIndex: list.indexOf(activeTab),
      });
    } catch {
      /* 忽略：状态同步失败不影响使用 */
    }
  }

  // 解锁/重建窗口后，把上次的标签页放回来（惰性加载，只有激活的那个真正打开）
  async function restoreSession() {
    let saved = null;
    try {
      saved = await window.api.getSession();
    } catch {
      // 读不到会话也不能把 sessionReady 永远锁在 false：之后开的标签就再也不会被保存
      sessionReady = true;
      return;
    }
    if (!saved || !Array.isArray(saved.tabs) || !saved.tabs.length) {
      sessionReady = true;
      return;
    }
    const restored = [];
    for (const tab of saved.tabs) {
      if (!tab || !tab.url) continue;
      restored.push(createWebTab({ url: tab.url, title: tab.title || hostOf(tab.url), docId: tab.docId || null }));
    }
    if (!restored.length) {
      // 存档里全是无效条目：也要放行后续保存，否则 sessionReady 永远为 false，
      // 之后开的标签在锁定/重建窗口时就再也不会有会话可恢复。
      sessionReady = true;
      return;
    }
    // -1 = 锁定前停在「文档库」列表页：恢复标签但保持列表页激活
    if (saved.activeIndex === -1) activate(libraryTab);
    else {
      const index = Math.min(Math.max(saved.activeIndex || 0, 0), restored.length - 1);
      activate(restored[index]);
    }
    sessionReady = true;
    Library.toast(`已恢复 ${restored.length} 个标签页`);
  }

  function closeTab(item) {
    if (!item || item.kind === 'library') return;
    const idx = tabs.indexOf(item);
    if (idx === -1) return;
    tabs.splice(idx, 1);
    tabWidthCache.delete(item);
    if (USE_WCV) detachView(item); // 原生视图由主进程销毁
    item.tabEl.remove();
    item.viewEl.remove(); // 移除 <webview> 会销毁对应 guest，链接与登录态仍留在 session 里
    if (activeTab === item) activate(tabs[Math.min(idx, tabs.length - 1)] || libraryTab);
    else {
      scheduleRelayout();
      saveSession();
    }
  }

  // 打开已收藏的文档（同一个文档只开一个标签）
  function openDoc(doc) {
    if (!doc) return;
    const existing = tabs.find((tab) => tab.docId === doc.id);
    if (existing) {
      activate(existing);
      return;
    }
    const item = createWebTab({ url: doc.url, title: doc.title, docId: doc.id });
    activate(item);
    window.api.touchDoc(doc.id).then(Library.absorb).catch(() => {});
  }

  // 打开一个普通链接（来自网页里的 window.open / target=_blank）
  function openUrl(url, title) {
    if (!url) return;
    const existing = tabs.find((tab) => tab.kind === 'web' && tab.currentUrl === url);
    if (existing) {
      activate(existing);
      return;
    }
    activate(createWebTab({ url, title: title || hostOf(url), docId: null }));
  }

  // ==================== 网页工具条 ====================
  function updateToolbar() {
    const isWeb = activeTab && activeTab.kind === 'web';
    dom.webtoolbar.hidden = !isWeb;
    if (!isWeb) return;

    const url = activeTab.currentUrl || activeTab.url;
    dom.addr.textContent = url;
    dom.addr.title = url;

    let canGoBack = false;
    if (USE_WCV) {
      canGoBack = activeTab.canGoBack === true;
    } else {
      try {
        canGoBack = activeTab.ready && activeTab.webview.canGoBack();
      } catch {
        canGoBack = false;
      }
    }
    dom.navBack.disabled = !canGoBack;
  }

  function bindToolbar() {
    dom.navBack.addEventListener('click', () => {
      if (!activeTab || activeTab.kind !== 'web') return;
      if (USE_WCV) {
        window.api.viewCommand(activeTab.id, 'back').catch(noop);
        return;
      }
      try {
        activeTab.webview.goBack();
      } catch {
        /* 忽略 */
      }
    });

    dom.navReload.addEventListener('click', () => {
      if (!activeTab || activeTab.kind !== 'web') return;
      if (USE_WCV) {
        window.api.viewCommand(activeTab.id, 'reload').catch(noop);
        return;
      }
      try {
        activeTab.webview.reload();
      } catch {
        /* 忽略 */
      }
    });

    dom.navCopy.addEventListener('click', () => {
      if (!activeTab || activeTab.kind !== 'web') return;
      const url = activeTab.currentUrl || activeTab.url;
      window.api.copyText(url).then(() => Library.toast('链接已复制')).catch((err) => Library.toast(err.message, true));
    });

    dom.navExternal.addEventListener('click', () => {
      if (!activeTab || activeTab.kind !== 'web') return;
      const url = activeTab.currentUrl || activeTab.url;
      window.api.openExternal(url).catch((err) => Library.toast(err.message, true));
    });
  }

  // 库里标题变化时，同步更新对应标签的文字
  function syncTabLabels() {
    const map = docsById();
    for (const tab of tabs) {
      if (!tab.docId) continue;
      const doc = map.get(tab.docId);
      if (doc && doc.title !== tab.title) {
        tab.title = doc.title;
        tab.label.textContent = doc.title;
      }
    }
  }

  // ==================== 下载 ====================
  let dlItems = [];

  const dlStateText = (entry) => DlUi.stateText(entry);

  function dlAction(icon, title, onClick) {
    return el('button', { class: 'icon-btn', type: 'button', title, 'aria-label': title, onclick: onClick }, [
      Icons.node(icon),
    ]);
  }

  // 下载面板增量更新：进度推送（默认 300ms 一次）只改对应行的进度条宽度与状态文字，
  // 只有"列表结构真的变了"（新增/完成/取消/清除、顺序变化）才整表重建。
  const dlRows = new Map(); // id → { row, meta, fill }
  let dlStructure = null; // 列表结构签名，null 表示需要重建

  const dlStructureOf = (list) => DlUi.structureOf(list);
  const dlPercent = (entry) => DlUi.percentOf(entry);

  function buildDownloadRow(entry) {
    const ops = el('div', { class: 'dl-ops' });
    if (entry.state === 'progressing') {
      ops.append(dlAction('close', '取消下载', () => window.api.downloadsCancel(entry.id).catch(noop)));
    } else if (entry.exists) {
      ops.append(dlAction('folderOpen', '在访达中显示', () => window.api.downloadsReveal(entry.id).catch(noop)));
      ops.append(dlAction('external', '打开文件', () => window.api.downloadsOpen(entry.id).catch((err) => Library.toast(err.message, true))));
    }

    const meta = el('span', { class: `dl-meta${entry.state === 'interrupted' ? ' dl-state-err' : ''}`, text: dlStateText(entry) });
    const row = el('div', { class: 'dl-item', title: entry.path || entry.filename }, [
      el('span', { class: 'dl-name', text: entry.filename }),
      ops,
      meta,
    ]);

    let fill = null;
    if (entry.state === 'progressing') {
      const bar = el('div', { class: 'dl-bar' }, [el('i')]);
      fill = bar.firstElementChild;
      const percent = dlPercent(entry);
      if (percent) fill.style.width = percent;
      else bar.classList.add('indeterminate');
      row.append(bar);
    }
    return { row, meta, fill };
  }

  function rebuildDownloads() {
    dlRows.clear();
    clear(dom.dlList);
    if (dlItems.length === 0) {
      dom.dlList.append(el('p', { class: 'dl-empty', text: '还没有下载记录' }));
      return;
    }
    for (const entry of dlItems) {
      const parts = buildDownloadRow(entry);
      dlRows.set(entry.id, parts);
      dom.dlList.append(parts.row);
    }
  }

  function renderDownloads(all) {
    if (Array.isArray(all)) dlItems = all;
    const active = DlUi.activeCount(dlItems);
    dom.dlBtn.classList.toggle('active', active > 0);
    dom.dlBadge.hidden = active === 0;
    dom.dlBadge.textContent = active > 1 ? String(active) : '';

    const signature = dlStructureOf(dlItems);
    if (signature !== dlStructure) {
      dlStructure = signature;
      rebuildDownloads();
      return;
    }

    // 结构没变：进度条推进只改宽度/文字，不动 DOM 结构
    for (const entry of dlItems) {
      const parts = dlRows.get(entry.id);
      if (!parts) continue;
      const text = dlStateText(entry);
      if (parts.meta.textContent !== text) parts.meta.textContent = text;
      if (parts.fill) {
        const percent = dlPercent(entry);
        if (percent) parts.fill.style.width = percent;
      }
    }
  }

  const noop = () => {};

  function toggleDownloads(show) {
    const next = typeof show === 'boolean' ? show : dom.dlPanel.hidden;
    dom.dlPanel.hidden = !next;
    dom.dlBtn.setAttribute('aria-expanded', String(next));
    if (next) {
      window.api
        .downloadsList()
        .then(renderDownloads)
        .catch(noop);
    }
  }

  function bindDownloads() {
    dom.dlBtn = document.getElementById('dlBtn');
    dom.dlBadge = document.getElementById('dlBadge');
    dom.dlPanel = document.getElementById('dlPanel');
    dom.dlList = document.getElementById('dlList');
    dom.dlClear = document.getElementById('dlClear');

    dom.dlBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleDownloads();
    });
    dom.dlPanel.addEventListener('click', (event) => event.stopPropagation());
    dom.dlClear.addEventListener('click', () => {
      window.api
        .downloadsClear()
        .then(renderDownloads)
        .catch((err) => Library.toast(err.message, true));
    });
    document.addEventListener('click', () => {
      if (!dom.dlPanel.hidden) toggleDownloads(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !dom.dlPanel.hidden) toggleDownloads(false);
    });

    window.api.onDownloadsChanged(renderDownloads);
    window.api.onDownloadDone(({ filename }) => Library.toast(`已下载 ${filename}`));
    window.api.onDownloadFailed(({ filename }) => Library.toast(`${filename} 下载失败`, true));
    window.api
      .downloadsList()
      .then(renderDownloads)
      .catch(noop);
  }

  // ==================== 侧栏折叠 ====================
  const SIDEBAR_KEY = 'docvault.sidebarCollapsed';

  // 折叠/展开切换的动画计时器（样式见 shell.css 的 .sidebar-switch）
  let sidebarAnimTimer = null;

  function setSidebarCollapsed(collapsed, { persist = true } = {}) {
    const changed = dom.app.classList.contains('collapsed') !== collapsed;
    dom.app.classList.toggle('collapsed', collapsed);
    // 宽度是即时切换的（只触发一次布局与一次 webview resize）；
    // 「手感」由 180ms 的 transform/opacity 动画提供，不逐帧改宽度。
    if (changed) {
      dom.app.classList.add('sidebar-switch');
      clearTimeout(sidebarAnimTimer);
      sidebarAnimTimer = setTimeout(() => dom.app.classList.remove('sidebar-switch'), 200);
    }
    dom.collapseBtn.title = collapsed ? '展开侧栏' : '折叠侧栏';
    dom.collapseBtn.setAttribute('aria-label', dom.collapseBtn.title);
    dom.collapseBtn.setAttribute('aria-expanded', String(!collapsed));
    if (persist) {
      try {
        localStorage.setItem(SIDEBAR_KEY, collapsed ? '1' : '0');
      } catch {
        /* 隐私模式等场景下写不了，忽略 */
      }
    }
    scheduleRelayout(); // 侧栏宽度变化会改变标签区可用宽度
    scheduleBoundsSync(); // wcv 模式：内容区宽度变了，原生视图要跟着挪
  }

  // 一下帧对齐原生视图（侧栏切换是即时的，布局已在同一轮完成）
  function scheduleBoundsSync() {
    if (!USE_WCV) return;
    requestAnimationFrame(() => syncBounds());
  }

  function bindSidebar() {
    dom.app = document.querySelector('.app');
    dom.collapseBtn = document.getElementById('collapseBtn');
    dom.collapseBtn.addEventListener('click', () => {
      setSidebarCollapsed(!dom.app.classList.contains('collapsed'));
    });

    let stored = null;
    try {
      stored = localStorage.getItem(SIDEBAR_KEY);
    } catch {
      /* 忽略 */
    }
    setSidebarCollapsed(stored === '1', { persist: false });
  }

  // ==================== 快捷键 ====================
  function handleShortcut(key) {
    if (key === 'n') {
      Library.addDocDialog({ folderId: null });
    } else if (key === 'f') {
      activate(libraryTab);
      // 侧栏收起时搜索框不可见，先展开再聚焦，否则键盘聚焦会落空
      if (dom.app.classList.contains('collapsed')) setSidebarCollapsed(false);
      Library.focusSearch();
    } else if (key === 'w') {
      if (activeTab && activeTab.kind === 'web') closeTab(activeTab);
    } else if (key === 'r') {
      if (!activeTab || activeTab.kind !== 'web') return;
      if (USE_WCV) {
        if (activeTab.live) window.api.viewCommand(activeTab.id, 'reload').catch(noop);
      } else if (activeTab.webview) {
        try {
          activeTab.webview.reload();
        } catch {
          /* 忽略 */
        }
      }
    } else if (/^[1-9]$/.test(key)) {
      const target = tabs[Number(key) - 1];
      if (target) activate(target);
    }
  }

  function onModKey(event) {
    if (!event.metaKey && !event.ctrlKey) return;
    const key = String(event.key || '').toLowerCase();
    if (!/^([1-9]|w|n|f|r)$/.test(key)) return;
    // 网页标签里 Cmd/Ctrl+F 归网页自己（页内查找），应用不抢；
    // 文档库界面里则聚焦左侧搜索框。
    if (key === 'f' && activeTab && activeTab.kind === 'web') return;
    event.preventDefault();
    handleShortcut(key);
  }

  // ==================== 启动 ====================
  function cacheDom() {
    dom.tabbar = document.getElementById('tabbar');
    dom.content = document.getElementById('content');
    dom.libraryView = document.getElementById('libraryView');
    dom.webtoolbar = document.getElementById('webtoolbar');
    dom.addr = document.getElementById('addr');
    dom.navBack = document.getElementById('navBack');
    dom.navReload = document.getElementById('navReload');
    dom.tabOverflowBtn = document.getElementById('tabOverflowBtn');
    dom.tabOverflowCount = document.getElementById('tabOverflowCount');
    dom.navCopy = document.getElementById('navCopy');
    dom.navExternal = document.getElementById('navExternal');
  }

  async function boot() {
    // 先亮骨架屏：数据层与页面加载并行时不再白屏（见 main.js startUnlocked）
    document.body.classList.add('booting');
    // 启动打点（性能测量脚本 scripts/bench-ui.js 读取；不影响功能）
    window.__bootMarks = { skeletonAt: performance.now() };
    cacheDom();
    Icons.hydrate(document);
    bindSidebar();
    bindDownloads();
    createLibraryTab();
    activate(libraryTab);
    bindToolbar();
    document.addEventListener('keydown', onModKey);
    // 桌面端菜单在系统菜单栏里（macOS 屏幕顶部 / Windows 窗口顶部），窗口内那条只给 Android 用
    document.body.classList.add('has-native-menu');
    window.api.onMenuAction((id) => {
      if (id === 'reveal-data') {
        window.api.revealDataFile().catch((err) => Library.toast(err.message, true));
      } else if (id === 'reset') {
        Library.resetDialog();
      } else if (id === 'export-encrypted') {
        Library.exportEncryptedDialog();
      } else if (id === 'import-encrypted') {
        Library.importEncryptedDialog();
      } else if (id === 'vault-enroll') {
        Library.vaultEnrollWizard();
      } else if (id === 'vault-tokens') {
        Library.vaultTokensDialog();
      } else if (id === 'vault-disable') {
        Library.vaultDisableDialog();
      } else if (id === 'about') {
        Library.aboutDialog();
      }
    });
    dom.tabOverflowBtn.addEventListener('click', () => (overflowMenuEl ? closeOverflowMenu() : openOverflowMenu()));
    window.addEventListener('resize', () => {
      // 窗口尺寸变化可能改变标签的自然宽度（字号缩放等），缓存先作废
      invalidateTabWidths();
      scheduleRelayout();
    });
    // 标签区宽度变化的兜底来源（按钮显隐、动作区变化等都可能改变可用宽度）
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(scheduleRelayout).observe(dom.tabbar);
    }
    // 字体加载完成前量到的宽度会偏小，加载后作废缓存重量一次
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => {
        invalidateTabWidths();
        scheduleRelayout();
      }).catch(() => {});
    }

    // 切到别的应用时同理：把 hover 定时器掐掉，回来不会看到"无故弹出"的卡片
    window.addEventListener('blur', () => {
      for (const tab of tabs) sendMouseLeave(tab);
    });

    // 主进程拦截到网页弹窗 → 在应用内开新标签
    window.api.onOpenTab((url) => openUrl(url));

    // 网页承载方式：默认 webview；主进程可用 DOCVAULT_VIEW_MODE=wcv 切到 WebContentsView
    try {
      USE_WCV = (await window.api.viewMode()) === 'wcv';
    } catch {
      USE_WCV = false;
    }
    if (USE_WCV) {
      window.api.onViewEvent(dispatchViewEvent);
      watchOverlays();
      // 原生视图不跟随布局：窗口缩放后按内容区重新对齐
      window.addEventListener('resize', () => requestAnimationFrame(syncBounds));
      if (typeof ResizeObserver === 'function') {
        new ResizeObserver(() => requestAnimationFrame(syncBounds)).observe(dom.content);
      }
    }
    // 网页标签获得焦点时，快捷键由主进程转发过来
    window.api.onShortcut((key) => handleShortcut(key));

    // 两条链并行：库数据（IPC → 索引 → 首屏渲染）与会话恢复（只依赖 session:get）。
    // 恢复出来的标签先用会话里存的标题，库数据到达后 onLibrary → syncTabLabels 补齐。
    try {
      await Promise.all([
        Library.init({
          openDoc,
          showLibrary: () => activate(libraryTab),
          onLibrary: (snapshot) => {
            lib = snapshot;
            syncTabLabels();
          },
        }),
        restoreSession(),
      ]);
    } finally {
      // 无论成功与否都要撤掉骨架屏，否则读库失败时界面会一直停在占位状态
      document.body.classList.remove('booting');
      if (window.__bootMarks) window.__bootMarks.interactiveAt = performance.now();
    }
  }

  // 窗口卸载前通知主进程销毁原生视图（wcv 模式）
  window.addEventListener('beforeunload', () => {
    if (USE_WCV) hideAllViews();
  });

  boot();
})();