import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { assertSafeRelativeRepoPath } from '@/cli/context';
import type { AuditRemediationProposal, AuditReport, RepoSnapshot } from '@/contracts/audit';
import { isCliSnapshotWorkspace } from '@/contracts/zones';
import { inspectDraft } from '@/shared/lib/draft-quality';
import { ensureSameOrigin, errorResponse, jsonResponse, session, smallJson } from '@/server/audit/http';
import {
  allowsLocalAuditFilesystem,
  buildAuditAgentActionPlan,
  extractRepoFactsFromSnapshot,
  resolveLocalRemediationTarget,
  resolveTargetPathForCheck,
  runAuditCheckRemediationAgent,
} from '@/server/audit/remediation-agent';
import { getRun } from '@/server/audit/store';
import { getLocalWorkspace } from '@/server/local/bridge-service';
import { writeControlledLocalFile } from '@/server/local/controlled-write';
import { locateFile, probeLocalGitDirectory, workingText } from '@/server/local/git-tree';
import { getSnapshot, saveProject, withOperation } from '@/server/workbench/store';

export const runtime = 'nodejs';

const checkIdSchema = z.string().trim().min(1).max(80);
const applyLocalSchema = z.object({
  action: z.literal('apply-local'),
  checkId: checkIdSchema,
  targetPath: z.string().min(1).max(400).optional(),
  content: z.string().refine(text => Buffer.byteLength(text, 'utf8') <= 120 * 1024, '写回正文不能超过 120 KiB。').optional(),
  allowOverwrite: z.boolean().optional(),
});
const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('plan') }),
  z.object({
    action: z.literal('draft-check'),
    checkId: checkIdSchema,
    saveToDrafts: z.boolean().optional(),
  }),
  z.object({ action: z.literal('draft-batch') }),
  applyLocalSchema,
]);

