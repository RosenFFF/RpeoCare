import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { assertSafeRelativeRepoPath } from '@/cli/context';
import { nodeDefinitions, type AuditRun, type Repository } from '@/contracts/audit';
import {
  BRIDGE_MAX_FILES,
  LOCAL_BRIDGE_MAX_BYTES,
  type CliBridgeOverview,
  type CliBridgePromoteInput,
  type CliBridgePromoteResponse,
  type CliPairReceipt,
  type CliPushDraftInput,
  type CliSyncAuditInput,
  type CliSyncEvent,
  type CliSyncReceiptInput,
  type CliTokenCreatedResponse,
  type CliTokenRecord,
  type CliTokenScope,
} from '@/contracts/cli-bridge';
import type { Draft } from '@/contracts/workbench';
import { assessVerification, verificationCoverage } from '@/shared/lib/maintenance-verification';
import { repositoryPath } from '../agent/repository';
import { cachedSchema } from '../audit/schema';
import { db, listRuns } from '../audit/store';
import { giteeAccountSummary } from '../gitee/connection';
import { authDb } from '../github/connection';
import { getActiveBridgeTask, getLocalWorkspace, saveBridgeTask } from '../local/bridge-service';
import { getRemoteRepository, parseRemoteRepositoryUrl, tryParseGitRemoteUrl } from '../remote/gateway';
import { createDraft, getDraft, getProject, getRemoteProject, saveProject, saveSnapshot, workbenchDb, workbenchTransaction } from '../workbench/store';

/** 复用工作台的数据库连接，按连接初始化令牌表和同步事件表。 */
export const cliDb = cachedSchema(workbenchDb, database => {
  database.exec(`
    CREATE TABLE IF NOT EXISTS cli_tokens (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL, label TEXT NOT NULL, scopes TEXT NOT NULL,
      created_at TEXT NOT NULL, last_used_at TEXT, expires_at TEXT, revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS cli_tokens_owner ON cli_tokens(owner);
    CREATE TABLE IF NOT EXISTS cli_sync_events (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, repo_url TEXT NOT NULL,
      kind TEXT NOT NULL, created_at TEXT NOT NULL, state TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS cli_sync_events_owner_created ON cli_sync_events(owner, created_at);
  `);
});

type TokenMeta = Pick<CliTokenRecord, 'id' | 'label'>;
type EventInput = Omit<CliSyncEvent, 'id' | 'createdAt'>;
type TokenRow = {
  id: string; label: string; token_prefix: string; scopes: string; created_at: string;
  last_used_at: string | null; expires_at: string | null; revoked_at: string | null;
};
const tokenColumns = 'id, label, token_prefix, scopes, created_at, last_used_at, expires_at, revoked_at';

function tokenRecord(row: TokenRow): CliTokenRecord {
  return {
    id: row.id, label: row.label, tokenPrefix: row.token_prefix,
    scopes: JSON.parse(row.scopes) as CliTokenScope[], createdAt: row.created_at,
    ...(row.last_used_at && { lastUsedAt: row.last_used_at }),
    ...(row.expires_at && { expiresAt: row.expires_at }),
    ...(row.revoked_at && { revokedAt: row.revoked_at }),
  };
}

