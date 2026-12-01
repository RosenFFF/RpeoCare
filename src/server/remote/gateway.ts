import { z } from 'zod';
import type { Repository, RepoSnapshot } from '../../contracts/audit';
import type { BranchDirectory } from '../../contracts/branches';
import type { RepositoryCounts } from '../../contracts/overview';
import type { GithubRepositoryPage } from '../../contracts/repositories';
import type { Draft, DraftPublication, GitItem, PullRequestCheck } from '../../contracts/workbench';
import type { RemoteProvider } from '../../contracts/zones';
import { prepareReviewFiles, reviewFingerprint } from '../../shared/lib/pr-review-context';
import { collectRepository, getRepository } from '../audit/github';
import {
  checkGiteePublication, getGiteeItem, giteeRepositoryCounts, listGiteeBranches,
  listGiteeItemsPage, listGiteeRepositories, publishGiteeDraft, publishGiteeFileDrafts,
  updateGiteeIssue,
} from '../gitee/api';
import { collectGiteeRepository, getGiteeRepository } from '../gitee/audit-collector';
import { giteeAccount, withGiteeOwner } from '../gitee/connection';
import {
  getItem, getPullRequestReviewContext, githubApi, listBranches, listItemsPage, publishDraft, publishFileDrafts,
  PublishPreconditionError, repoPath, repositoryCounts, updateIssue,
} from '../github/api';
import { githubAccount, withGithubOwner } from '../github/connection';
import { listRepositories } from '../github/repositories';
import { getOverview } from '../workbench/overview';
import { detectRemoteProvider, parseRemoteRepositoryUrl } from './url';

export { PublishPreconditionError } from '../github/api';
export { parseRemoteRepositoryUrl, tryParseGitRemoteUrl, detectRemoteProvider, remoteWebOrigin } from './url';

export async function getRemoteRepository(
  owner: string | undefined, url: string, signal: AbortSignal, requestedBranch?: string,
): Promise<Repository> {
  if (parseRemoteRepositoryUrl(url).provider === 'gitee') {
    const read = () => getGiteeRepository(url, signal, requestedBranch);
    return owner ? withGiteeOwner(owner, read) : read();
  }
  const read = () => getRepository(url, signal, requestedBranch);
  return owner ? withGithubOwner(owner, read) : read();
}

export async function collectRemoteRepository(
  owner: string | undefined, repository: Repository, signal: AbortSignal,
  onProgress?: (message: string, completed: number, total: number) => void,
): Promise<RepoSnapshot> {
  if (repository.sourceKind === 'gitee' || detectRemoteProvider(repository.url) === 'gitee') {
    const collect = () => collectGiteeRepository(repository, signal, onProgress);
    return owner ? withGiteeOwner(owner, collect) : collect();
  }
  const collect = () => collectRepository(repository, signal, onProgress);
  return owner ? withGithubOwner(owner, collect) : collect();
}

export async function listRemoteRepositories(
  owner: string, provider: RemoteProvider, query: { page: number; affiliation: 'owner' | 'all' },
  signal?: AbortSignal,
): Promise<GithubRepositoryPage> {
  if (provider === 'gitee') return listGiteeRepositories(owner, query, signal);
  const page = await listRepositories(owner, query, signal);
  return {
    ...page,
    provider: 'github',
    repositories: page.repositories.map(repository => ({ ...repository, provider: 'github' })),
  };
}

export async function listRemoteItemsPage(
  owner: string, url: string, kind: 'issues' | 'pulls', page = 1,
  options: { base?: string; signal?: AbortSignal } = {},
): Promise<{ items: GitItem[]; hasNext: boolean }> {
  const list = detectRemoteProvider(url) === 'gitee' ? listGiteeItemsPage : listItemsPage;
  return list(owner, url, kind, page, options);
}

export async function getRemoteItem(
  owner: string, url: string, kind: 'issues' | 'pulls', number: number, signal?: AbortSignal,
): Promise<GitItem> {
  const get = detectRemoteProvider(url) === 'gitee' ? getGiteeItem : getItem;
  return get(owner, url, kind, number, signal);
}

