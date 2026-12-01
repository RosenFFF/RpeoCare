import { NextRequest, NextResponse } from 'next/server';
import { requestOrigin, session } from '@/server/audit/http';
import { giteeAccountSummary } from '@/server/gitee/connection';
import { githubAccount } from '@/server/github/connection';
import { getLocalWorkspace } from '@/server/local/bridge-service';
import { getOverview } from '@/server/workbench/overview';
import { getRemoteProject } from '@/server/workbench/store';

function workspaceDestination(request: NextRequest) {
  if (request.nextUrl.searchParams.get('zone') === 'local') return '/local';

  const owner = session(request);
  if (!owner) return '/audit?new=1';

  // 概览会回退到本机项目，先确认远端记录，避免本机体检报告触发远端跳转。
  const remoteProject = getRemoteProject(owner);
  if (remoteProject) {
    const { report, latestRun } = getOverview(owner);
    if (report) return '/overview';
    if (latestRun?.status === 'queued' || latestRun?.status === 'running') {
      return `/audit?run=${encodeURIComponent(latestRun.id)}`;
    }
    if (remoteProject.sourceKind !== 'sample') return '/overview';
  }

  if (getLocalWorkspace(owner)) return '/local';
  if (githubAccount(owner) || giteeAccountSummary(owner)) return '/projects';
  return '/audit?new=1';
}

export function GET(request: NextRequest) {
  const target = new URL(workspaceDestination(request), requestOrigin(request));
  return NextResponse.redirect(target, { headers: { 'Cache-Control': 'no-store' } });
}
