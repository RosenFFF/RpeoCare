import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pulseReproductionWorker } from '../../src/server/reproduction/queue';
import { reviewPatchPublication } from '../../src/server/agent/promote';
import type { Draft } from '../../src/contracts/workbench';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { db } from '../../src/server/audit/store';
import { saveConnection } from '../../src/server/models/store';
import { createTask, claimTask, getTask, saveClaim, mutateTask } from '../../src/server/agent/store';
import { createReproductionJob, getReproductionJob, saveProject, updateReproductionJob, workbenchDb } from '../../src/server/workbench/store';
import { prepareAcceptance } from '../../src/server/agent/acceptance';
import { maintenanceTestPlan, prepareMaintenanceVerification, verificationHash } from '../../src/server/workbench/maintenance-verification';
import { GET, POST } from '../../src/app/api/workbench/agent/route';
import { verificationCoverage, verificationDecision } from '../../src/shared/lib/maintenance-verification';
import { RepositoryReader } from '../../src/server/agent/repository';
import { maintenanceTools } from '../../src/server/agent/tools';
import { preparationFromPreflight } from '../../src/server/agent/preparation';
import type { ClaimedTask } from '../../src/server/agent/store';

function agentRequest(owner: string, body?: object, query = '') {
  return new NextRequest('http://localhost/api/workbench/agent' + query, { method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', origin: 'http://localhost', cookie: `repocare_audit_session=${owner}` }, body: body && JSON.stringify(body) });
}

test('promotion, offline bundle and publication decisions follow recorded paired outcomes', async () => {
  const { owner, task, artifact, jobs } = fixture(undefined, true), patch = task.artifacts[0], context = artifact.verification;
  const promote = (includeSharedTests = true) => POST(agentRequest(owner, { action: 'promote-patch', id: task.id, patchId: patch.id, includeSharedTests }));
  const bundle = () => GET(agentRequest(owner, undefined, `?id=${task.id}&bundle=${patch.id}`));
  const initial = await promote(false); assert.equal(initial.status, 200);
  const first = (await initial.json()).drafts; assert.equal(first.length, 1); assert.equal(first[0].source.verified, false);
  assert.match(await (await bundle()).text(), /\[待人工核验草案\]/);
  for (const job of jobs) {
    const patched = job.verificationRole === 'patched';
    updateReproductionJob(owner, job.id, { status: patched ? 'reproduced' : 'not-reproduced', totalAttempts: 3,
      verification: { ...context, confirmedAt: task.updatedAt, confirmedRequirementIds: context.requirements.map(row => row.id) },
      attemptHistory: [1, 2, 3].map(index => ({ index, summary: '', durationMs: 1, startedAt: task.updatedAt, finishedAt: task.updatedAt, result: patched ? 'reproduced' : 'not-reproduced', environmentFingerprint: 'same-environment', steps: [
        { type: 'run-test', phase: 'verify', command: context.requirements[0].command, code: patched ? 0 : 1, ok: patched, stdout: patched ? '' : 'EMPTY_EXPECTED', failureKind: patched ? undefined : 'assertion' },
        { type: 'run-test', phase: 'verify', command: context.regressionCommands[0], code: 0, ok: true },
      ] })) });
  }
  const result = await (await promote()).json(), drafts: Draft[] = result.drafts;
  assert.equal(drafts.length, 2); assert.equal(drafts[0].id, first[0].id);
  assert.deepEqual(drafts.map(row => row.path), ['value.py', 'test_value.py']);
  assert.ok(drafts.every(row => row.source?.type === 'maintenance-patch' && row.source.verified && row.source.verificationPairId === context.pairId));
  assert.deepEqual(result.task.artifacts[0].promotedDraftIds, drafts.map(row => row.id));
  assert.deepEqual((await (await promote()).json()).drafts, drafts);
  const [partial] = reviewPatchPublication(owner, drafts.slice(0, 1)); assert.ok(partial.source?.type === 'maintenance-patch' && !partial.source.verified);
  const response = await bundle(); assert.match(response.headers.get('content-disposition')!, /repocare-pr-bundle-/); assert.match(response.headers.get('content-type')!, /text\/markdown/);
  const markdown = await response.text(); assert.match(markdown, /\[已核验\]/); assert.ok(markdown.includes(context.baseSha)); assert.ok(markdown.includes(context.regressionCommands[0]));
  const workspace = mkdtempSync(join(root, 'apply-')); writeFileSync(join(workspace, 'value.py'), 'old');
  execFileSync('git', ['apply', '--check', '-'], { cwd: workspace, input: markdown.split('```diff\n')[1].split('\n```')[0] + '\n' });
  const candidate = getReproductionJob(owner, jobs[1].id); candidate.attemptHistory[0].steps![1].code = 1; candidate.attemptHistory[0].steps![1].ok = false;
  updateReproductionJob(owner, candidate.id, { status: 'not-reproduced', attemptHistory: candidate.attemptHistory });
  assert.match((await (await promote()).json()).error, /引入回归/); assert.match(await (await bundle()).text(), /\[阻断警告\]/);
  assert.throws(() => reviewPatchPublication(owner, drafts), /引入回归/);
  const latest = getTask(owner, task.id)!; latest.artifacts.find(entry => entry.id === artifact.id)!.superseded = true;
  workbenchDb().prepare('UPDATE maintenance_tasks SET state=? WHERE owner=? AND id=?').run(JSON.stringify(latest), owner, task.id);
  assert.match((await (await promote()).json()).error, /引入回归/);
});

test('paired preflight and confirmation reuse checks, tolerate unrelated comments and roll back together', async t => {
  const { owner, task, artifact, jobs } = fixture(undefined, true);
  process.env.REPOCARE_REPRO_ENABLED = 'true'; t.after(() => { delete process.env.REPOCARE_REPRO_ENABLED; }); pulseReproductionWorker('m4-test');
  const input = { id: task.id, artifactId: artifact.id, fingerprint: artifact.verification.fingerprint };
  const post = (action: string, extra = {}) => POST(agentRequest(owner, { action, ...input, ...extra }));
  const unrelated = createReproductionJob(owner, { repoUrl: task.repoUrl, issueNumber: 1, commitSha: task.commitSha!, sourceUpdatedAt: task.sourceUpdatedAt!, plan: jobs[0].plan }); updateReproductionJob(owner, unrelated.id, { status: 'queued' });
  assert.equal((await post('preflight-pair')).status, 400); assert.ok(jobs.every(job => !getReproductionJob(owner, job.id).preflightJobId));
  updateReproductionJob(owner, unrelated.id, { status: 'cancelled' });
  const checks = (await (await post('preflight-pair')).json()).jobs; assert.equal(checks.length, 2);
  assert.deepEqual((await (await post('preflight-pair')).json()).jobs, checks);
  jobs.forEach((job, index) => updateReproductionJob(owner, checks[index].id, { status: 'reproduced', preflight: { status: 'ready', checkedAt: new Date().toISOString(), planHash: verificationHash(job.plan), commitSha: job.commitSha!, runnerImageId: 'runner', runtime: {}, checks: [], limitations: [] } }));
  assert.deepEqual((await (await post('preflight-pair')).json()).jobs.map((job: { id: string }) => job.id), checks.map((job: { id: string }) => job.id));
  const extra = { confirmed: true, environmentConfirmed: true, requirementIds: artifact.verification.requirements.map(row => row.id) };
  assert.equal((await post('confirm-pair', { ...extra, environmentConfirmed: false })).status, 400);
  const issue = { number: 1, title: 'Empty input', body: 'Handle empty input.', updated_at: 'later' };
  const quoted = { id: 7, body: 'Empty input must return zero.' }; let head = task.commitSha;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/issues/1')) return Response.json(issue);
    if (url.includes('/comments?')) return Response.json([quoted, { id: 8, body: '+1' }]);
    if (url.endsWith('/commits/main')) return Response.json({ sha: head });
    if (url.endsWith('/example/project')) return Response.json({ private: false, default_branch: 'main' });
    throw new Error('Unexpected URL: ' + url);
  });
  for (const key of ['body', 'title'] as const) { const original = issue[key]; issue[key] += '!'; assert.equal((await post('confirm-pair', extra)).status, 400); issue[key] = original; }
  quoted.body += ' More context.'; head = 'b'.repeat(40); assert.equal((await post('confirm-pair', extra)).status, 400); head = task.commitSha;
  const quote = quoted.body; quoted.body = 'Withdrawn'; assert.equal((await post('confirm-pair', extra)).status, 400); quoted.body = quote;
  updateReproductionJob(owner, unrelated.id, { status: 'queued' }); assert.equal((await post('confirm-pair', extra)).status, 400);
  assert.ok(jobs.every(job => getReproductionJob(owner, job.id).status === 'awaiting-confirmation')); updateReproductionJob(owner, unrelated.id, { status: 'cancelled' });
  const confirmed = await post('confirm-pair', extra); assert.equal(confirmed.status, 200); assert.equal((await confirmed.json()).jobs.length, 2);
  assert.ok(jobs.every(job => getReproductionJob(owner, job.id).verification?.confirmedAt)); assert.match(getTask(owner, task.id)!.events.at(-1)!.message, /新评论/);
});

