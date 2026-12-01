'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { isCliSnapshotWorkspace } from '@/contracts/zones';
import type {
  LocalWorkingTreeSnapshot, LocalWorkspaceState, RecentLocalWorkspaceEntry,
} from '@/contracts/zones';
import { changed } from '@/features/workbench/client';
import { errorText } from './lib/diff';

const LOCAL = '/api/workbench/local';
const FOCUS_REFRESH_INTERVAL_MS = 1500;

export interface LocalResponse {
  workspace: LocalWorkspaceState | null;
  tree: LocalWorkingTreeSnapshot | null;
  recentWorkspaces?: RecentLocalWorkspaceEntry[];
  error?: string;
}

export type Runtime = { kind: 'desktop' | 'loopback' | 'remote'; origin: string };

interface LocalTreeState extends LocalResponse {
  path: string;
  loading: boolean;
  ready: boolean;
  error: string;
  workspaceRevision: number;
}

/** 读取工作树与当前文件预览，目录切换或变更回执会使此前的读取失效。 */
export function useLocalTree() {
  const [state, setState] = useState<LocalTreeState>({
    workspace: null, tree: null, recentWorkspaces: [], path: '', loading: true, ready: false, error: '', workspaceRevision: 0,
  });
  const revision = useRef(0);
  const pendingRead = useRef<AbortController | null>(null);
  const focus = useRef<string | undefined>(undefined);
  const announcingChange = useRef(false);

  const cancelRead = useCallback(() => {
    ++revision.current;
    pendingRead.current?.abort();
    pendingRead.current = null;
  }, []);

  const apply = useCallback((result: LocalResponse, requestedPath?: string, previewOnly = false) => {
    const path = requestedPath ?? result.tree?.focusedFile?.path ?? '';
    const activePath = result.tree?.files.some(file => file.path === path) ? path : '';
    focus.current = activePath;
    const snapshot = result.tree === null && isCliSnapshotWorkspace(result.workspace);
    setState(previous => ({
      workspace: result.workspace,
      tree: result.tree,
      recentWorkspaces: result.recentWorkspaces ?? previous.recentWorkspaces,
      path: activePath,
      loading: false,
      ready: true,
      error: snapshot ? '' : result.error || (result.workspace && !result.tree ? '未能读取工作树，请重试或切换目录。' : ''),
      // 完整刷新也要重验截断差异之外的变化。切换文件只在全树预览或文件数变化时重验。
      workspaceRevision: previewOnly && previous.tree?.diffPreview === result.tree?.diffPreview
        && previous.tree?.files.length === result.tree?.files.length
        ? previous.workspaceRevision : previous.workspaceRevision + 1,
    }));
  }, []);

  const accept = useCallback((result: LocalResponse, requestedPath?: string) => {
    cancelRead();
    apply(result, requestedPath);
  }, [apply, cancelRead]);

  const read = useCallback(async (path = focus.current, { previewOnly = false } = {}) => {
    cancelRead();
    const ticket = revision.current;
    const controller = new AbortController();
    pendingRead.current = controller;
    focus.current = path;
    setState(previous => ({ ...previous, path: path || '', loading: true, error: '' }));
    try {
      const url = path ? `${LOCAL}?focus=${encodeURIComponent(path)}` : LOCAL;
      const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
      const result: LocalResponse | { error?: string } | null = await response.json().catch(() => {
        throw new Error('服务未返回有效响应，请刷新并检查登录状态。');
      });
      if (ticket !== revision.current || controller.signal.aborted) return;
      if (!response.ok) throw new Error(result?.error || '请求失败，请重试。');
      if (!result || typeof result !== 'object' || !('workspace' in result)) {
        throw new Error(result?.error || '工作树响应不完整，请重新读取。');
      }
      const snapshot = result.tree === null && isCliSnapshotWorkspace(result.workspace);
      if (path && result.error && !snapshot) {
        setState(previous => ({
          ...previous,
          workspace: result.workspace,
          recentWorkspaces: result.recentWorkspaces ?? previous.recentWorkspaces,
          tree: previous.workspace?.rootPath === result.workspace?.rootPath ? previous.tree : null,
          loading: false,
          ready: true,
          error: result.error || '无法读取此文件。',
        }));
      } else {
        apply(result, path, previewOnly);
      }
    } catch (cause) {
      if (ticket === revision.current && !controller.signal.aborted) {
        setState(previous => ({ ...previous, loading: false, ready: true, error: errorText(cause) }));
      }
    } finally {
      if (pendingRead.current === controller) pendingRead.current = null;
    }
  }, [apply, cancelRead]);

  useEffect(() => {
    const initialFocus = new URLSearchParams(window.location.search).get('focus')?.trim() || undefined;
    let lastFocusRefresh = -Infinity;
    let lastLiveRefresh = -Infinity;
    const onFocus = () => {
      const now = Date.now();
      if (document.visibilityState !== 'hidden' && now - lastFocusRefresh >= FOCUS_REFRESH_INTERVAL_MS) {
        lastFocusRefresh = now;
        void read();
      }
    };
    const onLiveWorktreeChange = () => {
      if (announcingChange.current) return;
      const now = Date.now();
      if (now - lastLiveRefresh < 900) return;
      lastLiveRefresh = now;
      void read();
    };
    const externalChange = () => { if (!announcingChange.current) void read(); };
    void read(initialFocus);
    window.addEventListener('repocare-project-change', externalChange);
    window.addEventListener('repocare-local-tree-change', onLiveWorktreeChange);
    window.addEventListener('focus', onFocus);
    return () => {
      cancelRead();
      window.removeEventListener('repocare-project-change', externalChange);
      window.removeEventListener('repocare-local-tree-change', onLiveWorktreeChange);
      window.removeEventListener('focus', onFocus);
    };
  }, [cancelRead, read]);

  function notifyWorkbench() {
    announcingChange.current = true;
    try { changed(); } finally { announcingChange.current = false; }
  }

  return { state, read, accept, notifyWorkbench };
}
