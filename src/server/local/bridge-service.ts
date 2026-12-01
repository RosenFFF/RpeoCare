import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { applyPatch, createTwoFilesPatch, parsePatch } from 'diff';
import { runLocalAudit } from '../../cli/commands/audit';
import { collectStudioFiles } from '../../cli/commands/scan';
import { assertSafeRelativeRepoPath } from '../../cli/context';
import { BRIDGE_MAX_FILES } from '../../contracts/cli-bridge';
import type { LocalPairedVerificationRecord } from '../../contracts/local-dev';
import {
  isCliSnapshotWorkspace,
  type LocalWorkingTreeSnapshot,
  type LocalWorkspaceState,
  type PromoteLocalChangesInput,
  type PromoteLocalChangesResult,
  type PromoteLocalCommitInput,
  type WorkspaceBridgeTask,
} from '../../contracts/zones';
import { buildAuditAgentActionPlan } from '../audit/remediation-agent';
import { cachedSchema } from '../audit/schema';
import { db } from '../audit/store';
import { buildOrGetRagIndex } from '../rag/engine';
import { getRemoteRepository, parseRemoteRepositoryUrl } from '../remote/gateway';
import { saveLocalWorkspaceFiles } from '../studio/sample-projects';
import {
  createDraft,
  getIssueTriage,
  getProject,
  getRemoteProject,
  listReproductionJobs,
  saveProject,
  workbenchDb,
  workbenchTransaction,
} from '../workbench/store';
import { inspectLocalCommit } from './commit-history';
import { inspectLocalContributionContract } from './contribution-contract';
import { buildLocalPatchBundle } from './controlled-write';
import { saveLocalDirectAuditRun } from './direct-audit-store';
import { runLocalEngineeringGate } from './engineering-gate';
import {
  analyzeLocalFileDiff,
  buildLocalWorkspaceRepoUrl,
  inspectLocalWorkingTree,
  openRepository,
  probeLocalGitDirectory,
  readLocalFileForBridge,
} from './git-tree';
import { findBlockingRegressionForWorktree, getLocalVerificationById } from './paired-verification';
import { recordRecentLocalWorkspace } from './recent-workspaces';
import { tryParseLocalTestCommand } from './test-command-policy';

const REMOTE_PR_BATCH_LIMIT = 8;

const bridgeDb = cachedSchema(db, database => {
  database.exec(`
    CREATE TABLE IF NOT EXISTS local_workspaces (owner TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workspace_bridges (owner TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL);
  `);
});

type StateTable = 'local_workspaces' | 'workspace_bridges';

function readState<T>(table: StateTable, owner: string): T | null {
  const row = bridgeDb().prepare(`SELECT state FROM ${table} WHERE owner = ?`).get(owner);
  return row ? JSON.parse(String(row.state)) as T : null;
}

function writeState<T>(table: StateTable, owner: string, state: T, updatedAt: string): T {
  const json = JSON.stringify(state);
  bridgeDb().prepare(`INSERT INTO ${table} (owner, state, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(owner) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`)
    .run(owner, json, updatedAt);
  return JSON.parse(json) as T;
}

export function getLocalWorkspace(owner: string): LocalWorkspaceState | null {
  return readState<LocalWorkspaceState>('local_workspaces', owner);
}

export function saveLocalWorkspace(owner: string, state: Omit<LocalWorkspaceState, 'updatedAt'>): LocalWorkspaceState {
  const updatedAt = new Date().toISOString();
  const source = state.source ?? (isCliSnapshotWorkspace(state) ? 'cli-snapshot' : 'mounted');
  return writeState('local_workspaces', owner, { ...state, source, updatedAt }, updatedAt);
}

export function clearLocalWorkspace(owner: string): boolean {
  return workbenchTransaction(() => {
    const project = getProject(owner);
    const removed = bridgeDb().prepare('DELETE FROM local_workspaces WHERE owner = ?').run(owner).changes > 0;
    if (project?.sourceKind === 'local' && project.repoUrl.includes('/local-workspace/')) {
      bridgeDb().prepare('DELETE FROM projects WHERE owner = ?').run(owner);
      return true;
    }
    return removed;
  });
}

