import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { readActiveDesktopBridge } from '@/cli/context';
import {
  BRIDGE_MAX_FILES,
  LOCAL_BRIDGE_MAX_BYTES,
  type CliAgentChatInput,
  type CliAgentChatResponse,
  type CliBridgePromoteInput,
  type CliImportLocalRepoInput,
  type CliPushDraftInput,
  type CliSyncAuditInput,
  type CliSyncReceiptInput,
  type CliSyncScanInput,
} from '@/contracts/cli-bridge';
import { CLI_SNAPSHOT_ROOT_PREFIX, isCliSnapshotWorkspace } from '@/contracts/zones';
import type { StudioProjectFile, StudioTaskMode } from '@/contracts/studio';
import { repositoryPath } from '@/server/agent/repository';
import { getTask } from '@/server/agent/store';
import { ensureSameOrigin, errorResponse, jsonResponse, ownerOrNew, session } from '@/server/audit/http';
import {
  authenticateCliBearer,
  createCliSyncedAuditRun,
  getCliBridgeOverview,
  issueCliToken,
  promoteCliChangesToDrafts,
  pushCliDraft,
  recordCliSyncEvent,
  revokeCliToken,
  syncCliReceipt,
} from '@/server/cli/store';
import { allowsLocalWorkspaceRequest, isLoopbackRequest } from '@/server/local/access-guard';
import { getActiveBridgeTask, getLocalWorkspace, saveLocalWorkspace } from '@/server/local/bridge-service';
import { buildLocalWorkspaceRepoUrl } from '@/server/local/git-tree';
import { selectedConnection } from '@/server/models/run-config';
import { buildOrGetRagIndex } from '@/server/rag/engine';
import { tryParseGitRemoteUrl } from '@/server/remote/url';
import { runPiStudioAgent } from '@/server/studio/pi-studio-agent';
import { inferLanguageFromPath, resolveProjectFiles, saveLocalWorkspaceFiles } from '@/server/studio/sample-projects';
import { getDraft, getProject, getRemoteProject, listDrafts, saveProject, workbenchTransaction } from '@/server/workbench/store';

export const runtime = 'nodejs';

const text = z.string().regex(/\S/);
const name = z.string().trim().min(1);
const id = name.max(128);
const repoUrl = name.max(2048);
const branch = name.max(255).optional();
const sha = z.string().regex(/^[a-f\d]{40}$/i);
const count = z.number().int().nonnegative();
const attempts = z.number().int().min(1).max(5);
const repoFields = { repoUrl: repoUrl.optional(), repoName: name, branch, commitSha: sha.optional() };
const filePath = z.string().refine(path => {
  try { repositoryPath(path); return true; } catch { return false; }
});

const check = z.strictObject({
  id, title: text, category: z.enum(['文档', '协作', '工程']), status: z.enum(['pass', 'needs_attention', 'unknown']),
  summary: text, source: z.enum(['rule', 'agent']), suggestion: z.string().optional(),
  evidence: z.array(z.strictObject({ path: text, excerpt: z.string().optional(), url: z.string().optional(), note: z.string().optional() })),
});
const actionPlan = z.strictObject({
  runId: text, summary: text, engine: z.literal('rules'),
  repoProfile: z.strictObject({
    packageManager: z.enum(['npm', 'pnpm', 'yarn', 'python', 'unknown']), detectedScripts: z.array(text),
    hasLockfile: z.boolean(), existingDocs: z.array(text),
  }),
  steps: z.array(z.strictObject({ step: count, tool: text, summary: text })),
  priorities: z.array(z.strictObject({
    priority: z.enum(['P0', 'P1', 'P2']), checkId: id, checkTitle: text, targetPath: text, reason: text, canAutoDraft: z.boolean(),
  })),
});
const syncAudit = z.strictObject({
  action: z.literal('sync-audit'), ...repoFields, checks: z.array(check), warnings: z.array(z.string()).optional(),
  treeTruncated: z.boolean().optional(), plan: actionPlan.optional(),
}) satisfies z.ZodType<CliSyncAuditInput>;