/** 签发令牌时只返回一次明文；数据库只保留摘要和供辨认的短前缀。 */
export function issueCliToken(owner: string, input: {
  label: string; scopes?: CliTokenScope[]; expiresInDays?: number | null;
}): CliTokenCreatedResponse {
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  if (!label || [...label].length > 64) throw new Error('令牌名称须为 1 至 64 个字符。');
  const requested: CliTokenScope[] = input.scopes === undefined ? ['read', 'sync'] : input.scopes;
  if (!Array.isArray(requested) || requested.some(scope => scope !== 'read' && scope !== 'sync')) {
    throw new Error('令牌权限仅支持读取（read）和同步（sync）。');
  }
  const scopes = [...new Set<CliTokenScope>(['read', ...requested])];
  const now = new Date();
  let expiresAt: string | null = null;
  if (input.expiresInDays != null) {
    const days = input.expiresInDays;
    const expiry = new Date(now.getTime() + days * 86_400_000);
    if (!Number.isSafeInteger(days) || days <= 0 || !Number.isFinite(expiry.getTime())) {
      throw new Error('令牌有效期须为可表示的正整数天数。');
    }
    expiresAt = expiry.toISOString();
  }
  const plainToken = 'rc_cli_' + randomBytes(24).toString('hex');
  const hash = createHash('sha256').update(plainToken).digest('hex');
  // 在同一条写语句中检查配额并签发，避免并发请求越过上限。
  const row = cliDb().prepare(`INSERT INTO cli_tokens (id, owner, token_hash, token_prefix, label, scopes, created_at, expires_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM cli_tokens WHERE owner=? AND revoked_at IS NULL) < 20
    RETURNING ${tokenColumns}`).get(randomUUID(), owner, hash, plainToken.slice(0, 15) + '...', label,
    JSON.stringify(scopes), now.toISOString(), expiresAt, owner) as TokenRow | undefined;
  if (!row) throw new Error('每个账户最多可保留 20 个未吊销的 CLI 令牌，请先吊销不再使用的令牌。');
  return { token: tokenRecord(row), plainToken };
}

/** 按签发时间倒序列出本账户的令牌元数据，不读取令牌摘要。 */
export function listCliTokens(owner: string): CliTokenRecord[] {
  const rows = cliDb().prepare(`SELECT ${tokenColumns} FROM cli_tokens WHERE owner=? ORDER BY created_at DESC, rowid DESC`)
    .all(owner) as TokenRow[];
  return rows.map(tokenRecord);
}

/** 在同一条更新语句中检查归属并吊销令牌。 */
export function revokeCliToken(owner: string, tokenId: string): CliTokenRecord {
  const row = cliDb().prepare(`UPDATE cli_tokens SET revoked_at=? WHERE owner=? AND id=? RETURNING ${tokenColumns}`)
    .get(new Date().toISOString(), owner, tokenId) as TokenRow | undefined;
  if (!row) throw new Error('CLI 令牌不存在或不属于当前账户。');
  return tokenRecord(row);
}

/** 检查 owner 是否绑定至真实登录账户（GitHub 账户或已验证的邮箱账户） */
export function isRegisteredAccountOwner(owner: string): boolean {
  const database = authDb();
  if (database.prepare('SELECT 1 FROM github_accounts WHERE owner=?').get(owner)) return true;
  if (
    database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='email_accounts'").get() &&
    database.prepare('SELECT 1 FROM email_accounts WHERE owner=? AND verified=1').get(owner)
  ) {
    return true;
  }
  return false;
}

/** 在同一事务内检查令牌并记录最后使用时间，避免与吊销操作交错。 */
export function authenticateCliBearer(authorizationHeader?: string | null): { owner: string; token: CliTokenRecord } | null {
  const match = /^Bearer\s+(rc_cli_[a-f0-9]{48})$/i.exec(authorizationHeader ?? '');
  if (!match) return null;
  const digest = createHash('sha256').update(match[1]).digest();
  return workbenchTransaction(() => {
    const database = cliDb();
    const row = database.prepare(`SELECT owner, token_hash, ${tokenColumns} FROM cli_tokens WHERE token_hash=?`)
      .get(digest.toString('hex')) as (TokenRow & { owner: string; token_hash: string }) | undefined;
    if (!row) return null;
    const stored = Buffer.from(row.token_hash, 'hex');
    if (stored.length !== digest.length || !timingSafeEqual(stored, digest)) return null;
    const now = new Date();
    if (row.revoked_at !== null) return null;
    if (row.expires_at !== null) {
      const expiry = Date.parse(row.expires_at);
      if (!Number.isFinite(expiry) || expiry < now.getTime()) return null;
    }
    if (process.env.REPOCARE_REQUIRE_LOGIN === 'true' && !isRegisteredAccountOwner(row.owner)) {
      return null;
    }
    const lastUsedAt = now.toISOString();
    database.prepare('UPDATE cli_tokens SET last_used_at=? WHERE id=?').run(lastUsedAt, row.id);
    return { owner: row.owner, token: tokenRecord({ ...row, last_used_at: lastUsedAt }) };
  });
}

function eventToken(token?: TokenMeta) {
  return token ? { tokenId: token.id, tokenLabel: token.label } : {};
}

