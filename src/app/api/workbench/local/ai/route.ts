import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { isCliSnapshotWorkspace } from '@/contracts/zones';
import { ensureSameOrigin, errorResponse, jsonResponse, session, smallJson } from '@/server/audit/http';
import { assertLocalWorkspaceAccess } from '@/server/local/access-guard';
import {
  composeLocalCommitDraft,
  planLocalCommitSplits,
  proposeLocalQuickFix,
} from '@/server/local/ai-composer';
import { getLocalWorkspace } from '@/server/local/bridge-service';
import {
  diagnoseLocalRegression,
  proposeLocalTestDraft,
  runLocalMaintainerPreReview,
} from '@/server/local/maintainer-review';
import { composePrDescriptionWithTemplate } from '@/server/local/provenance';

const aiActionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('draft-commit'),
    paths: z.array(z.string().min(1).max(400)).max(100).optional(),
    preferredType: z.enum(['auto', 'feat', 'fix', 'refactor', 'docs', 'test', 'chore', 'perf']).optional(),
    attachIssue: z.boolean().optional(),
    localVerificationId: z.string().min(1).max(120).optional(),
    signoff: z.boolean().optional(),
    customHint: z.string().max(400).optional(),
  }),
  z.strictObject({
    action: z.literal('quick-fix'),
    path: z.string().min(1).max(400),
    findingId: z.string().max(120).optional(),
    rule: z.string().max(120).optional(),
    line: z.number().int().min(1).max(100_000).optional(),
    message: z.string().min(1).max(1000),
    suggestion: z.string().max(1000).optional(),
  }),
  z.strictObject({
    action: z.literal('pre-review'),
    paths: z.array(z.string().min(1).max(400)).max(100).optional(),
  }),
  z.strictObject({
    action: z.literal('diagnose-regression'),
    verificationId: z.string().trim().min(1).max(120),
  }),
  z.strictObject({
    action: z.literal('draft-test'),
    sourcePath: z.string().min(1).max(400),
    hint: z.string().max(500).optional(),
  }),
  z.strictObject({
    action: z.literal('draft-pr-description'),
    paths: z.array(z.string().min(1).max(400)).max(100).optional(),
    localVerificationId: z.string().trim().min(1).max(120).optional(),
    includeProvenance: z.boolean().optional(),
    customHint: z.string().max(500).optional(),
  }),
  z.strictObject({
    action: z.literal('plan-commit-splits'),
  }),
]);

export async function POST(request: NextRequest) {
  try {
    ensureSameOrigin(request);
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '请从当前站点发起操作。', 403);
  }
  const denied = assertLocalWorkspaceAccess(
    request,
    '仅本机运行环境或 RepoCare Desktop 允许调用本地工作树智能起草、预审与诊断。',
  );
  if (denied) return denied;

  try {
    const owner = session(request);
    const workspace = owner ? getLocalWorkspace(owner) : null;
    if (!owner || !workspace || isCliSnapshotWorkspace(workspace)) {
      return errorResponse('请先连接本机 Git 工作树。');
    }
    const parsed = aiActionSchema.safeParse(await smallJson(request, 64 * 1024));
    if (!parsed.success) {
      return errorResponse('本地智能辅助请求参数无效。');
    }
    const input = parsed.data;
    switch (input.action) {
      case 'draft-commit': {
        const draft = await composeLocalCommitDraft(owner, workspace.rootPath, input, request.signal);
        return jsonResponse({ draft });
      }
      case 'quick-fix': {
        const quickFix = await proposeLocalQuickFix(owner, workspace.rootPath, input, request.signal);
        return jsonResponse({ quickFix });
      }
      case 'pre-review': {
        const report = await runLocalMaintainerPreReview(owner, workspace.rootPath, input, request.signal);
        return jsonResponse({ report });
      }
      case 'diagnose-regression': {
        const diagnosis = await diagnoseLocalRegression(owner, workspace.rootPath, input.verificationId, request.signal);
        return jsonResponse({ diagnosis });
      }
      case 'draft-test': {
        const testDraft = await proposeLocalTestDraft(owner, workspace.rootPath, input, request.signal);
        return jsonResponse({ testDraft });
      }
      case 'draft-pr-description': {
        const prDraft = await composePrDescriptionWithTemplate(owner, workspace.rootPath, input, request.signal);
        return jsonResponse({ prDraft });
      }
      case 'plan-commit-splits': {
        const splitPlan = await planLocalCommitSplits(owner, workspace.rootPath, request.signal);
        return jsonResponse({ splitPlan });
      }
    }
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '生成本地智能辅助结果失败。');
  }
}
