'use client';

/**
 * 本机编辑器行号直达（VS Code / Cursor）与跨页 AI 上下文交接工具。
 * 仅在本机回环或 Desktop 环境下触发编辑器 URI 协议，并严防控制字符与非法路径片段。
 */

export type PreferredIde = 'vscode' | 'cursor';

const IDE_STORAGE_KEY = 'repocare.local.preferredIde.v1';
export const CHAT_HANDOFF_STORAGE_KEY = 'repocare.chat.handoff.v1';

export interface ChatHandoffPayload {
  prompt: string;
  posture?: 'chat' | 'brainstorm' | 'code-review' | 'architecture' | 'unit-tests';
  attachedFile?: string;
  createdAt: string;
}

export function getPreferredIde(): PreferredIde {
  if (typeof window === 'undefined') return 'vscode';
  try {
    const saved = window.localStorage.getItem(IDE_STORAGE_KEY);
    return saved === 'cursor' ? 'cursor' : 'vscode';
  } catch {
    return 'vscode';
  }
}

export function setPreferredIde(ide: PreferredIde): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(IDE_STORAGE_KEY, ide);
  } catch {
    // 忽略禁用 localStorage 的受限环境
  }
}

/** 构造安全的本地编辑器行号直达链接（vscode://file/... 或 cursor://file/...）。 */
export function buildIdeFileUri(
  rootPath: string,
  relativePath: string,
  line?: number,
  ide: PreferredIde = getPreferredIde(),
): string | null {
  const cleanRoot = rootPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const cleanRel = relativePath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanRoot || !cleanRel || cleanRel.includes('..') || /[\r\n\0]/.test(cleanRoot + cleanRel)) {
    return null;
  }
  const fullPath = `${cleanRoot}/${cleanRel}`;
  const encodedPath = fullPath
    .split('/')
    .map((segment, index) => (index === 0 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment)))
    .join('/');
  const leadingSlash = encodedPath.startsWith('/') ? '' : '/';
  const lineSuffix = typeof line === 'number' && Number.isInteger(line) && line >= 1 ? `:${line}` : '';
  return `${ide}://file${leadingSlash}${encodedPath}${lineSuffix}`;
}

/** 触发本机编辑器打开指定文件与行号（Desktop 端走安全 IPC openExternal，Web 端走受控 URI 锚点）。 */
export function openFileInIde(
  rootPath: string,
  relativePath: string,
  line?: number,
  ide: PreferredIde = getPreferredIde(),
): { ok: boolean; uri?: string } {
  const uri = buildIdeFileUri(rootPath, relativePath, line, ide);
  if (!uri || typeof window === 'undefined') return { ok: false };
  try {
    if (window.repocareDesktop?.isDesktop === true && typeof window.repocareDesktop.openExternal === 'function') {
      void window.repocareDesktop.openExternal(uri);
      return { ok: true, uri };
    }
    const anchor = document.createElement('a');
    anchor.href = uri;
    anchor.rel = 'noopener noreferrer';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return { ok: true, uri };
  } catch {
    return { ok: false, uri };
  }
}

/** 将本地工作树改动、预审发现或回归日志写入 sessionStorage，交接给智能体开发台 (/chat?handoff=1)。 */
export function stageChatHandoff(payload: Omit<ChatHandoffPayload, 'createdAt'>): void {
  if (typeof window === 'undefined') return;
  try {
    const data: ChatHandoffPayload = {
      ...payload,
      createdAt: new Date().toISOString(),
    };
    window.sessionStorage.setItem(CHAT_HANDOFF_STORAGE_KEY, JSON.stringify(data));
  } catch {
    // 忽略受限存储
  }
}