export async function connectLocalDirectory(owner: string, directory: string): Promise<{
  workspace: LocalWorkspaceState; tree: LocalWorkingTreeSnapshot; auditRunId: string; importedFiles: number;
}> {
  const probed = probeLocalGitDirectory(directory);
  const { snapshot, checks } = runLocalAudit(probed.rootPath);
  const tree = inspectLocalWorkingTree({ ...probed, updatedAt: new Date().toISOString() });
  if (tree.workspace.headSha !== probed.headSha || tree.workspace.branch !== probed.branch) {
    throw new Error('体检期间本地分支或提交已变化，请重新连接。');
  }
  const localEngineeringGate = runLocalEngineeringGate(probed.rootPath, { snapshot, changedFiles: tree.files });
  // 保持与代码工作台读取本地工作区时使用的无碰撞虚拟仓库地址一致。
  const localUrl = buildLocalWorkspaceRepoUrl(probed.repoName, probed.rootPath);
  const repoUrl = probed.detectedRemoteUrl || localUrl;
  const scopeLabel = '本机工作树静态体检与工程门禁，未执行仓库脚本。';
  const plan = await buildAuditAgentActionPlan({
    report: {
      runId: randomUUID(), generatedAt: new Date().toISOString(), repository: snapshot.repository,
      checks, warnings: snapshot.warnings, agentStatus: 'disabled', scope: scopeLabel,
    },
    snapshot,
  });
  const files = collectStudioFiles(probed.rootPath).filter(file => file.size <= 80 * 1024).slice(0, 120);
  const latest = probeLocalGitDirectory(probed.rootPath, { allowSubdirectory: false });
  if (latest.headSha !== probed.headSha || latest.branch !== probed.branch) {
    throw new Error('采集文件期间本地分支或提交已变化，请重新连接。');
  }
  // 索引单独开启事务。先重建，再切换工作区，避免索引失败后仍将挂载记为成功。
  buildOrGetRagIndex({ owner, repoUrl, fullName: probed.fullName, commitSha: probed.headSha, files, forceRebuild: true });
  return workbenchTransaction(() => {
    const project = getProject(owner);
    if (!project || (project.sourceKind === 'local' && project.repoUrl.includes('/local-workspace/'))) {
      saveProject(owner, {
        repoUrl: localUrl, fullName: probed.fullName, branch: probed.branch, sourceSha: probed.headSha,
        sourceKind: 'local', localPath: probed.rootPath, connectedRepoUrl: repoUrl,
      });
    }
    const run = saveLocalDirectAuditRun(owner, {
      workspace: probed, repoUrl, snapshot, checks, plan, localEngineeringGate, scopeLabel,
    });
    const workspace = saveLocalWorkspace(owner, { ...probed, latestAuditRunId: run.id });
    saveLocalWorkspaceFiles(owner, repoUrl, probed.headSha, files, probed.branch);
    recordRecentLocalWorkspace(owner, workspace);
    return { workspace, tree: { ...tree, workspace }, auditRunId: run.id, importedFiles: files.length };
  });
}

export function getActiveBridgeTask(owner: string): WorkspaceBridgeTask | null {
  return readState<WorkspaceBridgeTask>('workspace_bridges', owner);
}

export function saveBridgeTask(owner: string, task: WorkspaceBridgeTask): WorkspaceBridgeTask {
  return writeState('workspace_bridges', owner, task, new Date().toISOString());
}

export function clearBridgeTask(owner: string): boolean {
  return bridgeDb().prepare('DELETE FROM workspace_bridges WHERE owner = ?').run(owner).changes > 0;
}

