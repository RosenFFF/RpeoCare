import type { NextRequest } from 'next/server';
import { z } from 'zod';
import {
  ensureSameOrigin,
  errorResponse,
  jsonResponse,
  ownerOrNew,
  session,
  smallJson,
} from '../../../../server/audit/http';
import {
  giteeAccountSummary,
  removeGiteeAccount,
  saveGiteeToken,
} from '../../../../server/gitee/connection';

const tokenSchema = z.object({ token: z.string().trim().min(8).max(256) });

function originError(request: NextRequest) {
  try {
    ensureSameOrigin(request);
  } catch {
    return errorResponse('请从当前站点发起操作。', 403);
  }
}

export function GET(request: NextRequest) {
  try {
    const owner = session(request);
    return jsonResponse({ gitee: owner ? giteeAccountSummary(owner) : null });
  } catch {
    return errorResponse('无法读取 Gitee 账户信息。', 500);
  }
}

export async function POST(request: NextRequest) {
  const denied = originError(request);
  if (denied) return denied;

  const body = await smallJson(request, 8000).catch(() => undefined);
  if (body === undefined) return errorResponse('请提交有效的 JSON，请求体最多为 8000 字节。');
  const input = tokenSchema.safeParse(body);
  if (!input.success) return errorResponse('Gitee 私人令牌长度须为 8 至 256 个字符。');

  try {
    const owner = ownerOrNew(request);
    const gitee = await saveGiteeToken(owner, input.data.token, request.signal);
    return jsonResponse({ gitee }, 200, owner, request);
  } catch (error) {
    if (error instanceof Error && error.message === '请先登录账户。') {
      return errorResponse('请先登录账户。', 401);
    }
    return errorResponse('无法绑定 Gitee 账户，请检查私人令牌后重试。');
  }
}

export function DELETE(request: NextRequest) {
  const denied = originError(request);
  if (denied) return denied;

  try {
    const owner = session(request);
    if (owner) removeGiteeAccount(owner);
    return jsonResponse({ gitee: null });
  } catch {
    return errorResponse('无法解绑 Gitee 账户，请稍后重试。', 500);
  }
}