const root = mkdtempSync(join(tmpdir(), 'repocare-acceptance-'));
process.env.REPOCARE_DB_PATH = join(root, 'test.sqlite');
after(() => { db().close(); rmSync(root, { recursive: true, force: true }); });
function fixture(targetCommand = 'python3 -m pytest test_value.py::test_empty -q', delivery = false) {
  const owner = crypto.randomUUID(), repoUrl = 'https://github.com/example/project';
  saveConnection(owner, { name: 'mock', provider: 'custom', protocol: 'openai-completions', baseUrl: 'https://model.example/v1', modelId: 'mock', apiKey: 'mock', keyAction: 'replace', contextWindow: 128000, maxTokens: 1024 });
  const created = createTask(owner, { repoUrl }, { kind: 'issue', number: 1, goal: '修复空值并准备验证方案' });
  const claim = claimTask('acceptance-worker')!; assert.equal(claim.task.id, created.id);
  claim.task.commitSha = 'a'.repeat(40); claim.task.sourceUpdatedAt = '2026-10-17T00:00:00Z';
  const quote = 'Empty input must return zero.';
  const item = { number: 1, title: 'Empty input', body: delivery ? 'Handle empty input.' : quote, comments: delivery ? [{ id: 7, body: quote }] : [], updatedAt: claim.task.sourceUpdatedAt };
  claim.internal.cache = { visibility: 'public', item: JSON.stringify(item) };
  const requirements = [{ text: 'Handle empty input', quote, command: targetCommand, failureSignal: 'EMPTY_EXPECTED', changedPaths: ['value.py'] }];
  const patch = { id: crypto.randomUUID(), kind: 'patch' as const, title: '候选', createdAt: '', evidenceIds: [], files: [{ path: 'value.py', before: 'old', after: 'new' }, { path: 'test_value.py', before: '', after: 'test', created: true }] };
  const prepared = prepareMaintenanceVerification({ task: claim.task, patch, item: item as never, plan: maintenanceTestPlan({ requirements, regressionCommands: delivery ? ['python3 -m pytest test_value.py::test_normal -q'] : [] }), requirements, policyRevision: 0 });
  const jobs = [prepared.baseline, prepared.patched].map((plan, i) => createReproductionJob(owner, { repoUrl, commitSha: claim.task.commitSha!, issueNumber: 1, sourceUpdatedAt: claim.task.sourceUpdatedAt!, agentTaskId: created.id, plan, verificationRole: i ? 'patched' : 'baseline', verification: prepared.verification }));
  const artifact = { id: crypto.randomUUID(), kind: 'verification' as const, title: '对照', createdAt: '', evidenceIds: [], patchId: patch.id, verification: prepared.verification, jobIds: jobs.map(job => job.id) };
  claim.task.artifacts = [patch, artifact]; claim.task.status = 'awaiting-confirmation'; saveClaim(claim);
  const task = getTask(owner, created.id)!;
  saveProject(owner, { repoUrl, fullName: 'example/project' });
  const input = { artifactId: artifact.id, fingerprint: prepared.verification.fingerprint, updatedAt: task.updatedAt, content: 'def test_empty():\n    assert False, "EMPTY_EXPECTED"\ndef test_normal():\n    assert True\n', note: '维护者另行提供，覆盖空值和正常输入。', declaration: 'withheld' as const, targets: [{ requirementId: prepared.verification.requirements[0].id, testName: 'test_empty', failureSignal: 'EMPTY_EXPECTED' }], normalTests: ['test_normal'] };
  return { owner, task, artifact, jobs, input };
}
test('human checks form an additional unexecuted pair with provenance and immutable original plans', () => {
  const p = fixture(), before = p.jobs.map(job => JSON.stringify(getReproductionJob(p.owner, job.id).plan));
  const task = prepareAcceptance(p.owner, p.task.id, p.input), added = task.artifacts.at(-1)!;
  assert.equal(added.kind, 'acceptance'); assert.equal(added.verification!.acceptanceSource!.parentFingerprint, p.input.fingerprint);
  assert.deepEqual(p.jobs.map(job => JSON.stringify(getReproductionJob(p.owner, job.id).plan)), before);
  assert.equal(task.artifacts.find(a => a.id === p.artifact.id)!.superseded, undefined);
  const jobs = added.jobIds!.map(id => getReproductionJob(p.owner, id));
  assert.ok(jobs.every(job => job.status === 'awaiting-confirmation' && !job.attemptHistory.length));
  assert.equal(verificationHash(jobs[0].plan), added.verification!.planHash);
  assert.deepEqual(jobs[0].plan.setup.filter(step => step.type === 'create-file').map(step => step.content), [p.input.content]);
  assert.match(verificationCoverage(added.verification!, jobs).independent, /声明/);
  assert.equal(verificationDecision(added.verification!, jobs).title, '待核对要求');
});
test('stale inputs, another owner, private source and running original pair cannot add acceptance', () => {
  let p = fixture(); assert.throws(() => prepareAcceptance(p.owner, p.task.id, { ...p.input, updatedAt: 'old' }), /已变化/);
  assert.throws(() => prepareAcceptance('other', p.task.id, p.input));
  updateReproductionJob(p.owner, p.jobs[0].id, { status: 'running' });
  assert.throws(() => prepareAcceptance(p.owner, p.task.id, p.input), /正在执行/);
  p = fixture(); const row = workbenchDb().prepare('SELECT internal FROM maintenance_tasks WHERE id=?').get(p.task.id) as { internal: string };
  const internal = JSON.parse(row.internal); internal.cache.visibility = 'private';
  workbenchDb().prepare('UPDATE maintenance_tasks SET internal=? WHERE id=?').run(JSON.stringify(internal), p.task.id);
  assert.throws(() => prepareAcceptance(p.owner, p.task.id, p.input), /公开仓库/);
});
test('invalid selectors, overlapping normal tests, missing functions and credential text are rejected', () => {
  const p = fixture();
  for (const change of [{ normalTests: ['test_empty'] }, { normalTests: ['test_absent'] }, { targets: [{ ...p.input.targets[0], testName: 'test_empty; whoami' }] }, { content: p.input.content + '# sk-' + 'x'.repeat(24) }]) assert.throws(() => prepareAcceptance(p.owner, p.task.id, { ...p.input, ...change }));
  assert.equal(getTask(p.owner, p.task.id)!.artifacts.length, 2);
  assert.throws(() => prepareAcceptance(p.owner, p.task.id, { ...p.input, setupCommands: ['python3 -m pytest test_value.py -q'] }), /依赖安装/);
});

