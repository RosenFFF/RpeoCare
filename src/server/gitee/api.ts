import { createHash } from 'node:crypto';
import type { BranchDirectory } from '../../contracts/branches';
import type { RepositoryCounts } from '../../contracts/overview';
import type { GithubRepositoryChoice, GithubRepositoryPage } from '../../contracts/repositories';
import type { Draft, DraftPublication, GitComment, GitItem } from '../../contracts/workbench';
import { isReviewCurrent } from '../../shared/lib/pr-review-context';
import { repositoryPath } from '../agent/repository';
import { cachedSchema } from '../audit/schema';
import { db } from '../audit/store';
import { PublishPreconditionError } from '../github/api';
import { parseRemoteRepositoryUrl } from '../remote/url';
import { getOverview } from '../workbench/overview';
import { activePolicy } from '../workbench/policy';
import { getPullRequestReview } from '../workbench/store';
import { giteeAccount } from './connection';

const origin = 'https://gitee.com';
const responseLimit = 4_000_000;
type Row = Record<string, unknown>;
type Kind = 'issues' | 'pulls';
type ApiOptions = {
  method?: string; body?: unknown; write?: boolean; signal?: AbortSignal;
  onHeaders?: (headers: Headers) => void;
};

function object(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

function rows(value: unknown): Row[] {
  if (!Array.isArray(value) || value.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new Error('Gitee 列表格式异常。');
  }
  return value as Row[];
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function count(value: unknown): number | undefined {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function positive(value: unknown): number {
  const n = count(value);
  if (!n) throw new Error('Gitee 返回的编号无效。');
  return n;
}

function sha(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value) ? value : undefined;
}

function repository(url: string) {
  const repo = parseRemoteRepositoryUrl(url);
  if (repo.provider !== 'gitee') throw new Error('需要 Gitee 仓库地址。');
  return { ...repo, prefix: `/api/v5/repos/${repo.fullName}` };
}
type Repo = ReturnType<typeof repository>;

function apiUrl(path: string): URL {
  const error = () => new Error('Gitee 路径不受支持。');
  if (!/^\/api\/v5\/(?:repos|user)\//.test(path) || /[\\#\p{Cc}]/u.test(path)) throw error();
  const raw = path.split('?', 1)[0];
  for (const part of raw.slice(1).split('/')) {
    let decoded: string;
    try { decoded = decodeURIComponent(part); } catch { throw error(); }
    if (/[\\\p{Cc}]/u.test(decoded) || /%[\da-f]{2}/i.test(decoded)
      || decoded.split('/').some(segment => !segment || segment === '.' || segment === '..')) throw error();
  }
  const url = new URL(path, origin);
  if (url.origin !== origin || url.searchParams.has('access_token')) throw error();
  return url;
}

function requireWriter(owner: string) {
  const account = giteeAccount(owner);
  if (!account?.canWrite || !account.token) throw new PublishPreconditionError('请先绑定拥有仓库写入权限的 Gitee 私人令牌。');
  return account;
}

class GiteeResponseError extends Error {}

export async function giteeApi(owner: string, path: string, options: ApiOptions = {}): Promise<unknown> {
  const url = apiUrl(path);
  const method = (options.method ?? 'GET').toUpperCase();
  if (!['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) throw new Error('Gitee 请求方法不受支持。');
  const account = method !== 'GET' || options.write ? requireWriter(owner) : giteeAccount(owner);
  if (options.body !== undefined && (method === 'GET' || object(options.body) !== options.body)) {
    throw new Error('Gitee 请求需要有效的 JSON 对象。');
  }
  const timeout = AbortSignal.timeout(20_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    signal.throwIfAborted();
    const response = await fetch(url.href, {
      method, cache: 'no-store', redirect: 'error', signal,
      headers: {
        Accept: 'application/json', 'User-Agent': 'RepoCare',
        ...(account ? { Authorization: `token ${account.token}` } : {}),
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: options.body === undefined ? undefined : JSON.stringify({ ...object(options.body), access_token: account?.token }),
    });
    if (!response.ok || Number(response.headers.get('content-length')) > responseLimit) {
      await response.body?.cancel();
      throw new GiteeResponseError(response.ok ? 'Gitee 响应超过 4 MB。' : `Gitee 请求失败（HTTP ${response.status}），请检查授权、仓库权限或额度。`);
    }
    options.onHeaders?.(response.headers);
    if (response.status === 204 || response.status === 205) return null;
    const reader = response.body?.getReader();
    if (!reader) throw new GiteeResponseError('Gitee 返回空响应。');
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > responseLimit) {
          await reader.cancel();
          throw new GiteeResponseError('Gitee 响应超过 4 MB。');
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    try { return JSON.parse(Buffer.concat(chunks, length).toString('utf8')); }
    catch { throw new GiteeResponseError('Gitee 返回了无效的 JSON。'); }
  } catch (error) {
    if (options.signal?.aborted) throw new Error('Gitee 请求已取消。');
    if (timeout.aborted) throw new Error('Gitee 请求超时。');
    if (error instanceof GiteeResponseError) throw error;
    throw new Error('无法完成 Gitee 请求，请检查网络后核对远端状态。');
  }
}

const issueDb = cachedSchema(db, database => {
  database.exec(`CREATE TABLE IF NOT EXISTS gitee_issue_map (
    repo_url TEXT NOT NULL, seq INTEGER NOT NULL, ident TEXT NOT NULL,
    PRIMARY KEY(repo_url, seq), UNIQUE(repo_url, ident)
  )`);
});

function issueIdent(value: unknown): string {
  if (typeof value === 'number') return String(positive(value));
  if (typeof value !== 'string' || !/^[a-z0-9]{1,64}$/i.test(value)) throw new Error('Gitee Issue 标识无效。');
  return value;
}

function issueSequence(repo: Repo, ident: string): number {
  const database = issueDb();
  const find = database.prepare('SELECT seq FROM gitee_issue_map WHERE repo_url=? AND ident=?');
  const existing = find.get(repo.url, ident);
  if (existing) return positive(existing.seq);
  const insert = database.prepare('INSERT INTO gitee_issue_map(repo_url,seq,ident) VALUES(?,?,?) ON CONFLICT DO NOTHING');
  // 短编号使用互不相交的数值区间，保留大小写与前导零，结果与首次拉取的顺序无关。
  const decimal = /^[1-9]\d*$/.test(ident) ? Number(ident) : undefined;
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  let preferred: number | undefined;
  if (decimal !== undefined && decimal < 2 ** 32) preferred = decimal;
  else if (ident.length <= 8) {
    let value = 0;
    for (const char of ident) value = value * 62 + alphabet.indexOf(char) + 1;
    preferred = 2 ** 32 + value;
  }
  for (let probe = 0; ; probe++) {
    const seq = probe === 0 && preferred !== undefined ? preferred
      : 2 ** 48 + createHash('sha256').update(`${ident}:${probe}`).digest().readUIntBE(0, 6);
    insert.run(repo.url, seq, ident);
    const stored = find.get(repo.url, ident);
    if (stored) return positive(stored.seq);
  }
}

function remoteIdent(repo: Repo, kind: Kind, number: number | undefined): string {
  if (!number || !Number.isSafeInteger(number) || number < 1) throw new PublishPreconditionError('需要有效的条目编号。');
  if (kind === 'pulls') return String(number);
  const row = issueDb().prepare('SELECT ident FROM gitee_issue_map WHERE repo_url=? AND seq=?').get(repo.url, number);
  if (!row) throw new PublishPreconditionError('未找到该仓库的 Issue 编号映射，请刷新 Issue 列表。');
  return issueIdent(row.ident);
}

function nextPage(headers: Headers, page: number, size: number, length: number): boolean {
  const pages = count(headers.get('total_page'));
  if (pages !== undefined) return page < pages;
  const total = count(headers.get('total_count') ?? headers.get('x-total-count'));
  if (total !== undefined) return page * size < total;
  const link = headers.get('link');
  return link ? /;\s*rel\s*=\s*["']?next\b/i.test(link) : length >= size;
}

async function pageRows(owner: string, path: string, signal?: AbortSignal) {
  let headers = new Headers();
  const value = await giteeApi(owner, path, { signal, onHeaders: h => { headers = h; } });
  return { data: rows(value), headers };
}

function repoPermission(row: Row): GithubRepositoryChoice['permission'] {
  const raw = row.permission ?? row.permissions;
  const flags = object(raw);
  if (raw === 'admin' || flags.admin === true) return 'admin';
  if (flags.maintain === true) return 'maintain';
  if (raw === 'push' || flags.push === true) return 'write';
  if (raw === 'pull' || flags.pull === true) return 'read';
  return 'unknown';
}

export async function listGiteeRepositories(
  owner: string, query: { page: number; affiliation: 'owner' | 'all' }, signal?: AbortSignal,
): Promise<GithubRepositoryPage> {
  const account = giteeAccount(owner);
  if (!account) throw new Error('请先在设置中绑定 Gitee 账户。');
  const page = positive(query.page);
  const params = new URLSearchParams({
    page: String(page), per_page: '30', sort: 'updated', direction: 'desc',
    affiliation: query.affiliation === 'owner' ? 'owner' : 'owner,collaborator,organization_member,enterprise_member',
  });
  const { data, headers } = await pageRows(owner, `/api/v5/user/repos?${params}`, signal);
  if (data.length > 30) throw new Error('Gitee 仓库分页格式异常。');
  return {
    provider: 'gitee', page, hasMore: page < 1000 && nextPage(headers, page, 30, data.length),
    login: account.login, privateAccessAuthorized: account.canWrite,
    repositories: data.map(row => {
      const repo = repository(`${origin}/${string(row.full_name)}`);
      if (typeof row.private !== 'boolean') throw new Error('Gitee 仓库可见性无效。');
      return {
        provider: 'gitee', id: positive(row.id), fullName: repo.fullName, url: repo.url,
        description: string(row.description).slice(0, 500), private: row.private, fork: row.fork === true,
        archived: row.archived === true, owned: repo.owner.toLowerCase() === account.login.toLowerCase(),
        permission: repoPermission(row),
      };
    }),
  };
}

function item(repo: Repo, kind: Kind, row: Row, expected?: string): GitItem {
  const ident = kind === 'issues' ? issueIdent(row.number) : String(positive(row.number));
  if (expected !== undefined && ident !== expected) throw new Error('Gitee 返回的条目与请求不匹配。');
  const head = object(row.head), base = object(row.base);
  const title = string(row.title);
  const people = [row.assignee, ...rows(row.assignees ?? []), ...rows(row.collaborators ?? [])];
  return {
    number: kind === 'issues' ? issueSequence(repo, ident) : Number(ident),
    title, body: string(row.body).slice(0, 40_000), url: `${repo.url}/${kind}/${ident}`,
    author: string(object(row.user).login), updatedAt: string(row.updated_at), state: string(row.state),
    labels: rows(row.labels ?? []).map(label => string(label.name)).filter(Boolean),
    assignees: [...new Set(people.map(person => string(object(person).login)).filter(Boolean))],
    commentCount: count(row.comments ?? row.comments_count), milestone: string(object(row.milestone).title) || null,
    headSha: sha(head.sha), baseSha: sha(base.sha), totalChangedFiles: count(row.changed_files),
    headRef: string(head.ref) || undefined, headRepository: string(object(head.repo).full_name) || undefined,
    baseRef: string(base.ref) || undefined, isDraft: kind === 'pulls' && (row.draft === true || /^\s*\[(?:wip|draft)\]/i.test(title)),
  };
}

export async function listGiteeItemsPage(
  owner: string, url: string, kind: Kind, page = 1, options: { base?: string; signal?: AbortSignal } = {},
): Promise<{ items: GitItem[]; hasNext: boolean }> {
  const repo = repository(url);
  const params = new URLSearchParams({ state: 'open', per_page: '30', page: String(positive(page)) });
  if (kind === 'pulls' && options.base) params.set('base', options.base);
  const { data, headers } = await pageRows(owner, `${repo.prefix}/${kind}?${params}`, options.signal);
  return { items: data.map(row => item(repo, kind, row)), hasNext: nextPage(headers, page, 30, data.length) };
}

function commentUrl(itemUrl: string, id: number): string {
  return `${itemUrl}#note_${id}`;
}

function comment(row: Row, itemUrl: string): GitComment {
  const id = positive(row.id);
  return {
    id, url: commentUrl(itemUrl, id), body: string(row.body).slice(0, 12_000),
    author: string(object(row.user).login), createdAt: string(row.created_at), updatedAt: string(row.updated_at || row.created_at),
  };
}

function pullFiles(data: Row[]): NonNullable<GitItem['files']> {
  let remaining = 600_000;
  return data.slice(0, 300).map(file => {
    const detail = object(file.patch);
    const path = string(file.filename) || string(detail.new_path) || string(detail.old_path);
    if (!path) throw new Error('Gitee PR 文件路径缺失。');
    const raw = typeof file.patch === 'string' ? file.patch : string(detail.diff ?? file.diff);
    const limit = Math.min(120_000, remaining);
    // 截断时只保留完整行，缺失、超限和远端已截断的差异都要向审阅者标明。
    const patch = raw.length > limit ? raw.slice(0, Math.max(0, raw.lastIndexOf('\n', limit))) : raw;
    remaining -= patch.length;
    const status = string(file.status) || (detail.new_file ? 'added' : detail.deleted_file ? 'removed' : detail.renamed_file ? 'renamed' : 'modified');
    return {
      path, status, additions: count(file.additions) ?? 0, deletions: count(file.deletions) ?? 0, patch: patch || undefined,
      patchTruncated: !patch || patch.length < raw.length || detail.too_large === true || detail.truncated === true || file.truncated === true,
    };
  });
}

export async function getGiteeItem(owner: string, url: string, kind: Kind, number: number, signal?: AbortSignal): Promise<GitItem> {
  const repo = repository(url), ident = remoteIdent(repo, kind, number);
  const path = `${repo.prefix}/${kind}/${ident}`;
  const result = item(repo, kind, object(await giteeApi(owner, path, { signal })), ident);
  if (kind === 'issues') {
    const { data } = await pageRows(owner, `${path}/comments?per_page=100&page=1`, signal);
    result.comments = data.slice(0, 100).map(row => comment(row, result.url));
  } else {
    const files = rows(await giteeApi(owner, `${path}/files`, { signal }));
    result.files = pullFiles(files);
    result.filesTruncated = result.totalChangedFiles !== undefined
      ? result.totalChangedFiles > result.files.length || files.length > 300 : files.length >= 300;
  }
  return result;
}

export async function listGiteeBranches(owner: string, url: string, page: number, signal?: AbortSignal): Promise<BranchDirectory> {
  const repo = repository(url);
  const [{ data, headers }, metadata] = await Promise.all([
    pageRows(owner, `${repo.prefix}/branches?per_page=100&page=${positive(page)}`, signal),
    page === 1 ? giteeApi(owner, repo.prefix, { signal }) : null,
  ]);
  return {
    repoUrl: repo.url, page, hasNext: nextPage(headers, page, 100, data.length),
    defaultBranch: string(object(metadata).default_branch) || undefined,
    branches: data.map(row => {
      if (typeof row.name !== 'string' || !row.name) throw new Error('Gitee 分支目录格式异常。');
      return { name: row.name, protected: row.protected === true, commitSha: sha(object(row.commit).sha) };
    }),
  };
}

async function openCount(owner: string, repo: Repo, kind: Kind): Promise<number> {
  const path = `${repo.prefix}/${kind}?state=open`;
  const { data, headers } = await pageRows(owner, `${path}&per_page=1&page=1`);
  const total = count(headers.get('total_count') ?? headers.get('x-total-count'));
  if (total !== undefined) return total;
  if (!data.length) return 0;
  const pages = count(headers.get('total_page'));
  if (pages !== undefined) return pages;
  const link = headers.get('link') ?? '';
  const last = link.match(/<([^>]+)>\s*;\s*rel\s*=\s*["']?last\b/i)?.[1];
  const lastPage = last ? count(URL.parse(last, origin)?.searchParams.get('page')) : undefined;
  if (lastPage) return lastPage;
  if (link && !nextPage(headers, 1, 1, data.length)) return data.length;
  // 部分响应省略总数；取足一页仍无法证明末页时保留未知。
  const larger = await pageRows(owner, `${path}&per_page=100&page=1`);
  if (nextPage(larger.headers, 1, 100, larger.data.length)) throw new Error('Gitee 未返回完整计数。');
  return larger.data.length;
}

export async function giteeRepositoryCounts(owner: string, url: string): Promise<RepositoryCounts> {
  const repo = repository(url);
  const [issues, pulls] = await Promise.allSettled([openCount(owner, repo, 'issues'), openCount(owner, repo, 'pulls')]);
  return {
    repoUrl: repo.url, fetchedAt: new Date().toISOString(),
    issues: issues.status === 'fulfilled' ? issues.value : null, pulls: pulls.status === 'fulfilled' ? pulls.value : null,
    ...(issues.status === 'rejected' ? { issuesError: 'Issue 数量暂时无法读取，请刷新重试。' } : {}),
    ...(pulls.status === 'rejected' ? { pullsError: 'PR 数量暂时无法读取，请刷新重试。' } : {}),
  };
}

export async function updateGiteeIssue(
  owner: string, url: string, number: number, input: { state?: 'open' | 'closed'; labels?: string[]; assignees?: string[] },
  signal?: AbortSignal,
): Promise<GitItem> {
  if (!input.state && !input.labels && !input.assignees) throw new Error('没有可保存的 Issue 变更。');
  if ([...(input.labels ?? []), ...(input.assignees ?? [])].some(value => !value.trim() || value.includes(','))) {
    throw new Error('Gitee 标签和负责人名称不能为空或含有逗号。');
  }
  const repo = repository(url), ident = remoteIdent(repo, 'issues', number);
  const result = await giteeApi(owner, `/api/v5/repos/${repo.owner}/issues/${ident}`, {
    method: 'PATCH', signal, body: {
      repo: repo.name, ...(input.state ? { state: input.state } : {}),
      ...(input.labels ? { labels: input.labels.join(',') } : {}),
      ...(input.assignees ? { assignee: input.assignees[0] ?? '', collaborators: input.assignees.slice(1).join(',') } : {}),
    },
  });
  return item(repo, 'issues', object(result), ident);
}

async function writableRepository(owner: string, repo: Repo, signal?: AbortSignal): Promise<Row> {
  const account = requireWriter(owner);
  const metadata = object(await giteeApi(owner, repo.prefix, { signal }));
  let permission = repoPermission(metadata);
  if (permission === 'unknown' && object(metadata.permission ?? metadata.permissions).push !== false) {
    // 仓库详情可能省略权限，只查当前令牌所属用户，不能用公开评论接口的成功代替写权限。
    const member = object(await giteeApi(owner, `${repo.prefix}/collaborators/${encodeURIComponent(account.login)}/permission`, { signal }));
    if (string(member.login).toLowerCase() === account.login.toLowerCase()) permission = repoPermission(member);
  }
  if (!['admin', 'maintain', 'write'].includes(permission)) throw new PublishPreconditionError('无法确认当前 Gitee 账户拥有该仓库的写入权限。');
  return metadata;
}

async function preflight<T>(inspect: () => Promise<T>): Promise<T> {
  try { return await inspect(); }
  catch (error) {
    if (error instanceof PublishPreconditionError) throw error;
    throw new PublishPreconditionError(error instanceof GiteeResponseError ? error.message : '发布前检查未完成，请刷新仓库后重试。');
  }
}

function checkCommentTarget(row: Row, repo: Repo, kind: Kind, ident: string) {
  const targetUrl = `${repo.url}/${kind}/${ident}`;
  const url = commentUrl(targetUrl, positive(row.id));
  if (row.html_url != null && row.html_url !== url && !(kind === 'issues' && row.html_url === url + '_link')) {
    throw new Error('远端评论地址与原讨论不匹配。');
  }
  const target = object(object(row.target).issue).number;
  if (kind === 'issues' && target != null && String(target) !== ident) throw new Error('远端评论所属 Issue 不匹配。');
  const pullUrl = row.pull_request_url ?? object(object(row._links).pull_request).href;
  if (kind === 'pulls' && pullUrl != null && pullUrl !== origin + repo.prefix + '/pulls/' + ident) {
    throw new Error('远端评论所属 PR 不匹配。');
  }
  return url;
}

async function prepareComment(owner: string, draft: Draft) {
  const repo = repository(draft.repoUrl);
  const kind: Kind = draft.kind === 'issue' ? 'issues' : 'pulls';
  const ident = remoteIdent(repo, kind, draft.number), path = `${repo.prefix}/${kind}/${ident}`;
  await writableRepository(owner, repo);
  if (draft.kind === 'issue') {
    if (draft.policyRevision !== activePolicy(owner, draft.repoUrl)?.revision) {
      throw new PublishPreconditionError('项目规则已变化，请重新生成并核对回复草稿。');
    }
  } else if (draft.kind === 'review') {
    const source = draft.source;
    const reviewed = source?.type === 'github-item' && !!source.reviewId;
    const pull = reviewed ? await getGiteeItem(owner, repo.url, 'pulls', Number(ident))
      : item(repo, 'pulls', object(await giteeApi(owner, path)), ident);
    if (!pull.headSha || pull.headSha !== draft.baseSha) throw new PublishPreconditionError('PR 已有新提交，请重新分析后再发布。');
    if (reviewed) {
      const end = item(repo, 'pulls', object(await giteeApi(owner, path)), ident);
      if (end.headSha !== pull.headSha || end.baseSha !== pull.baseSha || end.updatedAt !== pull.updatedAt
        || end.body !== pull.body || end.title !== pull.title) throw new PublishPreconditionError('采集差异期间 PR 已更新，请重新审查。');
      const review = getPullRequestReview(owner, draft.repoUrl, Number(ident));
      if (!review || review.id !== source.reviewId || review.revision !== source.reviewRevision || !isReviewCurrent(review, pull)
        || review.policy?.revision !== activePolicy(owner, draft.repoUrl)?.revision
        || (review.coverage && ['queued', 'running', 'stale'].includes(review.coverage.status))) {
        throw new PublishPreconditionError('PR 内容、审查判断或项目规则已变化，请重新生成并审阅草稿。');
      }
    }
  } else throw new PublishPreconditionError('不支持的草稿类型。');
  return { repo, kind, ident, path };
}

export async function publishGiteeDraft(owner: string, draft: Draft): Promise<string> {
  if (draft.kind === 'file') return publishGiteeFileDrafts(owner, [draft]);
  const { repo, kind, ident, path } = await preflight(() => prepareComment(owner, draft));
  const response = object(await giteeApi(owner, `${path}/comments`, { method: 'POST', body: { body: draft.content } }));
  return checkCommentTarget(response, repo, kind, ident);
}

function draftBranch(id: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id)) throw new PublishPreconditionError('文件草稿标识无效。');
  return `repocare/${id}`;
}

function filePaths(drafts: Draft[], repo: Repo): string[] {
  const paths = drafts.map(draft => {
    try {
      const path = repositoryPath(draft.path ?? '');
      apiUrl(`${repo.prefix}/contents/${path.split('/').map(encodeURIComponent).join('/')}`);
      const sensitive = /^(?:\.netrc|_netrc|\.docker|\.gnupg|\.kube|\.gitmodules|\.env.*|git~\d+|id_(?:ecdsa|dsa).*|.*(?:credentials?|private[-_]?key).*|service[-_]?account(?:[.-].*)?\.json)$/i;
      if (path.split('/').some(part => sensitive.test(part) || /[. ]$/.test(part)) || /^\.(?:github|gitee)\/(?:workflows|actions)\//i.test(path)) {
        throw new Error();
      }
      return path;
    } catch { throw new PublishPreconditionError('文件路径不安全或包含敏感目录。'); }
  });
  const names = paths.map(path => path.toLowerCase());
  if (new Set(names).size !== paths.length || names.some(path => names.some(other => other.startsWith(path + '/')))) {
    throw new PublishPreconditionError('文件草稿的路径重复或与目录冲突。');
  }
  return paths;
}

function baseFiles(tree: Row, paths: string[]): (string | undefined)[] {
  if (tree.truncated || !Array.isArray(tree.tree)) throw new PublishPreconditionError('无法核对固定版本的完整目录。');
  const entries = new Map<string, Row | null>();
  for (const value of tree.tree) {
    const entry = object(value);
    if (typeof entry.path !== 'string' || !entry.path) throw new PublishPreconditionError('固定版本的目录数据无效。');
    const key = entry.path.toLowerCase();
    entries.set(key, entries.has(key) ? null : entry);
  }
  return paths.map(path => {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const name = parts.slice(0, i).join('/'), entry = entries.get(name.toLowerCase());
      if (entry === undefined) continue;
      if (!entry || entry.path !== name) throw new PublishPreconditionError('文件路径的大小写与基线目录冲突。');
      const mode = String(entry.mode);
      if (i < parts.length && ['040000', '40000'].includes(mode) && entry.type === 'tree') continue;
      if (i === parts.length && ['100644', '100755'].includes(mode) && entry.type === 'blob' && sha(entry.sha)) return string(entry.sha);
      throw new PublishPreconditionError('不能发布符号链接、子模块或冲突目录。');
    }
    return undefined;
  });
}

function pullNumber(repo: Repo, value: unknown): number | undefined {
  const prefix = repo.url + '/pulls/';
  if (typeof value !== 'string' || !value.startsWith(prefix)) return;
  const suffix = value.slice(prefix.length);
  if (/^[1-9]\d*$/.test(suffix)) return count(suffix);
}

export async function publishGiteeFileDrafts(owner: string, drafts: Draft[]): Promise<string> {
  const first = drafts[0];
  if (!first || drafts.length > 8 || !sha(first.baseSha) || drafts.some(draft =>
    draft.kind !== 'file' || draft.repoUrl !== first.repoUrl || draft.branch !== first.branch || draft.baseSha !== first.baseSha)) {
    throw new PublishPreconditionError('批次需为同仓库、同分支、同基准的 1–8 个文件。');
  }
  const source = drafts.find(draft => draft.source?.type === 'maintenance-patch')?.source;
  const patch = source?.type === 'maintenance-patch' ? source : undefined;
  const localBridgeSource = drafts.find(draft => draft.source?.type === 'local-bridge')?.source;
  const localBridge = localBridgeSource?.type === 'local-bridge' ? localBridgeSource : undefined;
  if (patch && drafts.some(({ source }) => source?.type !== 'maintenance-patch' || source.taskId !== patch.taskId || source.patchId !== patch.patchId)) {
    throw new PublishPreconditionError('请单独发布同一候选补丁。');
  }
  const repo = repository(first.repoUrl), branch = draftBranch(first.id);
  const paths = filePaths(drafts, repo);
  const signal = AbortSignal.timeout(100_000);
  const request = (suffix: string, options?: ApiOptions) => giteeApi(owner, repo.prefix + suffix, { ...options, signal });
  const branchHead = async (ref: string) => sha(object(object(await request(`/branches/${encodeURIComponent(ref)}`)).commit).sha);
  const { base, blobs } = await preflight(async () => {
    const metadata = await writableRepository(owner, repo, signal);
    const base = first.branch || string(metadata.default_branch);
    if (!base || base === branch) throw new PublishPreconditionError('缺少有效的目标分支。');
    const auditDoc = drafts.some(draft => draft.source?.type === 'audit-check' || (!draft.source && draft.runId));
    if (auditDoc && base !== metadata.default_branch) throw new PublishPreconditionError('体检文档改进需基于当前默认分支。');
    if (await branchHead(base) !== first.baseSha) throw new PublishPreconditionError('目标分支已更新，请重新生成草稿。');
    const tree = object(await request(`/git/trees/${first.baseSha}?recursive=1`));
    return { base, blobs: baseFiles(tree, paths) };
  });
  const title = (
    drafts.length === 1 || patch
      ? first.title
      : localBridge?.batchTitle || '改进维护文档'
  ).replace(/^\s*\[draft\]\s*/i, '');
  const localVerified = Boolean(localBridge && drafts.every(draft => draft.source?.type === 'local-bridge' && draft.source.verified));
  const body = [
    `固定基准提交：${first.baseSha}`,
    `修改文件：${paths.join('、')}`,
    ...(patch ? [`候选补丁：${patch.decisionTitle}`, `原候选证据摘要：${patch.evidenceSummary}`] : []),
    ...(localBridge
      ? [
          `本地来源：${localBridge.rootName} (${localBridge.localBranch}@${(localBridge.sourceCommitSha || localBridge.localHeadSha).slice(0, 10)})`,
          ...(localBridge.issueNumber ? [`Refs #${localBridge.issueNumber}`] : []),
          ...(localBridge.gateSummary ? [`提交前工程门禁：${localBridge.gateSummary}`] : []),
          ...(localBridge.matchedCodeowners?.length ? [`匹配 CODEOWNERS 审阅人：${localBridge.matchedCodeowners.join(' ')}`] : []),
          `本机双版对照状态：${localVerified ? '[已通过本机双版对照验证]' : '[待维护者核验草案]'}`,
          localBridge.provenanceMarkdown || localBridge.evidenceSummary,
        ]
      : []),
    '本次交付为草稿，等待维护者审阅。',
  ].join('\n\n');

  // 创建分支可能与目标分支更新并发，必须确认新分支确实指向已审阅的基线。
  // 首次写入之后的异常保留为待核对，避免调用方将部分成功的批次作为全新批次重发。
  try {
    const created = object(await request('/branches', { method: 'POST', body: { branch_name: branch, refs: base } }));
    const start = sha(object(created.commit).sha) ?? await branchHead(branch);
    if ((created.name != null && created.name !== branch) || start !== first.baseSha) throw new Error('新分支未指向已确认的基准提交，请核对远端分支。');
    let head = first.baseSha;
    for (const [i, path] of paths.entries()) {
      const content = Buffer.from(drafts[i].content, 'utf8');
      const result = object(await request(`/contents/${path.split('/').map(encodeURIComponent).join('/')}`, {
        method: blobs[i] ? 'PUT' : 'POST',
        body: { branch, message: drafts[i].title, content: content.toString('base64'), ...(blobs[i] ? { sha: blobs[i] } : {}) },
      }));
      const blob = createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
      const commit = object(result.commit), next = sha(commit.sha);
      if (!next || object(result.content).sha !== blob) throw new Error('无法确认草稿文件的远端提交，请核对交付分支。');
      const parents = commit.parents ?? object(await request(`/commits/${next}`)).parents;
      if (!Array.isArray(parents) || parents.length !== 1 || (sha(parents[0]) ?? sha(object(parents[0]).sha)) !== head) {
        throw new Error('交付分支出现其他提交，请人工核对后处理。');
      }
      head = next;
    }
    const [currentBase, currentHead] = await Promise.all([branchHead(base), branchHead(branch)]);
    if (currentBase !== first.baseSha || currentHead !== head) throw new Error('发布期间分支已更新，已停止创建 PR，请核对交付分支。');
    const pr = object(await request('/pulls', { method: 'POST', body: { title: `[Draft] ${title}`, head: branch, base, body, draft: true } }));
    const number = pullNumber(repo, pr.html_url);
    if (!number || (pr.number != null && count(pr.number) !== number)) throw new Error('Gitee 未返回可确认的草稿 PR 地址，请人工核对。');
    const prHead = object(pr.head), prBase = object(pr.base);
    if ((prHead.ref != null && prHead.ref !== branch) || (prHead.sha != null && prHead.sha !== head)
      || (prBase.ref != null && prBase.ref !== base) || (prBase.sha != null && prBase.sha !== first.baseSha)
      || (pr.title != null && pr.draft !== true && !/^\[draft\]/i.test(string(pr.title)))) {
      throw new Error('远端 PR 与已确认的草稿分支、版本或标题不匹配，请人工核对。');
    }
    return `${repo.url}/pulls/${number}`;
  } catch (error) {
    if (error instanceof PublishPreconditionError) throw new Error('草稿分支发布中断，请核对远端分支和 PR。');
    throw error;
  }
}

function matchesHead(row: Row, repo: Repo, branch: string): boolean {
  const head = object(row.head), remote = object(head.repo);
  if (head.ref !== branch) return false;
  if (remote.full_name != null && string(remote.full_name).toLowerCase() !== repo.fullName.toLowerCase()) return false;
  if (remote.html_url != null) {
    try { return repository(string(remote.html_url)).url.toLowerCase() === repo.url.toLowerCase(); }
    catch { return false; }
  }
  return typeof remote.full_name === 'string';
}

export async function checkGiteePublication(owner: string, draft: Draft): Promise<DraftPublication> {
  const repo = repository(draft.repoUrl);
  const read = async (suffix: string) => giteeApi(owner, repo.prefix + suffix);
  const checkedAt = new Date().toISOString();
  if (draft.kind !== 'file') {
    const kind = draft.kind === 'issue' ? 'issues' : 'pulls', ident = remoteIdent(repo, kind, draft.number);
    const itemUrl = `${repo.url}/${kind}/${ident}`, prefix = itemUrl + '#note_';
    const match = draft.publishedUrl?.startsWith(prefix) && /^([1-9]\d*)(?:_link)?$/.exec(draft.publishedUrl.slice(prefix.length));
    if (!match) throw new Error('缺少可确认的原讨论评论地址，请到 Gitee 人工核对。');
    const id = positive(match[1]);
    const row = object(await read(`/${kind}/comments/${id}`));
    const url = checkCommentTarget(row, repo, kind, ident);
    const target = object(object(row.target).issue);
    const bound = row.html_url === url || (kind === 'issues' ? row.html_url === url + '_link' || String(target.number) === ident
      : (row.pull_request_url ?? object(object(row._links).pull_request).href) === origin + repo.prefix + '/pulls/' + ident);
    if (!bound || positive(row.id) !== id || row.body !== draft.content) throw new Error('远端评论内容或所属讨论已变化，请人工核对。');
    return { ...draft.publication, url, checkedAt, state: 'comment', verification: 'not-verified', verificationRunId: undefined };
  }

  const branch = draft.publication?.branch ?? draftBranch(draft.id);
  if (!/^repocare\/[a-z0-9][a-z0-9_-]{0,127}$/i.test(branch)) throw new Error('草稿交付分支无效。');
  let number = pullNumber(repo, draft.publishedUrl);
  if (!number) {
    if (draft.publishedUrl) throw new Error('草稿 PR 的来源地址无效。');
    const filter = new URLSearchParams({ state: 'all', head: `${repo.owner}:${branch}`, per_page: '100' });
    const { data, headers } = await pageRows(owner, `${repo.prefix}/pulls?${filter}`);
    const found = data.filter(row => matchesHead(row, repo, branch));
    if (found.length !== 1 || nextPage(headers, 1, 100, data.length)) throw new Error('无法唯一确认对应的草稿 PR，请到 Gitee 核对。');
    number = positive(found[0].number);
  }
  const pull = object(await read(`/pulls/${number}`));
  if (positive(pull.number) !== number || !matchesHead(pull, repo, branch)
    || (draft.branch && object(pull.base).ref !== draft.branch)
    || !['open', 'closed', 'merged'].includes(string(pull.state))) throw new Error('PR 来源或目标不匹配，请人工核对。');
  const merged = pull.state === 'merged' || pull.merged === true || !!string(pull.merged_at);
  const mergeSha = merged ? sha(pull.merge_commit_sha) : undefined;
  let verification: DraftPublication['verification'] = 'not-verified';
  let verificationRunId: string | undefined;
  // 合并状态不构成验证证据；仅采用覆盖合并提交、分支与原检查项的实际体检报告。
  if (mergeSha && draft.source?.type === 'audit-check') {
    const report = getOverview(owner).report, checkId = draft.source.checkId;
    if (report?.repository.url === repo.url && report.repository.branch === object(pull.base).ref && sha(report.repository.sha)) {
      const checks = report.checks.filter(check => check.id === checkId);
      if (checks.length) {
        let includes = report.repository.sha === mergeSha;
        if (!includes) {
          const comparison = object(await read(`/compare/${mergeSha}...${report.repository.sha}`));
          includes = object(comparison.merge_base_commit).sha === mergeSha;
        }
        if (includes) {
          verification = checks.every(check => check.status === 'pass') ? 'passed' : 'needs-attention';
          verificationRunId = report.runId;
        }
      }
    }
  }
  return { ...draft.publication, url: `${repo.url}/pulls/${number}`, branch, checkedAt, state: merged ? 'merged'
    : pull.state === 'open' ? 'open' : 'closed', mergeSha, verification, verificationRunId };
}
