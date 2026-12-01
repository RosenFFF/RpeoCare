import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { isCliSnapshotWorkspace } from '@/contracts/zones';
import { ensureSameOrigin, errorResponse, jsonResponse, session, smallJson } from '@/server/audit/http';
import { assertLocalWorkspaceAccess } from '@/server/local/access-guard';
import { getLocalWorkspace } from '@/server/local/bridge-service';
import { buildAiContributionProvenance } from '@/server/local/provenance';

const provenanceRequestSchema = z.strictObject({
  paths: z.array(z.string().min(1).max(400)).max(100).optional(),
  localVerificationId: z.string().trim().min(1).max(120).optional(),
});

function checkAccess(request: NextRequest) {
  return assertLocalWorkspaceAccess(
    request,
    '仅本机运行环境或 RepoCare Desktop 允许生成本地工作树的 AI 贡献可信溯源单。',
  );
}

export async function GET(request: NextRequest) {
  const denied = checkAccess(request);
  if (denied) return denied;
  try {
    const owner = session(request);
    const workspace = owner ? getLocalWorkspace(owner) : null;
    if (!owner || !workspace || isCliSnapshotWorkspace(workspace)) {
      return jsonResponse({ provenance: null });
    }
    const localVerificationId = request.nextUrl.searchParams.get('verificationId')?.trim() || undefined;
    const provenance = buildAiContributionProvenance(owner, workspace.rootPath, { localVerificationId });
    return jsonResponse({ provenance });
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '生成 AI 贡献溯源单失败。');
  }
}

export async function POST(request: NextRequest) {
  try {
    ensureSameOrigin(request);
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '请从当前站点发起操作。', 403);
  }
  const denied = checkAccess(request);
  if (denied) return denied;
  try {
    const owner = session(request);
    const workspace = owner ? getLocalWorkspace(owner) : null;
    if (!owner || !workspace || isCliSnapshotWorkspace(workspace)) {
      return errorResponse('请先连接本机 Git 工作树。');
    }
    const parsed = provenanceRequestSchema.safeParse(await smallJson(request, 32 * 1024));
    if (!parsed.success) {
      return errorResponse('溯源单导出请求参数无效。');
    }
    const provenance = buildAiContributionProvenance(owner, workspace.rootPath, parsed.data);
    return jsonResponse({ provenance });
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '生成 AI 贡献溯源单失败。');
  }
}
