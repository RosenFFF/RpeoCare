import { setTimeout as delay } from 'node:timers/promises';
import type { FileContent, RepoFile, Repository, RepoSnapshot } from '../../contracts/audit';
import { parseRemoteRepositoryUrl } from '../remote/url';
import { giteeScope } from './connection';

const GITEE_API_ORIGIN = 'https://gitee.com';
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_FILE_REQUESTS = 11;
const MAX_FILE_BYTES = 100_000;
const MAX_CONTENT_BYTES = 300_000;

class GiteeRequestError extends Error {
  constructor(message: string, readonly retryable = false, readonly status?: number) {
    super(message);
  }
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function isSha(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
}

function repositoryPrefix(owner: string, name: string): string {
  if ([owner, name].some(part => !part || part === '.' || part === '..' || /[\\/]/.test(part))) {
    throw new Error('Gitee 仓库路径无效。');
  }
  return `/api/v5/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.body) throw new GiteeRequestError('Gitee 返回了空响应。');
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body.cancel();
    throw new GiteeRequestError('Gitee 响应超过本次检查的大小限制。');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new GiteeRequestError('Gitee 响应超过本次检查的大小限制。');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw new GiteeRequestError('Gitee 返回的数据无法解析。');
  }
}

function httpError(response: Response): GiteeRequestError {
  const { status, headers } = response;
  if (status === 429 || (status === 403 && (headers.get('x-ratelimit-remaining') === '0' || headers.get('ratelimit-remaining') === '0'))) {
    return new GiteeRequestError('Gitee API 请求额度已用完，请稍后重试。');
  }
  if (status === 401 || status === 403) return new GiteeRequestError('Gitee 拒绝访问，请检查私人令牌及其访问权限。');
  if (status === 404) return new GiteeRequestError('未找到 Gitee 仓库、分支或文件，请检查地址与访问权限。', false, status);
  if (status === 409) return new GiteeRequestError('仓库没有可读取的提交，请先推送代码。');
  return new GiteeRequestError(`Gitee 请求失败（HTTP ${status}）。`, status >= 500, status);
}

async function request(path: string, signal: AbortSignal, maxBytes = 256_000): Promise<unknown> {
  const url = new URL(path, GITEE_API_ORIGIN);
  if (url.origin !== GITEE_API_ORIGIN || !url.pathname.startsWith('/api/v5/')) throw new Error('无效的 Gitee API 地址。');
  const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'RepoCare-Audit' };
  const token = giteeScope.getStore()?.token || process.env.REPOCARE_GITEE_TOKEN?.trim();
  if (token) headers.Authorization = `token ${token}`;

  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        headers, signal: AbortSignal.any([signal, timeout]), redirect: 'error', cache: 'no-store',
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw httpError(response);
      }
      return await readJson(response, maxBytes);
    } catch (error) {
      signal.throwIfAborted();
      const failure = error instanceof GiteeRequestError ? error : new GiteeRequestError(
        timeout.aborted ? '读取 Gitee 超时，请稍后重试。' : '无法连接 Gitee，请检查网络后重试。', true,
      );
      if (!failure.retryable || attempt === 1) throw failure;
    }
    try {
      await delay(500, undefined, { signal });
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  }
}

async function commitSha(prefix: string, branch: string, signal: AbortSignal): Promise<string> {
  const ref = encodeURIComponent(branch);
  let commits: unknown;
  try {
    commits = await request(`${prefix}/commits?sha=${ref}&per_page=1`, signal);
  } catch (error) {
    if (!(error instanceof GiteeRequestError) || (error.status !== 404 && error.status !== 405)) throw error;
  }
  let commit = Array.isArray(commits) ? commits[0] : commits;
  if (commit === undefined && branch !== '.' && branch !== '..') {
    commit = await request(`${prefix}/commits/${ref}`, signal);
  }
  const { sha } = asObject(commit);
  if (!isSha(sha)) throw new Error('无法确定仓库提交版本。');
  return sha;
}

export async function getGiteeRepository(input: string, signal: AbortSignal, requestedBranch?: string): Promise<Repository> {
  const parsed = parseRemoteRepositoryUrl(input);
  if (parsed.provider !== 'gitee') throw new Error('不是有效的 Gitee 仓库地址。');
  const prefix = repositoryPrefix(parsed.owner, parsed.name);
  const metadata = asObject(await request(prefix, signal));
  const isPrivate = metadata.private === true || (metadata.public === false && metadata.private !== false);
  if (isPrivate && !giteeScope.getStore()?.allowPrivate) {
    throw new Error('当前体检仅支持公开 Gitee 仓库，或在设置中绑定拥有访问权限的 Gitee 私人令牌。');
  }
  const branch = requestedBranch || (typeof metadata.default_branch === 'string' ? metadata.default_branch : '');
  if (!branch.trim()) throw new Error('仓库没有默认分支，请先推送代码。');
  const sha = await commitSha(prefix, branch, signal);
  return {
    owner: parsed.owner, name: parsed.name, url: parsed.url, sourceKind: 'gitee', fullName: parsed.fullName,
    description: typeof metadata.description === 'string' ? metadata.description.slice(0, 500) : '',
    branch, sha, language: typeof metadata.language === 'string' ? metadata.language : null,
  };
}

function isRepoPath(value: unknown): value is string {
  return typeof value === 'string' && !/[\\\p{Cc}]/u.test(value) && !/^[a-z]:/i.test(value)
    && value.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

const filePriorities = [
  /^package\.json$/i,
  /^(?:\.(?:github|gitee)\/|docs\/)?readme(?:\.(?:md|markdown|rst|txt|adoc))?$/i,
  /^(?:\.(?:github|gitee)\/|docs\/)?contributing(?:\.(?:md|markdown|rst|txt|adoc))?$/i,
  /^(?:license|licence|copying)(?:\.[a-z0-9_-]+)?$/i,
  /^(?:pyproject\.toml|pytest\.ini|tox\.ini|cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?)$/i,
  /^\.(?:github|gitee)\/issue_template(?:(?:\.[a-z]{2,3}(?:-[a-z0-9]+)*)?\.(?:md|ya?ml)|\/.+\.(?:md|ya?ml))?$/i,
  /^(?:\.(?:github|gitee)\/|docs\/)?pull_request_template(?:(?:\.[a-z]{2,3}(?:-[a-z0-9]+)*)?\.md|\/.+\.md)?$/i,
  /^\.(?:github|gitee)\/workflows\/[^/]+\.ya?ml$/i,
  /^(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.[a-z]+)?|biome\.jsonc?|\.prettierrc(?:\.[a-z]+)?|prettier\.config\.[cm]?[jt]s)$/i,
];

async function readFile(prefix: string, file: RepoFile, remaining: number, signal: AbortSignal): Promise<Buffer> {
  if (file.size !== undefined && file.size > MAX_FILE_BYTES) throw new Error('文件超过 100 KB 的读取限制。');
  if (remaining === 0 || (file.size ?? 0) > remaining) throw new Error('已达到本次文件内容总量限制。');
  const blob = asObject(await request(`${prefix}/git/blobs/${encodeURIComponent(file.sha)}`, signal, 160_000));
  if (blob.encoding !== 'base64' || typeof blob.content !== 'string') throw new Error('文件内容格式不受支持。');
  const encoded = blob.content.replace(/[\r\n\t ]/g, '');
  const bytes = Buffer.from(encoded, 'base64');
  // 解码器会忽略非法字符，回编码校验可以避免把损坏的内容当成空文件。
  if (bytes.toString('base64') !== encoded) throw new Error('文件内容的 Base64 编码无效。');
  if (bytes.length > MAX_FILE_BYTES) throw new Error('文件超过 100 KB 的读取限制。');
  if (bytes.length > remaining) throw new Error('已达到本次文件内容总量限制。');
  if (bytes.includes(0)) throw new Error('文件疑似二进制内容，未纳入文本分析。');
  return bytes;
}

export async function collectGiteeRepository(
  repository: Repository,
  signal: AbortSignal,
  onProgress?: (message: string, completed: number, total: number) => void,
): Promise<RepoSnapshot> {
  const prefix = repositoryPrefix(repository.owner, repository.name);
  if (!isSha(repository.sha)) throw new Error('无效的 Gitee 仓库提交版本。');
  const tree = asObject(await request(`${prefix}/git/trees/${encodeURIComponent(repository.sha)}?recursive=1`, signal, 12_000_000));
  if (!Array.isArray(tree.tree) || (tree.truncated !== undefined && typeof tree.truncated !== 'boolean')) {
    throw new Error('Gitee 文件目录格式异常，无法继续检查。');
  }
  const files: RepoFile[] = [];
  const candidates: { file: RepoFile; priority: number }[] = [];
  let invalidEntries = false;
  for (const entry of tree.tree) {
    const item = asObject(entry);
    if (item.type !== 'blob') continue;
    if (item.mode === '120000' || item.mode === 120000 || !isRepoPath(item.path) || !isSha(item.sha)) {
      invalidEntries = true;
      continue;
    }
    const size = typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : undefined;
    const file = { path: item.path, sha: item.sha, size };
    files.push(file);
    const priority = filePriorities.findIndex(pattern => pattern.test(file.path));
    if (priority >= 0) candidates.push({ file, priority });
  }
  const treeTruncated = tree.truncated === true || invalidEntries;
  const warnings: string[] = [];
  if (tree.truncated) warnings.push('Gitee 返回的目录被截断，未找到的文件只能标记为无法判断。');
  if (invalidEntries) warnings.push('部分目录项或符号链接未纳入检查，未找到的文件只能标记为无法判断。');
  candidates.sort((a, b) => a.priority - b.priority || a.file.path.localeCompare(b.file.path));
  const selected = candidates.slice(0, MAX_FILE_REQUESTS);
  if (candidates.length > selected.length) warnings.push(`本次仅读取优先级最高的 ${MAX_FILE_REQUESTS} 个文件内容，其余文件只检查目录存在性。`);

  const contents: FileContent[] = [];
  let totalBytes = 0;
  onProgress?.('已获取固定提交的文件目录，开始读取文档与配置。', 0, selected.length);
  for (const [index, { file }] of selected.entries()) {
    signal.throwIfAborted();
    try {
      const bytes = await readFile(prefix, file, MAX_CONTENT_BYTES - totalBytes, signal);
      totalBytes += bytes.length;
      contents.push({ path: file.path, content: bytes.toString('utf8'), truncated: false });
    } catch (error) {
      signal.throwIfAborted();
      const message = error instanceof Error ? error.message : '文件读取失败。';
      contents.push({ path: file.path, content: '', truncated: false, error: message });
      warnings.push(`${file.path}：${message}`);
    }
    onProgress?.(`已处理 ${file.path}`, index + 1, selected.length);
  }
  return { repository, files, treeTruncated, contents, warnings };
}
