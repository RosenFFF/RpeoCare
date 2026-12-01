import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { applyPatch } from 'diff';
import { assertSafeRelativeRepoPath, parseCliArgs } from '../../src/cli/context';
import { runCli } from '../../src/cli';
import type { AuditAgentActionPlan, CheckResult } from '../../src/contracts/audit';
import type { CliCommandContext, CliDoctorItem, CliPairReceipt } from '../../src/contracts/cli-bridge';
import type { ExtractedApiEndpoint, SecurityGuardReport } from '../../src/contracts/studio';

function temporaryRepo(context: TestContext) {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'repocare-cli-ecosystem-'));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

async function captureCli(cwd: string, argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const ctx: CliCommandContext = {
    cwd,
    env: {
      NODE_ENV: 'test',
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: cwd, USERPROFILE: cwd,
      REPOCARE_CONFIG_PATH: join(cwd, 'cli-config.json'),
    },
    stdout: line => stdout.push(line),
    stderr: line => stderr.push(line),
  };
  const code = await runCli(argv, ctx);
  return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

async function invokeCli(cwd: string, argv: string[], expectedCode = 0) {
  const { code, stdout, stderr } = await captureCli(cwd, argv);
  assert.equal(code, expectedCode, [argv.join(' '), stderr, stdout].join('\n'));
  return stdout;
}

const scanSources = {
  'src/options.ts': [
    "const apiKey = 'sk-1234567890abcdefghij';",
    'export function options(req: { query: { size: string } }) {',
    '  const pageSize = Number(req.query.size);',
    '  return { apiKey, pageSize };',
    '}', '',
  ].join('\n'),
  'src/app/api/ping/route.ts': 'export async function GET() { return Response.json({ ok: true }); }\n',
};

function writeScanSources(cwd: string) {
  for (const [path, content] of Object.entries(scanSources)) {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

test('参数解析保留布尔开关后的路径，区分子命令并读取等号选项', () => {
  const verify = parseCliArgs(['verify', '--json', 'a.json']);
  assert.equal(verify.command, 'verify');
  assert.equal(verify.flags.json, true);
  assert.deepEqual(verify.positionals, ['a.json']);

  const sync = parseCliArgs(['sync', 'audit', '--format=sarif', 'demo']);
  assert.equal(sync.command, 'sync');
  assert.equal(sync.subcommand, 'audit');
  assert.equal(sync.flags.format, 'sarif');
  assert.deepEqual(sync.positionals, ['demo']);

  const drafts = parseCliArgs(['drafts', 'pull', 'draft-1']);
  assert.equal(drafts.command, 'drafts');
  assert.equal(drafts.subcommand, 'pull');
  assert.deepEqual(drafts.positionals, ['draft-1']);
});

test('仓库路径护栏放行源码路径，拒绝越界、绝对路径和 Git 钩子', () => {
  assert.equal(assertSafeRelativeRepoPath('src/index.ts'), 'src/index.ts');
  for (const path of ['../secret', '/abs/path', 'C:\\win', '.git/hooks/pre-push']) {
    assert.throws(() => assertSafeRelativeRepoPath(path), `不应放行 ${path}`);
  }
});

function sarifResults(output: string): { ruleId: string; message: { text: string } }[] {
  const sarif = JSON.parse(output);
  assert.equal(sarif.version, '2.1.0');
  const run = sarif.runs[0];
  assert.ok(Array.isArray(run.tool.driver.rules) && run.tool.driver.rules.length > 0);
  assert.ok(Array.isArray(run.results));
  const ruleIds = new Set(run.tool.driver.rules.map((rule: { id: string }) => rule.id));
  for (const result of run.results) {
    assert.match(result.ruleId, /\S/);
    assert.ok(ruleIds.has(result.ruleId), result.ruleId);
    assert.match(result.message.text, /\S/);
  }
  return run.results;
}

test('verify 输出 SARIF 2.1.0，严格门禁失败时仍保留规则和结果', async context => {
  const cwd = temporaryRepo(context);
  const receipt = resolve(__dirname, '../../public/evidence/dotenv-first.json');
  const args = ['verify', receipt, '--format', 'sarif'];
  sarifResults(await invokeCli(cwd, args));
  assert.ok(sarifResults(await invokeCli(cwd, [...args, '--strict-pass'], 1)).length > 0);
});

test('scan 的 SARIF 2.1.0 结果指向驱动声明的安全规则', async context => {
  const cwd = temporaryRepo(context);
  writeScanSources(cwd);
  const results = sarifResults(await invokeCli(cwd, ['scan', cwd, '--format', 'sarif']));
  assert.ok(results.some(result => result.ruleId === 'SECRET_EXPOSURE'));
});

test('scan 将 GitHub Actions 注解写到标准输出，将 Markdown 摘要写入指定文件', async context => {
  const cwd = temporaryRepo(context);
  writeScanSources(cwd);
  const summaryFile = join(cwd, 'summary.md');
  const output = await invokeCli(cwd, ['scan', cwd, '--format', 'github', '--summary-file', summaryFile]);
  assert.match(output, /^::(?:error|warning) [^:\r\n]*\bfile=src\/options\.ts\b[^:\r\n]*::\S[^\r\n]*$/m);
  const summary = readFileSync(summaryFile, 'utf8');
  assert.match(summary, /^#{1,6} +\S.+/m);
  assert.match(summary, /SECRET_EXPOSURE/);
});

test('audit 根据八项检查生成分级计划，治理草稿只引用已声明的脚本', async context => {
  const cwd = temporaryRepo(context);
  const outDir = join(cwd, 'drafts');
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({
    scripts: { test: 'node --test', lint: 'eslint .', 'check:fixture': 'node --version' },
  }));
  const { checks, plan }: { checks: CheckResult[]; plan: AuditAgentActionPlan } = JSON.parse(
    await invokeCli(cwd, ['audit', cwd, '--plan', '--draft-out', outDir, '--json']),
  );
  assert.equal(checks.length, 8);
  const checkIds = new Set(checks.map(check => check.id));
  assert.equal(checkIds.size, 8);
  assert.ok(plan.priorities.length > 0);
  for (const item of plan.priorities) {
    assert.match(item.priority, /^P[012]$/);
    assert.ok(checkIds.has(item.checkId), item.checkId);
  }
  const draft = readFileSync(join(outDir, 'CONTRIBUTING.md'), 'utf8');
  assert.match(draft, /\bnpm (?:run )?test\b/);
  assert.match(draft, /\bnpm run lint\b/);
  assert.match(draft, /\bnpm run check:fixture\b/);
  assert.doesNotMatch(draft, /\bnpm run build\b/);
  assert.equal(existsSync(join(cwd, 'CONTRIBUTING.md')), false);
});

test('scan 高危门禁退出 1，同时给出可应用的差异、端点和 Mermaid，不改写源码', async context => {
  const cwd = temporaryRepo(context);
  writeScanSources(cwd);
  const output = await invokeCli(cwd, ['scan', cwd, '--diff', '--endpoints', '--mermaid', '--fail-on-high', '--json'], 1);
  for (const [file, content] of Object.entries(scanSources)) {
    assert.equal(readFileSync(join(cwd, file), 'utf8'), content, file);
  }
  const { report, diffs, endpoints, mermaid }: {
    report: SecurityGuardReport;
    diffs: { path: string; patch: string }[];
    endpoints: ExtractedApiEndpoint[];
    mermaid: string;
  } = JSON.parse(output);
  assert.ok(report.findings.some(finding => finding.rule === 'SECRET_EXPOSURE' && finding.severity === 'high'));
  assert.ok(report.findings.some(finding => finding.rule === 'RESOURCE_DOS_BOUND'));
  const path = 'src/options.ts';
  const preview = diffs.find(entry => entry.path === path);
  assert.ok(preview, `缺少 ${path} 的补丁预览`);
  const { patch } = preview;
  assert.match(patch, /^--- [^\n]+\n\+\+\+ [^\n]+\n@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m);
  const patched = applyPatch(scanSources[path], patch);
  assert.ok(typeof patched === 'string' && patched !== scanSources[path], '预览应当能在内存中应用且确实产生改动');
  assert.ok(endpoints.some(endpoint => endpoint.method === 'GET' && endpoint.path === '/api/ping'));
  assert.match(mermaid, /^\s*(?:flowchart|graph)\s+\w+/m, '--mermaid 应在 JSON 的 mermaid 字段返回流程图');
});

test('run-pair 真实执行两轮加法修复与乘法回归，落盘回执通过 verify 严格门禁', async context => {
  const cwd = temporaryRepo(context);
  const baselinePath = join(cwd, 'calc.baseline.mjs');
  const patchedPath = join(cwd, 'calc.patched.mjs');
  const testPath = join(cwd, 'calc.test.mjs');
  const receiptPath = join(cwd, 'receipt.json');
  const multiply = 'export const mul = (a, b) => a * b;\n';
  writeFileSync(baselinePath, 'export const add = (a, b) => a - b;\n' + multiply);
  writeFileSync(patchedPath, 'export const add = (a, b) => a + b;\n' + multiply);
  writeFileSync(testPath, [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { add } from '../src/calc.mjs';",
    "test('adds two numbers', () => assert.equal(add(2, 3), 5));", '',
  ].join('\n'));
  const command = 'node --test tests/calc.test.mjs';
  const regressionCmd = `node -e "import('./src/calc.mjs').then(calc => { if (calc.mul(2, 3) !== 6) process.exit(1); })"`;
  const output = await invokeCli(cwd, [
    'run-pair', '--target-file', 'src/calc.mjs', '--baseline', baselinePath, '--patched', patchedPath,
    '--test-file', testPath, '--shared-test-path', 'tests/calc.test.mjs', '--cmd', command, '--signal', '5',
    '--regression-cmd', regressionCmd, '--attempts', '2', '--out', receiptPath, '--json',
  ], 0);
  const receipt: CliPairReceipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.equal(JSON.parse(output).id, receipt.id);
  assert.equal(receipt.recordedState, 'improved');
  assert.equal(receipt.regressed, false);
  for (const role of ['baseline', 'patched'] as const) {
    const job = receipt.jobs.find(job => job.verificationRole === role);
    assert.ok(job, `回执缺少 ${role} 记录`);
    assert.equal(job.attemptHistory.length, 2, role);
    for (const attempt of job.attemptHistory) {
      assert.equal(attempt.steps?.find(step => step.command === command)?.code, role === 'baseline' ? 1 : 0, role);
      assert.equal(attempt.steps?.find(step => step.command === regressionCmd)?.code, 0, role);
    }
  }
  assert.equal(existsSync(join(cwd, 'src/calc.mjs')), false);
  assert.equal(existsSync(join(cwd, 'tests/calc.test.mjs')), false);

  const verified = JSON.parse(await invokeCli(cwd, ['verify', receiptPath, '--strict-pass', '--json'], 0));
  assert.equal(verified.cases.length, 1);
  const [review] = verified.cases;
  assert.equal(review.id, receipt.id);
  assert.equal(review.passed, true);
  assert.equal(review.valid, true);
});

test('init 预览不写盘，正式执行生成 GitHub 工作流和 pre-push 钩子', async context => {
  const cwd = temporaryRepo(context);
  const args = ['init', '--ci', 'github', '--hooks', 'pre-push'];
  const preview = await invokeCli(cwd, [...args, '--dry-run']);
  assert.match(preview, /repocare/i);
  assert.deepEqual(readdirSync(cwd), []);

  await invokeCli(cwd, args);
  assert.match(readFileSync(join(cwd, '.github/workflows/repocare-ci.yml'), 'utf8'), /repocare scan\b/);
  assert.match(readFileSync(join(cwd, '.githooks/pre-push'), 'utf8'), /repocare scan\b/);
});

test('doctor 默认不联网，结构化诊断与本机退出状态一致', async context => {
  const cwd = temporaryRepo(context);
  const network = context.mock.method(globalThis, 'fetch', () => { throw new Error('离线诊断不应发起请求'); });
  const { code, stdout, stderr } = await captureCli(cwd, ['doctor', '--json']);
  const { items, ok }: { items: CliDoctorItem[]; ok: boolean } = JSON.parse(stdout);
  assert.ok(Array.isArray(items) && items.length > 0);
  assert.ok(items.some(item => item.id === 'node-runtime'));
  for (const item of items) {
    assert.match(item.id, /\S/);
    assert.match(item.label, /\S/);
    assert.match(item.status, /^(?:ok|warn|fail)$/);
    assert.match(item.detail, /\S/);
  }
  assert.equal(ok, !items.some(item => item.status === 'fail'));
  assert.equal(code, ok ? 0 : 1, stderr || stdout);
  assert.equal(network.mock.callCount(), 0);
});

for (const [shell, registration] of [
  ['powershell', /\bRegister-ArgumentCompleter\b/i], ['bash', /\bcomplete\s+-/], ['zsh', /\bcompdef\b/],
] as const) {
  test(`completion ${shell} 输出对应 shell 的 RepoCare 补全脚本`, async context => {
    const script = await invokeCli(temporaryRepo(context), ['completion', shell]);
    assert.match(script, /\brepocare\b/i);
    assert.match(script, registration);
  });
}