export interface RemotePullRequestReviewContext {
  item: GitItem;
  checks: PullRequestCheck[];
  checksAvailable: boolean;
  linkedIssues: NonNullable<GitItem['linkedIssues']>;
  files: NonNullable<GitItem['files']>;
  headSha: string;
  baseSha: string;
  contextFingerprint: string;
}

export async function getRemotePullRequestReviewContext(
  owner: string,
  repoUrl: string,
  number: number,
  signal?: AbortSignal,
): Promise<RemotePullRequestReviewContext> {
  if (detectRemoteProvider(repoUrl) === 'gitee') {
    const result = await getGiteeItem(owner, repoUrl, 'pulls', number, signal);
    if (!result.headSha || !result.baseSha) {
      throw new Error('无法锁定 PR 的 head/base SHA，未生成审查。');
    }
    const files = result.files || [];
    const checks: PullRequestCheck[] = [];
    const linkedIssues: NonNullable<GitItem['linkedIssues']> = [];
    const warnings = [...(result.snapshotWarnings || []), 'Gitee Checks 状态暂不支持自动读取；不代表检查通过。'];
    result.checks = checks;
    result.checksAvailable = false;
    result.snapshotWarnings = warnings;
    result.linkedIssues = linkedIssues;
    const contextFingerprint = reviewFingerprint(result, prepareReviewFiles(files));
    return {
      item: result,
      checks,
      checksAvailable: false,
      linkedIssues,
      files,
      headSha: result.headSha,
      baseSha: result.baseSha,
      contextFingerprint,
    };
  }

  const context = await getPullRequestReviewContext(owner, repoUrl, number, signal);
  const checksAvailable = Boolean(context.item.checksAvailable);
  const linkedIssues = context.item.linkedIssues ?? [];
  const contextFingerprint = reviewFingerprint(context.item, prepareReviewFiles(context.files));
  return {
    ...context,
    checksAvailable,
    linkedIssues,
    contextFingerprint,
  };
}

export async function listRemoteBranches(
  owner: string, url: string, page: number, signal?: AbortSignal,
): Promise<BranchDirectory> {
  const list = detectRemoteProvider(url) === 'gitee' ? listGiteeBranches : listBranches;
  return list(owner, url, page, signal);
}

export async function remoteRepositoryCounts(owner: string, url: string): Promise<RepositoryCounts> {
  const counts = detectRemoteProvider(url) === 'gitee' ? giteeRepositoryCounts : repositoryCounts;
  return counts(owner, url);
}

export async function updateRemoteIssue(
  owner: string, url: string, number: number,
  input: { state?: 'open' | 'closed'; labels?: string[]; assignees?: string[] }, signal?: AbortSignal,
): Promise<GitItem> {
  const update = detectRemoteProvider(url) === 'gitee' ? updateGiteeIssue : updateIssue;
  return update(owner, url, number, input, signal);
}

export function hasRemoteWriteAccess(owner: string, url: string): boolean {
  return detectRemoteProvider(url) === 'gitee'
    ? Boolean(giteeAccount(owner)?.canWrite)
    : Boolean(githubAccount(owner)?.canWrite);
}

export function remoteWriteAuthErrorMessage(url: string): string {
  return detectRemoteProvider(url) === 'gitee'
    ? '请先在工作区设置中绑定拥有仓库写入权限的 Gitee 私人令牌。'
    : '请先授权 GitHub 仓库写入权限。';
}

export async function publishRemoteDraft(owner: string, draft: Draft): Promise<string> {
  const publish = detectRemoteProvider(draft.repoUrl) === 'gitee' ? publishGiteeDraft : publishDraft;
  return publish(owner, draft);
}

export async function publishRemoteFileDrafts(owner: string, drafts: Draft[]): Promise<string> {
  const first = drafts[0];
  if (!first || drafts.some(draft => draft.repoUrl !== first.repoUrl)) {
    throw new PublishPreconditionError('请选择同一仓库的文件草稿进行批量发布。');
  }
  const publish = detectRemoteProvider(first.repoUrl) === 'gitee' ? publishGiteeFileDrafts : publishFileDrafts;
  return publish(owner, drafts);
}