function extractRemoteInvestigationContext(
  owner: string,
  repoUrl: string,
  issueNumber: number,
): {
  prefillTargetCommand?: string;
  prefillFailureSignal?: string;
  investigationSummary?: string;
  sourceTaskId?: string;
  extraPaths: string[];
} {
  let prefillTargetCommand: string | undefined;
  let prefillFailureSignal: string | undefined;
  let investigationSummary: string | undefined;
  let sourceTaskId: string | undefined;
  const extraPaths: string[] = [];

  try {
    const jobs = listReproductionJobs(owner, repoUrl, issueNumber);
    for (const job of jobs) {
      const testStep = job.plan?.steps?.find(step => step.type === 'run-test' && step.command);
      if (testStep?.command) {
        const parsed = tryParseLocalTestCommand(testStep.command);
        if (parsed) {
          prefillTargetCommand = parsed.command;
          const reqSignal = job.verification?.requirements?.[0]?.failureSignal;
          const oracleSignal = job.plan?.oracle?.type !== 'all-steps-pass' ? job.plan?.oracle?.value : undefined;
          prefillFailureSignal = (reqSignal || oracleSignal || '').trim() || undefined;
          if (!investigationSummary && job.plan?.summary) {
            investigationSummary = job.plan.summary.trim().slice(0, 320);
          }
          break;
        }
      }
    }
  } catch {
    // 复现表为空或不可读时静默跳过
  }

  try {
    const triage = getIssueTriage(owner, repoUrl, issueNumber);
    if (triage) {
      if (!investigationSummary && triage.summaryZh) {
        investigationSummary = triage.summaryZh.trim().slice(0, 320);
      }
      const evidenceList = triage.investigation?.evidence;
      if (Array.isArray(evidenceList)) {
        for (const item of evidenceList) {
          if (item?.kind === 'file' && typeof item.label === 'string') {
            const candidate = item.label.split(':')[0]?.trim();
            if (candidate && !candidate.includes('..') && !/\s/.test(candidate)) {
              extraPaths.push(candidate);
            }
          }
        }
      }
    }
  } catch {
    // 忽略分诊记录读取异常
  }

  try {
    const row = workbenchDb()
      .prepare(
        `SELECT id, state FROM maintenance_tasks
         WHERE owner = ? AND repo = ? AND COALESCE(json_extract(state, '$.number'), 0) = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(owner, repoUrl, issueNumber) as { id?: string; state?: string } | undefined;
    if (row?.id && row.state) {
      sourceTaskId = row.id;
      const parsed = JSON.parse(row.state) as {
        summary?: string;
        conclusion?: string;
        evidence?: Array<{ path?: string }>;
      };
      const note = parsed.conclusion || parsed.summary;
      if (note?.trim()) {
        investigationSummary = note.trim().slice(0, 360);
      }
      if (Array.isArray(parsed.evidence)) {
        for (const item of parsed.evidence) {
          if (typeof item?.path === 'string' && item.path.trim()) extraPaths.push(item.path.trim());
        }
      }
    }
  } catch {
    // maintenance_tasks 表尚未初始化时安全降级
  }

  return {
    ...(prefillTargetCommand ? { prefillTargetCommand } : {}),
    ...(prefillFailureSignal ? { prefillFailureSignal } : {}),
    ...(investigationSummary ? { investigationSummary } : {}),
    ...(sourceTaskId ? { sourceTaskId } : {}),
    extraPaths,
  };
}

export function bridgeIssueToLocal(owner: string, input: {
  repoUrl: string; issueNumber: number; externalIssueIdent?: string; issueTitle: string;
  issueUrl?: string; summaryZh?: string; relatedPaths?: string[];
}): WorkspaceBridgeTask {
  const repo = parseRemoteRepositoryUrl(input.repoUrl);
  if (!Number.isSafeInteger(input.issueNumber) || input.issueNumber < 1 || !input.issueTitle.trim()) {
    throw new Error('请提供有效的 Issue 编号和标题。');
  }
  const remoteCtx = extractRemoteInvestigationContext(owner, repo.url, input.issueNumber);
  const mergedPaths = [...new Set([...(input.relatedPaths ?? []), ...remoteCtx.extraPaths])].slice(0, 16);
  return saveBridgeTask(owner, {
    id: randomUUID(), direction: 'remote-to-local', provider: repo.provider,
    remoteRepoUrl: repo.url, remoteFullName: repo.fullName, issueNumber: input.issueNumber,
    externalIssueIdent: input.externalIssueIdent, issueTitle: input.issueTitle, issueUrl: input.issueUrl,
    summaryZh: input.summaryZh || remoteCtx.investigationSummary,
    relatedPaths: mergedPaths,
    ...(remoteCtx.prefillTargetCommand ? { prefillTargetCommand: remoteCtx.prefillTargetCommand } : {}),
    ...(remoteCtx.prefillFailureSignal ? { prefillFailureSignal: remoteCtx.prefillFailureSignal } : {}),
    ...(remoteCtx.investigationSummary ? { investigationSummary: remoteCtx.investigationSummary } : {}),
    ...(remoteCtx.sourceTaskId ? { sourceTaskId: remoteCtx.sourceTaskId } : {}),
    suggestedBranch: `fix/issue-${input.issueNumber}`, createdAt: new Date().toISOString(), status: 'active',
  });
}

function matchesVerifiedPatch(
  record: LocalPairedVerificationRecord,
  files: { path: string; beforeContent: string; afterContent: string }[],
): boolean {
  if (record.verdict !== 'improved' || !files.every(file => record.includedPaths.includes(file.path))) return false;
  try {
    // 校验整次对照的补丁，再将所选文件的已验证差异与此次草稿正文逐一比对。
    const bundle = buildLocalPatchBundle(record.rootPath, record.includedPaths);
    if (bundle.headSha !== record.headSha || bundle.patchSha256 !== record.diffFingerprint) return false;
    const patches = new Map(parsePatch(bundle.patch).map(patch => [patch.newFileName, patch] as const));
    return files.every(({ path, beforeContent, afterContent }) => {
      const patch = patches.get('b/' + path);
      return patch !== undefined && applyPatch(beforeContent, patch, { autoConvertLineEndings: false }) === afterContent;
    });
  } catch {
    // 验证后撤销了某项改动时可能无法重建整包，已安全读取的草稿只能按未验证保存。
    return false;
  }
}

export async function promoteLocalChangesToDrafts(
  owner: string, input: PromoteLocalChangesInput, signal?: AbortSignal,
): Promise<PromoteLocalChangesResult> {
  const workspace = getLocalWorkspace(owner);
  if (!workspace || isCliSnapshotWorkspace(workspace)) throw new Error('请先连接本机工作区。');
  if (!input.paths.length || input.paths.length > BRIDGE_MAX_FILES) {
    throw new Error(`每次桥接须选择 1 至 ${BRIDGE_MAX_FILES} 个文件。`);
  }
  const paths = [...new Set(input.paths.map(assertSafeRelativeRepoPath))];
  const requestSignal = signal ?? AbortSignal.timeout(30_000);
  requestSignal.throwIfAborted();
  // 接单后用户可能已经切换分支，草稿需要记录此次读取的版本。
  const local = probeLocalGitDirectory(workspace.rootPath, { allowSubdirectory: false });
  const verification = input.localVerificationId === undefined ? null : getLocalVerificationById(owner, input.localVerificationId);
  if (input.localVerificationId !== undefined) {
    if (!verification || verification.rootPath !== local.rootPath || verification.headSha !== local.headSha) {
      throw new Error('本机双版验证记录不存在，或与当前工作树和 HEAD 不匹配。');
    }
    if (verification.regressed || verification.verdict === 'regressed') {
      throw new Error('本机双版验证发现回归，已阻止转入草稿箱。');
    }
  }
  // 即使未勾选附带回执（未传 localVerificationId），只要当前工作树存在未解决的回归硬阻断，服务端仍强制拦停。
  const blockingRegression = findBlockingRegressionForWorktree(owner, local.rootPath, paths);
  if (blockingRegression) {
    throw new Error(
      `本机双版对照验证发现正常行为回归（${blockingRegression.regressedCommands.join('、') || blockingRegression.verdictTitle}），已强制阻断转入草稿箱，请修复并重新验证后再交付。`,
    );
  }
  const remoteProject = getRemoteProject(owner);
  const fallbackUrl = remoteProject?.sourceKind === 'sample' ? undefined : remoteProject?.repoUrl;
  const url = input.targetRepoUrl?.trim() || local.detectedRemoteUrl || fallbackUrl;
  if (!url) throw new Error('请指定目标 GitHub 或 Gitee 仓库。');
  const target = parseRemoteRepositoryUrl(url);
  if (target.owner.toLowerCase() === 'local-workspace') throw new Error('请选择真实的远端仓库。');

  const task = getActiveBridgeTask(owner);
  const activeBridge = task?.status === 'active' && task.remoteRepoUrl.toLowerCase() === target.url.toLowerCase() ? task : null;
  if (input.bridgeTaskId !== undefined && input.bridgeTaskId !== activeBridge?.id) {
    throw new Error('指定的桥接任务与当前任务或目标仓库不匹配。');
  }
  const remote = await getRemoteRepository(owner, target.url, requestSignal, input.targetBranch?.trim() || undefined);
  requestSignal.throwIfAborted();
  if (!remote.branch || !/^[0-9a-f]{40}$/i.test(remote.sha)) throw new Error('无法锁定目标分支及其完整提交编号。');
  const files = paths.map(path => ({ path, ...readLocalFileForBridge(local.rootPath, path) }));
  const verifiedByLocalPair = verification !== null && matchesVerifiedPatch(verification, files);
  const warnings: string[] = [];
  if (verification && !verifiedByLocalPair) warnings.push('双版验证未能证明本批草稿正文获得改善，已按未验证保存。');
  const latest = probeLocalGitDirectory(local.rootPath, { allowSubdirectory: false });
  if (latest.branch !== local.branch || latest.headSha !== local.headSha) throw new Error('读取期间本地分支或提交已变化，请重试。');
  requestSignal.throwIfAborted();

  // 服务端同步构建该批次的 AI 贡献可信溯源单与社区准入元数据，随草稿直达远端草稿箱与 Draft PR 正文
  let provenanceMarkdown: string | undefined;
  let matchedCodeowners: string[] | undefined;
  let gateSummary: string | undefined;
  let dcoRequired: boolean | undefined;
  try {
    const { buildAiContributionProvenance } = await import('./provenance');
    const provenance = buildAiContributionProvenance(owner, local.rootPath, {
      paths,
      localVerificationId: verifiedByLocalPair ? verification?.id : undefined,
    });
    provenanceMarkdown = provenance.markdownEvidenceBlock;
    matchedCodeowners = provenance.contributionCompliance.matchedCodeowners;
    gateSummary = `${provenance.engineeringGate.passCount}/${provenance.engineeringGate.totalCount} 通过（${provenance.engineeringGate.blockerCount} 阻断，${provenance.engineeringGate.attentionCount} 关注）`;
    dcoRequired = provenance.contributionCompliance.dcoRequired;
  } catch {
    // 溯源单构建失败时不阻断核心草稿保存，仍保留原有 diff SHA-256 证据摘要
  }

  return workbenchTransaction(() => {
    const current = getLocalWorkspace(owner);
    if (current?.rootPath !== workspace.rootPath || current.latestAuditRunId !== workspace.latestAuditRunId) {
      throw new Error('本地工作区已切换，请刷新后重试。');
    }
    if (activeBridge) {
      const currentTask = getActiveBridgeTask(owner);
      if (currentTask?.id !== activeBridge.id || currentTask.status !== 'active') throw new Error('桥接任务已更新，请刷新后重试。');
    }
    if (local.headSha !== remote.sha) warnings.push('本地提交与远端基准不同，请审阅草稿中的完整文件改动。');
    const evidence = verifiedByLocalPair ? '本次本机临时工作树双版对照证明工作树候选版获得改善。' : '草稿未关联通过的本机双版验证证据。';
    const prefix = input.titlePrefix?.trim() || '本地变更';
    const singleBatchTitle = activeBridge?.issueNumber
      ? `${prefix} (Issue #${activeBridge.externalIssueIdent || activeBridge.issueNumber})`
      : `${prefix} (${files.length} 个文件)`;
    const totalChunks = Math.ceil(files.length / REMOTE_PR_BATCH_LIMIT);
    const draftIds: string[] = [];
    for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
      const start = chunkIdx * REMOTE_PR_BATCH_LIMIT;
      const chunk = files.slice(start, start + REMOTE_PR_BATCH_LIMIT);
      const bridgeBatchId = randomUUID();
      const batchTitle = totalChunks === 1 ? singleBatchTitle : `${prefix} · 批次 ${chunkIdx + 1}/${totalChunks}`;
      for (const { path, beforeContent, afterContent, diff, security } of chunk) {
        if (!security.passed) warnings.push(`${path} 的静态安全检查未通过，请审阅后再交付。`);
        const diffHash = createHash('sha256').update(diff).digest('hex');
        const draft = createDraft(owner, {
          kind: 'file', repoUrl: target.url, branch: remote.branch, baseSha: remote.sha, path,
          title: `${prefix} · ${path}`, before: beforeContent, content: afterContent,
          source: {
            type: 'local-bridge', rootName: local.repoName, localBranch: local.branch, localHeadSha: local.headSha,
            securityScore: security.score, securityPassed: security.passed, verified: verifiedByLocalPair,
            localVerificationId: verifiedByLocalPair ? verification?.id : undefined,
            bridgeTaskId: activeBridge?.id, issueNumber: activeBridge?.issueNumber,
            bridgeBatchId, batchTitle, batchSize: chunk.length,
            evidenceSummary: `本地差异 SHA-256：${diffHash}。静态安全评分 ${security.score}。${evidence}`,
            ...(provenanceMarkdown ? { provenanceMarkdown } : {}),
            ...(matchedCodeowners?.length ? { matchedCodeowners } : {}),
            ...(gateSummary ? { gateSummary } : {}),
            ...(dcoRequired !== undefined ? { dcoRequired } : {}),
          },
        });
        draftIds.push(draft.id);
      }
    }
    if (totalChunks > 1) {
      warnings.push(`远端单次原子 Draft PR 最多包含 ${REMOTE_PR_BATCH_LIMIT} 个文件，已自动按每批最多 ${REMOTE_PR_BATCH_LIMIT} 个文件划分为 ${totalChunks} 个可整批联合发布的草稿组。`);
    }
    if (!input.keepRemoteProject) {
      saveProject(owner, {
        repoUrl: target.url, fullName: remote.fullName, branch: remote.branch, sourceSha: remote.sha,
        sourceKind: target.provider, provider: target.provider,
      });
    }
    if (activeBridge) saveBridgeTask(owner, { ...activeBridge, status: 'promoted' });
    return { targetRepoUrl: target.url, provider: target.provider, baseSha: remote.sha, draftIds,
      securityPassed: files.every(file => file.security.passed), verifiedByLocalPair, warnings };
  });
}

