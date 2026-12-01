import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, mock, test } from 'node:test';
import { createTwoFilesPatch } from 'diff';
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/cli/route';
import type { CliBridgeOverview, CliPairReceipt, CliSyncAuditInput, CliTokenCreatedResponse, CliTokenScope } from '@/contracts/cli-bridge';
import { runRules } from '@/server/audit/rules';
import { db, getRun, listRuns } from '@/server/audit/store';
import { getProject, listDrafts } from '@/server/workbench/store';
import first from '../../public/evidence/dotenv-first.json';
import revised from '../../public/evidence/dotenv-revised.json';

const origin = 'http://localhost:3000';
const endpoint = `${origin}/api/cli`;
const project = { repoUrl: 'https://github.com/motdotla/dotenv', fullName: 'motdotla/dotenv', branch: 'main' };
const originalEnv = {
  REPOCARE_DB_PATH: process.env.REPOCARE_DB_PATH,
  REPOCARE_MASTER_KEY: process.env.REPOCARE_MASTER_KEY,
  REPOCARE_REQUIRE_LOGIN: process.env.REPOCARE_REQUIRE_LOGIN,
};
const network = mock.method(globalThis, 'fetch', () => { throw new Error('CLI 桥接测试禁止网络请求'); });
let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'repocare-cli-bridge-'));
  process.env.REPOCARE_DB_PATH = join(tmpDir, 'test.sqlite');
  process.env.REPOCARE_MASTER_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.REPOCARE_REQUIRE_LOGIN = 'false';
});
afterEach(() => {
  db().close();
  rmSync(tmpDir, { recursive: true, force: true });
});
after(() => {
  network.mock.restore();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  assert.equal(network.mock.callCount(), 0, '路由不应尝试联系 GitHub 或模型服务');
});

function post(body: object, headers: Record<string, string>) {
  return POST(new NextRequest(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  }));
}

function get(headers: Record<string, string>, query = '') {
  return GET(new NextRequest(endpoint + query, { headers }));
}

async function overview(headers: Record<string, string>): Promise<CliBridgeOverview> {
  const response = await get(headers);
  assert.equal(response.status, 200);
  return response.json();
}

async function issueToken(scopes: CliTokenScope[] = ['read', 'sync'], cookie?: string) {
  const response = await post({ action: 'issue-token', label: '本地开发机', scopes }, { origin, ...(cookie && { cookie }) });
  assert.equal(response.status, 201);
  const { token, plainToken } = await response.json() as CliTokenCreatedResponse;
  assert.match(plainToken, /^rc_cli_.+/);
  assert.ok(token.id);
  assert.equal(token.label, '本地开发机');
  assert.deepEqual(token.scopes, scopes);
  const session = response.cookies.get('repocare_audit_session');
  assert.ok(session?.value, '签发响应须包含 Web 会话 Cookie');
  return { token, plainToken, owner: session.value, cookie: `${session.name}=${session.value}`, bearer: { authorization: `Bearer ${plainToken}` } };
}

async function bindProject() {
  const client = await issueToken();
  const response = await post({ action: 'bind-project', ...project }, client.bearer);
  assert.equal(response.status, 200);
  assert.equal(getProject(client.owner)?.repoUrl, project.repoUrl);
  return client;
}

function auditInput(): CliSyncAuditInput {
  const commitSha = revised.context.baseSha;
  const checks = runRules({
    repository: { sourceKind: 'local', owner: 'motdotla', name: 'dotenv', fullName: project.fullName, url: project.repoUrl,
      branch: project.branch, sha: commitSha, language: null, description: '' },
    files: [{ path: 'README.md', sha: commitSha }], contents: [], warnings: [], treeTruncated: false,
  });
  assert.equal(checks.length, 8);
  return { action: 'sync-audit', repoUrl: project.repoUrl, repoName: 'dotenv', branch: project.branch, commitSha, checks };
}