test('acceptance rejects changed parent plans, version roles and production content', () => {
  let p = fixture();
  updateReproductionJob(p.owner, p.jobs[0].id, { plan: { ...p.jobs[0].plan, summary: 'changed parent plan' } });
  assert.throws(() => prepareAcceptance(p.owner, p.task.id, p.input), /计划指纹/);
  p = fixture();
  updateReproductionJob(p.owner, p.jobs[1].id, { verificationRole: 'baseline' });
  assert.throws(() => prepareAcceptance(p.owner, p.task.id, p.input), /计划指纹/);
  p = fixture();
  p.task.artifacts[0].files![0].after = 'different production change';
  workbenchDb().prepare('UPDATE maintenance_tasks SET state=? WHERE owner=? AND id=?').run(JSON.stringify(p.task), p.owner, p.task.id);
  assert.throws(() => prepareAcceptance(p.owner, p.task.id, p.input), /生产补丁指纹/);
  assert.equal(getTask(p.owner, p.task.id)!.artifacts.length, 2);
});

test('a failed import preflight cannot be disguised by a scope-only model revision', async () => {
  const p = fixture();
  const check = createReproductionJob(p.owner, { repoUrl: p.task.repoUrl, commitSha: p.task.commitSha!, issueNumber: 1, sourceUpdatedAt: p.task.sourceUpdatedAt!, plan: p.jobs[0].plan });
  updateReproductionJob(p.owner, check.id, { purpose: 'environment-preflight', status: 'reproduced', preflight: { status: 'blocked', checks: [{ id: 'import-hypothesis-test_value.py', title: 'missing dependency', status: 'blocked', detail: 'Not installed.' }], limitations: [], runtime: {}, checkedAt: new Date().toISOString(), planHash: verificationHash(p.jobs[0].plan), commitSha: p.task.commitSha!, runnerImageId: 'fixed-image' } });
  updateReproductionJob(p.owner, p.jobs[0].id, { preflightJobId: check.id });
  mutateTask(p.owner, p.task.id, 'message', '依据环境预检继续准备。');
  const claim = claimTask('scope-regression')!;
  const tools = await maintenanceTools(new RepositoryReader(claim, new AbortController().signal));
  const prepare = tools.find(tool => tool.name === 'prepare_verification')!;
  const r = p.artifact.verification.requirements[0];
  await assert.rejects(() => prepare.execute('scope-only', { requirements: [{ text: r.text, quote: r.quote, command: r.command, failureSignal: r.failureSignal, changedPaths: r.changedPaths }], scopeLimitations: ['安装依赖的说明不能代替实际准备步骤。'] }), /setupCommands/);
  claim.task.status = 'awaiting-confirmation'; saveClaim(claim);
});
test('fixed preflight choices create real setup steps without executing or replacing the original plan', async () => {
  const p = fixture();
  const check = createReproductionJob(p.owner, { repoUrl: p.task.repoUrl, commitSha: p.task.commitSha!, issueNumber: 1, sourceUpdatedAt: p.task.sourceUpdatedAt!, plan: p.jobs[0].plan });
  const prefix = 'python3 -m pip install --target .repocare-python --no-compile ';
  updateReproductionJob(p.owner, check.id, { purpose: 'environment-preflight', preflightForJobId: p.jobs[0].id, status: 'blocked', preflight: { status: 'blocked', checks: [{ id: 'import-hypothesis-test_value.py', title: 'missing', detail: 'not installed', status: 'blocked' }], limitations: [], runtime: {}, checkedAt: new Date().toISOString(), planHash: verificationHash(p.jobs[0].plan), commitSha: p.task.commitSha!, runnerImageId: 'fixed-image', preparationOptions: [{ id: 'group:test', path: 'pyproject.toml', command: prefix+'--group test' }, { id: 'project', path: 'pyproject.toml', command: prefix+'--no-build-isolation .' }] } });
  updateReproductionJob(p.owner, p.jobs[0].id, { preflightJobId: check.id });
  mutateTask(p.owner, p.task.id, 'message', '根据已有预检修订。');
  const claim = claimTask('preparation-options')!;
  const tools = await maintenanceTools(new RepositoryReader(claim, new AbortController().signal));
  const r = p.artifact.verification.requirements[0];
  await tools.find(tool => tool.name === 'prepare_verification')!.execute('choices', { requirements: [{ text: r.text, quote: r.quote, command: r.command, failureSignal: r.failureSignal, changedPaths: r.changedPaths }], preparationFrom: { jobId: p.jobs[0].id, optionIds: ['group:test', 'project'] } });
  const latest = claim.task.artifacts.at(-1)!;
  const job = getReproductionJob(p.owner, latest.jobIds![0]);
  assert.deepEqual(job.plan.setup.filter(step => step.type === 'run-command').map(step => step.command), [prefix+'--group test', prefix+'--no-build-isolation .']);
  assert.equal(job.status, 'awaiting-confirmation');
  assert.deepEqual(getReproductionJob(p.owner, p.jobs[0].id).plan, p.jobs[0].plan);
  const source = { owner: p.owner, task: claim.task, internal: claim.internal } as ClaimedTask;
  assert.throws(() => preparationFromPreflight(source, p.jobs[0].id, ['group:absent']), /选项/);
  assert.throws(() => preparationFromPreflight(source, p.jobs[0].id, ['project', 'project']), /不重复/);
  const validReport = getReproductionJob(p.owner, check.id).preflight!;
  updateReproductionJob(p.owner, check.id, { preflight: { ...validReport, checkedAt: new Date(Date.now() - 31 * 60000).toISOString() } });
  assert.throws(() => preparationFromPreflight(source, p.jobs[0].id, ['project']), /过期/);
  updateReproductionJob(p.owner, check.id, { preflight: { ...validReport, preparationOptions: [{ id: 'project', path: 'pyproject.toml', command: prefix+'--no-build-isolation . --index-url https://bad.example' }] } });
  assert.throws(() => preparationFromPreflight(source, p.jobs[0].id, ['project']), /选项/);
  updateReproductionJob(p.owner, check.id, { preflight: validReport });
  assert.throws(() => preparationFromPreflight({ ...source, owner: 'another-owner' }, p.jobs[0].id, ['project']));
  updateReproductionJob(p.owner, p.jobs[0].id, { plan: { ...p.jobs[0].plan, summary: 'changed' } });
  assert.throws(() => preparationFromPreflight(source, p.jobs[0].id, ['project']), /指纹/);
  claim.task.status = 'awaiting-confirmation'; saveClaim(claim);
});

