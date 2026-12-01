const { contextBridge, ipcRenderer } = require('electron');

const MAX_CLIPBOARD_CHARS = 1_048_576;

/** @type {import('../src/contracts/desktop').RepoCareDesktopApi} */
const api = Object.freeze({
  isDesktop: true,
  getStatus: () => ipcRenderer.invoke('desktop:get-status'),
  pickAndImportLocalRepo: () => ipcRenderer.invoke('desktop:pick-local-repo'),
  openExternal: (url) => ipcRenderer.invoke('desktop:open-external', String(url || '')),
  copyText: (text) => {
    if (typeof text !== 'string' && text !== null && text !== undefined) {
      text = String(text);
    }
    const normalized = String(text ?? '');
    if (normalized.length > MAX_CLIPBOARD_CHARS) return Promise.resolve(false);
    return ipcRenderer.invoke('desktop:copy-text', normalized);
  },
  setTheme: (theme) => ipcRenderer.invoke('desktop:set-theme', theme === 'dark' ? 'dark' : 'light'),
  getHistoryState: () => ipcRenderer.invoke('desktop:get-history'),
  goHistory: (direction) =>
    ipcRenderer.invoke('desktop:go-history', direction === 'forward' ? 'forward' : 'back'),
  onHistoryChange: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, state) => {
      if (state && typeof state === 'object') {
        callback({
          canGoBack: Boolean(state.canGoBack),
          canGoForward: Boolean(state.canGoForward),
        });
      }
    };
    ipcRenderer.on('desktop:history-state', handler);
    return () => {
      ipcRenderer.removeListener('desktop:history-state', handler);
    };
  },
  onRuntimeChange: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, runtimeStatus) => {
      if (runtimeStatus && typeof runtimeStatus === 'object') {
        callback(runtimeStatus);
      }
    };
    ipcRenderer.on('desktop:runtime-change', handler);
    return () => {
      ipcRenderer.removeListener('desktop:runtime-change', handler);
    };
  },
  onWorkspaceSync: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const handler = () => {
      callback();
      if (
        typeof globalThis.window !== 'undefined' &&
        typeof globalThis.window.dispatchEvent === 'function' &&
        typeof globalThis.Event === 'function'
      ) {
        try {
          globalThis.window.dispatchEvent(new globalThis.Event('repocare-project-change'));
        } catch {
          // 忽略非浏览器宿主上下文中的 DOM 事件派发
        }
      }
    };
    ipcRenderer.on('desktop:workspace-sync', handler);
    return () => {
      ipcRenderer.removeListener('desktop:workspace-sync', handler);
    };
  },
  onNavigate: (callback) => {
    if (typeof callback !== 'function') return () => {};

    const handler = (_event, targetPath) => {
      if (typeof targetPath === 'string' && targetPath.startsWith('/')) {
        callback(targetPath);
      }
    };

    ipcRenderer.on('desktop:navigate', handler);
    return () => {
      ipcRenderer.removeListener('desktop:navigate', handler);
    };
  },
});

contextBridge.exposeInMainWorld('repocareDesktop', api);