const evidenceContext = z.strictObject({
  baseSha: sha, pairId: text, fingerprint: text,
  requirements: z.array(z.strictObject({
    id: text, text, quote: text, source: text, command: text, failureSignal: text, changedPaths: z.array(filePath),
  })).min(1).max(128),
  sharedTestPaths: z.array(filePath), regressionCommands: z.array(text).max(128),
  acceptanceSource: z.strictObject({
    kind: z.literal('maintainer-supplied'), declaration: z.enum(['withheld', 'reviewed-candidate']),
    note: z.string(), recordedAt: text, testPath: filePath, contentHash: text, parentFingerprint: text,
  }).optional(),
});
const verificationStep = z.strictObject({
  type: z.enum(['goto', 'click', 'fill', 'expect', 'run-test', 'run-command', 'create-file', 'request']),
  phase: z.enum(['setup', 'verify', 'dependencies']).optional(), ok: z.boolean(),
  stdout: z.string().optional(), stderr: z.string().optional(), code: z.number().int().optional(),
  failureKind: z.enum(['source', 'sandbox', 'dependencies', 'collection', 'assertion', 'setup', 'timeout', 'unknown']).optional(),
  index: count.optional(), command: text.optional(), target: z.string().optional(), path: z.string().optional(), background: z.boolean().optional(),
});
const evidenceJob = z.strictObject({
  verificationRole: z.enum(['baseline', 'patched']), commitSha: sha, totalAttempts: attempts,
  status: z.enum(['draft', 'awaiting-confirmation', 'queued', 'running', 'reproduced', 'not-reproduced', 'blocked', 'unsafe', 'failed', 'cancelled']),
  verification: z.strictObject({ pairId: text, fingerprint: text, confirmedAt: text.optional(), confirmedRequirementIds: z.array(text).optional() }),
  attemptHistory: z.array(z.strictObject({ index: attempts, environmentFingerprint: text, steps: z.array(verificationStep).optional() })).max(5),
});
const syncReceipt = z.strictObject({
  action: z.literal('sync-receipt'), createDraft: z.boolean().optional(), includeSharedTests: z.boolean().optional(),
  receipt: z.strictObject({
    schemaVersion: z.literal(1), provenance: z.literal('cli-local-runner'), id, generatedAt: z.iso.datetime({ offset: true }),
    repoUrl, branch: text, title: text, ecosystem: z.enum(['python', 'node']), framework: z.enum(['pytest', 'unittest', 'node-test', 'tsx-test', 'vitest']),
    productionPath: filePath, beforeContent: z.string(), afterContent: z.string(), patchDiff: z.string(), sharedTestCode: z.string(),
    recordedState: z.enum(['unconfirmed', 'pending', 'blocked', 'improved', 'still-failing', 'not-demonstrated', 'inconclusive', 'stale']),
    regressed: z.boolean(), expectedDecisionTone: z.enum(['success', 'danger', 'warning', 'unknown']),
    metrics: z.strictObject({
      attemptsPerVersion: attempts, baselineDurationMs: z.number().nonnegative(), patchedDurationMs: z.number().nonnegative(), changedFiles: count, diffLines: count,
    }),
    context: evidenceContext, jobs: z.array(evidenceJob).length(2).refine(jobs => new Set(jobs.map(job => job.verificationRole)).size === 2),
  }),
}) satisfies z.ZodType<CliSyncReceiptInput>;

