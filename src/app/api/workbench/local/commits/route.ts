import type { NextRequest } from 'next/server';
import { isCliSnapshotWorkspace } from '@/contracts/zones';
import { errorResponse, jsonResponse, session } from '@/server/audit/http';
import { assertLocalWorkspaceAccess } from '@/server/local/access-guard';
import { getLocalWorkspace } from '@/server/local/bridge-service';
import { inspectLocalCommit, listLocalCommitHistory } from '@/server/local/commit-history';

export async function GET(request: NextRequest) {
  const denied = assertLocalWorkspaceAccess(
    request,
    '仅本机运行环境或 RepoCare Desktop 允许读取本机提交历史。',
  );
  if (denied) return denied;
  try {
    const owner = session(request);
    const workspace = owner ? getLocalWorkspace(owner) : null;
    if (!workspace || isCliSnapshotWorkspace(workspace)) {
      return jsonResponse({ mounted: false, commits: [], inspection: null });
    }
    const sha = request.nextUrl.searchParams.get('sha')?.trim();
    if (sha) {
      return jsonResponse({ mounted: true, inspection: inspectLocalCommit(workspace.rootPath, sha) });
    }
    const rawLimit = Number.parseInt(request.nextUrl.searchParams.get('limit') ?? '15', 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, rawLimit)) : 15;
    return jsonResponse({ mounted: true, commits: listLocalCommitHistory(workspace.rootPath, limit) });
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '读取本地提交记录失败。');
  }
}
