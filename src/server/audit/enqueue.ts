import { createHash, randomUUID } from 'node:crypto';
import type { RepoSnapshot } from '../../contracts/audit';
import { createConfiguredRun } from '../models/run-config';
import { parseRemoteRepositoryUrl, tryParseGitRemoteUrl } from '../remote/url';
import { findSampleProjectById, getLocalWorkspaceFiles } from '../studio/sample-projects';
import { getProject, getRemoteProject, getSnapshot, saveProject, saveSnapshot } from '../workbench/store';
import { isLocalWorkspaceRepository } from './github';
import { claimTask, poolOnline, pulseWorker, releaseTask } from './queue';
import { executeRun } from './runner';
import { createRun, workerOnline } from './store';

function hasRemoteProject(owner: string): boolean {
  const project = getRemoteProject(owner);
  if (!project || project.sourceKind === 'sample') return false;
  const repo = tryParseGitRemoteUrl(project.repoUrl);
  return !!repo && !isLocalWorkspaceRepository(repo) && !findSampleProjectById(repo.url);
}

export function enqueueAudit(owner: string, repoUrl: string, branch?: string, retryOf?: string) {
  const repo = parseRemoteRepositoryUrl(repoUrl.trim());
  const sample = findSampleProjectById(repo.url);
  if (!sample && !isLocalWorkspaceRepository(repo)) {
    const current = getProject(owner);
    const sameProject = current?.repoUrl === repo.url ? current : null;
    const selectedBranch = branch || sameProject?.branch;
    const run = createConfiguredRun(owner, repo.url, retryOf, selectedBranch);
    const sameBranch = sameProject && sameProject.branch === selectedBranch;
    if (!sameBranch || sameProject.sourceKind !== repo.provider || sameProject.provider !== repo.provider) {
      saveProject(owner, {
        ...(sameBranch && sameProject.sourceKind !== 'local' ? sameProject : undefined),
        repoUrl: repo.url, fullName: repo.fullName, branch: selectedBranch,
        sourceKind: repo.provider, provider: repo.provider,
      });
    }
    return run;
  }
  const sourceKind = sample ? 'sample' : 'local';
  const fixedBranch = sample?.descriptor.branch ?? 'local';
  if (branch && branch !== fixedBranch) throw new Error('该工作区快照没有指定的分支。');
  let snapshot: RepoSnapshot | null = retryOf ? getSnapshot(retryOf) : null;
  if (retryOf && !snapshot) throw new Error('原体检快照缺失，无法按原版本重试。');
  if (!snapshot) {
    const local = getLocalWorkspaceFiles(owner, repo.url);
    const files = local?.files ?? sample?.files;
    const sha = local?.commitSha ?? sample?.descriptor.sha;
    if (!files?.length || !sha) throw new Error('此会话中没有可读取的源码快照。');
    snapshot = {
      repository: {
        owner: repo.owner, name: repo.name, url: repo.url, fullName: repo.fullName,
        sourceKind, branch: fixedBranch, sha, language: null, description: '工作区固定源码快照',
      },
      files: files.map(file => {
        const size = Buffer.byteLength(file.content);
        return { path: file.path, size, sha: createHash('sha1').update('blob ' + size + '\0').update(file.content).digest('hex') };
      }),
      contents: files.map(({ path, content }) => ({ path, content, truncated: false })),
      treeTruncated: false, warnings: ['本次仅对工作区源码快照执行规则体检；未调用模型，未运行项目测试。'],
    };
  }
  const frozen = snapshot;
  return createRun(owner, repo.url, retryOf, null, fixedBranch, runId => {
    saveSnapshot(runId, frozen);
    if (sourceKind !== 'local' || !hasRemoteProject(owner)) {
      saveProject(owner, { repoUrl: repo.url, fullName: repo.fullName, branch: fixedBranch, sourceKind });
    }
  });
}

export async function runInlineAuditTask() {
  const worker = `inline-${randomUUID()}`;
  const claimed = claimTask(worker);
  if (!claimed) return;
  const controller = new AbortController();
  const heartbeat = setInterval(() => {
    try { pulseWorker(worker, false); } catch { controller.abort(); }
  }, 10_000);
  heartbeat.unref();
  try { await executeRun(claimed.id, controller.signal, worker); }
  finally { clearInterval(heartbeat); releaseTask(worker, claimed.id); }
}

export function wakeInlineAuditWorker() {
  if (
    process.env.NODE_ENV !== 'test'
    && process.env.REPOCARE_DISABLE_INLINE_FALLBACK !== 'true'
    && !poolOnline()
    && !workerOnline()
  ) {
    queueMicrotask(() => {
      void runInlineAuditTask().catch(() => console.error('内联体检执行失败，请检查数据库和队列状态。'));
    });
  }
}
