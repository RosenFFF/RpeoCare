import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { isCliSnapshotWorkspace } from '@/contracts/zones';
import { ensureSameOrigin, errorResponse, jsonResponse, session, smallJson } from '@/server/audit/http';
import { assertLocalWorkspaceAccess } from '@/server/local/access-guard';
import { getLocalWorkspace } from '@/server/local/bridge-service';
import { computeLocalCockpitPulse, resyncLocalStudioIndex } from '@/server/local/cockpit-pulse';
import { withRepoLock } from '@/server/local/repo-lock';

const pulseActionSchema = z.strictObject({
  action: z.literal('resync-index'),
});

function checkLocalAccess(request: NextRequest) {
  return assertLocalWorkspaceAccess(
    request,
    '仅本机运行环境或 RepoCare Desktop 允许读取本机工程门禁脉冲与重同步索引。',
  );
}

export async function GET(request: NextRequest) {
  const denied = checkLocalAccess(request);
  if (denied) return denied;
  try {
    const owner = session(request);
    const workspace = owner ? getLocalWorkspace(owner) : null;
    if (!owner || !workspace || isCliSnapshotWorkspace(workspace)) {
      return jsonResponse({ pulse: null });
    }
    return jsonResponse({ pulse: computeLocalCockpitPulse(owner, workspace) });
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '读取本机工程态势失败。');
  }
}

export async function POST(request: NextRequest) {
  try {
    ensureSameOrigin(request);
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '请从当前站点发起操作。', 403);
  }
  const denied = checkLocalAccess(request);
  if (denied) return denied;

  try {
    const owner = session(request);
    const workspace = owner ? getLocalWorkspace(owner) : null;
    if (!owner || !workspace || isCliSnapshotWorkspace(workspace)) {
      return errorResponse('请先连接本机 Git 工作树。');
    }
    const parsed = pulseActionSchema.safeParse(await smallJson(request, 16 * 1024));
    if (!parsed.success) {
      return errorResponse('索引同步请求格式无效。');
    }
    const resync = await withRepoLock(workspace.rootPath, async () => {
      const currentWorkspace = getLocalWorkspace(owner);
      if (!currentWorkspace || isCliSnapshotWorkspace(currentWorkspace) || currentWorkspace.rootPath !== workspace.rootPath) {
        throw new Error('本机工作区已切换或断开，请刷新后重试。');
      }
      return resyncLocalStudioIndex(owner);
    });
    return jsonResponse({ resync });
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '同步本机源码分析索引失败。');
  }
}