const syncScan = z.strictObject({
  action: z.literal('sync-scan'), ...repoFields, scannedFiles: count,
  report: z.strictObject({
    passed: z.boolean(), score: z.number().min(0).max(100), verifiedReferenceRate: z.number().min(0).max(1),
    referencedPaths: z.array(z.strictObject({ path: text, verified: z.boolean() })),
    findings: z.array(z.strictObject({
      id: text, severity: z.enum(['high', 'medium', 'low']), rule: text, message: text, suggestion: z.string(),
      linePreview: z.string().optional(), filePath: z.string().optional(), line: z.number().int().positive().optional(), fixPreview: z.string().optional(),
    })),
  }),
}) satisfies z.ZodType<CliSyncScanInput>;
const draftContent = z.string().refine(
  value => !value.includes('\0') && Buffer.byteLength(value, 'utf8') <= LOCAL_BRIDGE_MAX_BYTES,
  { message: '文件内容须为不超过 120 KiB 的 UTF-8 文本。' },
);
const pushDraft = z.strictObject({
  action: z.literal('push-draft'), path: filePath, title: name, before: draftContent.optional(), content: draftContent, baseSha: sha.optional(), branch,
}) satisfies z.ZodType<CliPushDraftInput>;
const cliModes = {
  chat: 'chat',
  explain: 'chat',
  'code-review': 'code-review',
  review: 'code-review',
  architecture: 'architecture',
  'unit-tests': 'unit-tests',
  test: 'unit-tests',
  'api-docs': 'api-docs',
  api: 'api-docs',
} as const satisfies Record<string, StudioTaskMode>;
const localRepoFields = {
  ...repoFields, repoUrl: z.string().trim().max(2048).optional(), branch: z.string().trim().max(255).optional(),
};
const agentChat = z.strictObject({
  action: z.literal('agent-chat'), ...localRepoFields, prompt: z.string().min(1).max(6000),
  mode: z.enum(['chat', 'explain', 'code-review', 'review', 'architecture', 'unit-tests', 'test', 'api-docs', 'api'])
    .default('chat')
    .transform(mode => cliModes[mode]),
  selectedPath: filePath.optional(), preferLocalEngine: z.boolean().optional(),
  history: z.array(z.strictObject({ role: z.enum(['user', 'assistant']), content: z.string() })).max(10).optional(),
  files: z.array(z.strictObject({ path: filePath, content: z.string().max(80_000) })).max(40),
}) satisfies z.ZodType<CliAgentChatInput>;
const importLocalRepo = syncAudit.extend({
  action: z.literal('import-local-repo'),
  ...localRepoFields,
  localRootPath: z.string().trim().min(1).max(1024).optional(),
  files: z.array(z.strictObject({ path: filePath, content: draftContent })).max(60),
}) satisfies z.ZodType<CliImportLocalRepoInput>;
const bridgePromote = z.strictObject({
  action: z.literal('bridge-promote'), repoName: name, localBranch: name.max(255), localHeadSha: sha,
  targetRepoUrl: repoUrl.optional(), targetBranch: branch, titlePrefix: z.string().optional(), bridgeTaskId: id.optional(),
  files: z.array(z.strictObject({
    path: filePath, beforeContent: draftContent, afterContent: draftContent,
    securityScore: z.number().min(0).max(100), securityPassed: z.boolean(),
  })).min(1).max(BRIDGE_MAX_FILES),
}) satisfies z.ZodType<CliBridgePromoteInput>;
const postInput = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('issue-token'), label: name.refine(value => [...value].length <= 64), expiresInDays: z.number().int().positive().optional(),
    scopes: z.array(z.enum(['read', 'sync'])).min(1).max(2).refine(values => new Set(values).size === values.length).optional(),
  }),
  z.strictObject({ action: z.literal('revoke-token'), tokenId: id }),
  z.strictObject({ action: z.literal('bind-project'), repoUrl, fullName: name, branch, sourceKind: z.enum(['local', 'github', 'gitee', 'sample']).optional() }),
  syncAudit, syncReceipt, syncScan, pushDraft, agentChat, importLocalRepo, bridgePromote,
]);
const actionHeader = z.object({ action: z.union(postInput.options.map(option => option.shape.action)) });
const resources = z.enum(['overview', 'drafts', 'draft', 'task', 'bridge']);

function toStudioFile({ path, content }: CliAgentChatInput['files'][number]): StudioProjectFile {
  return { path, language: inferLanguageFromPath(path), size: content.length, content };
}

