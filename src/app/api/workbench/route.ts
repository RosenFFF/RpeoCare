import type { NextRequest } from 'next/server';
import { z } from 'zod';
import type { Workbench } from '@/contracts/workbench';
import { ensureSameOrigin, errorResponse, jsonResponse, ownerOrNew, session, smallJson } from '@/server/audit/http';
import { listRuns } from '@/server/audit/store';
import { giteeAccountSummary } from '@/server/gitee/connection';
import { githubAccount } from '@/server/github/connection';
import { getActiveBridgeTask, getLocalWorkspace } from '@/server/local/bridge-service';
import { getRemoteRepository, parseRemoteRepositoryUrl } from '@/server/remote/gateway';
import { getProject, getRemoteProject, listDrafts, saveProject, usage } from '@/server/workbench/store';

export async function GET(request: NextRequest) {
  try {
    const owner = session(request);
    if (!owner) {
      return jsonResponse({
        project: null,
        remoteProject: null,
        localProject: null,
        activeBridge: null,
        runs: [],
        drafts: [],
        usage: { calls: 0, inputTokens: 0, outputTokens: 0, failures: 0 },
        github: null,
        gitee: null,
      } satisfies Workbench);
    }
    const project = getProject(owner);
    const remoteProject = getRemoteProject(owner);
    const account = githubAccount(owner);
    return jsonResponse({
      project,
      remoteProject,
      localProject: getLocalWorkspace(owner),
      activeBridge: getActiveBridgeTask(owner),
      runs: listRuns(owner, 20),
      drafts: listDrafts(owner, (remoteProject ?? project)?.repoUrl),
      usage: usage(owner),
      github: account ? { login: account.login, canWrite: account.canWrite } : null,
      gitee: giteeAccountSummary(owner),
    } satisfies Workbench);
  } catch { return errorResponse('无法读取工作区。', 500); }
}
export async function POST(request: NextRequest) {
  try {
    ensureSameOrigin(request);
    const input = z.object({ repoUrl: z.string().max(300), branch: z.string().max(200).optional() }).parse(await smallJson(request));
    const owner = ownerOrNew(request);
    const repo = parseRemoteRepositoryUrl(input.repoUrl);
    const repository = await getRemoteRepository(owner, repo.url, request.signal, input.branch);
    const project = saveProject(owner, {
      repoUrl: repository.url,
      fullName: repository.fullName,
      branch: repository.branch,
      sourceSha: repository.sha,
      sourceKind: repo.provider,
      provider: repo.provider,
    });
    return jsonResponse(project, 200, owner, request);
  } catch (error) { return errorResponse(error instanceof Error ? error.message : '无法连接仓库。'); }
}