export async function checkRemotePublication(owner: string, draft: Draft): Promise<DraftPublication> {
  const repository = parseRemoteRepositoryUrl(draft.repoUrl);
  if (repository.provider === 'gitee') return checkGiteePublication(owner, draft);

  const path = repoPath(draft.repoUrl);
  const read = (suffix: string): Promise<unknown> => githubApi(owner, path + suffix);
  if (draft.kind !== 'file') {
    if (!draft.publishedUrl) throw new Error('评论发布结果无法自动确认，请到原始讨论核对；不会自动重发。');
    const url = new URL(draft.publishedUrl);
    if (url.origin !== 'https://github.com' || !draft.publishedUrl.startsWith(draft.repoUrl + '/')) {
      throw new Error('评论来源地址无效。');
    }
    const pattern = draft.kind === 'issue' ? /^#issuecomment-(\d+)$/ : /^#pullrequestreview-(\d+)$/;
    const id = url.hash.match(pattern)?.[1];
    if (!id) throw new Error('评论标识不足，无法自动核对，请到 GitHub 检查。');
    const endpoint = draft.kind === 'issue' ? `/issues/comments/${id}` : `/pulls/${draft.number}/reviews/${id}`;
    const comment = z.object({ html_url: z.literal(draft.publishedUrl), body: z.literal(draft.content) });
    if (!comment.safeParse(await read(endpoint)).success) throw new Error('远程评论内容或地址已变化，请人工核对。');
    return { ...draft.publication, state: 'comment', checkedAt: new Date().toISOString(), verification: 'not-verified' };
  }

  const branch = draft.publication?.branch || `repocare/${draft.id}`;
  const head = z.object({ ref: z.literal(branch), repo: z.object({ html_url: z.literal(draft.repoUrl) }) });
  const prefix = `${draft.repoUrl}/pull/`;
  const publishedNumber = draft.publishedUrl?.startsWith(prefix) ? draft.publishedUrl.slice(prefix.length) : '';
  let number: number | undefined;
  if (/^\d+$/.test(publishedNumber) && Number.isSafeInteger(Number(publishedNumber))) {
    number = Number(publishedNumber);
  } else {
    const filter = encodeURIComponent(`${repository.owner}:${branch}`);
    const rows = await read(`/pulls?state=all&head=${filter}&per_page=10`);
    const candidate = z.object({ number: z.int().positive(), head });
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const match = candidate.safeParse(row);
        if (match.success) {
          number = match.data.number;
          break;
        }
      }
    }
    if (number === undefined) throw new Error('未找到可确认的 PR。结果保持待核对，请到 GitHub 人工检查，不会自动重发。');
  }

  const detail = z.object({
    head, state: z.enum(['open', 'closed']), merged: z.boolean().optional(), merge_commit_sha: z.string().nullish(),
  }).safeParse(await read(`/pulls/${number}`));
  if (!detail.success) throw new Error('PR 来源不匹配，保持原状态并人工核对。');
  const pull = detail.data;
  const mergeSha = pull.merged ? pull.merge_commit_sha ?? undefined : undefined;
  let verification: DraftPublication['verification'] = 'not-verified';
  let verificationRunId: string | undefined;
  // 合并本身不能证明修复通过，仅采用包含合并提交且匹配原体检项的报告。
  if (mergeSha && /^[a-f0-9]{40}$/i.test(mergeSha) && draft.source?.type === 'audit-check') {
    const report = getOverview(owner).report;
    if (report?.repository.url === draft.repoUrl && (!draft.branch || draft.branch === report.repository.branch)) {
      const checkId = draft.source.checkId;
      const checks = report.checks.filter(check => check.id === checkId);
      if (checks.length) {
        const includesMerge = report.repository.sha === mergeSha || z.object({ status: z.enum(['ahead', 'identical']) })
          .safeParse(await read(`/compare/${mergeSha}...${report.repository.sha}`)).success;
        if (includesMerge) {
          verification = checks.every(check => check.status === 'pass') ? 'passed' : 'needs-attention';
          verificationRunId = report.runId;
        }
      }
    }
  }
  return {
    ...draft.publication, url: prefix + number, branch, state: pull.merged ? 'merged' : pull.state,
    checkedAt: new Date().toISOString(), mergeSha, verification, verificationRunId,
  };
}