function localWorkspaceRoot(
  request: NextRequest,
  owner: string,
  input: CliImportLocalRepoInput,
  hasValidToken: boolean,
) {
  const snapshotLabel = `${CLI_SNAPSHOT_ROOT_PREFIX} ${input.repoName.replace(/[\\/]/g, '-')}`;
  const existing = getLocalWorkspace(owner);
  const existingRealRoot = existing?.rootPath && !isCliSnapshotWorkspace(existing)
    ? existing.rootPath
    : undefined;

  let candidateRoot = input.localRootPath?.trim() || '';
  if (!candidateRoot && input.repoUrl?.startsWith('local://')) {
    try {
      candidateRoot = decodeURIComponent(input.repoUrl.slice(8)).trim();
    } catch {
      throw new Error('本地仓库路径编码无效。');
    }
    if (!candidateRoot) throw new Error('本地仓库路径不能为空。');
  }

  if (!candidateRoot) {
    const parsedRemote = input.repoUrl ? tryParseGitRemoteUrl(input.repoUrl) : null;
    if (
      existingRealRoot &&
      (existing?.repoName === input.repoName ||
        (parsedRemote?.url && existing?.detectedRemoteUrl === parsedRemote.url))
    ) {
      return existingRealRoot;
    }
    return snapshotLabel;
  }

  const normalizedCandidate = (() => {
    try {
      const resolved = resolve(candidateRoot);
      if (lstatSync(/*turbopackIgnore: true*/ resolved, { throwIfNoEntry: false })?.isDirectory()) {
        return realpathSync(/*turbopackIgnore: true*/ resolved);
      }
    } catch {
      // 目录不存在或不可访问时不认作真实宿主机工作树
    }
    return undefined;
  })();

  if (
    existingRealRoot &&
    (existingRealRoot === candidateRoot || (normalizedCandidate !== undefined && existingRealRoot === normalizedCandidate))
  ) {
    return existingRealRoot;
  }

  if (process.env.REPOCARE_ALLOW_LOCAL_WORKSPACE === 'true') {
    if (normalizedCandidate) return normalizedCandidate;
    if (existingRealRoot && existing?.repoName === input.repoName) return existingRealRoot;
    return candidateRoot;
  }

  // 仅当请求来自本机回环且持有有效令牌（或通过本机同源守卫），且该目录在本机磁盘真实存在时，保留真实宿主机 rootPath
  if (isLoopbackRequest(request)) {
    const bearer = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
    const desktop = bearer ? readActiveDesktopBridge() : undefined;
    const trustedCaller =
      hasValidToken ||
      Boolean(bearer && desktop?.owner === owner && desktop.plainToken === bearer) ||
      allowsLocalWorkspaceRequest(request);
    if (trustedCaller && normalizedCandidate) {
      return normalizedCandidate;
    }
  }

  return existingRealRoot && existing?.repoName === input.repoName ? existingRealRoot : snapshotLabel;
}

// action 位于 JSON 内。先按上传上限有界读取，再按实际字节数执行原有动作的限制。
async function readPostBody(request: NextRequest) {
  const legacyLimit = 512_000;
  const uploadLimit = 60 * LOCAL_BRIDGE_MAX_BYTES * 6 + legacyLimit; // JSON 转义每个 UTF-16 码元最多占 6 字节。
  if (!request.headers.get('content-type')?.includes('application/json')) throw new Error('请求需要 JSON 格式。');
  const declaredSize = Number(request.headers.get('content-length') || 0);
  if (declaredSize > uploadLimit) throw new Error('请求内容过长。');
  const reader = request.body?.getReader();
  if (!reader) throw new Error(declaredSize > legacyLimit ? '请求内容过长。' : '请求不能为空。');
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > uploadLimit) {
      await reader.cancel();
      throw new Error('请求内容过长。');
    }
    chunks.push(value);
  }
  const large = size > legacyLimit || declaredSize > legacyLimit;
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
  catch { throw new Error(large ? '请求内容过长。' : '请求内容不是有效 JSON。'); }
  if (large) {
    const action = body && typeof body === 'object' && 'action' in body ? body.action : undefined;
    if (action !== 'agent-chat' && action !== 'import-local-repo' && action !== 'bridge-promote') throw new Error('请求内容过长。');
  }
  return body;
}

function resolveAuth<Owner extends string | undefined>(request: NextRequest, webOwner: (request: NextRequest) => Owner) {
  const authHeader = request.headers.get('authorization');
  if (authHeader) {
    const auth = authenticateCliBearer(authHeader);
    if (!auth) return { error: errorResponse('CLI 访问令牌无效、已过期或已吊销，请重新执行 repocare login。', 401) } as const;
    return { authMode: 'cli-token', owner: auth.owner, activeToken: auth.token } as const;
  }
  return { authMode: 'web-session', owner: webOwner(request), activeToken: undefined } as const;
}

