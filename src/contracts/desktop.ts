/**
 * RepoCare Desktop (Electron 原生桌面端) 与本地 CLI 零配置免密配对共享契约。
 * 客户端组件与桌面渲染层均可安全导入本契约文件。
 */

/**
 * 桌面端运行期间写入当前登录用户目录 ~/.repocare/desktop-bridge.json（POSIX 0600）的动态握手记录。
 * 本地 CLI 启动时检验 pid 存活与服务端探针活性后，自动免密配对至当前桌面端活跃会话。
 */
export interface DesktopBridgeRecord {
  schemaVersion: 1;
  pid: number;
  webUrl: string;
  /** 桌面端当前窗口与本地 CLI 共享的有效工作区会话标识 */
  owner: string;
  plainToken: string;
  tokenPrefix: string;
  startedAt: string;
  appVersion: string;
}

/** 桌面端运行状态快照（供渲染层状态栏与 CLI 联动页读取） */
export interface DesktopRuntimeStatus {
  isDesktop: true;
  appVersion: string;
  platform: string;
  pid: number;
  webUrl: string;
  bridgePath: string;
  tokenPrefix: string;
  shortcut: string;
  protocol: string;
  activeOwner?: string;
  fullscreen?: boolean;
  maximized?: boolean;
  workers: {
    web: boolean;
    audit: boolean;
    agent: boolean;
    repro: boolean;
  };
}

/** 原生文件夹选择器导入本地仓库后的返回结果 */
export interface DesktopImportRepoResult {
  canceled: boolean;
  directory?: string;
  repoName?: string;
  repoUrl?: string;
  branch?: string;
  commitSha?: string;
  auditRunId?: string;
  importedFiles?: number;
  error?: string;
}

export interface DesktopHistoryState {
  canGoBack: boolean;
  canGoForward: boolean;
}

/** Electron Preload 注入至 window.repocareDesktop 的安全隔离桥接接口 */
export interface RepoCareDesktopApi {
  readonly isDesktop: true;
  getStatus: () => Promise<DesktopRuntimeStatus>;
  pickAndImportLocalRepo: () => Promise<DesktopImportRepoResult>;
  openExternal: (url: string) => Promise<boolean>;
  copyText: (text: string) => Promise<boolean>;
  setTheme?: (theme: 'light' | 'dark') => Promise<boolean>;
  getHistoryState?: () => Promise<DesktopHistoryState>;
  goHistory?: (direction: 'back' | 'forward') => Promise<DesktopHistoryState>;
  onHistoryChange?: (callback: (state: DesktopHistoryState) => void) => () => void;
  onRuntimeChange?: (callback: (status: DesktopRuntimeStatus) => void) => () => void;
  onWorkspaceSync?: (callback: () => void) => () => void;
  onNavigate: (callback: (targetPath: string) => void) => () => void;
}

declare global {
  interface Window {
    repocareDesktop?: RepoCareDesktopApi;
  }
}
