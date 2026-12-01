import { AsyncLocalStorage } from 'node:async_hooks';
import type { GiteeAccountSummary } from '../../contracts/zones';
import { cachedSchema } from '../audit/schema';
import { db } from '../audit/store';
import { decryptSecret, encryptSecret } from '../models/crypto';

export const giteeScope = new AsyncLocalStorage<{ token?: string; allowPrivate?: boolean }>();

const accountDb = cachedSchema(db, database => {
  database.exec(`CREATE TABLE IF NOT EXISTS gitee_accounts (
    owner TEXT PRIMARY KEY,
    gitee_id TEXT NOT NULL,
    login TEXT NOT NULL,
    name TEXT NOT NULL,
    avatar_url TEXT,
    secret TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
});

interface AccountRow {
  login: string;
  name: string;
  avatar_url: string | null;
  secret: string;
  updated_at: string;
}

export function giteeAccount(owner: string): (GiteeAccountSummary & { token: string }) | null {
  const row = accountDb().prepare('SELECT login, name, avatar_url, secret, updated_at FROM gitee_accounts WHERE owner = ?')
    .get(owner) as AccountRow | undefined;
  if (!row) return null;
  try {
    const { token, canWrite } = JSON.parse(decryptSecret(row.secret, 'gitee:' + owner));
    if (typeof token !== 'string' || !token || typeof canWrite !== 'boolean') throw new Error();
    return { login: row.login, name: row.name, avatarUrl: row.avatar_url ?? undefined, canWrite, updatedAt: row.updated_at, token };
  } catch {
    throw new Error('无法读取 Gitee 账户凭据，请检查服务端主密钥或重新绑定账户。');
  }
}

export function giteeAccountSummary(owner: string): GiteeAccountSummary | null {
  const account = giteeAccount(owner);
  if (!account) return null;
  const { token: _token, ...summary } = account;
  return summary;
}

const responseLimit = 256 * 1024;

async function readUser(response: Response): Promise<Record<string, unknown>> {
  if (!response.body || Number(response.headers.get('content-length')) > responseLimit) throw new Error();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > responseLimit) throw new Error();
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
}

function safeAvatar(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('https://')) return;
  const url = URL.parse(value);
  if (url && !url.username && !url.password) return url.href;
}

async function verifyToken(token: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response | undefined;
  try {
    requestSignal.throwIfAborted();
    response = await fetch('https://gitee.com/api/v5/user', {
      method: 'GET',
      headers: { Authorization: `token ${token}` },
      redirect: 'error',
      cache: 'no-store',
      signal: requestSignal,
    });
    if (!response.ok) throw new Error();
    const user = await readUser(response);
    requestSignal.throwIfAborted();
    const validId = typeof user?.id === 'string' ? !!user.id.trim() : Number.isSafeInteger(user?.id);
    if (!validId || typeof user.login !== 'string' || !user.login.trim()) throw new Error();
    const id = String(user.id);
    const name = String(user.name || user.login);
    const avatarUrl = safeAvatar(user.avatar_url);
    // 防止远端把请求令牌回显到账户资料中，进而写入明文字段或摘要。
    if ([id, user.login, name, avatarUrl].some(value => value?.includes(token))) throw new Error();
    return { id, login: user.login, name, avatarUrl };
  } catch {
    if (response?.body) void response.body.cancel().catch(() => {});
    if (signal?.aborted) throw new Error('已取消 Gitee 令牌验证。');
    if (timeout.aborted) throw new Error('Gitee 令牌验证超时。');
    if (response && !response.ok) throw new Error(`Gitee 令牌验证失败（HTTP ${response.status}）。`);
    if (response) throw new Error('Gitee 账户资料无效或响应超过 256 KiB。');
    throw new Error('无法连接 Gitee 验证令牌。');
  }
}

export async function saveGiteeToken(owner: string, rawToken: string, signal?: AbortSignal): Promise<GiteeAccountSummary> {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (token.length < 8 || token.length > 256 || /[\s\p{Cc}]/u.test(token)) {
    throw new Error('Gitee 令牌长度须为 8 至 256 个字符，且不能包含空白或控制字符。');
  }
  const { id, login, name, avatarUrl } = await verifyToken(token, signal);
  if (signal?.aborted) throw new Error('已取消 Gitee 令牌验证。');
  const canWrite = true;
  const secret = encryptSecret(JSON.stringify({ token, canWrite }), 'gitee:' + owner);
  const updatedAt = new Date().toISOString();
  const database = accountDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    database.prepare(`INSERT INTO gitee_accounts (owner, gitee_id, login, name, avatar_url, secret, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET gitee_id = excluded.gitee_id, login = excluded.login,
        name = excluded.name, avatar_url = excluded.avatar_url, secret = excluded.secret, updated_at = excluded.updated_at`)
      .run(owner, id, login, name, avatarUrl ?? null, secret, updatedAt);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return { login, name, avatarUrl, canWrite, updatedAt };
}

export function removeGiteeAccount(owner: string): boolean {
  return accountDb().prepare('DELETE FROM gitee_accounts WHERE owner = ?').run(owner).changes > 0;
}

export function withGiteeOwner<T>(owner: string, operation: () => T): T {
  const account = giteeAccount(owner);
  const token = account?.token ?? (process.env.REPOCARE_GITEE_TOKEN?.trim() || undefined);
  return giteeScope.run({ token, allowPrivate: !!account }, operation);
}