function webWriteOwner(request: NextRequest) {
  ensureSameOrigin(request);
  return ownerOrNew(request);
}

function routeError(cause: unknown, action?: string) {
  if (cause instanceof z.ZodError) {
    const field = cause.issues[0]?.path.join('.');
    return errorResponse(field ? `请求字段 ${field} 缺失或不符合接口约定。` : '请求参数缺失、含有多余字段或格式不正确。', 400);
  }
  if (cause instanceof Error) {
    const message = cause.message;
    if (message === '请先登录账户。') return errorResponse(message, 401);
    if (action === 'sync-receipt' && message.includes('回归') && /阻断|门禁/.test(message)) return errorResponse(message, 422);
    if (/不存在|未找到/.test(message)) return errorResponse('请求的记录不存在或不属于当前工作区。', 404);
    if (/不属于|无权/.test(message)) return errorResponse('无权操作其他工作区的记录。', 403);
    if (/^(?:[\u3400-\u9fff]|CLI [\u3400-\u9fff])/.test(message)) return errorResponse(message, 400);
  }
  return errorResponse('CLI 工作台暂时无法处理请求，请稍后重试。', 500);
}

export function GET(request: NextRequest) {
  try {
    const auth = resolveAuth(request, session);
    if (auth.error) return auth.error;
    const { activeToken, authMode, owner } = auth;
    if (authMode === 'cli-token' && !activeToken.scopes.includes('read')) return errorResponse('当前 CLI 令牌缺少读取工作台所需的 read 权限。', 403);

    const query = request.nextUrl.searchParams;
    const resource = resources.parse(query.get('resource') ?? 'overview');
    if (resource === 'overview') {
      if (authMode === 'cli-token') return jsonResponse(getCliBridgeOverview(owner, 'cli-token', activeToken));
      const webOwner = owner ?? ownerOrNew(request);
      return jsonResponse(getCliBridgeOverview(webOwner, 'web-session'), 200, webOwner, request);
    }
    if (!owner) return errorResponse('请先建立工作区会话或使用 CLI 访问令牌。', 401);
    if (resource === 'drafts') {
      const project = getRemoteProject(owner) ?? getProject(owner);
      return jsonResponse({ project, drafts: listDrafts(owner, project?.repoUrl).filter(draft => !draft.archived) });
    }
    if (resource === 'bridge') {
      return jsonResponse({
        localProject: getLocalWorkspace(owner), remoteProject: getRemoteProject(owner), activeBridge: getActiveBridgeTask(owner),
      });
    }

    const resourceId = id.parse(query.get('id'));
    if (resource === 'draft') {
      const draft = getDraft(owner, resourceId);
      if (activeToken) recordCliSyncEvent(owner, {
        kind: 'draft-pull', repoUrl: draft.repoUrl, branch: draft.branch, commitSha: draft.baseSha || undefined,
        title: `终端拉取草稿：${draft.path || draft.title}`, summary: `已拉取第 ${draft.revision} 版草稿。`, tone: 'neutral',
        tokenId: activeToken.id, tokenLabel: activeToken.label, draftIds: [draft.id],
      });
      return jsonResponse({ draft });
    }
    const task = getTask(owner, resourceId);
    if (!task) return errorResponse('维护任务不存在或不属于当前工作区。', 404);
    const patches = task.artifacts.filter(artifact => artifact.kind === 'patch' && !artifact.superseded);
    if (activeToken) recordCliSyncEvent(owner, {
      kind: 'task-pull', repoUrl: task.repoUrl, branch: task.branch, commitSha: task.commitSha,
      title: `终端拉取维护任务：${task.goal}`, summary: `包含 ${patches.length} 个未废弃的补丁。`, tone: 'neutral',
      tokenId: activeToken.id, tokenLabel: activeToken.label, taskId: task.id,
    });
    return jsonResponse({ task: { id: task.id, repoUrl: task.repoUrl, branch: task.branch, commitSha: task.commitSha, status: task.status, goal: task.goal }, patches });
  } catch (cause) { return routeError(cause); }
}

