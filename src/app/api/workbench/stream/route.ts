import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import type { WorkbenchSyncDigest } from '@/contracts/cli-bridge';
import { isCliSnapshotWorkspace } from '@/contracts/zones';
import { applySessionCookie, errorResponse, jsonResponse, ownerOrNew, session } from '@/server/audit/http';
import { listRuns } from '@/server/audit/store';
import { authenticateCliBearer, listCliSyncEvents } from '@/server/cli/store';
import { getActiveBridgeTask, getLocalWorkspace } from '@/server/local/bridge-service';
import { subscribeLocalWorktreeWatch } from '@/server/local/worktree-watcher';
import { getProject, getRemoteProject, workbenchDb } from '@/server/workbench/store';

export const runtime = 'nodejs';

/**
 * 计算指定工作区会话的轻量跨端同步摘要（纯读取确定性版本摘要）。
 * 供 Web / Desktop / CLI 通过 SSE 流或焦点轮询比对状态版本。
 */
export function getWorkbenchSyncDigest(owner: string): WorkbenchSyncDigest {
  const project = getProject(owner);
  const remoteProject = getRemoteProject(owner);
  const localWorkspace = getLocalWorkspace(owner);
  const bridgeTask = getActiveBridgeTask(owner);
  const activeBridgeId = bridgeTask?.status === 'active' ? bridgeTask.id : null;

  const database = workbenchDb();
  const draftStats = database
    .prepare(
      `SELECT COUNT(*) AS count,
              MAX(json_extract(state, '$.id') || ':' || COALESCE(json_extract(state, '$.revision'), 1) || ':' || COALESCE(json_extract(state, '$.status'), 'draft')) AS latestMarker,
              MAX(json_extract(state, '$.createdAt')) AS latestDraftAt
       FROM drafts
       WHERE owner = ?
         AND NOT COALESCE(json_extract(state, '$.archived'), 0)
         AND COALESCE(json_extract(state, '$.status'), 'draft') != 'published'`,
    )
    .get(owner) as { count?: number; latestMarker?: string | null; latestDraftAt?: string | null } | undefined;

  const activeDraftCount = Number(draftStats?.count ?? 0);
  const latestCliEvent = listCliSyncEvents(owner, undefined, 1)[0] ?? null;
  const latestAuditRun = listRuns(owner, 1)[0] ?? null;

  const remoteRepoUrl = remoteProject?.repoUrl ?? (project?.sourceKind === 'sample' ? project.repoUrl : null);
  const localRootPath = localWorkspace?.rootPath ?? null;
  const localHeadSha = localWorkspace?.headSha ?? null;
  const latestCliEventId = latestCliEvent?.id ?? null;
  const latestAuditRunId = latestAuditRun?.id ?? null;

  const revisionSource = JSON.stringify({
    remoteRepoUrl,
    remoteBranch: remoteProject?.branch ?? project?.branch ?? null,
    remoteSha: remoteProject?.sourceSha ?? project?.sourceSha ?? null,
    projectKind: project?.sourceKind ?? null,
    localRootPath,
    localBranch: localWorkspace?.branch ?? null,
    localHeadSha,
    activeBridgeId,
    bridgeStatus: bridgeTask?.status ?? null,
    activeDraftCount,
    draftMarker: draftStats?.latestMarker ?? null,
    latestCliEventId,
    latestAuditRunId,
    latestAuditStatus: latestAuditRun?.status ?? null,
    latestAuditSeq: latestAuditRun?.seq ?? null,
  });

  const revision = createHash('sha256').update(revisionSource, 'utf8').digest('hex').slice(0, 16);

  const timestamps = [
    project?.updatedAt,
    localWorkspace?.updatedAt,
    bridgeTask?.createdAt,
    draftStats?.latestDraftAt ?? undefined,
    latestCliEvent?.createdAt,
    latestAuditRun?.updatedAt,
  ].filter((value): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)));

  const updatedAt = timestamps.length > 0
    ? timestamps.reduce((latest, cur) => (Date.parse(cur) > Date.parse(latest) ? cur : latest))
    : new Date(0).toISOString();

  return {
    revision,
    updatedAt,
    remoteRepoUrl,
    localRootPath,
    localHeadSha,
    activeBridgeId,
    activeDraftCount,
    latestCliEventId,
    latestAuditRunId,
  };
}

