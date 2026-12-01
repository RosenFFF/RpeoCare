import type { NextRequest } from 'next/server';
import { z } from 'zod';
import type { LocalPairedVerificationInput, LocalPairedVerificationRecord } from '@/contracts/local-dev';
import { isCliSnapshotWorkspace } from '@/contracts/zones';
import { ensureSameOrigin, errorResponse, jsonResponse, session, smallJson } from '@/server/audit/http';
import { assertLocalWorkspaceAccess } from '@/server/local/access-guard';
import { getLocalWorkspace } from '@/server/local/bridge-service';
import { inspectLocalWorkingTree } from '@/server/local/git-tree';
import {
  discoverLocalVerificationPlan,
  executeLocalPairedVerification,
  listRecentLocalVerifications,
  probeLocalDockerAvailability,
  verifyRecordMatchesWorktree,
} from '@/server/local/paired-verification';

// 保留命令原文，避免去除首尾换行后绕过执行器的元字符校验。
const command = z.string().refine(value => value.trim().length > 0);
const verificationInput = z.strictObject({
  targetCommand: command,
  requirementText: z.string().optional(),
  expectedBaselineFailureSignal: z.string().optional(),
  regressionCommands: z.array(command).optional(),
  paths: z.array(z.string().min(1)).optional(),
  isolationMode: z.enum(['host-worktree', 'docker-offline']).optional(),
}) satisfies z.ZodType<LocalPairedVerificationInput>;

function checkLocalClient(request: NextRequest) {
  return assertLocalWorkspaceAccess(
    request,
    '仅本机运行环境或 RepoCare Desktop 允许验证宿主机工作树。',
  );
}

function checkMutationAccess(request: NextRequest) {
  try {
    ensureSameOrigin(request);
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '请从当前站点发起操作。', 403);
  }
  return checkLocalClient(request);
}

function mountedWorkspace(request: NextRequest) {
  const owner = session(request);
  if (!owner) return null;
  const workspace = getLocalWorkspace(owner);
  // CLI 同步快照没有宿主机工作树，验证目录只能来自当前会话的本机挂载。
  if (!workspace || isCliSnapshotWorkspace(workspace)) return null;
  return { owner, workspace, rootPath: workspace.rootPath };
}

function withWorktreeMatch(record: LocalPairedVerificationRecord, rootPath: string) {
  try {
    return { ...record, matchesCurrentWorktree: verifyRecordMatchesWorktree(record, rootPath).matched };
  } catch {
    return { ...record, matchesCurrentWorktree: false };
  }
}

export async function GET(request: NextRequest) {
  const denied = checkLocalClient(request);
  if (denied) return denied;
  try {
    const mounted = mountedWorkspace(request);
    if (!mounted) return jsonResponse({ discovery: null, latestRecord: null });
    let changedPaths: string[] | undefined;
    try {
      changedPaths = inspectLocalWorkingTree(mounted.workspace).files.map(file => file.path);
    } catch {
      changedPaths = undefined;
    }
    const baseDiscovery = discoverLocalVerificationPlan(mounted.rootPath, changedPaths, mounted.owner);
    const dockerProbe = await probeLocalDockerAvailability();
    const discovery = {
      ...baseDiscovery,
      dockerAvailable: dockerProbe.available,
      ...(dockerProbe.reason ? { dockerReason: dockerProbe.reason } : {}),
    };
    const recentRecords = listRecentLocalVerifications(mounted.owner, mounted.rootPath, 6)
      .map(record => withWorktreeMatch(record, mounted.rootPath));
    const latestRecord = recentRecords[0] ?? null;
    return jsonResponse({ discovery, latestRecord, recentRecords });
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '无法读取本机验证计划。');
  }
}

export async function POST(request: NextRequest) {
  const denied = checkMutationAccess(request);
  if (denied) return denied;
  try {
    const mounted = mountedWorkspace(request);
    if (!mounted) return errorResponse('请先连接本机 Git 工作树。');
    const parsed = verificationInput.safeParse(await smallJson(request, 64 * 1024));
    if (!parsed.success) return errorResponse('本机验证请求字段无效，请检查目标命令、回归命令和文件路径。');
    const record = await executeLocalPairedVerification(mounted.owner, mounted.rootPath, parsed.data, request.signal);
    return jsonResponse({ record });
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '本机双版验证执行失败。');
  }
}