function insertEvent(owner: string, input: EventInput, id: string): CliSyncEvent {
  // 仅序列化事件契约字段，不将调用方附带的凭据或原始请求写入日志。
  const { kind, repoUrl, branch, commitSha, title, summary, tone, tokenId, tokenLabel, auditRunId, draftIds, taskId } = input;
  const createdAt = new Date().toISOString();
  const event: CliSyncEvent = { id, createdAt, kind, repoUrl, branch, commitSha, title, summary, tone, tokenId, tokenLabel, auditRunId, draftIds, taskId };
  const state = JSON.stringify(event);
  cliDb().prepare('INSERT INTO cli_sync_events (id, owner, repo_url, kind, created_at, state) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, owner, repoUrl, kind, createdAt, state);
  return JSON.parse(state) as CliSyncEvent;
}

/** 为同步事件分配服务端标识和入库时间。 */
export function recordCliSyncEvent(owner: string, input: EventInput): CliSyncEvent {
  return insertEvent(owner, input, randomUUID());
}

/** 读取当前账户最近的同步记录，可限定仓库。 */
export function listCliSyncEvents(owner: string, repoUrl?: string, limit = 30): CliSyncEvent[] {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('同步事件条数须为非负整数。');
  const filter = repoUrl === undefined ? '' : 'AND repo_url=?';
  return cliDb().prepare(`SELECT state FROM cli_sync_events WHERE owner=? ${filter} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(owner, ...(repoUrl === undefined ? [] : [repoUrl]), limit).map(row => JSON.parse(String(row.state)) as CliSyncEvent);
}

/** 兼容旧版终端与桌面端为无远端工作区生成的占位地址。 */
function isLocalPlaceholder(repo: ReturnType<typeof parseRemoteRepositoryUrl>) {
  return repo.provider === 'github' && ['local', 'local-workspace'].includes(repo.owner.toLowerCase());
}

/** 将本地检查、最小快照与同步事件一并保存，不排入服务端执行队列。 */
export function createCliSyncedAuditRun(owner: string, input: CliSyncAuditInput, tokenMeta?: TokenMeta): {
  run: AuditRun; event: CliSyncEvent;
} {
  const { checks } = input;
  if (!input.repoName?.trim()) throw new Error('同步体检时须提供本地仓库名称。');
  if (!Array.isArray(checks) || checks.some(check => !check || !['pass', 'needs_attention', 'unknown'].includes(check.status) || !Array.isArray(check.evidence))) {
    throw new Error('本地体检记录缺少有效的检查状态或证据列表。');
  }
  const summary = { total: checks.length, pass: 0, needs_attention: 0, unknown: 0 };
  for (const check of checks) summary[check.status]++;
  const counts = `共 ${summary.total} 项：通过 ${summary.pass} 项，待完善 ${summary.needs_attention} 项，无法判断 ${summary.unknown} 项。`;
  const origin = '由 RepoCare CLI 本地静态检查同步，未在服务端执行仓库代码。';

  return workbenchTransaction(() => {
    const project = getProject(owner);
    const url = input.repoUrl?.trim() || project?.repoUrl || 'https://github.com/local/' + encodeURIComponent(input.repoName);
    const parsed = tryParseGitRemoteUrl(url);
    const repoUrl = parsed?.url ?? url;
    const sameProject = project && (project.repoUrl === url || tryParseGitRemoteUrl(project.repoUrl)?.url === repoUrl) ? project : null;
    const remote = parsed && !isLocalPlaceholder(parsed) ? parsed : null;
    const repoOwner = remote?.owner ?? 'local';
    const name = remote?.name ?? input.repoName.trim();
    const sourceKind = remote?.provider ?? 'local';
    const branch = input.branch?.trim() || sameProject?.branch || 'local';
    const commitSha = input.commitSha?.trim();
    const repository: Repository = {
      sourceKind, owner: repoOwner, name, fullName: remote?.fullName ?? sameProject?.fullName ?? `${repoOwner}/${name}`,
      url: repoUrl, branch, sha: commitSha || '', language: null, description: '从 RepoCare CLI 同步的本地治理体检。',
    };
    if (!project) saveProject(owner, { repoUrl, fullName: repository.fullName, branch, sourceKind, provider: remote?.provider, sourceSha: commitSha });
    const id = randomUUID(), now = new Date().toISOString();
    const warnings = [...(input.warnings ?? []), ...(input.treeTruncated ? ['本地检查未遍历完整的仓库目录。'] : [])];
    const report = {
      runId: id, repository, generatedAt: now, checks, summary, warnings, agentStatus: 'disabled' as const,
      scope: `${origin}静态检查不代表测试通过。`,
      ...(input.plan ? { agentActionPlan: input.plan } : {}),
    };
    const run: AuditRun = {
      id, repoUrl, branch, repository, report, status: 'completed', createdAt: now, updatedAt: now, seq: 1, cancelRequested: false,
      nodes: nodeDefinitions.map(node => ({ ...node, status: 'succeeded', startedAt: now, finishedAt: now,
        message: node.id === 'report' ? origin + counts : origin })),
    };
    db().prepare('INSERT INTO audit_runs (id, owner, status, created_at, state) VALUES (?, ?, ?, ?, ?)')
      .run(id, owner, run.status, now, JSON.stringify(run));
    // 同步载荷不含文件清单；不能把空快照解释为文件在仓库中不存在。
    saveSnapshot(id, { repository, files: [], contents: [], treeTruncated: true,
      warnings: [...warnings, '仅同步检查结果，未上传仓库文件清单或正文。'] });
    const event = recordCliSyncEvent(owner, { kind: 'audit-sync', repoUrl, branch, commitSha, auditRunId: id,
      title: '已同步 CLI 本地治理体检', summary: counts + origin,
      tone: summary.needs_attention || summary.unknown || !summary.total ? 'warning' : 'success', ...eventToken(tokenMeta) });
    return { run, event };
  });
}

type CliDraftSource = Extract<Draft['source'], { type: 'cli-sync' }> & { verified: false };
type CliFile = Pick<Draft, 'repoUrl' | 'branch' | 'title' | 'content'> & {
  path: string; baseSha?: string; before?: string; source: CliDraftSource;
};

/** 在调用方的写事务中更新同一分支的可编辑 CLI 草稿，保留修改前的完整基准和版本。 */
function upsertCliFile(owner: string, file: CliFile, projectBaseSha?: string): Draft {
  const database = workbenchDb();
  const row = database.prepare(`SELECT state FROM drafts WHERE owner=? AND json_extract(state, '$.repoUrl')=?
    AND coalesce(json_extract(state, '$.branch'), '')=? AND json_extract(state, '$.path')=?
    AND json_extract(state, '$.kind')='file' AND json_extract(state, '$.source.type')='cli-sync'
    AND json_extract(state, '$.status')='draft' AND NOT coalesce(json_extract(state, '$.archived'), 0)
    ORDER BY rowid DESC LIMIT 1`).get(owner, file.repoUrl, file.branch || '', file.path) as { state: string } | undefined;
  const previous = row ? JSON.parse(row.state) as Draft : undefined;
  const baseSha = file.baseSha || previous?.baseSha || projectBaseSha || '';
  const before = file.before ?? (previous?.baseSha === baseSha ? previous.before : '');
  const fields = { ...file, kind: 'file' as const, baseSha, before };
  if (!previous || !row) return createDraft(owner, fields);
  const draft: Draft = { ...previous, ...fields, revision: previous.revision + 1 };
  database.prepare('INSERT INTO draft_versions (draft_id, revision, state) VALUES (?, ?, ?)').run(draft.id, previous.revision, row.state);
  database.prepare('UPDATE drafts SET state=? WHERE owner=? AND id=?').run(JSON.stringify(draft), owner, draft.id);
  return draft;
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 共享判定器按角色和命令取首条记录；先排除含混的配对，再核对逐轮证据。 */
function assertReceiptPair(receipt: CliPairReceipt) {
  const { context, jobs } = receipt;
  if (!context || !hasText(context.baseSha) || !hasText(context.pairId) || !hasText(context.fingerprint)
    || !Array.isArray(context.requirements) || !context.requirements.length
    || context.requirements.some(item => !item || !hasText(item.id) || !hasText(item.command) || !hasText(item.failureSignal))
    || !Array.isArray(context.sharedTestPaths) || !Array.isArray(context.regressionCommands) || !context.regressionCommands.every(hasText)) {
    throw new Error('回执缺少有效的固定基准、验证计划或目标要求。');
  }
  if (!Array.isArray(jobs) || jobs.length !== 2 || !jobs.some(job => job?.verificationRole === 'baseline') || !jobs.some(job => job?.verificationRole === 'patched')) {
    throw new Error('回执须恰好包含一份基线记录和一份候选记录。');
  }
  const environments = new Set<string>();
  for (const job of jobs) {
    if (job.commitSha !== context.baseSha || job.verification?.pairId !== context.pairId || job.verification.fingerprint !== context.fingerprint
      || (job.verification.confirmedRequirementIds !== undefined && !Array.isArray(job.verification.confirmedRequirementIds))) {
      throw new Error('双版记录的基准版本、配对标识或计划指纹不一致。');
    }
    const total = job.totalAttempts;
    if (!total || !Number.isSafeInteger(total) || total !== jobs[0].totalAttempts || !Array.isArray(job.attemptHistory)
      || job.attemptHistory.length !== total || new Set(job.attemptHistory.map(attempt => attempt?.index)).size !== total) {
      throw new Error('双版执行轮数不一致，或尝试记录不完整。');
    }
    for (const attempt of job.attemptHistory) {
      if (!attempt || !Number.isInteger(attempt.index) || attempt.index < 1 || attempt.index > total) throw new Error('回执中的尝试编号无效。');
      if (!hasText(attempt.environmentFingerprint)) throw new Error('双版回执缺少执行环境指纹。');
      environments.add(attempt.environmentFingerprint);
      if (attempt.steps !== undefined && (!Array.isArray(attempt.steps) || attempt.steps.some(step => !step || typeof step.ok !== 'boolean'))) {
        throw new Error('回执中的执行步骤格式无效。');
      }
    }
  }
  if (environments.size !== 1) throw new Error('双版各轮执行的环境指纹不一致，不能作为同条件对照。');
}

function assertReceiptSteps({ context, jobs }: CliPairReceipt) {
  const targets = new Set(context.requirements.map(item => item.command));
  if (context.regressionCommands.some(command => targets.has(command))) throw new Error('正常行为回归命令不能与目标命令重复。');
  const commands = new Set([...targets, ...context.regressionCommands]);
  for (const job of jobs) {
    const finished = job.status === 'reproduced' || job.status === 'not-reproduced';
    for (const attempt of job.attemptHistory) {
      const seen = new Set<string>();
      for (const step of attempt.steps ?? []) {
        if (step.code !== undefined && (!Number.isInteger(step.code) || step.ok !== (step.code === 0))) throw new Error('步骤结果与退出码不一致。');
        if (step.phase !== 'verify') continue;
        if (!step.ok && job.status === 'reproduced') throw new Error('成功执行的记录中存在失败的验证步骤。');
        if (!step.command || !commands.has(step.command)) continue;
        if (seen.has(step.command) || (finished && step.code === undefined)) throw new Error('同一轮的验证命令重复或缺少退出码。');
        seen.add(step.command);
      }
      if (finished && seen.size !== commands.size) throw new Error('执行回执缺少计划内的逐轮验证命令。');
    }
  }
}

/** 只复核回执里的逐轮执行记录，不执行其中的命令，也不签发服务端验证结论。 */
export function syncCliReceipt(owner: string, input: CliSyncReceiptInput, tokenMeta?: TokenMeta): {
  event: CliSyncEvent; drafts: Draft[]; verifiedPass: boolean; regressed: boolean; state: string;
} {
  const { receipt } = input;
  if (receipt?.schemaVersion !== 1 || receipt.provenance !== 'cli-local-runner') throw new Error('仅支持第一版 RepoCare CLI 本地执行回执。');
  assertReceiptPair(receipt);
  const assessment = assessVerification(receipt.context, receipt.jobs, false);
  const coverage = verificationCoverage(receipt.context, receipt.jobs, false);
  const regressed = coverage.results.some(result => result.regressed);
  const verifiedPass = !regressed && assessment.state === 'improved' && coverage.state === 'passed'
    && receipt.jobs.every(job => job.status === (job.verificationRole === 'baseline' ? 'not-reproduced' : 'reproduced'));
  const blocked = regressed || assessment.state === 'still-failing';
  if (input.createDraft && blocked) throw new Error('候选补丁在同测试对照中存在回归或目标未改善，服务端已硬阻断生成交付草稿。');
  assertReceiptSteps(receipt);

  const decisionTitle = verifiedPass ? 'CLI 本地双版对照通过（待工作台复核）' : 'CLI 本地回执待人工核验';
  const evidenceSummary = `${assessment.reason} ${coverage.label}（${coverage.passed}/${coverage.total}）。回执来自本地，服务端未在隔离容器中重跑测试。`;
  return workbenchTransaction(() => {
    const project = getProject(owner);
    const repoUrl = project?.repoUrl || receipt.repoUrl;
    if (!hasText(repoUrl)) throw new Error('回执未指定仓库，请先连接项目或在回执中提供仓库地址。');
    const branch = receipt.branch || project?.branch, baseSha = receipt.context.baseSha;
    const eventId = randomUUID(), drafts: Draft[] = [];
    if (input.createDraft) {
      const path = repositoryPath(receipt.productionPath);
      const sharedPath = input.includeSharedTests && receipt.sharedTestCode && receipt.context.sharedTestPaths[0]
        ? repositoryPath(receipt.context.sharedTestPaths[0]) : undefined;
      if (sharedPath?.toLowerCase() === path.toLowerCase()) throw new Error('共享测试不能覆盖候选补丁的生产文件。');
      const source: CliDraftSource = { type: 'cli-sync', eventId, command: 'repocare run-pair', verified: false,
        decisionTitle, evidenceSummary, localHeadSha: baseSha };
      const common = { repoUrl, branch, baseSha, source };
      drafts.push(upsertCliFile(owner, { ...common, path, before: receipt.beforeContent, content: receipt.afterContent, title: receipt.title }));
      if (sharedPath) drafts.push(upsertCliFile(owner, { ...common, path: sharedPath, before: '', content: receipt.sharedTestCode, title: `共享测试：${sharedPath}` }));
    }
    const event = insertEvent(owner, { kind: 'receipt-sync', repoUrl, branch, commitSha: baseSha, draftIds: drafts.map(draft => draft.id),
      title: `已同步本地双版回执：${receipt.title}`, summary: evidenceSummary, tone: blocked ? 'danger' : verifiedPass ? 'success' : 'warning',
      ...eventToken(tokenMeta) }, eventId);
    return { event, drafts, verifiedPass, regressed, state: assessment.state };
  });
}

/** 文件推送只进入草稿中心，不发布到远程仓库。 */
export function pushCliDraft(owner: string, input: CliPushDraftInput, tokenMeta?: TokenMeta): { draft: Draft; event: CliSyncEvent } {
  const path = repositoryPath(input.path);
  return workbenchTransaction(() => {
    const project = getRemoteProject(owner) ?? getProject(owner);
    if (!project) throw new Error('请先在工作台连接仓库，或执行 repocare sync project，再推送文件草稿。');
    const eventId = randomUUID(), branch = input.branch?.trim() || project.branch;
    const localHeadSha = input.baseSha?.trim() || undefined;
    const source = { type: 'cli-sync', eventId, command: 'repocare drafts push', verified: false, localHeadSha,
      decisionTitle: 'CLI 本地文件待人工核验', evidenceSummary: '仅同步文件内容，未在服务端执行测试或发布改动。' } satisfies CliDraftSource;
    const draft = upsertCliFile(owner, { repoUrl: project.repoUrl, branch, path, baseSha: localHeadSha, before: input.before, content: input.content,
      title: input.title, source }, branch === project.branch ? project.sourceSha : undefined);
    const event = insertEvent(owner, { kind: 'draft-push', repoUrl: project.repoUrl, branch, commitSha: localHeadSha,
      title: `已推送本地文件草稿：${path}`, summary: source.evidenceSummary, tone: 'neutral', draftIds: [draft.id], ...eventToken(tokenMeta) }, eventId);
    return { draft, event };
  });
}

function cliBridgeFiles(files: CliBridgePromoteInput['files']) {
  if (!Array.isArray(files) || files.length < 1 || files.length > BRIDGE_MAX_FILES) {
    throw new Error(`每次桥接须选择 1 至 ${BRIDGE_MAX_FILES} 个文件。`);
  }
  const paths = new Set<string>();
  return files.map(file => {
    if (!file || !hasText(file.path)) throw new Error('桥接文件缺少仓库相对路径。');
    const path = repositoryPath(assertSafeRelativeRepoPath(file.path));
    if (paths.has(path)) throw new Error(`桥接文件路径重复：${path}`);
    paths.add(path);
    if ([file.beforeContent, file.afterContent].some(content =>
      typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content, 'utf8') > LOCAL_BRIDGE_MAX_BYTES)) {
      throw new Error(`${path} 的变更前后内容须为不超过 120 KiB 的文本。`);
    }
    if (!Number.isFinite(file.securityScore) || file.securityScore < 0 || file.securityScore > 100 || typeof file.securityPassed !== 'boolean') {
      throw new Error(`${path} 缺少有效的本地静态安全检查结果。`);
    }
    return { ...file, path };
  });
}

/** 接收终端上传的文件，在锁定的远端提交上创建待审阅草稿。 */
export async function promoteCliChangesToDrafts(
  owner: string, input: CliBridgePromoteInput, tokenMeta?: TokenMeta, signal?: AbortSignal,
): Promise<CliBridgePromoteResponse> {
  const { repoName, localBranch, localHeadSha, bridgeTaskId } = input;
  if (!hasText(repoName) || !hasText(localBranch) || !hasText(localHeadSha)) throw new Error('请提供本地仓库名称、分支和提交编号。');
  const files = cliBridgeFiles(input.files);
  const task = getActiveBridgeTask(owner);
  const explicitTarget = input.targetRepoUrl?.trim();
  const url = explicitTarget || task?.remoteRepoUrl || getRemoteProject(owner)?.repoUrl;
  if (!url) throw new Error('请指定目标 GitHub 或 Gitee 仓库。');
  const target = parseRemoteRepositoryUrl(url);
  if (isLocalPlaceholder(target)) throw new Error('请选择真实的远端仓库。');
  const activeBridge = task?.status === 'active' && task.remoteRepoUrl.toLowerCase() === target.url.toLowerCase() ? task : null;
  if (bridgeTaskId !== undefined && bridgeTaskId !== activeBridge?.id) throw new Error('指定的桥接任务与当前任务或目标仓库不匹配。');

  const requestSignal = signal ?? AbortSignal.timeout(20_000);
  requestSignal.throwIfAborted();
  const remote = await getRemoteRepository(owner, target.url, requestSignal, input.targetBranch?.trim() || undefined);
  requestSignal.throwIfAborted();
  if (!hasText(remote.branch) || !/^[a-f\d]{40}$/i.test(remote.sha)) throw new Error('无法锁定目标分支及其完整提交编号。');
  const warnings: string[] = [];
  if (localHeadSha.toLowerCase() !== remote.sha.toLowerCase()) warnings.push('本地提交与远端基准不同，请审阅草稿中的完整文件改动。');
  for (const file of files) {
    if (!file.securityPassed) warnings.push(`${file.path} 的本地静态安全检查未通过，请审阅后再交付。`);
  }
  const securityPassed = files.every(file => file.securityPassed);

  return workbenchTransaction(() => {
    // 请求远端期间，其他终端可能已经切换了目标仓库或接取了新的任务。
    const currentTask = getActiveBridgeTask(owner);
    const currentUrl = explicitTarget || currentTask?.remoteRepoUrl || getRemoteProject(owner)?.repoUrl;
    if (currentUrl !== url || (activeBridge && (currentTask?.id !== activeBridge.id || currentTask.status !== 'active'))) {
      throw new Error('桥接任务或目标仓库已更新，请刷新后重试。');
    }
    const draftIds = files.map(file => createDraft(owner, {
      kind: 'file', repoUrl: target.url, branch: remote.branch, baseSha: remote.sha, path: file.path,
      title: `${input.titlePrefix?.trim() || '本地变更'} · ${file.path}`, before: file.beforeContent, content: file.afterContent,
      source: {
        type: 'local-bridge', rootName: repoName, localBranch, localHeadSha,
        securityScore: file.securityScore, securityPassed: file.securityPassed, verified: false,
        bridgeTaskId: activeBridge?.id, issueNumber: activeBridge?.issueNumber,
        evidenceSummary: `CLI 上报的本地静态安全评分为 ${file.securityScore}，检查${file.securityPassed ? '通过' : '未通过'}。本次桥接未执行双版测试。`,
      },
    }).id);
    saveProject(owner, { repoUrl: target.url, fullName: remote.fullName, branch: remote.branch,
      sourceSha: remote.sha, sourceKind: target.provider, provider: target.provider });
    if (activeBridge) saveBridgeTask(owner, { ...activeBridge, status: 'promoted' });
    const event = recordCliSyncEvent(owner, {
      kind: 'bridge-promote', repoUrl: target.url, branch: remote.branch, commitSha: remote.sha, draftIds, taskId: activeBridge?.id,
      title: '已将 CLI 本地变更转入远端草稿箱', summary: `${draftIds.length} 个文件已生成待审阅草稿。`,
      tone: warnings.length ? 'warning' : 'success', ...eventToken(tokenMeta),
    });
    return { targetRepoUrl: target.url, provider: target.provider, baseSha: remote.sha, draftIds, securityPassed, warnings, event };
  });
}

function draftSummary(owner: string, repoUrl?: string): CliBridgeOverview['draftSummary'] {
  const database = workbenchDb();
  const where = `owner=? AND NOT coalesce(json_extract(state, '$.archived'), 0) AND json_extract(state, '$.status')!='published'
    ${repoUrl === undefined ? '' : `AND json_extract(state, '$.repoUrl')=?`}`;
  const args = repoUrl === undefined ? [owner] : [owner, repoUrl];
  // 一次读取活跃草稿的元数据，避免列出整箱草稿时逐份加载正文。
  const rows = database.prepare(`SELECT json_remove(state, '$.before', '$.content', '$.investigation', '$.publication') AS metadata
    FROM drafts WHERE ${where} ORDER BY rowid DESC`).all(...args);
  const recentDrafts = rows.map(row => {
    const { id, title, path, kind, status, revision, createdAt, source } =
      JSON.parse(String(row.metadata)) as CliBridgeOverview['draftSummary']['recentDrafts'][number];
    return { id, title, path, kind, revision, createdAt, source,
      status: status === 'publishing' ? getDraft(owner, id).status : status };
  });
  return { totalActive: recentDrafts.length, cliSyncedCount: recentDrafts.filter(draft => draft.source?.type === 'cli-sync').length, recentDrafts };
}

/** 浏览器会话可管理全部令牌；持令牌访问仅展示本次鉴权使用的令牌。 */
export function getCliBridgeOverview(owner: string | undefined, authMode: 'web-session' | 'cli-token' | 'none', activeToken?: CliTokenRecord): CliBridgeOverview {
  if (!owner || authMode === 'none' || (authMode === 'cli-token' && !activeToken)) return { authenticated: false, authMode: 'none',
    project: null, remoteProject: null, localProject: null, activeBridge: null, gitee: null, tokens: [], events: [],
    draftSummary: { totalActive: 0, cliSyncedCount: 0, recentDrafts: [] } };
  const project = getProject(owner), remoteProject = getRemoteProject(owner), latest = listRuns(owner, 1)[0];
  const current = authMode === 'cli-token' ? activeToken : undefined;
  return {
    authenticated: true, authMode, project, remoteProject, localProject: getLocalWorkspace(owner),
    activeBridge: getActiveBridgeTask(owner), gitee: giteeAccountSummary(owner),
    tokens: authMode === 'web-session' ? listCliTokens(owner) : current ? [current] : [],
    ...(current && { activeToken: { id: current.id, label: current.label, tokenPrefix: current.tokenPrefix, scopes: current.scopes } }),
    events: listCliSyncEvents(owner), draftSummary: draftSummary(owner, (remoteProject ?? project)?.repoUrl),
    ...(latest && { latestAuditRun: { id: latest.id, repoUrl: latest.repoUrl, branch: latest.branch, status: latest.status, createdAt: latest.createdAt } }),
  };
}
