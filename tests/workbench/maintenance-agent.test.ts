import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssistantMessage } from '@mariozechner/pi-ai';
import { appendBounded, classifyFailure } from '../../reproduction/output-utils.mjs';
import { dependencyFingerprint } from '../../reproduction/environment-utils.mjs';
import { assertReadableSource, RepositoryReader } from '../../src/server/agent/repository';
import { preparePatchFiles } from '../../src/server/agent/patch';
import { maintenanceTools } from '../../src/server/agent/tools';
import type { ClaimedTask } from '../../src/server/agent/store';
import { db } from '../../src/server/audit/store';
import { saveConnection } from '../../src/server/models/store';
import { recentModelFailures } from '../../src/server/models/request-diagnostics';
import { createTask, claimTask, getTask, mutateTask, saveClaim } from '../../src/server/agent/store';
import { executeMaintenance } from '../../src/server/agent/runtime';
import { checkedMaintenanceReport, deliveredDialogueIds } from '../../src/server/agent/report';

const root = mkdtempSync(join(tmpdir(), 'repocare-agent-check-'));
process.env.REPOCARE_DB_PATH = join(root, 'test.sqlite');
after(() => { db().close(); rmSync(root, { recursive: true, force: true }); });

test('maintenance Agent reports output truncation and does not persist private reasoning', async () => {
  const owner = 'agent-check';
  saveConnection(owner, { name: 'mock', provider: 'custom', protocol: 'openai-completions', baseUrl: 'https://model.example/v1', modelId: 'mock', apiKey: 'mock', keyAction: 'replace', contextWindow: 128000, maxTokens: 1024 });
  const task = createTask(owner, { repoUrl: 'https://github.com/example/project' }, { kind: 'issue', number: 1, goal: '准备修复补丁和需求对照' });
  const claim = claimTask('mock-worker'); assert.ok(claim); assert.equal(claim.task.id, task.id);
  claim.task.commitSha = 'a'.repeat(40); claim.task.budget.maxTurns = 2; saveClaim(claim);
  const sdk = await import('@mariozechner/pi-ai'), original = sdk.getApiProvider('openai-completions')!;
  const stream = () => {
    const message: AssistantMessage = { role: 'assistant', api: 'openai-completions', provider: 'custom', model: 'mock', stopReason: 'length', timestamp: Date.now(),
      content: [{ type: 'thinking', thinking: 'PRIVATE_REASONING_MUST_NOT_PERSIST' }, { type: 'text', text: 'incomplete' }], usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const events = sdk.createAssistantMessageEventStream(); events.push({ type: 'done', reason: 'length', message }); events.end(message); return events;
  };
  sdk.registerApiProvider({ api: 'openai-completions', stream, streamSimple: stream });
  try {
    await executeMaintenance(claim, new AbortController().signal);
    const saved = getTask(owner, task.id)!; assert.equal(saved.status, 'failed'); assert.match(saved.notice || '', /长度上限/); assert.equal(saved.artifacts.length, 0);
    assert.equal(recentModelFailures(owner)[0].category, 'truncated');
    const row = db().prepare('SELECT internal FROM maintenance_tasks WHERE id=?').get(task.id) as { internal: string };
    assert.ok(!row.internal.includes('PRIVATE_REASONING_MUST_NOT_PERSIST'));
  } finally { sdk.registerApiProvider(original); }
});

for (const lateFollowUp of [false, true]) test(`tool pipeline settles without duplicate requests; late follow-up=${lateFollowUp}`, async () => {
  const owner = `agent-tools-check-${lateFollowUp}`;
  saveConnection(owner, { name: 'mock', provider: 'custom', protocol: 'openai-completions', baseUrl: 'https://model.example/v1', modelId: 'mock', apiKey: 'mock', keyAction: 'replace', contextWindow: 128000, maxTokens: 2048 });
  const task = createTask(owner, { repoUrl: 'https://github.com/example/project' }, { kind: 'issue', number: 1, goal: '修复并准备需求对照' });
  const claim = claimTask('tool-worker'); assert.ok(claim); assert.equal(claim.task.id, task.id);
  claim.task.commitSha = 'a'.repeat(40); claim.task.sourceUpdatedAt = '2026-10-16T00:00:00Z';
  claim.internal.cache = { visibility: 'public', item: JSON.stringify({ number: 1, body: 'Empty input must return zero.', updatedAt: claim.task.sourceUpdatedAt }),
    tree: JSON.stringify({ tree: [{ path: 'value.py', sha: 'b'.repeat(40), type: 'blob', mode: '100644', size: 40 }], occupied: ['value.py'], truncated: false }),
    [`blob:${'b'.repeat(40)}`]: 'def size(value):\n    return -1\n' }; saveClaim(claim);
  const sdk = await import('@mariozechner/pi-ai'), original = sdk.getApiProvider('openai-completions')!;
  let calls = 0;
  const stream = () => {
    calls++;
    if (calls === 5 && lateFollowUp) mutateTask(owner, task.id, 'message', '新的独立问题');
    const evidenceIds = claim.task.evidence.map(evidence => evidence.id);
    const tool = (name: string, args: unknown, index = 0) => ({ type: 'toolCall' as const, id: `${calls}-${index}`, name, arguments: args as Record<string, unknown> });
    const content: AssistantMessage['content'] = calls === 1 ? [tool('read_project_rules', {}, 0), tool('read_item', {}, 1), tool('read_file', { path: 'value.py' }, 2)]
      : calls === 2 ? [tool('propose_patch', { title: 'Empty input fix', evidenceIds, edits: [{ path: 'value.py', before: 'return -1', after: 'return 0 if value is None else len(value)' }] })]
        : calls === 3 ? [tool('propose_patch', { title: 'Add regression test', evidenceIds, edits: [{ path: 'tests/test_value.py', before: '', after: 'from value import size\ndef test_empty():\n    assert size(None) == 0, "EMPTY_EXPECTED"\n' }] })]
        : calls === 4 ? [tool('prepare_verification', { requirements: [{ text: 'Handle empty input', quote: 'Empty input must return zero.', command: 'python3 -m pytest tests/test_value.py::test_empty -q', failureSignal: 'EMPTY_EXPECTED', changedPaths: ['value.py'] }], regressionCommands: [] })]
          : [tool('submit_report', { summary: '补丁与对照已保存，等待核对执行。', findings: [], missingInformation: [], nextSteps: ['核对计划'] })];
    const message: AssistantMessage = { role: 'assistant', api: 'openai-completions', provider: 'custom', model: 'mock', stopReason: 'toolUse', timestamp: Date.now(), content,
      usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const events = sdk.createAssistantMessageEventStream(); events.push({ type: 'done', reason: 'toolUse', message }); events.end(message); return events;
  };
  sdk.registerApiProvider({ api: 'openai-completions', stream, streamSimple: stream });
  try {
    await executeMaintenance(claim, new AbortController().signal);
    const saved = getTask(owner, task.id)!;
    assert.equal(saved.status, lateFollowUp ? 'queued' : 'awaiting-confirmation', JSON.stringify({ calls, notice: saved.notice, events: saved.events.slice(-8) })); assert.deepEqual(saved.artifacts.map(artifact => artifact.kind), ['patch', 'patch', 'verification']);
    assert.deepEqual(saved.artifacts.find(a => a.kind === 'patch' && !a.superseded)?.files?.map(file => file.path), ['tests/test_value.py', 'value.py']);
    assert.equal(calls, 5);
    const rows = db().prepare('SELECT status FROM reproduction_jobs WHERE owner=?').all(owner) as { status: string }[];
    assert.equal(rows.length, 2); assert.ok(rows.every(row => row.status === 'awaiting-confirmation'));
    const stored = db().prepare('SELECT internal FROM maintenance_tasks WHERE id=?').get(task.id) as { internal: string };
    assert.ok(JSON.parse(stored.internal).consumed.includes(saved.dialogue[0].id));
    if (lateFollowUp) { assert.ok(!JSON.parse(stored.internal).consumed.includes(saved.dialogue.find(message => message.content === '新的独立问题')!.id)); mutateTask(owner, task.id, 'cancel'); }
  } finally { sdk.registerApiProvider(original); }
});

for (const contextWindow of [16384, 32768, 65536, 128000]) test(`模型在 ${contextWindow} 词元窗口内完成工具调用并保存报告`, async () => {
  const owner = `report-budget-${contextWindow}`;
  saveConnection(owner, { name: 'mock', provider: 'custom', protocol: 'openai-completions', baseUrl: 'https://model.example/v1', modelId: 'mock', apiKey: 'mock', keyAction: 'replace', contextWindow, maxTokens: 4096 });
  const task = createTask(owner, { repoUrl: 'https://github.com/example/project' }, { kind: 'issue', number: 1, goal: '核对问题并保存阶段结论' });
  const claim = claimTask('budget-worker')!;
  assert.equal(claim.task.id, task.id);
  claim.task.commitSha = 'a'.repeat(40); claim.task.budget.maxTurns = 2; claim.task.budget.maxTools = 2;
  claim.internal.cache.item = JSON.stringify({ number: 1, body: 'A question to inspect.' }); saveClaim(claim);
  const sdk = await import('@mariozechner/pi-ai'), original = sdk.getApiProvider('openai-completions')!;
  let calls = 0, finalTools: string[] = [];
  const stream = (_model: unknown, context: { tools?: { name: string }[] }) => {
    calls++;
    if (calls === 2) finalTools = context.tools?.map(tool => tool.name) || [];
    const content = calls === 1 ? [{ type: 'toolCall' as const, id: 'read-one', name: 'read_item', arguments: {} }, { type: 'toolCall' as const, id: 'read-two', name: 'read_item', arguments: {} }]
      : [{ type: 'toolCall' as const, id: 'report-final', name: 'submit_report', arguments: { summary: '已读取问题，尚未完成源码调查或验证。', findings: [], missingInformation: [], scopeLimitations: ['本阶段预算有限，未完成调查。'], nextSteps: ['缩小目标后继续'] } }];
    const message: AssistantMessage = { role: 'assistant', api: 'openai-completions', provider: 'custom', model: 'mock', stopReason: 'toolUse', timestamp: Date.now(), content, usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const events = sdk.createAssistantMessageEventStream(); events.push({ type: 'done', reason: 'toolUse', message }); events.end(message); return events;
  };
  sdk.registerApiProvider({ api: 'openai-completions', stream, streamSimple: stream });
  try {
    await executeMaintenance(claim, new AbortController().signal);
    const saved = getTask(owner, task.id)!;
    assert.deepEqual(finalTools, ['submit_report']); assert.equal(saved.status, 'completed'); assert.equal(saved.budget.turns, 2); assert.equal(saved.budget.tools, 2);
    assert.equal(saved.artifacts.length, 0); assert.match(saved.report!.summary, /尚未完成/);
  } finally { sdk.registerApiProvider(original); }
});

test('delivery recognizes SDK text blocks but never tool-result or unsubmitted user messages', () => {
  const injected = new Set(['one', 'two', 'three']);
  assert.deepEqual(deliveredDialogueIds([{ role: 'user', content: [{ type: 'text', text: '[message:one]' }] }, { role: 'user', content: '[message:two]' }, { role: 'toolResult', content: '[message:three]' }], injected), ['one', 'two']);
});

for (const correctReport of [true, false]) test(`report correction stays within the original budget; corrected=${correctReport}`, async () => {
  const owner = `report-recovery-${correctReport}`;
  saveConnection(owner, { name: 'mock', provider: 'custom', protocol: 'openai-completions', baseUrl: 'https://model.example/v1', modelId: 'mock', apiKey: 'mock', keyAction: 'replace', contextWindow: 128000, maxTokens: 2048 });
  const task = createTask(owner, { repoUrl: 'https://github.com/example/project' }, { kind: 'issue', number: 1, goal: '核对问题并保存真实结论' });
  const claim = claimTask(`recovery-worker-${correctReport}`)!;
  assert.equal(claim.task.id, task.id);
  claim.task.commitSha = 'a'.repeat(40); claim.task.budget.maxTurns = 4; claim.task.budget.maxTools = 6;
  claim.internal.cache = { visibility: 'public', item: JSON.stringify({ number: 1, body: 'Inspect the selected input.' }),
    tree: JSON.stringify({ tree: [{ path: 'value.py', sha: 'b'.repeat(40), type: 'blob', mode: '100644', size: 10 }], occupied: ['value.py'], truncated: false }), [`blob:${'b'.repeat(40)}`]: 'VALUE = 1\n' };
  saveClaim(claim);
  const sdk = await import('@mariozechner/pi-ai'), original = sdk.getApiProvider('openai-completions')!;
  let calls = 0;
  const stream = (_model: unknown, context: { systemPrompt?: string; tools?: { name: string }[] }) => {
    calls++;
    const tool = (name: string, args: Record<string, unknown>, index = 0) => ({ type: 'toolCall' as const, id: `${calls}-${index}`, name, arguments: args });
    if (calls >= 3) assert.deepEqual(context.tools?.map(t => t.name), ['submit_report']);
    if (calls === 4) { assert.match(context.systemPrompt || '', /上次报告未通过/); assert.ok(context.systemPrompt?.includes(claim.task.evidence[0].id)); }
    const valid = calls === 4 && correctReport;
    const content: AssistantMessage['content'] = calls === 1 ? [tool('read_item', {}), tool('read_file', { path: 'value.py' }, 1)]
      : calls === 2 ? [tool('set_plan', { steps: ['保存阶段结论'] })]
        : [tool('submit_report', { summary: valid ? '已读取选定源码，未运行测试或生成补丁。' : 'UNVALIDATED_SUCCESS', findings: [{ title: '源码观察', detail: '仅观察已读取文件。', certainty: 'supported', evidenceIds: valid ? [claim.task.evidence[0].id] : [claim.task.evidence[0].id.slice(0, -1)] }], missingInformation: [], nextSteps: [] })];
    const message: AssistantMessage = { role: 'assistant', api: 'openai-completions', provider: 'custom', model: 'mock', stopReason: 'toolUse', timestamp: Date.now(), content, usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const events = sdk.createAssistantMessageEventStream(); events.push({ type: 'done', reason: 'toolUse', message }); events.end(message); return events;
  };
  sdk.registerApiProvider({ api: 'openai-completions', stream, streamSimple: stream });
  try {
    await executeMaintenance(claim, new AbortController().signal);
    const saved = getTask(owner, task.id)!;
    assert.equal(calls, 4); assert.equal(saved.budget.turns, 4); assert.ok(saved.budget.tools <= 6);
    assert.equal(saved.artifacts.length, 0);
    if (correctReport) { assert.equal(saved.status, 'completed'); assert.match(saved.report!.summary, /未运行测试/); }
    else { assert.equal(saved.status, 'paused'); assert.equal(saved.report, undefined); assert.match(saved.notice || '', /系统阶段记录.*未通过/); assert.ok(saved.dialogue.some(m => m.content.startsWith('系统阶段记录'))); }
    assert.ok(!JSON.stringify({ report: saved.report, notice: saved.notice, dialogue: saved.dialogue }).includes('UNVALIDATED_SUCCESS'));
  } finally { sdk.registerApiProvider(original); }
});

test('report validation rejects artifact IDs and permits honest delivery summaries without findings', () => {
  const task = { evidence: [{ id: 'Eknown' }] } as Parameters<typeof checkedMaintenanceReport>[1];
  const report = { summary: '待核对', findings: [], missingInformation: [], nextSteps: [] };
  assert.equal(checkedMaintenanceReport(report, task).summary, '待核对');
  assert.throws(() => checkedMaintenanceReport({ ...report, findings: [{ title: '原文', detail: '引用', certainty: 'supported', evidenceIds: ['artifact-uuid'] }] }, task), /UUID/);
  assert.throws(() => checkedMaintenanceReport({ ...report, findings: [{ title: '原文', detail: '引用', certainty: 'supported', evidenceIds: ['Eknow'] }] }, task), /当前证据编号/);
});

test('单轮模型请求按环境变量超时，诊断保留且不重复派发工具', async () => {
  const owner = 'timeout-owner';
  saveConnection(owner, { name: 'mock', provider: 'custom', protocol: 'openai-completions', baseUrl: 'https://model.example/v1', modelId: 'mock', apiKey: 'mock', keyAction: 'replace', contextWindow: 32768, maxTokens: 1024 });
  const task = createTask(owner, { repoUrl: 'https://github.com/example/project' }, { kind: 'issue', number: 1, goal: '核对问题' });
  const claim = claimTask('timeout-worker')!;
  claim.task.commitSha = 'a'.repeat(40); saveClaim(claim);
  const sdk = await import('@mariozechner/pi-ai'), original = sdk.getApiProvider('openai-completions')!;
  const previous = process.env.REPOCARE_AGENT_TIMEOUT_MS;
  let timeout: number | undefined;
  const stream = (_model: unknown, _context: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }) => {
    timeout = options?.timeoutMs;
    const events = sdk.createAssistantMessageEventStream();
    options?.signal?.addEventListener('abort', () => {
      const message: AssistantMessage = { role: 'assistant', api: 'openai-completions', provider: 'custom', model: 'mock', stopReason: 'aborted', timestamp: Date.now(), content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      events.push({ type: 'error', reason: 'aborted', error: message }); events.end(message);
    }, { once: true });
    return events;
  };
  try {
    process.env.REPOCARE_AGENT_TIMEOUT_MS = '30';
    sdk.registerApiProvider({ api: 'openai-completions', stream, streamSimple: stream });
    await executeMaintenance(claim, new AbortController().signal);
    assert.equal(timeout, 30); assert.equal(getTask(owner, task.id)?.budget.tools, 0);
    assert.equal(recentModelFailures(owner)[0].category, 'timeout');
  } finally {
    sdk.registerApiProvider(original);
    if (previous === undefined) delete process.env.REPOCARE_AGENT_TIMEOUT_MS;
    else process.env.REPOCARE_AGENT_TIMEOUT_MS = previous;
  }
});

test('large patches normalize only replacement line endings and retain unique-match checks', async () => {
  const edit = { path: 'lib.ts', before: 'first\nsecond', after: 'new\nlines' };
  const run = (content: string, change = edit) => preparePatchFiles([change], { file: async () => ({ content }), tree: async () => ({ tree: [], truncated: false }) }, () => true);
  const prefix = 'x'.repeat(45000) + '\r\n';
  const original = prefix + 'first\r\nsecond\r\nlast\r\n';
  const [file] = await run(original);
  assert.equal(file.before, original);
  assert.equal(file.after, prefix + 'new\r\nlines\r\nlast\r\n');
  await assert.rejects(run(original + 'first\r\nsecond'), /唯一/);
  assert.equal((await run('first\nsecond\n', { ...edit, before: 'first\r\nsecond', after: 'new\r\nlines' }))[0].after, 'new\nlines\n');
  assert.equal((await run('', { ...edit, before: '', after: 'x'.repeat(120000) }))[0].after.length, 120000);
  await assert.rejects(run('', { ...edit, before: '', after: 'x'.repeat(120001) }));
});

test('runner retains both ends across chunks and separates import, collection and assertion failures', () => {
  const head = 'FAILURE_SIGNAL'.padEnd(2500, '.'), tail = 'summary'.padEnd(4500, '!');
  const log = [head, 'x'.repeat(3500), 'y'.repeat(4000), tail].reduce(appendBounded, '');
  assert.ok(log.startsWith(head)); assert.ok(log.endsWith(tail)); assert.ok(log.length < 7100);
  const cwd = mkdtempSync(join(root, 'imports-'));
  mkdirSync(join(cwd, 'src', 'localpkg'), { recursive: true });
  assert.equal(classifyFailure('pytest', 2, "ImportError: cannot import name 'foo' from 'localpkg'", cwd), 'collection');
  assert.equal(classifyFailure('pytest', 2, "ModuleNotFoundError: No module named 'localpkg.missing'", cwd), 'collection');
  assert.equal(classifyFailure('pytest', 2, "ModuleNotFoundError: No module named 'external'", cwd), 'dependencies');
  assert.equal(classifyFailure('node --test', 1, "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@scope/pkg'", cwd), 'dependencies');
  assert.equal(classifyFailure('node --test', 1, "Cannot find module './local.js'", cwd), 'collection');
  assert.equal(classifyFailure('python -m unittest', 1, 'Failed to import test module', cwd), 'collection');
  assert.equal(classifyFailure('npx vitest run', 1, 'No test files found', cwd), 'collection');
  assert.equal(classifyFailure('npx vitest run', 1, "Cannot find package 'external'\nNo test files found", cwd), 'dependencies');
  assert.equal(classifyFailure('npx tsx --test', 1, 'Transform failed with 1 error:', cwd), 'collection');
  assert.equal(classifyFailure('npx tsx --test', 1, 'AssertionError: invalid result', cwd), 'assertion');
  assert.equal(classifyFailure('node --test', 2, 'crashed', cwd), 'unknown');
});

test('Node manifests affect the environment fingerprint without Python', async () => {
  const cwd = mkdtempSync(join(root, 'manifest-'));
  assert.equal(await dependencyFingerprint(cwd, undefined), 'unavailable');
  writeFileSync(join(cwd, 'package.json'), '{}');
  const hash = await dependencyFingerprint(cwd, undefined);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(await dependencyFingerprint(cwd, undefined), hash);
  writeFileSync(join(cwd, 'package-lock.json'), '{}');
  assert.notEqual(await dependencyFingerprint(cwd, undefined), hash);
});

test('read-only repository search records pinned line evidence and skips unreadable candidates', async () => {
  const entries = ['secret-scanner.ts', 'parser.ts', 'consumer.ts', 'oversized.ts'].map((name, index) => ({ path: 'src/' + name, type: 'blob', mode: '100644', sha: String(index).repeat(40), size: index === 3 ? 120001 : 50 }));
  const claim = { task: { kind: 'issue', commitSha: 'a'.repeat(40), evidence: [] }, internal: { cache: { tree: JSON.stringify({ tree: entries, truncated: true }), ['blob:' + entries[0].sha]: 'ghp_' + 'x'.repeat(25), ['blob:' + entries[1].sha]: 'export function parseSymbol() {}' } } } as unknown as ClaimedTask;
  const reader = new RepositoryReader(claim, new AbortController().signal);
  reader.api = async <T,>() => ({ content: Buffer.from('import Parser\nparseSymbol()').toString('base64'), encoding: 'base64', size: 27 }) as T;
  const tool = (await maintenanceTools(reader, true)).find(tool => tool.name === 'search_repository')!;
  const result = await tool.execute('search', { query: 'PARSESYMBOL', pathPrefix: 'src/', maxResults: 5 });
  const block = result.content[0]; assert.ok(block.type === 'text');
  const { matches, searchedFiles, truncatedTree } = JSON.parse(block.text).untrustedData;
  assert.deepEqual(matches.map((match: {line: number}) => match.line), [1, 2]);
  assert.equal(searchedFiles, 2); assert.equal(truncatedTree, true);
  for (const match of matches) assert.ok(claim.task.evidence.some(row => /^E[a-f0-9]{12}$/.test(row.id) && row.id === match.evidenceId && row.commitSha === claim.task.commitSha));
  assert.doesNotThrow(() => assertReadableSource('/-----BEGIN PRIVATE KEY-----/'));
  for (const secret of ['ghp_', 'github_pat_', 'sk-']) assert.throws(() => assertReadableSource(secret + 'x'.repeat(24)));
  assert.throws(() => assertReadableSource('-----BEGIN RSA PRIVATE KEY-----\r\nMIIEbase64==\r\n'));
});

test('runner records a real local node:test failure and pass under the same manifest fingerprint', () => {
  const cwd = mkdtempSync(join(root, 'node-runner-'));
  const planPath = join(cwd, 'plan.json'), artifacts = join(cwd, 'artifacts');
  writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
  writeFileSync(join(cwd, 'value.test.mjs'), [
    'import test from "node:test";', 'import assert from "node:assert/strict";', 'import value from "./value.mjs";',
    'test("empty input", () => assert.equal(value, 0, "EMPTY_EXPECTED"));',
  ].join('\n'));
  writeFileSync(planPath, JSON.stringify({ setup: [], steps: [{ type: 'run-test', command: 'node --test value.test.mjs' }], oracle: { type: 'all-steps-pass' } }));
  const env: NodeJS.ProcessEnv = { ...process.env, REPRO_WORKSPACE: cwd, REPRO_PLAN: planPath, REPRO_ARTIFACTS: artifacts, REPRO_PHASE: 'execution' };
  delete env.NODE_TEST_CONTEXT;
  const run = (value: number) => {
    writeFileSync(join(cwd, 'value.mjs'), 'export default ' + value);
    const child = spawnSync(process.execPath, ['reproduction/runner.mjs'], { env, encoding: 'utf8', timeout: 30000 });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(readFileSync(join(artifacts, 'result.json'), 'utf8'));
  };
  const baseline = run(-1), patched = run(0);
  assert.equal(baseline.steps[0].failureKind, 'assertion');
  assert.match(baseline.steps[0].stdout + baseline.steps[0].stderr, /EMPTY_EXPECTED/);
  assert.equal(baseline.reproduced, false); assert.equal(patched.reproduced, true);
  assert.match(baseline.environment.dependencies, /^[a-f0-9]{64}$/);
  assert.equal(baseline.environment.dependencies, patched.environment.dependencies);
});
