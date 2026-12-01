import { lstatSync, realpathSync, watch, type FSWatcher } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * 本机已挂载 Git 工作树的轻量防抖文件系统监听器：
 * - 按规范化 rootPath 共享单个监听实例与引用计数，最后一个订阅者退出时自动关闭所有 FSWatcher，防止句柄泄漏；
 * - 监听仓库根目录、.git 状态目录（HEAD / index / refs 变化）及常见源码目录，忽略 node_modules / .next / dist 等噪声；
 * - 任何平台限制或目录消失均优雅降级，绝不抛出未捕获异常阻塞 SSE 主流。
 */

export interface LocalWorktreeWatchEvent {
  rootPath: string;
  reason: string;
  changedAt: string;
}

type WatchListener = (event: LocalWorktreeWatchEvent) => void;

interface SharedWatcherEntry {
  canonicalRoot: string;
  watchers: FSWatcher[];
  listeners: Set<WatchListener>;
  debounceTimer?: ReturnType<typeof setTimeout>;
  pendingReason: string;
}

const IGNORED_SEGMENT_PATTERN = /(?:^|[\\/])(?:node_modules|\.next|dist|build|target|\.venv|__pycache__|\.pytest_cache|coverage|\.turbo)(?:[\\/]|$)/i;
const GIT_NOISE_PATTERN = /^(?:objects|logs|hooks|info|COMMIT_EDITMSG|FETCH_HEAD|ORIG_HEAD|.*\.lock)(?:[\\/]|$)/i;
const DEFAULT_DEBOUNCE_MS = 450;

const sharedWatchers = new Map<string, SharedWatcherEntry>();

function normalizeRootKey(rootPath: string): { canonical: string; key: string } {
  let canonical = resolve(rootPath);
  try {
    canonical = realpathSync.native(canonical);
  } catch {
    // 保留 resolve 路径
  }
  return {
    canonical,
    key: process.platform === 'win32' ? canonical.toLowerCase() : canonical,
  };
}

function createSafeWatcher(
  directory: string,
  recursive: boolean,
  onRawChange: (filename: string) => void,
): FSWatcher | null {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return null;
  try {
    const watcher = watch(directory, { recursive, persistent: false }, (_eventType, filename) => {
      const name = typeof filename === 'string' ? filename : filename ? String(filename) : '';
      onRawChange(name);
    });
    watcher.on('error', () => {
      // 忽略目录被移动或权限抖动时的底层异常，避免中断服务进程
    });
    return watcher;
  } catch {
    if (recursive) {
      // Linux 等不支持 recursive 的平台自动降级为单层监听
      return createSafeWatcher(directory, false, onRawChange);
    }
    return null;
  }
}

function scheduleNotify(entry: SharedWatcherEntry, reason: string, debounceMs: number) {
  entry.pendingReason = reason;
  if (entry.debounceTimer !== undefined) {
    clearTimeout(entry.debounceTimer);
  }
  entry.debounceTimer = setTimeout(() => {
    entry.debounceTimer = undefined;
    const payload: LocalWorktreeWatchEvent = {
      rootPath: entry.canonicalRoot,
      reason: entry.pendingReason || 'worktree-updated',
      changedAt: new Date().toISOString(),
    };
    for (const listener of [...entry.listeners]) {
      try {
        listener(payload);
      } catch {
        // 单个监听者异常不影响其他订阅者
      }
    }
  }, debounceMs);
  entry.debounceTimer.unref?.();
}

function buildWatchersForRoot(entry: SharedWatcherEntry, debounceMs: number) {
  const { canonicalRoot } = entry;
  const supportsRecursive = process.platform === 'win32' || process.platform === 'darwin';

  // 1. 监听 .git 目录（捕获外部终端 commit / checkout / add / stash 等操作）
  const gitDir = join(canonicalRoot, '.git');
  const gitWatcher = createSafeWatcher(gitDir, false, filename => {
    if (!filename || GIT_NOISE_PATTERN.test(filename)) return;
    if (/^(?:HEAD|index|packed-refs|MERGE_HEAD|REBASE_HEAD)$/i.test(filename)) {
      scheduleNotify(entry, `git:${filename}`, debounceMs);
    }
  });
  if (gitWatcher) entry.watchers.push(gitWatcher);

  // 2. 监听工作树文件变更（Windows / macOS 启用递归并过滤噪声目录；Linux 监听根与常见源码子目录）
  if (supportsRecursive) {
    const rootWatcher = createSafeWatcher(canonicalRoot, true, filename => {
      const normalized = filename.replace(/\\/g, '/');
      if (!normalized) {
        scheduleNotify(entry, 'worktree:change', debounceMs);
        return;
      }
      if (normalized === '.git' || normalized.startsWith('.git/')) return;
      if (IGNORED_SEGMENT_PATTERN.test(normalized)) return;
      scheduleNotify(entry, `file:${normalized.slice(0, 120)}`, debounceMs);
    });
    if (rootWatcher) entry.watchers.push(rootWatcher);
  } else {
    const watchTargets = [
      canonicalRoot,
      ...['src', 'lib', 'app', 'pkg', 'tests', 'test', 'docs'].map(sub => join(canonicalRoot, sub)),
    ];
    for (const target of watchTargets) {
      const w = createSafeWatcher(target, false, filename => {
        const normalized = filename.replace(/\\/g, '/');
        if (normalized === '.git' || IGNORED_SEGMENT_PATTERN.test(normalized)) return;
        scheduleNotify(entry, normalized ? `file:${normalized.slice(0, 120)}` : 'worktree:change', debounceMs);
      });
      if (w) entry.watchers.push(w);
    }
  }
}

function disposeEntry(key: string, entry: SharedWatcherEntry) {
  if (entry.debounceTimer !== undefined) {
    clearTimeout(entry.debounceTimer);
    entry.debounceTimer = undefined;
  }
  for (const watcher of entry.watchers) {
    try {
      watcher.close();
    } catch {
      // 忽略关闭竞争
    }
  }
  entry.watchers.length = 0;
  sharedWatchers.delete(key);
}

/**
 * 订阅指定本地 Git 工作树的实时文件变更事件。
 * 返回释放函数；调用后若该路径再无活跃订阅者，将立刻关闭所有底层监听器。
 */
export function subscribeLocalWorktreeWatch(
  rootPath: string,
  listener: WatchListener,
  options?: { debounceMs?: number },
): () => void {
  if (!rootPath) return () => {};
  const { canonical, key } = normalizeRootKey(rootPath);
  const debounceMs = Math.max(50, Math.min(5000, options?.debounceMs ?? DEFAULT_DEBOUNCE_MS));

  let entry = sharedWatchers.get(key);
  if (!entry) {
    entry = {
      canonicalRoot: canonical,
      watchers: [],
      listeners: new Set(),
      pendingReason: '',
    };
    buildWatchersForRoot(entry, debounceMs);
    sharedWatchers.set(key, entry);
  }

  entry.listeners.add(listener);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const current = sharedWatchers.get(key);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      disposeEntry(key, current);
    }
  };
}

/** 仅供测试与运维诊断使用：返回当前活跃监听的本地仓库数量。 */
export function getActiveWorktreeWatchCount(): number {
  return sharedWatchers.size;
}
