// 预加载脚本：渲染进程与主进程之间唯一的通道
//
// 只暴露「文档库」需要的具体方法，不透传 ipcRenderer，避免渲染层拿到任意 IPC 能力。
// 主进程统一返回 { ok, data } / { ok, error }，这里拆包成正常返回值与中文异常。

const { contextBridge, ipcRenderer } = require('electron');

const call = async (channel, payload) => {
  const res = await ipcRenderer.invoke(channel, payload);
  if (!res || res.ok !== true) throw new Error((res && res.error) || '操作失败');
  return res.data;
};

contextBridge.exposeInMainWorld('api', {
  // 数据读写：
  //   - 结构变化（addDoc/deleteDoc/文件夹/导入）返回整库快照，渲染层整体校正；
  //   - 单文档变更（updateDoc/touchDoc/autoTitle）返回 { delta: true, doc }，
  //     渲染层只更新那一条卡片（见 src/library.js 的 absorb）。
  getLibrary: () => call('library:get'),
  getInfo: () => call('library:info'),
  addDoc: (input) => call('doc:add', input),
  updateDoc: (id, patch) => call('doc:update', { id, patch }),
  deleteDoc: (id) => call('doc:delete', { id }),
  touchDoc: (id) => call('doc:touch', { id }),
  autoTitle: (id, title) => call('doc:auto-title', { id, title }),

  // 文件夹
  addFolder: (name, parentId) => call('folder:add', { name, parentId }),
  renameFolder: (id, name) => call('folder:rename', { id, name }),
  deleteFolder: (id, mode) => call('folder:delete', { id, mode }),

  // 下载
  downloadsList: () => call('downloads:list'),
  downloadsCancel: (id) => call('downloads:cancel', { id }),
  downloadsReveal: (id) => call('downloads:reveal', { id }),
  downloadsOpen: (id) => call('downloads:open', { id }),
  downloadsClear: () => call('downloads:clear'),

  // 系统能力
  openExternal: (url) => call('shell:open-external', { url }),
  copyText: (text) => call('clipboard:write', { text }),
  exportLibrary: () => call('library:export'),
  revealDataFile: () => call('store:reveal'),

  // U盾保护（启用/停用/锁定；解锁在独立的锁定窗口里完成）
  vaultStatus: () => call('vault:status'),
  vaultDetect: () => call('vault:detect', { fresh: true }),
  vaultTokens: () => call('vault:tokens'),
  vaultAddToken: (tokenPath, pin) => call('vault:add-token', { tokenPath, pin }),
  vaultRemoveToken: (serial) => call('vault:remove-token', { serial }),
  vaultPickDir: () => call('vault:pick-dir'),
  vaultEnroll: (payload) => call('vault:enroll', payload),
  vaultLock: () => call('vault:lock'),
  vaultDisable: (pin, deleteToken) => call('vault:disable', { pin, deleteToken }),
  vaultResetTargets: () => call('vault:reset-targets'),
  vaultReset: (payload) => call('vault:reset', payload),

  // 加密导出 / 导入（U 盘多端同步）
  exportEncrypted: (passphrase) => call('data:export-encrypted', { passphrase }),
  importEncrypted: (passphrase, mode) => call('data:import-encrypted', { passphrase, mode }),

  // 主进程通知：网页里的 window.open 已被拦截，改为应用内新标签
  onOpenTab: (callback) => {
    ipcRenderer.on('open-tab', (_event, payload) => callback(payload && payload.url));
  },
  // 下载进度/结果推送
  onDownloadsChanged: (callback) => {
    ipcRenderer.on('downloads:changed', (_event, payload) => callback(payload));
  },
  onDownloadDone: (callback) => {
    ipcRenderer.on('downloads:done', (_event, payload) => callback(payload));
  },
  onDownloadFailed: (callback) => {
    ipcRenderer.on('downloads:failed', (_event, payload) => callback(payload));
  },
  // 网页视图（P1-1：WebContentsView 路径，仅在 DOCVAULT_VIEW_MODE=wcv 时生效）
  viewMode: () => call('view:mode'),
  viewAttach: (payload) => call('view:attach', payload),
  viewShow: (payload) => call('view:show', payload),
  viewHideAll: () => call('view:hide-all'),
  viewDetach: (id) => call('view:detach', { id }),
  viewBounds: (id, rect) => call('view:bounds', { id, rect }),
  viewCommand: (id, cmd) => call('view:command', { id, cmd }),
  viewState: (id) => call('view:state', { id }),
  viewLive: () => call('view:live'),
  // 测试专用（主进程仅在 DOCVAULT_E2E_HOOKS=1 时注册；正常运行时调用会失败）
  viewTestKey: (key, modifiers) => call('view:test-key', { key, modifiers }),
  onViewEvent: (callback) => {
    ipcRenderer.on('view:event', (_event, payload) => callback(payload));
  },

  // 打开中的标签页（仅内存，供锁定后重建窗口时恢复）
  saveSession: (state) => ipcRenderer.send('session:save', state),
  getSession: () => call('session:get'),
  // 主进程转发：系统菜单栏的动作 / 焦点在网页里时按下的应用级快捷键
  onMenuAction: (callback) => {
    ipcRenderer.on('menu-action', (_event, id) => callback(id));
  },
  onShortcut: (callback) => {
    ipcRenderer.on('shortcut', (_event, payload) => callback(payload && payload.key));
  },
});