test('acceptance HTTP requires origin and ownership; export retains source and observed status', async () => {
  const p = fixture();
  const request = (origin: string) => new NextRequest('http://localhost/api/workbench/agent', { method: 'POST', headers: { origin, cookie: `repocare_audit_session=${p.owner}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...p.input, action: 'prepare-acceptance', id: p.task.id }) });
  assert.equal((await POST(request('https://other.example'))).status, 400);
  const response = await POST(request('http://localhost')); assert.equal(response.status, 200);
  const added = (await response.json()).task.artifacts.at(-1);
  const exported = await GET(new NextRequest(`http://localhost/api/workbench/agent?id=${p.task.id}&export=${added.id}`, { headers: { cookie: `repocare_audit_session=${p.owner}` } }));
  const record = await exported.json(); assert.equal(record.context.acceptanceSource.declaration, 'withheld'); assert.equal(record.assessment.state, 'unconfirmed');
});

for (const [target, extension] of [['node --test value.test.mjs', '.test.mjs'], ['npx tsx --test value.test.ts', '.test.ts']]) test('Node acceptance creates a separate named test pair: ' + target, () => {
  const p = fixture(target);
  const content = 'import {test, it} from "node:test";\ntest("empty input", () => {});\nit("normal", () => {});';
  const input = { ...p.input, content, targets: [{ ...p.input.targets[0], testName: 'empty input' }], normalTests: ['normal'], setupCommands: ['npm ci'] };
  assert.throws(() => prepareAcceptance(p.owner, p.task.id, { ...input, normalTests: ['undefined case'] }), /测试定义/);
  const task = prepareAcceptance(p.owner, p.task.id, input);
  const artifact = task.artifacts.at(-1)!;
  assert.ok(artifact.verification!.acceptanceSource!.testPath.endsWith(extension));
  assert.equal(artifact.verification!.ecosystem, 'node');
  for (const id of artifact.jobIds!) {
    const job = getReproductionJob(p.owner, id);
    assert.equal(job.status, 'awaiting-confirmation');
    assert.ok(job.plan.setup.some(step => step.command === 'npm ci'));
    assert.match(job.plan.steps[0].command!, /--test-name-pattern .*empty input/);
    assert.ok(job.plan.setup.some(step => step.content === content));
  }
});
