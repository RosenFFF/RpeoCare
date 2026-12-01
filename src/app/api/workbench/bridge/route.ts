import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { ensureSameOrigin, errorResponse, jsonResponse, ownerOrNew, session, smallJson } from '@/server/audit/http';
import {
  bridgeIssueToLocal,
  clearBridgeTask,
  getActiveBridgeTask,
  getLocalWorkspace,
  promoteLocalChangesToDrafts,
  promoteLocalCommitToDrafts,
} from '@/server/local/bridge-service';
import { getRemoteRepository } from '@/server/remote/gateway';
import { saveProject } from '@/server/workbench/store';

const repoUrl = z.string().trim().min(1);
const paths = z.array(z.string().min(1));
const bridgeAction = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('checkout-issue'),
    repoUrl,
    issueNumber: z.int().positive(),
    externalIssueIdent: z.string().optional(),
    issueTitle: z.string().trim().min(1),
    issueUrl: z.httpUrl().optional(),
    summaryZh: z.string().optional(),
    relatedPaths: paths.optional(),
  }),
  z.object({
    action: z.literal('promote-local'),
    paths: paths.min(1).max(20),
    targetRepoUrl: repoUrl.optional(),
    targetBranch: z.string().optional(),
    titlePrefix: z.string().optional(),
    bridgeTaskId: z.string().optional(),
    localVerificationId: z.string().trim().min(1).max(120).optional(),
    keepRemoteProject: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('promote-commit'),
    commitSha: z.string().trim().regex(/^[0-9a-f]{7,40}$/i),
    targetRepoUrl: repoUrl.optional(),
    targetBranch: z.string().optional(),
    titlePrefix: z.string().optional(),
    bridgeTaskId: z.string().optional(),
    keepRemoteProject: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('link-remote'),
    repoUrl,
    branch: z.string().optional(),
  }),
]);

export function GET(request: NextRequest) {
  const owner = session(request);
  return jsonResponse({
    bridge: owner ? getActiveBridgeTask(owner) : null,
    localWorkspace: owner ? getLocalWorkspace(owner) : null,
  });
}

export async function POST(request: NextRequest) {
  try {
    ensureSameOrigin(request);
    const owner = ownerOrNew(request);
    const parsed = bridgeAction.safeParse(await smallJson(request, 64 * 1024));
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path.join('.');
      return errorResponse(field ? `桥接请求字段无效：${field}。` : '桥接请求格式无效。');
    }

    const input = parsed.data;
    switch (input.action) {
      case 'checkout-issue': {
        const bridge = await bridgeIssueToLocal(owner, input);
        return jsonResponse({ bridge }, 200, owner, request);
      }
      case 'promote-local': {
        const result = await promoteLocalChangesToDrafts(owner, input, request.signal);
        return jsonResponse({ result, bridge: getActiveBridgeTask(owner) }, 200, owner, request);
      }
      case 'promote-commit': {
        const result = await promoteLocalCommitToDrafts(owner, input, request.signal);
        return jsonResponse({ result, bridge: getActiveBridgeTask(owner) }, 200, owner, request);
      }
      case 'link-remote': {
        const repo = await getRemoteRepository(owner, input.repoUrl, request.signal, input.branch);
        const provider = repo.sourceKind === 'gitee' ? 'gitee' : 'github';
        const remoteProject = saveProject(owner, {
          repoUrl: repo.url,
          fullName: repo.fullName,
          branch: repo.branch,
          sourceSha: repo.sha,
          sourceKind: provider,
          provider,
        });
        return jsonResponse({ remoteProject }, 200, owner, request);
      }
    }
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '桥接操作失败。');
  }
}

export async function DELETE(request: NextRequest) {
  try {
    ensureSameOrigin(request);
    const owner = ownerOrNew(request);
    await clearBridgeTask(owner);
    return jsonResponse({ bridge: null }, 200, owner, request);
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '清除桥接任务失败。');
  }
}
