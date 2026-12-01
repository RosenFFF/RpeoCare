'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { WorkbenchSyncDigest } from '@/contracts/cli-bridge';
import type { Workbench } from '@/contracts/workbench';

const WORKBENCH_SYNC_CHANNEL = 'repocare-workbench-sync';

export async function api<T>(
  url: string,
  body?: unknown,
  method = 'POST',
  options?: { signal?: AbortSignal },
): Promise<T> {
  const response = await fetch(
    url,
    body === undefined
      ? { cache: 'no-store', signal: options?.signal }
      : {
          method,
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: options?.signal,
        },
  );
  const value = await response
    .json()
    .catch(() => ({ error: '服务未返回有效响应，请刷新并检查登录状态。' }));
  if (!response.ok) throw new Error(value.error || '请求失败，请重试。');
  return value;
}

/** 通知当前窗口及同源其他标签页刷新工作区状态 */
export const changed = () => {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event('repocare-project-change'));
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const channel = new BroadcastChannel(WORKBENCH_SYNC_CHANNEL);
      channel.postMessage({ type: 'project-change', at: Date.now() });
      channel.close();
    } catch {
      // 忽略受限沙箱环境下的 BroadcastChannel 异常
    }
  }
};

let activeStreamUsers = 0;
let sharedEventSource: EventSource | null = null;
let lastObservedRevision: string | null = null;

function retainSharedSyncStream() {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return () => {};
  activeStreamUsers += 1;
  if (!sharedEventSource) {
    try {
      const source = new EventSource('/api/workbench/stream');
      source.addEventListener('sync', (event) => {
        try {
          const digest = JSON.parse((event as MessageEvent<string>).data) as WorkbenchSyncDigest;
          if (lastObservedRevision && digest.revision && digest.revision !== lastObservedRevision) {
            window.dispatchEvent(new Event('repocare-project-change'));
          }
          if (digest.revision) {
            lastObservedRevision = digest.revision;
          }
        } catch {
          // 忽略单帧解析异常
        }
      });
      source.addEventListener('local-tree-changed', (event) => {
        try {
          const detail = JSON.parse((event as MessageEvent<string>).data);
          window.dispatchEvent(new CustomEvent('repocare-local-tree-change', { detail }));
        } catch {
          window.dispatchEvent(new CustomEvent('repocare-local-tree-change'));
        }
      });
      sharedEventSource = source;
    } catch {
      sharedEventSource = null;
    }
  }
  return () => {
    activeStreamUsers = Math.max(0, activeStreamUsers - 1);
    if (activeStreamUsers === 0 && sharedEventSource) {
      sharedEventSource.close();
      sharedEventSource = null;
      lastObservedRevision = null;
    }
  };
}

/** 订阅全端统一工作区状态（支持窗口内变更、跨标签页广播、焦点切回重验、Desktop IPC 与 SSE 流） */
export function useWorkbench() {
  const [data, setData] = useState<Workbench | null>(null);
  const [error, setError] = useState('');
  const lastFocusRefreshAt = useRef(0);

  const refresh = useCallback(async () => {
    try {
      setData(await api<Workbench>('/api/workbench'));
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '加载失败');
    }
  }, []);

  useEffect(() => {
    void refresh();
    const update = () => void refresh();
    const onFocusOrVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastFocusRefreshAt.current < 1200) return;
      lastFocusRefreshAt.current = now;
      void refresh();
    };

    window.addEventListener('repocare-project-change', update);
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(WORKBENCH_SYNC_CHANNEL);
        channel.onmessage = () => void refresh();
      } catch {
        channel = null;
      }
    }

    const offDesktopSync = window.repocareDesktop?.onWorkspaceSync?.(() => void refresh());
    const releaseStream = retainSharedSyncStream();

    return () => {
      window.removeEventListener('repocare-project-change', update);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      channel?.close();
      offDesktopSync?.();
      releaseStream();
    };
  }, [refresh]);

  return { data, error, refresh };
}
