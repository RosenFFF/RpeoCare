import { realpathSync } from 'node:fs';
import { normalize, resolve } from 'node:path';

/**
 * 每个规范化工作树路径对应一个队列尾部。
 * 队列中的 Promise 只负责表示前一个任务何时完成，任务本身的返回值不会存入这里。
 */
const lockTails = new Map<string, Promise<void>>();

/**
 * 将工作树路径转换为稳定的分组键。
 * 使用绝对路径并消除 `.`、`..` 和重复分隔符，Windows 上同时忽略大小写。
 */
function normalizeRootPath(rootPath: string): string {
  if (typeof rootPath !== 'string' || rootPath.trim().length === 0) {
    throw new TypeError('rootPath 必须是非空字符串。');
  }

  let key: string;
  try { key = realpathSync.native(rootPath); }
  catch { key = resolve(normalize(rootPath)); }
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

/**
 * 按仓库根目录串行执行异步任务。
 * 同一目录的任务按照调用顺序排队，不同目录之间互不阻塞。
 */
export async function withRepoLock<T>(
  rootPath: string,
  task: () => Promise<T> | T,
): Promise<T> {
  const key = normalizeRootPath(rootPath);
  const previous = lockTails.get(key) ?? Promise.resolve();

  let release!: () => void;
  const current = new Promise<void>((resolveCurrent) => {
    release = resolveCurrent;
  });
  const tail = previous.then(() => current);
  lockTails.set(key, tail);

  // 等待同组前一个任务完成后再进入临界区。
  await previous;
  try {
    return await task();
  } finally {
    // 无论任务成功还是失败，都必须唤醒队列中的下一个任务。
    release();
    // 只有队列尾部仍是当前任务时才删除，避免覆盖后续排队任务的状态。
    if (lockTails.get(key) === tail) lockTails.delete(key);
  }
}
