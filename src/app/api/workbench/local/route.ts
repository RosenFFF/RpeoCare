import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { isCliSnapshotWorkspace } from '@/contracts/zones';
import { ensureSameOrigin, errorResponse, jsonResponse, ownerOrNew, session, smallJson } from '@/server/audit/http';
import { assertLocalWorkspaceAccess } from '@/server/local/access-guard';
import { clearLocalWorkspace, connectLocalDirectory, getLocalWorkspace } from '@/server/local/bridge-service';
import { buildLocalPatchBundle, writeControlledLocalFile } from '@/server/local/controlled-write';
import { inspectLocalWorkingTree } from '@/server/local/git-tree';
import { recordLocalWriteAudit } from '@/server/local/provenance';
import { listRecentLocalWorkspaces, removeRecentLocalWorkspace } from '@/server/local/recent-workspaces';
import { withRepoLock } from '@/server/local/repo-lock';

const localAction = z.union([
  z.object({ action: z.literal('connect').default('connect'), directory: z.string().trim().min(1).max(600) }),
  z.object({
    action: z.literal('write-file'),
    path: z.string().min(1),
    content: z.string().refine(value => Buffer.byteLength(value, 'utf8') <= 120 * 1024),
    source: z.enum(['studio-patch', 'studio-test', 'audit-remediation', 'local-discard', 'local-quick-fix', 'local-test-draft']),
    allowOverwrite: z.boolean().optional(),
    expectedBeforeSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  }),
  z.object({ action: z.literal('export-patch'), paths: z.array(z.string().min(1)).optional() }),
]);

function assertLocalFilesystemAllowed(request: NextRequest) {
  return assertLocalWorkspaceAccess(
    request,
    '出于安全边界保护，仅本机运行环境或 RepoCare Desktop 允许直接挂载宿主机本地目录。',
  );
}

function checkSameOrigin(request: NextRequest) {
  try {
    ensureSameOrigin(request);
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '请从当前站点发起操作。', 403);
  }
}

export async function GET(request: NextRequest) {
  const owner = session(request);
  const workspace = owner ? getLocalWorkspace(owner) : null;
  const mounted = isCliSnapshotWorkspace(workspace) ? null : workspace;
  if (mounted) {
    const filesystemDenied = assertLocalFilesystemAllowed(request);
    if (filesystemDenied) return filesystemDenied;
  }
  const recentWorkspaces = owner ? listRecentLocalWorkspaces(owner) : [];
  const recentPart = recentWorkspaces.length > 0 ? { recentWorkspaces } : {};
  if (!mounted) return jsonResponse({ workspace, tree: null, ...recentPart });

  const focus = request.nextUrl.searchParams.get('focus');
  if (focus && focus.length > 400) return errorResponse('文件路径不能超过 400 个字符。');
  try {
    const tree = inspectLocalWorkingTree(mounted, { focusPath: focus || undefined });
    return jsonResponse({ workspace: tree.workspace, tree, ...recentPart });
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法读取本地工作树。';
    return jsonResponse({ workspace, tree: null, ...recentPart, error: message });
  }
}

export async function POST(request: NextRequest) {
  const denied = checkSameOrigin(request) ?? assertLocalFilesystemAllowed(request);
  if (denied) return denied;
  try {
    // 预留 JSON 转义空间；写盘上限按内容解码后的 UTF-8 字节数计算。
    const parsed = localAction.safeParse(await smallJson(request, 768 * 1024));
    if (!parsed.success) return errorResponse('本地工作区请求字段无效，请检查操作类型和参数。');
    const input = parsed.data;
    const owner = ownerOrNew(request);
    if (input.action === 'connect') {
      const result = await connectLocalDirectory(owner, input.directory);
      const recentWorkspaces = listRecentLocalWorkspaces(owner);
      return jsonResponse({ ...result, recentWorkspaces }, 200, owner, request);
    }
    // 根目录只能取自当前会话挂载的工作树。CLI 快照没有宿主机目录。
    const workspace = getLocalWorkspace(owner);
    if (!workspace || isCliSnapshotWorkspace(workspace)) return errorResponse('请先连接本机 Git 工作树。');
    if (input.action === 'write-file') {
      return await withRepoLock(workspace.rootPath, () => {
        const mounted = getLocalWorkspace(owner);
        if (!mounted || mounted.rootPath !== workspace.rootPath || isCliSnapshotWorkspace(mounted)) {
          return errorResponse('本机工作区已切换或断开，请刷新后重试。', 409);
        }
        const writeResult = writeControlledLocalFile(mounted.rootPath, input);
        try {
          recordLocalWriteAudit(owner, mounted.rootPath, {
            filePath: writeResult.path,
            source: input.source,
            sha256: writeResult.afterSha256,
            createdAt: writeResult.writtenAt,
          });
        } catch {
          // 写盘审计日志异常不覆盖已成功落盘的回执
        }
        const tree = inspectLocalWorkingTree(mounted, { focusPath: writeResult.path });
        return jsonResponse({ writeResult, result: writeResult, tree }, 200, owner, request);
      });
    }
    const bundle = buildLocalPatchBundle(workspace.rootPath, input.paths);
    return jsonResponse({ bundle }, 200, owner, request);
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '本地工作区操作失败。');
  }
}

export async function DELETE(request: NextRequest) {
  const denied = checkSameOrigin(request);
  if (denied) return denied;
  const owner = session(request);
  const historyPath = request.nextUrl.searchParams.get('historyPath');
  if (historyPath !== null) {
    if (!historyPath.trim()) return errorResponse('要移除的历史目录路径不能为空。');
    const recentWorkspaces = owner ? removeRecentLocalWorkspace(owner, historyPath) : [];
    return jsonResponse({ workspace: owner ? getLocalWorkspace(owner) : null, recentWorkspaces });
  }
  if (owner) clearLocalWorkspace(owner);
  const recentWorkspaces = owner ? listRecentLocalWorkspaces(owner) : [];
  return jsonResponse({
    workspace: null,
    tree: null,
    ...(recentWorkspaces.length > 0 ? { recentWorkspaces } : {}),
  });
}