function claimedImprovement(archive: typeof first): CliPairReceipt {
  const readFixture = (name: string) => readFileSync(join(__dirname, '../../evaluation/mini-benchmark/cases/dotenv-256', name), 'utf8');
  const { context, jobs } = archive;
  const productionPath = context.requirements[0].changedPaths[0];
  const beforeContent = readFixture('dotenv.py');
  const corrected = readFixture('patched.py');
  const afterContent = archive === first ? corrected.replace('if override and name in new_values:', 'if name in new_values:') : corrected;
  const patchDiff = createTwoFilesPatch(`a/${productionPath}`, `b/${productionPath}`, beforeContent, afterContent);
  return {
    schemaVersion: 1, provenance: 'cli-local-runner', id: context.pairId, generatedAt: jobs[1].verification.confirmedAt,
    repoUrl: project.repoUrl, branch: project.branch, title: 'dotenv 插值行为对照', ecosystem: 'python', framework: 'pytest',
    productionPath, beforeContent, afterContent, patchDiff, sharedTestCode: readFixture('test_repocare_independent.py'),
    recordedState: 'improved', regressed: false, expectedDecisionTone: 'success',
    metrics: { attemptsPerVersion: jobs[0].totalAttempts, baselineDurationMs: 0, patchedDurationMs: 0,
      changedFiles: 1, diffLines: patchDiff.split('\n').filter(line => /^[+-](?![+-]{2})/.test(line)).length },
    context, jobs: jobs as CliPairReceipt['jobs'],
  };
}

test('Web 签发的 CLI 令牌仅存摘要和脱敏前缀，吊销后即失效', async () => {
  const { plainToken, token, bearer, cookie } = await issueToken();
  const rows = db().prepare('SELECT * FROM cli_tokens').all();
  assert.equal(rows.length, 1);
  const [stored] = rows;
  for (const [column, value] of Object.entries(stored)) {
    const raw = value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : String(value);
    assert.equal(raw.includes(plainToken), false, `cli_tokens.${column} 不能包含明文令牌`);
  }
  assert.equal(stored.id, token.id);
  const digest = createHash('sha256').update(plainToken).digest('hex');
  assert.match(String(stored.token_hash), /^[a-f0-9]{64}$/);
  assert.equal(stored.token_hash, digest);
  assert.equal(stored.token_prefix, token.tokenPrefix);
  const visible = token.tokenPrefix.replace(/(?:\.{3}|…)$/, '');
  assert.match(visible, /^rc_cli_.+/);
  assert.ok(plainToken.startsWith(visible) && visible.length < plainToken.length);

  const status = await overview(bearer);
  assert.equal(status.authMode, 'cli-token');
  assert.deepEqual(status.activeToken, { id: token.id, label: token.label, tokenPrefix: token.tokenPrefix, scopes: token.scopes });
  for (const secret of [plainToken, digest]) assert.equal(JSON.stringify(status).includes(secret), false);
  assert.equal((await post({ action: 'revoke-token', tokenId: token.id }, { origin, cookie })).status, 200);
  assert.equal((await get(bearer)).status, 401);
});

test('即使有同步权限，Bearer 令牌也不能签发或吊销令牌', async () => {
  const { bearer, cookie, token } = await issueToken();
  assert.equal((await post({ action: 'issue-token', label: '第二台设备' }, bearer)).status, 403);
  assert.equal((await post({ action: 'revoke-token', tokenId: token.id }, bearer)).status, 403);
  assert.deepEqual((await overview({ cookie })).tokens.map(entry => entry.id), [token.id]);
  assert.equal((await overview(bearer)).activeToken?.id, token.id);
});

test('只读令牌能读同一工作区，但不能写入体检或草稿', async () => {
  const { owner, cookie } = await bindProject();
  const { bearer } = await issueToken(['read'], cookie);
  const status = await overview(bearer);
  assert.deepEqual(status.activeToken?.scopes, ['read']);
  assert.equal(status.project?.repoUrl, project.repoUrl);
  assert.equal((await post(auditInput(), bearer)).status, 403);
  assert.equal((await post({ action: 'push-draft', path: 'docs/notes.md', title: '维护说明', content: '待审阅' }, bearer)).status, 403);
  assert.deepEqual(listRuns(owner), []);
  assert.deepEqual(listDrafts(owner), []);
});