function readCommitBlobUtf8(repo: ReturnType<typeof openRepository>, rev: string, path: string): string | null {
  const bytes = repo.git(['show', '--no-ext-diff', '--no-textconv', `${rev}:${path}`], 1);
  if (!bytes.length) return '';
  if (bytes.length > 120 * 1024 || bytes.includes(0) || !isUtf8(bytes)) return null;
  return bytes.toString('utf8');
}

/**
 * 将本地已提交的 Commit（如在轨道 A 完成受控提交后的本地待推送提交）一键按原子批次桥接转入远端草稿箱。
 * 保留安全边界：跳过二进制/删除/超限文件，逐文件重算 AST 安全评分，固定标记 verified: false。
 */
export async function promoteLocalCommitToDrafts(
  owner: string,
  input: PromoteLocalCommitInput,
  signal?: AbortSignal,
): Promise<PromoteLocalChangesResult> {
  const workspace = getLocalWorkspace(owner);
  if (!workspace || isCliSnapshotWorkspace(workspace)) throw new Error('请先连接本机工作区。');
  const sha = input.commitSha?.trim();
  if (!sha || !/^[0-9a-f]{7,40}$/i.test(sha)) {
    throw new Error('请提供有效的本地 Commit SHA。');
  }
  const requestSignal = signal ?? AbortSignal.timeout(30_000);
  requestSignal.throwIfAborted();

  const local = probeLocalGitDirectory(workspace.rootPath, { allowSubdirectory: false });
  const inspection = inspectLocalCommit(local.rootPath, sha);
  const fullSha = inspection.commit.sha;
  const repo = openRepository(local.rootPath);

  const remoteProject = getRemoteProject(owner);
  const fallbackUrl = remoteProject?.sourceKind === 'sample' ? undefined : remoteProject?.repoUrl;
  const url = input.targetRepoUrl?.trim() || local.detectedRemoteUrl || fallbackUrl;
  if (!url) throw new Error('请先关联目标 GitHub 或 Gitee 远端仓库，再推送本地提交至远端草稿箱。');
  const target = parseRemoteRepositoryUrl(url);
  if (target.owner.toLowerCase() === 'local-workspace') throw new Error('请选择真实的远端仓库。');

  const task = getActiveBridgeTask(owner);
  const activeBridge = task?.status === 'active' && task.remoteRepoUrl.toLowerCase() === target.url.toLowerCase() ? task : null;
  if (input.bridgeTaskId !== undefined && input.bridgeTaskId !== activeBridge?.id) {
    throw new Error('指定的桥接任务与当前任务或目标仓库不匹配。');
  }

  const remote = await getRemoteRepository(owner, target.url, requestSignal, input.targetBranch?.trim() || undefined);
  requestSignal.throwIfAborted();
  if (!remote.branch || !/^[0-9a-f]{40}$/i.test(remote.sha)) throw new Error('无法锁定目标分支及其完整提交编号。');

  const warnings: string[] = [];
  const preparedFiles: Array<{
    path: string;
    beforeContent: string;
    afterContent: string;
    diff: string;
    security: ReturnType<typeof analyzeLocalFileDiff>['security'];
  }> = [];

  for (const change of inspection.files) {
    if (preparedFiles.length >= BRIDGE_MAX_FILES) {
      warnings.push(`单次桥接最多包含 ${BRIDGE_MAX_FILES} 个文件，已截取该提交前 ${BRIDGE_MAX_FILES} 个文本文件。`);
      break;
    }
    if (change.kind === 'deleted') {
      warnings.push(`文件 ${change.path} 为删除操作，远端受控草稿箱暂不直接提交删除，请发布后在远端核对。`);
      continue;
    }
    let safeRel: string;
    try {
      safeRel = assertSafeRelativeRepoPath(change.path);
    } catch {
      warnings.push(`跳过不安全路径：${change.path}。`);
      continue;
    }
    const afterContent = readCommitBlobUtf8(repo, fullSha, safeRel);
    if (afterContent === null) {
      warnings.push(`跳过二进制或超过 120 KiB 的文件：${safeRel}。`);
      continue;
    }
    const beforePath = change.kind === 'renamed' && change.previousPath ? change.previousPath : safeRel;
    const beforeContent = inspection.parentSha
      ? (readCommitBlobUtf8(repo, inspection.parentSha, beforePath) ?? '')
      : '';
    const diff = createTwoFilesPatch(`a/${beforePath}`, `b/${safeRel}`, beforeContent, afterContent, '', '', { context: 3 }) ?? '';
    const analysis = analyzeLocalFileDiff(local.rootPath, safeRel, afterContent, diff, change.kind === 'added');
    preparedFiles.push({ path: safeRel, beforeContent, afterContent, diff, security: analysis.security });
  }

  if (!preparedFiles.length) {
    throw new Error('该本地提交中没有可安全桥接的 UTF-8 文本改动文件（纯删除或二进制文件请通过 .patch 交付）。');
  }

  const paths = preparedFiles.map(f => f.path);
  const contract = inspectLocalContributionContract(local.rootPath, { changedPaths: paths, repository: repo });
  const gate = runLocalEngineeringGate(local.rootPath, { repository: repo, contributionContract: contract });
  const matchedCodeowners = contract.codeowners?.matchedOwners.map(o => o.owner) ?? [];
  const gateSummary = `${gate.passCount}/${gate.items.length} 通过（${gate.blockerCount} 阻断，${gate.attentionCount} 关注）`;
  const provenanceMarkdown = [
    '<!-- RepoCare Verified Evidence (Server-Generated, Do Not Fabricate) -->',
    '### RepoCare 本地已提交 Commit 交付溯源摘要',
    '',
    `- **来源提交**：\`${local.branch}@${fullSha.slice(0, 10)}\` — ${inspection.commit.subject}`,
    `- **提交作者**：${inspection.commit.authorName} <${inspection.commit.authorEmail}>`,
    `- **纳入文件**：共 ${preparedFiles.length} 个（提交整包 AST 安全评分 ${inspection.security.score}/100）`,
    `- **工程门禁状态**：${gateSummary}`,
    ...(matchedCodeowners.length ? [`- **匹配 CODEOWNERS 审阅人**：${matchedCodeowners.join('、')}`] : []),
    '- **双版同测试对照记录**：来源于已提交历史 Commit，尚未针对该提交执行远端隔离容器重跑（标记为待维护者核验）。',
  ].join('\n');

  const prefix = input.titlePrefix?.trim() || inspection.commit.subject.slice(0, 72);
  const totalChunks = Math.ceil(preparedFiles.length / REMOTE_PR_BATCH_LIMIT);

  return workbenchTransaction(() => {
    const draftIds: string[] = [];
    for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx += 1) {
      const start = chunkIdx * REMOTE_PR_BATCH_LIMIT;
      const chunk = preparedFiles.slice(start, start + REMOTE_PR_BATCH_LIMIT);
      const bridgeBatchId = randomUUID();
      const batchTitle = totalChunks === 1 ? prefix : `${prefix} · 批次 ${chunkIdx + 1}/${totalChunks}`;
      for (const { path, beforeContent, afterContent, diff, security } of chunk) {
        if (!security.passed) warnings.push(`${path} 的静态安全检查未通过，请审阅后再交付。`);
        const diffHash = createHash('sha256').update(diff).digest('hex');
        const draft = createDraft(owner, {
          kind: 'file',
          repoUrl: target.url,
          branch: remote.branch,
          baseSha: remote.sha,
          path,
          title: `${prefix} · ${path}`,
          before: beforeContent,
          content: afterContent,
          source: {
            type: 'local-bridge',
            rootName: local.repoName,
            localBranch: local.branch,
            localHeadSha: local.headSha,
            sourceCommitSha: fullSha,
            securityScore: security.score,
            securityPassed: security.passed,
            verified: false,
            bridgeTaskId: activeBridge?.id,
            issueNumber: activeBridge?.issueNumber,
            bridgeBatchId,
            batchTitle,
            batchSize: chunk.length,
            evidenceSummary: `来自本地提交 ${fullSha.slice(0, 8)}（${inspection.commit.subject}）。差异 SHA-256：${diffHash}。静态安全评分 ${security.score}。`,
            provenanceMarkdown,
            ...(matchedCodeowners.length ? { matchedCodeowners } : {}),
            gateSummary,
            dcoRequired: contract.dcoRequired,
          },
        });
        draftIds.push(draft.id);
      }
    }
    if (!input.keepRemoteProject) {
      saveProject(owner, {
        repoUrl: target.url,
        fullName: remote.fullName,
        branch: remote.branch,
        sourceSha: remote.sha,
        sourceKind: target.provider,
        provider: target.provider,
      });
    }
    if (activeBridge) saveBridgeTask(owner, { ...activeBridge, status: 'promoted' });
    return {
      targetRepoUrl: target.url,
      provider: target.provider,
      baseSha: remote.sha,
      draftIds,
      securityPassed: preparedFiles.every(f => f.security.passed),
      verifiedByLocalPair: false,
      warnings,
    };
  });
}
