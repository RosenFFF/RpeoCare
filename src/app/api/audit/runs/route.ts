import { NextRequest } from 'next/server';
import { z } from 'zod';
import { isCliSnapshotWorkspace } from '@/contracts/zones';
import { ensureSameOrigin, errorResponse, jsonResponse, ownerOrNew, session, smallJson } from '@/server/audit/http';
import { enqueueAudit, wakeInlineAuditWorker } from '@/server/audit/enqueue';
import { isLocalWorkspaceRepository } from '@/server/audit/github';
import { getRun, listRuns } from '@/server/audit/store';
import { parseRemoteRepositoryUrl } from '@/server/remote/url';

export const runtime = 'nodejs';
const invalidRepository = '请填写有效的公开 GitHub 或 Gitee 仓库地址。';
const runInput = z.object({
  repoUrl: z.string().trim().max(300).optional(),
  branch: z.string().trim().max(200).regex(/^[^\s~^:?*[\\]*$/).optional(),
  zone: z.enum(['local', 'remote']).optional(),
});

export async function GET(request: NextRequest) {
  const owner = session(request);
  const limit = Number(request.nextUrl.searchParams.get('limit') || 8);
  return jsonResponse({ runs: owner ? listRuns(owner, Number.isFinite(limit) ? limit : 8) : [] });
}
export async function POST(request: NextRequest) {
  try {
    ensureSameOrigin(request);
    const parsed = runInput.safeParse(await smallJson(request));
    if (!parsed.success) return errorResponse(invalidRepository);
    const { repoUrl, branch, zone } = parsed.data;
    if (!repoUrl && zone !== 'local') return errorResponse(invalidRepository);
    let repo;
    try { repo = repoUrl ? parseRemoteRepositoryUrl(repoUrl) : undefined; }
    catch { return errorResponse(invalidRepository); }
    const owner = ownerOrNew(request);
    if (zone === 'local') {
      const { getLocalWorkspace, connectLocalDirectory } = await import('@/server/local/bridge-service');
      const local = getLocalWorkspace(owner);
      if (!local) return errorResponse('请先挂载本机 Git 工作目录，再刷新体检。', 409);
      if (isCliSnapshotWorkspace(local)) {
        return errorResponse('当前仅有 CLI 远程同步记录。请在仓库目录运行 repocare sync local .，或在工作台挂载本机目录后重新体检。', 400);
      }
      const { allowsLocalAuditFilesystem } = await import('@/server/audit/remediation-agent');
      const { buildLocalWorkspaceRepoUrl } = await import('@/server/local/git-tree');
      if (!allowsLocalAuditFilesystem(request)) {
        return errorResponse('本机目录体检仅允许从本机回环地址发起同源请求。', 403);
      }
      if (repo && repo.url !== local.detectedRemoteUrl
        && !(isLocalWorkspaceRepository(repo) && (
          repo.url === buildLocalWorkspaceRepoUrl(local.repoName, local.rootPath)
          || repo.name === local.repoName.replace(/[^A-Za-z0-9_.-]/g, '-')
        ))) {
        return errorResponse('请求的仓库与当前挂载的本机目录不匹配，请刷新工作区后重试。', 409);
      }
      // 目录连接服务完成工作树快照与工程门禁后，读取同一会话的体检记录。
      const { auditRunId } = await connectLocalDirectory(owner, local.rootPath);
      const run = getRun(auditRunId, owner);
      if (!run?.report) return errorResponse('无法读取本次本机目录的体检报告。', 500);
      return jsonResponse(run, 200, owner, request);
    }
    if (!repoUrl) return errorResponse(invalidRepository);
    const run = enqueueAudit(owner, repoUrl, branch);
    wakeInlineAuditWorker();
    return jsonResponse(run, 202, owner, request);
  } catch (error) { return errorResponse(error instanceof Error ? error.message : '无法创建任务。'); }
}