export async function POST(request: NextRequest) {
  let action: z.infer<typeof postInput>['action'] | undefined;
  try {
    const auth = resolveAuth(request, webWriteOwner);
    if (auth.error) return auth.error;
    const { owner, activeToken, authMode } = auth;
    const body = await readPostBody(request);
    action = actionHeader.parse(body).action;
    if (authMode === 'cli-token') {
      if (action === 'issue-token' || action === 'revoke-token') return errorResponse('安全策略限制：CLI 令牌无权签发或吊销令牌，请在 Web 工作台操作。', 403);
      if (action === 'agent-chat') {
        if (!activeToken.scopes.includes('read')) return errorResponse('当前 CLI 令牌缺少读取工作台所需的 read 权限。', 403);
      } else if (!activeToken.scopes.includes('sync')) return errorResponse('当前 CLI 令牌仅具只读权限（read），无法向工作台写入数据。', 403);
    }
    const input = postInput.parse(body);
    const respond = (payload: unknown, status = 200) => jsonResponse(payload, status, authMode === 'web-session' ? owner : undefined, request);
    switch (input.action) {
      case 'issue-token': {
        const { token, plainToken } = issueCliToken(owner, { label: input.label, scopes: input.scopes, expiresInDays: input.expiresInDays });
        return respond({ token, plainToken }, 201);
      }
      case 'revoke-token':
        return respond({ token: revokeCliToken(owner, input.tokenId) });
      case 'bind-project': {
        const { repoUrl, fullName, branch, sourceKind } = input;
        return respond({ project: saveProject(owner, {
          repoUrl, fullName, branch, sourceKind: sourceKind ?? 'local',
          provider: sourceKind === 'github' || sourceKind === 'gitee' ? sourceKind : undefined,
        }) });
      }
      case 'bridge-promote':
        return respond(await promoteCliChangesToDrafts(owner, input, activeToken, request.signal));
      case 'sync-audit':
        return respond(createCliSyncedAuditRun(owner, input, activeToken));
      case 'sync-receipt':
        return respond(syncCliReceipt(owner, input, activeToken));
      case 'sync-scan': {
        const { findings, score } = input.report;
        const highCount = findings.filter(finding => finding.severity === 'high').length;
        const mediumCount = findings.filter(finding => finding.severity === 'medium').length;
        const event = recordCliSyncEvent(owner, {
          kind: 'scan-sync', repoUrl: input.repoUrl ?? getProject(owner)?.repoUrl ?? `local://${encodeURIComponent(input.repoName)}`,
          branch: input.branch, commitSha: input.commitSha, title: `终端同步安全扫描：${input.repoName}`,
          summary: `扫描 ${input.scannedFiles} 个文件，安全评分 ${score}/100；高危 ${highCount} 项，中危 ${mediumCount} 项。`,
          tone: highCount > 0 ? 'danger' : mediumCount > 0 ? 'warning' : 'success', tokenId: activeToken?.id, tokenLabel: activeToken?.label,
        });
        return respond({ event });
      }
      case 'push-draft':
        return respond(pushCliDraft(owner, input, activeToken));
      case 'agent-chat': {
        const project = getProject(owner);
        const repoUrl = input.repoUrl || project?.repoUrl || 'https://github.com/local/' + encodeURIComponent(input.repoName);
        const branch = input.branch || 'local';
        let files = input.files.map(toStudioFile);
        if (!files.length && project?.repoUrl === repoUrl) {
          const snapshot = await resolveProjectFiles(owner, repoUrl, input.branch || project.branch, request.signal);
          files = snapshot.files.slice(0, 25);
        }
        const targetFile = input.selectedPath ? files.find(file => file.path === input.selectedPath) : files[0];
        const connection = selectedConnection(owner);
        const steps: CliAgentChatResponse['steps'] = [];
        const result = await runPiStudioAgent({
          owner, mode: input.mode, userPrompt: input.prompt, fullName: input.repoName, repoUrl, branch,
          commitSha: input.commitSha || '0'.repeat(40), sourceKind: 'local', files, targetFile,
          selectedPath: input.selectedPath, history: input.history, connection,
          preferLocalEngine: input.preferLocalEngine, startedAt: Date.now(),
        }, event => {
          if (event.type === 'agent_step' && event.step.status !== 'running') {
            const { title, toolName, status, resultSummary, durationMs } = event.step;
            steps.push({ title, toolName, status, summary: resultSummary, durationMs });
          }
        }, request.signal);
        const { turns, toolCalls } = result.summary;
        if (authMode === 'web-session' || activeToken?.scopes.includes('sync')) {
          recordCliSyncEvent(owner, {
            kind: 'agent-chat', repoUrl, branch, commitSha: input.commitSha,
            title: '终端交互式 Agent 分析：' + input.prompt.slice(0, 36), summary: `完成 ${turns} 轮分析，调用工具 ${toolCalls} 次。`,
            tone: 'neutral', tokenId: activeToken?.id, tokenLabel: activeToken?.label,
          });
        }
        return respond({
          output: result.fullOutput, engineMode: result.engineMode, modelLabel: result.modelLabel, turns, toolCalls,
          verifiedFiles: result.collected.verifiedFiles, steps, usageStats: result.usageStats,
        } satisfies CliAgentChatResponse);
      }
      case 'import-local-repo': {
        const cleanSlug = input.repoName.replace(/[^A-Za-z0-9_.-]/g, '-') || 'workspace';
        const effectiveRepoUrl = input.repoUrl ?? '';
        const remote = tryParseGitRemoteUrl(effectiveRepoUrl);
        // 旧客户端可能上传本地占位地址，不能将它识别为已连接的远端仓库。
        const parsed = remote?.provider === 'github' && ['local', 'local-workspace'].includes(remote.owner.toLowerCase()) ? null : remote;
        const rootPath = localWorkspaceRoot(request, owner, input, authMode === 'cli-token' && Boolean(activeToken));
        const workspaceUrl = parsed?.url ?? buildLocalWorkspaceRepoUrl(input.repoName, rootPath);
        const fullName = parsed?.fullName || `local/${parsed ? cleanSlug : input.repoName}`;
        const branch = input.branch || 'local';
        const studioFiles = input.files.map(toStudioFile);
        const effectiveSha = input.commitSha || createHash('sha1').update(JSON.stringify(studioFiles)).digest('hex');
        if (studioFiles.length) {
          // 索引构建自行开启事务，失败时不生成体检与导入事件。
          buildOrGetRagIndex({ owner, repoUrl: workspaceUrl, fullName, commitSha: effectiveSha, files: studioFiles, forceRebuild: true });
        }
        const imported = workbenchTransaction(() => {
          const savedProject = getRemoteProject(owner) ?? saveProject(owner, {
            repoUrl: workspaceUrl, fullName, branch, sourceKind: 'local', connectedRepoUrl: workspaceUrl, sourceSha: effectiveSha,
          });
          const { run } = createCliSyncedAuditRun(owner, {
            action: 'sync-audit', repoUrl: workspaceUrl, repoName: input.repoName, branch, commitSha: input.commitSha,
            checks: input.checks, warnings: input.warnings, treeTruncated: input.treeTruncated, plan: input.plan,
          }, activeToken);
          saveLocalWorkspace(owner, {
            rootPath,
            source: isCliSnapshotWorkspace({ rootPath }) ? 'cli-snapshot' : 'mounted',
            repoName: input.repoName, fullName, branch, headSha: effectiveSha,
            detectedRemoteUrl: parsed?.url, detectedProvider: parsed?.provider, latestAuditRunId: run.id,
          });
          // 文件缓存依赖本地工作区的存储键，须在工作区写入后保存快照。
          if (studioFiles.length) saveLocalWorkspaceFiles(owner, workspaceUrl, effectiveSha, studioFiles, branch);
          const event = recordCliSyncEvent(owner, {
            kind: 'local-import', repoUrl: workspaceUrl, branch, commitSha: effectiveSha, auditRunId: run.id,
            title: '终端导入本地仓库：' + input.repoName, summary: `导入 ${studioFiles.length} 个文件。`,
            tone: 'success', tokenId: activeToken?.id, tokenLabel: activeToken?.label,
          });
          return { project: savedProject, auditRunId: run.id, importedFiles: studioFiles.length, event };
        });
        return respond(imported);
      }
    }
  } catch (cause) { return routeError(cause, action); }
}