async function applyToLocalWorkspace(
  owner: string, report: AuditReport, snapshot: RepoSnapshot,
  input: z.infer<typeof applyLocalSchema>, signal: AbortSignal,
) {
  const localWorkspace = getLocalWorkspace(owner);
  if (!localWorkspace?.rootPath || isCliSnapshotWorkspace(localWorkspace) || !isAbsolute(localWorkspace.rootPath)) {
    return errorResponse('请先在工作台挂载真实的本机 Git 目录，再写回整改内容。', 409);
  }
  if (localWorkspace.latestAuditRunId !== report.runId) {
    return errorResponse('该体检记录与当前挂载目录的最近体检不匹配，请重新体检。', 409);
  }
  const check = report.checks.find(item => item.id === input.checkId);
  if (!check) return errorResponse('未找到对应的体检检查项。', 404);
  const finalPath = assertSafeRelativeRepoPath(resolveLocalRemediationTarget(check.id, snapshot, input.targetPath));
  const generated = input.content === undefined ? await runAuditCheckRemediationAgent({
    owner, report, snapshot, checkId: check.id, targetPath: finalPath, saveToDrafts: false, signal,
  }) : undefined;
  const finalContent = input.content ?? generated?.content;
  if (finalContent === undefined) throw new Error('未能获取待写回的整改正文。');

  // 生成可能等待模型，写回前重新核对会话挂载和磁盘上的分支、提交。
  signal.throwIfAborted();
  const current = getLocalWorkspace(owner);
  if (current?.rootPath !== localWorkspace.rootPath || isCliSnapshotWorkspace(current) || current.latestAuditRunId !== report.runId) {
    return errorResponse('生成期间本机工作区或体检记录已切换，请刷新后重试。', 409);
  }
  const disk = probeLocalGitDirectory(localWorkspace.rootPath, { allowSubdirectory: false });
  if (disk.rootPath !== localWorkspace.rootPath || disk.branch !== localWorkspace.branch || disk.headSha !== localWorkspace.headSha) {
    return errorResponse('本机工作树的目录、分支或提交已变化，请重新体检。', 409);
  }
  const file = locateFile(disk.rootPath, finalPath);
  const before = file ? workingText(file) : '';
  const baseline = snapshot.contents.find(item => item.path === finalPath);
  if ((baseline && !baseline.error && !baseline.truncated && (!file || baseline.content !== before)) ||
    (generated?.actionKind === 'create' && file)) {
    return errorResponse('目标文件已在体检后发生变化，请刷新体检以保留最新编辑。', 409);
  }
  const facts = extractRepoFactsFromSnapshot(snapshot);
  const issues = inspectDraft(finalContent, before, finalPath, {
    paths: snapshot.files.map(item => item.path), pathsComplete: !snapshot.treeTruncated,
    scripts: facts.scriptNames, scriptsKnown: snapshot.contents.some(item => item.path === 'package.json' && !item.error && !item.truncated),
  });
  const blocker = issues.find(item => item.level === 'blocker');
  if (blocker) return errorResponse(blocker.message);
  const proposal: AuditRemediationProposal = generated ?? {
    checkId: check.id, checkTitle: check.title, targetPath: finalPath, before, content: finalContent,
    actionKind: file ? 'update' : 'create', engine: 'local-pi-agent',
    rationale: '采用本次请求提交的正文，经本地静态检查后写入工作树待审。',
    repoFacts: [`本机分支：${disk.branch}`, `体检提交：${disk.headSha}`],
    steps: [{ step: 1, tool: 'verify_draft_quality', summary: '已核对目标文件、原文与提交的整改正文。' }],
    qualityPassed: !issues.some(item => item.level === 'warning'), qualityNotes: issues.map(item => item.message),
  };
  const writeResult = writeControlledLocalFile(localWorkspace.rootPath, {
    path: finalPath, content: finalContent, source: 'audit-remediation', allowOverwrite: Boolean(input.allowOverwrite),
    ...(file && { expectedBeforeSha256: createHash('sha256').update(before).digest('hex') }),
  });
  return jsonResponse({ proposal: { ...proposal, writtenToLocalPath: writeResult.path }, writeResult });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    ensureSameOrigin(request);
    const owner = session(request);
    if (!owner) return errorResponse('请先建立工作区会话。', 401);

    const { id } = await context.params;
    const run = getRun(id, owner);
    const report = run?.report;
    if (!run || !report) {
      return errorResponse('未找到已完成的体检报告，请先完成一次体检。', 404);
    }

    const snapshot = getSnapshot(run.id);
    if (!snapshot) {
      return errorResponse('当前体检记录缺少文件快照，请重新发起体检。', 400);
    }

    // JSON 转义会放大正文；解码后的 UTF-8 字节上限由写回输入单独校验。
    const input = requestSchema.parse(await smallJson(request, 768 * 1024));

    if (input.action === 'plan') {
      const plan = await buildAuditAgentActionPlan({ report, snapshot });
      return jsonResponse({ plan });
    }

    if (input.action === 'apply-local') {
      if (!allowsLocalAuditFilesystem(request)) return errorResponse('写回本机工作树仅允许从本机回环地址发起同源请求。', 403);
      return await withOperation(owner, 'draft', () => applyToLocalWorkspace(owner, report, snapshot, input, request.signal),
        input.content === undefined);
    }

    return await withOperation(
      owner,
      'draft',
      async () => {
        const proposals: AuditRemediationProposal[] = [];
        if (input.action === 'draft-check') {
          const proposal = await runAuditCheckRemediationAgent({
            owner, report, snapshot, checkId: input.checkId, saveToDrafts: input.saveToDrafts, signal: request.signal,
          });
          proposals.push(proposal);
        } else {
          const seenPaths = new Set<string>();
          for (const check of report.checks.filter(item => item.status === 'needs_attention')) {
            const target = resolveTargetPathForCheck(check.id, snapshot);
            if (!target || seenPaths.has(target)) continue;
            seenPaths.add(target);
            try {
              proposals.push(await runAuditCheckRemediationAgent({
                owner, report, snapshot, checkId: check.id, saveToDrafts: true, signal: request.signal,
              }));
            } catch {
              request.signal.throwIfAborted();
              // 跳过无法安全起草的文件，继续处理其他目标。
            }
          }
        }
        const savedCount = proposals.filter(item => item.draftId).length;
        const repository = report.repository;
        // 仅在保存远端草稿后切换远端项目；兼容旧版使用 origin 地址的本机报告。
        if (savedCount && repository.sourceKind !== 'local' && !repository.url.includes('/local-workspace/')) {
          saveProject(owner, { repoUrl: repository.url, fullName: repository.fullName, branch: repository.branch, sourceKind: repository.sourceKind });
        }
        return input.action === 'draft-check' ? jsonResponse({ proposal: proposals[0] }) : jsonResponse({ proposals, savedCount });
      },
      true,
    );
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : 'Agent 整改起草未完成。');
  }
}
