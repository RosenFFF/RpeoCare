import { NextRequest } from 'next/server';
import { errorResponse, jsonResponse, session } from '@/server/audit/http';
import { getProject, getRemoteProject } from '@/server/workbench/store';
import { remoteRepositoryCounts } from '@/server/remote/gateway';

export async function GET(request: NextRequest) {
  const owner = session(request), project = owner ? getRemoteProject(owner) ?? getProject(owner) : null;
  if (!owner || !project) return errorResponse('请先选择项目。', 404);
  if (project.repoUrl.startsWith('https://github.com/local-workspace/')) return errorResponse('当前远端协同分区尚未连接 GitHub 或 Gitee 仓库。', 404);
  if (project.sourceKind === 'sample') return jsonResponse({ repoUrl: project.repoUrl, issues: null, pulls: null, fetchedAt: new Date().toISOString() });
  try { return jsonResponse(await remoteRepositoryCounts(owner, project.repoUrl)); }
  catch { return errorResponse('Issue 和 PR 数量暂时无法读取。', 502); }
}
