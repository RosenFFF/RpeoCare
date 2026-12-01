import { randomUUID } from 'node:crypto';
import { runLocalAudit } from '../../cli/commands/audit';
import { collectStudioFiles } from '../../cli/commands/scan';
import type {
  LocalCockpitPulse,
  LocalIndexFreshness,
  LocalIndexResyncResult,
} from '../../contracts/local-dev';
import {
  isCliSnapshotWorkspace,
  type LocalWorkingTreeSnapshot,
  type LocalWorkspaceState,
} from '../../contracts/zones';
import { buildAuditAgentActionPlan } from '../audit/remediation-agent';
import { getRun } from '../audit/store';
import { buildOrGetRagIndex } from '../rag/engine';
import { computeDiffBlastRadius } from '../studio/analyzers';
import { saveLocalWorkspaceFiles } from '../studio/sample-projects';
import { getProject, saveProject, workbenchTransaction } from '../workbench/store';
import { getLocalWorkspace, saveLocalWorkspace } from './bridge-service';
import { countUnpushedCommits } from './commit-history';
import { inspectLocalContributionContract } from './contribution-contract';
import { saveLocalDirectAuditRun } from './direct-audit-store';
import { runLocalEngineeringGate } from './engineering-gate';
import { listLocalStashes, probeGitIdentity } from './git-ops';
import {
  buildLocalWorkspaceRepoUrl,
  inspectLocalWorkingTree,
  listSafeWorkingTreeFiles,
  openRepository,
  probeLocalGitDirectory,
} from './git-tree';

/**
 * 实时计算本地开发主控台的同屏工程态势脉冲：
 * 聚合 6 项提交前工程门禁、未提交源码联合爆炸半径、Studio/RAG 快照新鲜度、提交身份与待推送计数。
 */
export function computeLocalCockpitPulse(
  owner: string,
  workspaceArg?: LocalWorkspaceState | null,
  treeArg?: LocalWorkingTreeSnapshot | null,
): LocalCockpitPulse {
  const workspace = workspaceArg ?? getLocalWorkspace(owner);
  if (!workspace || isCliSnapshotWorkspace(workspace)) {
    throw new Error('请先连接本机 Git 工作树。');
  }

  const repo = openRepository(workspace.rootPath);
  const tree = treeArg ?? inspectLocalWorkingTree(workspace, { repo });
  const rootPath = tree.workspace.rootPath;

  let blastRadius = null;
  let scannedStudioFileCount: number | null = null;
  if (tree.files.length > 0) {
    const studioFiles = listSafeWorkingTreeFiles(rootPath, { maxFiles: 160, maxBytes: 96 * 1024 });
    scannedStudioFileCount = studioFiles.length;
    blastRadius = computeDiffBlastRadius(
      studioFiles,
      tree.files.map(file => file.path),
    );
  }

  const contributionContract = inspectLocalContributionContract(rootPath, {
    changedPaths: tree.files.map(file => file.path),
    impactedPaths: blastRadius
      ? [...blastRadius.directDependents, ...blastRadius.transitiveDependents]
      : [],
    repository: repo,
  });

  const engineeringGate = runLocalEngineeringGate(rootPath, {
    changedFiles: tree.files,
    repository: repo,
    contributionContract,
  });

  const auditRun = workspace.latestAuditRunId ? getRun(workspace.latestAuditRunId, owner) : null;
  const syncedHeadSha = auditRun?.repository?.sha || workspace.headSha;
  let syncedFileCount = 0;
  if (auditRun?.report) {
    if (scannedStudioFileCount !== null) {
      syncedFileCount = Math.min(120, scannedStudioFileCount);
    } else {
      try {
        const listed = repo.git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], 1)
          .toString('utf8')
          .split('\0')
          .filter(Boolean);
        syncedFileCount = Math.min(120, listed.length);
      } catch {
        syncedFileCount = 0;
      }
    }
  }
  const indexFreshness: LocalIndexFreshness = {
    syncedHeadSha,
    currentHeadSha: tree.workspace.headSha,
    stale: Boolean(!auditRun || syncedHeadSha !== tree.workspace.headSha || !tree.clean),
    dirtyFileCount: tree.files.length,
    syncedFileCount,
    ...(auditRun?.updatedAt || auditRun?.createdAt
      ? { lastSyncedAt: auditRun.updatedAt ?? auditRun.createdAt }
      : {}),
  };

  const gitIdentity = probeGitIdentity(rootPath);
  const stashCount = listLocalStashes(rootPath, 30).length;
  const unpushedCount = countUnpushedCommits(rootPath);

  return {
    inspectedAt: new Date().toISOString(),
    engineeringGate,
    blastRadius,
    contributionContract,
    indexFreshness,
    gitIdentity,
    stashCount,
    unpushedCount,
  };
}

