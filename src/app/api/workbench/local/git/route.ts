import type { NextRequest } from 'next/server';
import { z } from 'zod';
import type { LocalGitActionInput } from '@/contracts/local-dev';
import { isCliSnapshotWorkspace } from '@/contracts/zones';
import { ensureSameOrigin, errorResponse, jsonResponse, session, smallJson } from '@/server/audit/http';
import { assertLocalWorkspaceAccess } from '@/server/local/access-guard';
import { getLocalWorkspace, saveLocalWorkspace } from '@/server/local/bridge-service';
import { runLocalEngineeringGate } from '@/server/local/engineering-gate';
import { executeLocalGitAction, getLocalGitOverview } from '@/server/local/git-ops';
import { inspectLocalWorkingTree, probeLocalGitDirectory } from '@/server/local/git-tree';
import { findBlockingRegressionForWorktree, getLocalVerificationById } from '@/server/local/paired-verification';
import { withRepoLock } from '@/server/local/repo-lock';

const gitActionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('switch-branch'), branch: z.string().min(1).max(120) }),
  z.strictObject({
    action: z.literal('create-branch'),
    branch: z.string().min(1).max(120),
    fromRef: z.string().min(1).max(120).optional(),
    checkout: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('stage-files'),
    paths: z.array(z.string().min(1).max(400)).max(100).optional(),
    all: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('unstage-files'),
    paths: z.array(z.string().min(1).max(400)).max(100).optional(),
    all: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('discard-files'),
    paths: z.array(z.string().min(1).max(400)).min(1).max(50),
    includeUntracked: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('stage-hunk'),
    path: z.string().min(1).max(400),
    hunkPatch: z.string().min(1).max(65_536),
  }),
  z.strictObject({
    action: z.literal('unstage-hunk'),
    path: z.string().min(1).max(400),
    hunkPatch: z.string().min(1).max(65_536),
  }),
  z.strictObject({
    action: z.literal('discard-hunk'),
    path: z.string().min(1).max(400),
    hunkPatch: z.string().min(1).max(65_536),
  }),
  z.strictObject({
    action: z.literal('stash-push'),
    message: z.string().max(120).optional(),
    includeUntracked: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('stash-pop'),
    index: z.number().int().min(0).max(50).optional(),
  }),
  z.strictObject({
    action: z.literal('commit'),
    message: z.string().min(1).max(8000),
    paths: z.array(z.string().min(1).max(400)).max(100).optional(),
    localVerificationId: z.string().trim().min(1).max(120).optional(),
    forceOverrideGate: z.boolean().optional(),
    signoff: z.boolean().optional(),
  }),
]) satisfies z.ZodType<LocalGitActionInput>;

function checkLocalAccess(request: NextRequest) {
  return assertLocalWorkspaceAccess(
    request,
    '出于安全边界保护，仅本机运行环境或 RepoCare Desktop 允许操控宿主机 Git 工作树。',
  );
}

function checkSameOriginGuard(request: NextRequest) {
  try {
    ensureSameOrigin(request);
    return null;
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '请从当前站点发起操作。', 403);
  }
}

export async function GET(request: NextRequest) {
  const denied = checkLocalAccess(request);
  if (denied) return denied;
  try {
    const owner = session(request);
    const workspace = owner ? getLocalWorkspace(owner) : null;
    if (!workspace || isCliSnapshotWorkspace(workspace)) {
      return jsonResponse({ overview: null });
    }
    return jsonResponse({ overview: getLocalGitOverview(workspace.rootPath) });
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '读取本地分支与贮藏状态失败。');
  }
}

export async function POST(request: NextRequest) {
  const denied = checkSameOriginGuard(request) ?? checkLocalAccess(request);
  if (denied) return denied;
  try {
    const owner = session(request);
    const workspace = owner ? getLocalWorkspace(owner) : null;
    if (!owner || !workspace || isCliSnapshotWorkspace(workspace)) {
      return errorResponse('请先连接本机 Git 工作树。');
    }
    const parsed = gitActionSchema.safeParse(await smallJson(request, 64 * 1024));
    if (!parsed.success) {
      return errorResponse('本地 Git 操作参数格式无效，请检查分支名称、路径或提交说明。');
    }
    const input = parsed.data;
    return await withRepoLock(workspace.rootPath, async () => {
      const currentWorkspace = getLocalWorkspace(owner);
      if (!currentWorkspace || isCliSnapshotWorkspace(currentWorkspace) || currentWorkspace.rootPath !== workspace.rootPath) {
        return errorResponse('本机工作区已切换或断开，请刷新后重试。', 409);
      }
      if (input.action === 'commit') {
        const record = input.localVerificationId ? getLocalVerificationById(owner, input.localVerificationId) : null;
        const blocking = findBlockingRegressionForWorktree(owner, workspace.rootPath, input.paths);
        if (input.localVerificationId && !record) {
          return errorResponse('指定的本机双版对照验证记录不存在。', 400);
        }
        if (record && (record.regressed || record.verdict === 'regressed')) {
          return errorResponse('本机双版对照验证存在正常行为回归，已硬性阻断本地提交。', 400);
        }
        if (blocking) {
          return errorResponse(`当前工作树存在未解决的双版回归失败（${blocking.regressedCommands.join('、') || blocking.verdictTitle}），服务端已强制阻断本地提交，请修复并重新验证后再提交。`, 400);
        }
        if (input.forceOverrideGate !== true) {
          const gate = runLocalEngineeringGate(workspace.rootPath);
          if (gate.blockerCount > 0) {
            const blockers = gate.items.filter(item => item.status === 'blocker').map(item => item.title).join('、');
            return errorResponse(`提交前工程门禁存在 ${gate.blockerCount} 项阻断（${blockers}），请先处理后再提交。`, 400);
          }
        }
      }
      const actionResult = executeLocalGitAction(workspace.rootPath, input);
      const probed = probeLocalGitDirectory(workspace.rootPath, { allowSubdirectory: false });
      const updatedWorkspace = saveLocalWorkspace(owner, {
        ...probed,
        latestAuditRunId: currentWorkspace.latestAuditRunId,
      });
      const tree = inspectLocalWorkingTree(updatedWorkspace);
      const overview = getLocalGitOverview(workspace.rootPath);
      return jsonResponse({
        actionResult,
        workspace: tree.workspace,
        tree,
        overview,
      });
    });
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '执行本地 Git 操作失败。');
  }
}