test('持有有效 Cookie 的跨站 POST 仍须由同源护栏以 400 拒绝', async () => {
  const { cookie, token, bearer } = await issueToken();
  const response = await post({ action: 'revoke-token', tokenId: token.id }, { cookie, origin: 'https://evil.example' });
  assert.equal((await overview(bearer)).activeToken?.id, token.id);
  assert.equal(response.status, 400);
});

test('绑定仓库后同步八项本地治理检查，Web 可见对应体检和审计事件', async () => {
  const { bearer, cookie, owner, token } = await bindProject();
  const input = auditInput();
  const response = await post(input, bearer);
  assert.equal(response.status, 200);
  const { run } = await response.json();
  assert.ok(run.id);
  const persisted = getRun(run.id, owner);
  assert.equal(persisted?.repoUrl, project.repoUrl);
  assert.deepEqual(persisted?.report?.checks.map(check => [check.id, check.status]), input.checks.map(check => [check.id, check.status]));
  const { events } = await overview({ cookie });
  assert.ok(events.some(event => event.kind === 'audit-sync' && event.auditRunId === run.id && event.tokenId === token.id));
});

test('首版回执谎报无回归时，服务端按逐轮记录返回 422 且不落草稿', async () => {
  const { bearer, owner } = await bindProject();
  const response = await post({ action: 'sync-receipt', receipt: claimedImprovement(first), createDraft: true }, bearer);
  assert.equal(response.status, 422);
  assert.match((await response.json()).error, /回归|regress/i);
  assert.deepEqual(listDrafts(owner), []);
});

test('修订回执生成未获服务端验证的文件草稿，拉取同一草稿后留下审计事件', async () => {
  const { bearer, cookie, owner, token } = await bindProject();
  const receipt = claimedImprovement(revised);
  const response = await post({ action: 'sync-receipt', receipt, createDraft: true }, bearer);
  assert.equal(response.status, 200);
  const { drafts } = await response.json();
  const saved = listDrafts(owner);
  assert.equal(saved.length, 1);
  const [draft] = saved;
  assert.deepEqual(drafts, [draft]);
  assert.equal(draft.kind, 'file');
  assert.equal(draft.path, receipt.productionPath);
  assert.equal(draft.content, receipt.afterContent);
  assert.ok(draft.source?.type === 'cli-sync');
  assert.equal(draft.source.verified, false);

  assert.ok(!(await overview({ cookie })).events.some(event => event.kind === 'draft-pull'));
  const pulled = await get(bearer, `?resource=draft&id=${encodeURIComponent(draft.id)}`);
  assert.equal(pulled.status, 200);
  assert.deepEqual((await pulled.json()).draft, draft);
  const { events } = await overview({ cookie });
  assert.ok(events.some(event => event.kind === 'draft-pull' && event.draftIds?.includes(draft.id) && event.tokenId === token.id));
});

test('草稿推送接受仓库内文档，但拒绝路径穿越和 Git 配置路径', async () => {
  const { bearer, owner } = await bindProject();
  const push = (path: string) => post({ action: 'push-draft', path, title: '维护说明', content: '待审阅' }, bearer);
  assert.equal((await push('docs/notes.md')).status, 200);
  const saved = listDrafts(owner);
  assert.deepEqual(saved.map(draft => draft.path), ['docs/notes.md']);
  for (const path of ['../../etc/passwd', '.git/config']) {
    const response = await push(path);
    assert.ok(response.status >= 400 && response.status < 500, `${path} 应被拒绝，实际为 ${response.status}`);
  }
  assert.deepEqual(listDrafts(owner), saved);
});