export function GET(request: NextRequest) {
  try {
    const authHeader = request.headers.get('authorization');
    let owner: string;
    let authMode: 'cli-token' | 'web-session' = 'web-session';

    if (authHeader) {
      const cliAuth = authenticateCliBearer(authHeader);
      if (!cliAuth) {
        return errorResponse('CLI 访问令牌无效、已过期或已吊销，请重新执行 repocare login。', 401);
      }
      if (!cliAuth.token.scopes.includes('read')) {
        return errorResponse('当前 CLI 令牌缺少 read 权限。', 403);
      }
      owner = cliAuth.owner;
      authMode = 'cli-token';
    } else {
      const existing = session(request);
      owner = existing ?? ownerOrNew(request);
    }

    if (request.nextUrl.searchParams.get('once') === '1') {
      const digest = getWorkbenchSyncDigest(owner);
      return jsonResponse(digest, 200, authMode === 'web-session' ? owner : undefined, request);
    }

    const encoder = new TextEncoder();
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
    let unwatchLocal: (() => void) | undefined;
    let watchedRootPath: string | null = null;
    let closed = false;

    const cleanup = (controller?: ReadableStreamDefaultController<Uint8Array>) => {
      if (closed) return;
      closed = true;
      if (unwatchLocal) {
        unwatchLocal();
        unwatchLocal = undefined;
        watchedRootPath = null;
      }
      if (pollTimer !== undefined) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
      if (keepaliveTimer !== undefined) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = undefined;
      }
      if (controller) {
        try {
          controller.close();
        } catch {
          // 流可能已由客户端关闭
        }
      }
    };

    const syncLocalWatcher = (controller: ReadableStreamDefaultController<Uint8Array>) => {
      const ws = getLocalWorkspace(owner);
      const nextRoot = ws && !isCliSnapshotWorkspace(ws) ? ws.rootPath : null;
      if (nextRoot === watchedRootPath) return;
      if (unwatchLocal) {
        unwatchLocal();
        unwatchLocal = undefined;
      }
      watchedRootPath = nextRoot;
      if (nextRoot) {
        unwatchLocal = subscribeLocalWorktreeWatch(nextRoot, event => {
          if (closed || request.signal.aborted) return;
          try {
            controller.enqueue(encoder.encode(`event: local-tree-changed\ndata: ${JSON.stringify(event)}\n\n`));
          } catch {
            cleanup(controller);
          }
        });
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (request.signal.aborted) {
          cleanup(controller);
          return;
        }

        let currentDigest = getWorkbenchSyncDigest(owner);
        controller.enqueue(encoder.encode(`event: sync\ndata: ${JSON.stringify(currentDigest)}\n\n`));
        syncLocalWatcher(controller);

        pollTimer = setInterval(() => {
          if (closed || request.signal.aborted) {
            cleanup(controller);
            return;
          }
          try {
            syncLocalWatcher(controller);
            const nextDigest = getWorkbenchSyncDigest(owner);
            if (nextDigest.revision !== currentDigest.revision) {
              currentDigest = nextDigest;
              controller.enqueue(encoder.encode(`event: sync\ndata: ${JSON.stringify(nextDigest)}\n\n`));
            }
          } catch {
            // 读取瞬态竞争时跳过单帧，保留连接等待下一轮检查
          }
        }, 2000);
        pollTimer.unref?.();

        keepaliveTimer = setInterval(() => {
          if (closed || request.signal.aborted) {
            cleanup(controller);
            return;
          }
          try {
            controller.enqueue(encoder.encode(': keepalive\n\n'));
          } catch {
            cleanup(controller);
          }
        }, 15_000);
        keepaliveTimer.unref?.();

        request.signal.addEventListener('abort', () => cleanup(controller), { once: true });
      },
      cancel() {
        cleanup();
      },
    });

    const response = new NextResponse(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });

    return authMode === 'web-session' ? applySessionCookie(response, owner, request) : response;
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法建立工作区实时同步流。';
    if (message === '请先登录账户。') return errorResponse(message, 401);
    return errorResponse(message, 500);
  }
}
