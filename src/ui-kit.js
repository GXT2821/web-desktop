// 渲染层公共 UI 工具（图标、DOM 工厂、时间/域名格式化、localStorage 偏好）。
//
// 为什么单独抽出来：
//   - 这些工具被 library.js / shell.js /（Android 端）shell-mobile.js 共用，
//     以前由 library.js 挂到 window 上、别的文件按加载顺序去取，依赖是隐式的；
//     抽成显式模块后，谁用谁取，加载顺序也写进了 HTML。
//   - 全部是纯 DOM / 纯函数，不依赖 Electron。
//
// 约定：不提供 innerHTML 入口。外壳里所有内容都走 textContent，
// 这样文档标题/备注/网页标题等外部字符串永远无法变成 HTML。
// 唯一的 innerHTML 用法是图标：ICONS 里全是本文件内的静态 SVG 字面量。

(function () {
  'use strict';

  const ICONS = {
    search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.6-3.6"/>',
    close: '<path d="M18 6L6 18M6 6l12 12"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    folder: '<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h3.7l1.8 2.2h9A1.5 1.5 0 0 1 20.5 9.7v7.8A1.5 1.5 0 0 1 19 19H4.5A1.5 1.5 0 0 1 3 17.5z"/>',
    'folder-plus': '<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h3.7l1.8 2.2h9A1.5 1.5 0 0 1 20.5 9.7v7.8A1.5 1.5 0 0 1 19 19H4.5A1.5 1.5 0 0 1 3 17.5z"/><path d="M11.8 15.4v-4M9.8 13.4h4" stroke-width="1.5"/>',
    caret: '<path d="M6 9.5l6 6 6-6"/>',
    star: '<path d="M12 3.7l2.55 5.2 5.7.83-4.13 4.03.98 5.68L12 16.76l-5.1 2.68.98-5.68L3.75 9.73l5.7-.83z"/>',
    external: '<path d="M13.5 4.5H20v6.5"/><path d="M20 4.5l-8.5 8.5"/><path d="M18 14.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h3.5"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2.2"/><path d="M15 6.5V5.2A2.2 2.2 0 0 0 12.8 3H5.2A2.2 2.2 0 0 0 3 5.2v7.6A2.2 2.2 0 0 0 5.2 15h1.3"/>',
    edit: '<path d="M4 20h4l10.2-10.2-4-4L4 16z"/><path d="M14.2 5.8l4 4"/>',
    trash: '<path d="M4 7h16"/><path d="M10 11v5.5M14 11v5.5"/><path d="M6.5 7l.9 11.2A2 2 0 0 0 9.4 20h5.2a2 2 0 0 0 2-1.8L17.5 7"/><path d="M9.5 7V5.2A2.2 2.2 0 0 1 11.7 3h.6a2.2 2.2 0 0 1 2.2 2.2V7"/>',
    back: '<path d="M15 18.5l-6.5-6.5L15 5.5"/>',
    reload: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4.6V10h-5.4"/>',
    book: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H10v16H5.5A1.5 1.5 0 0 1 4 18.5z"/><path d="M10 4h8.5A1.5 1.5 0 0 1 20 5.5v13A1.5 1.5 0 0 1 18.5 20H10"/>',
    globe: '<circle cx="12" cy="12" r="8.2"/><path d="M3.8 12h16.4"/><ellipse cx="12" cy="12" rx="3.6" ry="8.2"/>',
    clock: '<circle cx="12" cy="12" r="8.2"/><path d="M12 7.4V12l3.2 2"/>',
    inbox: '<path d="M3.5 12.5h4l1 2.2h7l1-2.2h4"/><path d="M4.8 5.6h14.4l1.3 6.9v4.4a2 2 0 0 1-2 2H5.5a2 2 0 0 1-2-2v-4.4z"/>',
    alert: '<path d="M12 4.5l8.5 15h-17z"/><path d="M12 10v4"/><path d="M12 17.2v.1"/>',
    'book-open': '<path d="M12 6.6C10.2 5 7.9 4.4 4.5 4.5v12.6c3.4-.1 5.7.5 7.5 2.1 1.8-1.6 4.1-2.2 7.5-2.1V4.5C16.1 4.4 13.8 5 12 6.6z"/><path d="M12 6.6v12.6"/>',
    filter: '<path d="M4 6h16"/><path d="M7 12h10"/><path d="M10 18h4"/>',
    sidebar: '<rect x="3" y="4.6" width="18" height="14.8" rx="2.6"/><path d="M9.4 4.6v14.8"/>',
    download: '<path d="M12 4.2v10.2"/><path d="M7.8 10.4L12 14.6l4.2-4.2"/><path d="M4.6 17.6v1.2a1.8 1.8 0 0 0 1.8 1.8h11.2a1.8 1.8 0 0 0 1.8-1.8v-1.2"/>',
    folderOpen: '<path d="M3.2 8.2V6.4A1.6 1.6 0 0 1 4.8 4.8h3.5l1.7 2.1h7.4a1.6 1.6 0 0 1 1.6 1.6v.4"/><path d="M3.2 8.2h16.2l1.4 4.6a1.7 1.7 0 0 1-.6 1.9l-2.1 1.5a2 2 0 0 1-1.1.4H6.1a2 2 0 0 1-1.2-.4l-2-1.5a1.7 1.7 0 0 1-.6-2z"/>',
  };

  // 用 hasOwn 而不是直接取值：'__proto__'/'constructor' 之类在原型链上也能取到真值
  const svgMarkup = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${Object.hasOwn(ICONS, name) ? ICONS[name] : ''}</svg>`;

  function iconNode(name) {
    const template = document.createElement('template');
    template.innerHTML = svgMarkup(name);
    return template.content.firstElementChild;
  }

  // 把 HTML 里 <span data-icon="xx"> 的占位替换成真正的图标
  function hydrateIcons(root) {
    root.querySelectorAll('[data-icon]').forEach((holder) => {
      const name = holder.getAttribute('data-icon');
      if (!name || !Object.hasOwn(ICONS, name)) return;
      holder.removeAttribute('data-icon');
      holder.prepend(iconNode(name));
    });
  }

  // ==================== 小工具 ====================
  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value === null || value === undefined || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        // 有意不提供 innerHTML 入口：外壳里的所有内容都走 textContent，
        // 这样文档标题/备注/网页标题等外部字符串永远无法变成 HTML。
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key.startsWith('on') && typeof value === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (value === true) node.setAttribute(key, '');
        else node.setAttribute(key, String(value));
      }
    }
    for (const child of [].concat(children || [])) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  const clear = (node) => {
    while (node.firstChild) node.removeChild(node.firstChild);
  };

  function hostOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return url;
    }
  }

  // 同域名 → 同色，让卡片有稳定的视觉标识
  function hueOf(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) % 360;
    return hash;
  }

  function fmtTime(ts) {
    if (!ts) return '';
    const diff = Date.now() - ts;
    const minute = 60000;
    const hour = 3600000;
    const day = 86400000;
    if (diff < minute) return '刚刚';
    if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`;
    if (diff < day) return `${Math.floor(diff / hour)} 小时前`;
    if (diff < 7 * day) return `${Math.floor(diff / day)} 天前`;
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function debounce(fn, wait) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), wait);
    };
  }

  const readPref = (key, fallback) => {
    try {
      const raw = localStorage.getItem(`docvault.${key}`);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  };
  const writePref = (key, value) => {
    try {
      localStorage.setItem(`docvault.${key}`, JSON.stringify(value));
    } catch {
      /* localStorage 不可用时忽略 */
    }
  };

  // localStorage 里的值可能被外部改坏（不是数组）。直接 new Set(obj) 会抛错，
  // 整个渲染层在加载阶段就崩掉，所以先校验类型并过滤掉非字符串的 id。
  const readCollapsed = () => {
    const stored = readPref('collapsed', []);
    return new Set(Array.isArray(stored) ? stored.filter((id) => typeof id === 'string') : []);
  };

  // 挂到 window：library.js / shell.js / shell-mobile.js 都从这里取
  window.Icons = { node: iconNode, svg: svgMarkup, hydrate: hydrateIcons };
  window.Dom = { el, clear, hostOf };
  window.UiKit = {
    iconNode,
    svgMarkup,
    hydrateIcons,
    el,
    clear,
    hostOf,
    hueOf,
    fmtTime,
    debounce,
    readPref,
    writePref,
    readCollapsed,
  };
})();