/**
 * 一键重扫本机磁盘最新代码并刷新本地合规体检、Studio 快照与混合 RAG 索引。
 */
export async function resyncLocalStudioIndex(owner: string): Promise<LocalIndexResyncResult> {
  const existing = getLocalWorkspace(owner);
  if (!existing || isCliSnapshotWorkspace(existing)) {
    throw new Error('请先连接本机 Git 工作树。');
  }

  const probed = probeLocalGitDirectory(existing.rootPath, { allowSubdirectory: false });
  const { snapshot, checks } = runLocalAudit(probed.rootPath);
  const tree = inspectLocalWorkingTree({ ...probed, updatedAt: new Date().toISOString() });
  const localEngineeringGate = runLocalEngineeringGate(probed.rootPath, {
    snapshot,
    changedFiles: tree.files,
  });

  const localUrl = buildLocalWorkspaceRepoUrl(probed.repoName, probed.rootPath);
  const repoUrl = probed.detectedRemoteUrl || localUrl;
  const scopeLabel = '本机工作树静态体检与工程门禁，未执行仓库脚本。';
  const plan = await buildAuditAgentActionPlan({
    report: {
      runId: randomUUID(),
      generatedAt: new Date().toISOString(),
      repository: snapshot.repository,
      checks,
      warnings: snapshot.warnings,
      agentStatus: 'disabled',
      scope: scopeLabel,
    },
    snapshot,
  });

  const files = collectStudioFiles(probed.rootPath)
    .filter(file => file.size <= 80 * 1024)
    .slice(0, 120);

  buildOrGetRagIndex({
    owner,
    repoUrl,
    fullName: probed.fullName,
    commitSha: probed.headSha,
    files,
    forceRebuild: true,
  });

  const syncedAt = new Date().toISOString();
  const saved = workbenchTransaction(() => {
    const project = getProject(owner);
    if (project?.sourceKind === 'local') {
      saveProject(owner, {
        repoUrl: project.repoUrl,
        fullName: probed.fullName,
        branch: probed.branch,
        sourceSha: probed.headSha,
        sourceKind: 'local',
        localPath: probed.rootPath,
        connectedRepoUrl: repoUrl,
      });
    }
    const run = saveLocalDirectAuditRun(owner, {
      workspace: probed,
      repoUrl,
      snapshot,
      checks,
      plan,
      localEngineeringGate,
      scopeLabel,
    });
    const updatedWorkspace = saveLocalWorkspace(owner, { ...probed, latestAuditRunId: run.id });
    saveLocalWorkspaceFiles(owner, repoUrl, probed.headSha, files, probed.branch, 'local');
    return { updatedWorkspace, auditRunId: run.id };
  });

  const freshTree: LocalWorkingTreeSnapshot = { ...tree, workspace: saved.updatedWorkspace };
  const pulse = computeLocalCockpitPulse(owner, saved.updatedWorkspace, freshTree);
  if (!freshTree.clean) {
    // 刚执行主动重同步时，标记当前快照已同步最新磁盘代码
    pulse.indexFreshness = {
      ...pulse.indexFreshness,
      syncedHeadSha: saved.updatedWorkspace.headSha,
      stale: false,
      syncedFileCount: files.length,
      lastSyncedAt: syncedAt,
    };
  }

  return {
    syncedAt,
    headSha: saved.updatedWorkspace.headSha,
    branch: saved.updatedWorkspace.branch,
    importedFiles: files.length,
    auditRunId: saved.auditRunId,
    pulse,
  };
}
