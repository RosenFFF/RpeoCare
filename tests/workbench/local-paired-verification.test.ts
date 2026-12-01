import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { LocalCommandExecutionStep } from '../../src/contracts/local-dev';

const suiteDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'repocare-local-paired-')));
const mathPath = 'src/math.mjs';
const targetPath = 'tests/target.test.mjs';
const normalPath = 'tests/normal.test.mjs';
const targetCommand = `node --test ${targetPath}`;
const normalCommand = `node --test ${normalPath}`;
const bugfixInput = {
  targetCommand,
  expectedBaselineFailureSignal: 'DIV_BY_ZERO',
  regressionCommands: [normalCommand],
  paths: [mathPath],
};

const add = 'export function add(a, b) { return a + b; }\n';
const divide = 'export function divide(a, b) { return a / b; }\n';
const guardedDivide = [
  'export function divide(a, b) {',
  "  if (b === 0) throw new Error('DIV_BY_ZERO');",
  '  return a / b;',
  '}',
  '',
].join('\n');
const buggyMath = add + divide;
const fixedMath = add + guardedDivide;
const regressedMath = 'export function add(a, b) { return a - b; }\n' + guardedDivide;

const environment = {
  REPOCARE_DB_PATH: join(suiteDirectory, 'workbench.sqlite'),
  GIT_CONFIG_GLOBAL: join(suiteDirectory, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file',
  npm_config_offline: 'true',
};
const previousEnvironment = new Map<string, string | undefined>();
const offline = mock.method(globalThis, 'fetch', () => assert.fail('本地验证意外请求了网络'));

before(() => {
  // 隔离调用方的 Git 索引和工作树设置，清除会让嵌套 node --test 跳过执行的上下文。
  const keys = new Set([...Object.keys(environment), 'NODE_TEST_CONTEXT',
    ...Object.keys(process.env).filter(key => /^GIT_/i.test(key))]);
  for (const key of keys) {
    previousEnvironment.set(key, process.env[key]);
    delete process.env[key];
  }
  Object.assign(process.env, environment);
});

after(async () => {
  try {
    const { db } = await import('../../src/server/audit/store');
    db().close();
    assert.equal(offline.mock.callCount(), 0, '所有远端查询都应命中显式的测试替身');
  } finally {
    offline.mock.restore();
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(suiteDirectory, { recursive: true, force: true, maxRetries: 3 });
  }
});

function git(root: string, ...args: string[]) {
  // 保留 porcelain 的前导空格和 NUL 分隔符，便于精确比较。
  return childProcess.execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
}

function createRepository(headSource = buggyMath, targetFile = targetPath) {
  const root = mkdtempSync(join(suiteDirectory, 'math-'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'tests'));
  git(root, 'init', '--initial-branch=main', '--template=');
  git(root, 'config', 'user.name', 'RepoCare QA');
  git(root, 'config', 'user.email', 'qa@example.test');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'remote', 'add', 'origin', 'git@gitee.com:org/demo-repo.git');

  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'math', private: true, scripts: { test: 'node --test' } }));
  writeFileSync(join(root, mathPath), headSource);
  writeFileSync(join(root, targetFile), `import assert from 'node:assert/strict';
import test from 'node:test';
import { divide } from '../src/math.mjs';
test('division guards zero', () => {
  console.log('WORKTREE_ROOT<' + new URL('../', import.meta.url).href + '>');
  assert.throws(() => divide(1, 0), { message: 'DIV_BY_ZERO' }, 'DIV_BY_ZERO');
});
`);
  writeFileSync(join(root, normalPath), `import assert from 'node:assert/strict';
import test from 'node:test';
import { add } from '../src/math.mjs';
test('addition preserves the sum', () => {
  assert.equal(add(2, 3), 5, 'ADD_SUM');
});
`);
  git(root, 'add', '--', 'package.json', mathPath, targetFile, normalPath);
  git(root, 'commit', '--quiet', '-m', 'Baseline math and shared tests');
  return root;
}

function assertStep(steps: LocalCommandExecutionStep[], role: 'target' | 'regression', ok: boolean) {
  const command = role === 'target' ? targetCommand : normalCommand;
  const matches = steps.filter(step => step.role === role && step.command === command);
  assert.equal(matches.length, 1, `每一版应各运行一次 ${command}`);
  const [step] = matches;
  const output = step.stdoutExcerpt + '\n' + step.stderrExcerpt;
  assert.equal(step.timedOut, false, output);
  assert.equal(step.exitCode, ok ? 0 : 1, output);
  assert.equal(step.ok, ok, output);
  assert.match(output, role === 'target' ? /WORKTREE_ROOT</ : /addition preserves the sum/);
  if (!ok) assert.match(output, role === 'target' ? /DIV_BY_ZERO/ : /ADD_SUM/);
  return output;
}

test('从 package.json 和变更的 math 模块发现可运行的关联测试', async () => {
  const { discoverLocalVerificationPlan } = await import('../../src/server/local/paired-verification');
  const relatedPath = 'tests/math.test.mjs';
  const root = createRepository(buggyMath, relatedPath);
  writeFileSync(join(root, mathPath), fixedMath);

  const plan = await discoverLocalVerificationPlan(root, [mathPath]);
  assert.equal(plan.available, true, plan.reason);
  assert.deepEqual(plan.changedPaths, [mathPath]);
  assert.ok(plan.candidates.some(item => item.source === 'package-scripts' &&
    ['node --test', 'npm test', 'npm run test'].includes(item.command)), '应探测到 package.json 的 test 入口');
  assert.ok(plan.candidates.some(item => item.command === `node --test ${relatedPath}` &&
    item.framework === 'node-test' &&
    (item.source === 'recommended-test-file' || item.relatedPaths?.includes(mathPath) ||
      plan.recommendedRegressionCommands.includes(item.command))),
  '应给出与 src/math.mjs 关联的单独测试命令');
});

test('除零修复取得 improved，原始索引、工作树和已登记 worktree 保持一致', async t => {
  const { executeLocalPairedVerification, getLatestLocalVerification, getLocalVerificationById } =
    await import('../../src/server/local/paired-verification');
  const owner = 'local-paired-improved';
  const root = createRepository();
  writeFileSync(join(root, mathPath), '// staged only\n' + buggyMath);
  git(root, 'add', '--', mathPath);
  writeFileSync(join(root, mathPath), fixedMath);
  const notesPath = join(root, 'notes.txt');
  writeFileSync(notesPath, 'untracked\r\n');
  const snapshot = () => ({
    status: git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'),
    index: git(root, 'diff', '--cached', '--binary'),
    head: git(root, 'rev-parse', 'HEAD'),
    worktrees: git(root, 'worktree', 'list', '--porcelain'),
    source: readFileSync(join(root, mathPath)),
    notes: readFileSync(notesPath),
  });
  const original = snapshot();
  assert.ok(original.status.includes(`MM ${mathPath}\0`));
  assert.ok(original.status.includes('?? notes.txt\0'));

  try {
    const record = await executeLocalPairedVerification(owner, root, bugfixInput, t.signal);
    assert.equal(record.verdict, 'improved', record.verdictDetail);
    assert.equal(record.regressed, false);
    assert.deepEqual(record.regressedCommands, []);
    assert.equal(record.mode, 'bugfix-proof');
    assert.equal(record.headSha, original.head.trim());
    for (const [steps, targetOk] of [[record.baselineSteps, false], [record.candidateSteps, true]] as const) {
      const output = assertStep(steps, 'target', targetOk);
      assertStep(steps, 'regression', true);
      const location = /WORKTREE_ROOT<(file:[^>]+)>/.exec(output);
      assert.ok(location, output);
      const executionRoot = resolve(fileURLToPath(location[1]));
      assert.notEqual(executionRoot, root, '测试必须在隔离副本中运行');
      assert.equal(existsSync(executionRoot), false, `隔离目录尚未清理：${executionRoot}`);
    }
    assert.ok(record.id);
    assert.equal(getLatestLocalVerification(owner, root)?.id, record.id);
    assert.equal(getLocalVerificationById(owner, record.id)?.verdict, 'improved');
    assert.equal(getLocalVerificationById('different-owner', record.id), null);
  } finally {
    assert.deepEqual(snapshot(), original, '双版验证改变了原始 Git 仓库或未提交文件');
  }
});

test('修复除零却破坏加法时记录 regressed，并阻断转草稿', async t => {
  const { executeLocalPairedVerification } = await import('../../src/server/local/paired-verification');
  const { connectLocalDirectory, promoteLocalChangesToDrafts } = await import('../../src/server/local/bridge-service');
  const { listDrafts } = await import('../../src/server/workbench/store');
  const owner = 'local-paired-regressed';
  const root = createRepository();
  writeFileSync(join(root, mathPath), regressedMath);
  await connectLocalDirectory(owner, root);
  const record = await executeLocalPairedVerification(owner, root, bugfixInput, t.signal);
  assert.equal(record.verdict, 'regressed', record.verdictDetail);
  assert.equal(record.regressed, true);
  assert.ok(record.regressedCommands.includes(normalCommand));
  assertStep(record.baselineSteps, 'target', false);
  assertStep(record.baselineSteps, 'regression', true);
  assertStep(record.candidateSteps, 'target', true);
  assertStep(record.candidateSteps, 'regression', false);

  const headSha = git(root, 'rev-parse', 'HEAD').trim();
  const api = 'https://gitee.com/api/v5/repos/org/demo-repo';
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.equal(request.method, 'GET');
    if (url.href === api) return Response.json({ default_branch: 'main', private: false });
    if (url.origin + url.pathname === api + '/commits' && url.searchParams.get('sha') === 'main') {
      return Response.json([{ sha: headSha }]);
    }
    assert.fail(`意外的远端请求：${url.origin}${url.pathname}`);
  });
  assert.ok(record.id);
  assert.equal(record.executionIsolation, 'host-worktree');
  await assert.rejects(
    () => promoteLocalChangesToDrafts(owner, { paths: [mathPath], localVerificationId: record.id }, t.signal),
    /退化|回归|regress/i,
  );
  // 即使前端取消勾选（不传 localVerificationId），服务端仍必须依据当前工作树指纹强制硬阻断
  await assert.rejects(
    () => promoteLocalChangesToDrafts(owner, { paths: [mathPath] }, t.signal),
    /退化|回归|regress/i,
  );
  assert.deepEqual(listDrafts(owner), [], '回归硬阻断后草稿箱必须为空');
});

test('双版验证诚实声明宿主机工作树边界、隔离用户目录环境变量并区分主动中止与超时', async t => {
  const { discoverLocalVerificationPlan, executeLocalPairedVerification } = await import('../../src/server/local/paired-verification');
  const root = createRepository(fixedMath);
  const envCheckTest = 'tests/env-isolation.test.mjs';
  const hostProfile = process.env.USERPROFILE || process.env.HOME || '';
  writeFileSync(
    join(root, envCheckTest),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      `test('isolated home dir', () => {`,
      `  const host = ${JSON.stringify(hostProfile)};`,
      "  if (host) {",
      "    assert.notEqual(process.env.HOME, host);",
      "    assert.notEqual(process.env.USERPROFILE, host);",
      "  }",
      "});",
      '',
    ].join('\n'),
  );
  git(root, 'add', envCheckTest);
  git(root, 'commit', '--quiet', '-m', 'Add env isolation test');
  writeFileSync(join(root, mathPath), fixedMath.replace('return a + b;', 'return b + a;'));

  const discovery = discoverLocalVerificationPlan(root, [mathPath]);
  assert.equal(discovery.available, true);
  assert.match(discovery.currentDiffFingerprint ?? '', /^[0-9a-f]{64}$/i);
  assert.ok(discovery.executionDisclaimer?.includes('非断网容器沙箱'));

  const envRecord = await executeLocalPairedVerification('local-paired-env', root, {
    targetCommand: `node --test ${envCheckTest}`,
  }, t.signal);
  assert.equal(envRecord.verdict, 'regression-clean', envRecord.verdictDetail);
  assert.equal(envRecord.executionIsolation, 'host-worktree');

  const abortController = new AbortController();
  abortController.abort();
  const abortedRecord = await executeLocalPairedVerification('local-paired-abort', root, {
    targetCommand: `node --test ${envCheckTest}`,
  }, abortController.signal);
  assert.equal(abortedRecord.verdict, 'blocked');
  assert.equal(abortedRecord.baselineSteps[0]?.aborted, true);
  assert.equal(abortedRecord.baselineSteps[0]?.timedOut, false);
  assert.equal(abortedRecord.baselineSteps[0]?.failureKind, 'aborted');
});

test('未指定故障信号且两版全部通过时记录 regression-clean', async t => {
  const { executeLocalPairedVerification } = await import('../../src/server/local/paired-verification');
  const root = createRepository(fixedMath);
  writeFileSync(join(root, mathPath), fixedMath.replace('return a + b;', 'return b + a;'));
  const record = await executeLocalPairedVerification('local-paired-guard', root, {
    targetCommand, regressionCommands: [normalCommand],
  }, t.signal);
  assert.equal(record.mode, 'regression-guard');
  assert.equal(record.verdict, 'regression-clean', record.verdictDetail);
  assert.equal(record.regressed, false);
  assert.deepEqual(record.regressedCommands, []);
  for (const steps of [record.baselineSteps, record.candidateSteps]) {
    assertStep(steps, 'target', true);
    assertStep(steps, 'regression', true);
  }
});

test('目标和回归命令均在启动任何子进程之前拒绝 shell 语法及非白名单程序', async t => {
  const { executeLocalPairedVerification } = await import('../../src/server/local/paired-verification');
  const root = createRepository();
  writeFileSync(join(root, mathPath), fixedMath);
  const calls: string[] = [];
  try {
    for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const) {
      t.mock.method(childProcess, method, () => {
        calls.push(method);
        assert.fail(`意外尝试启动子进程：${method}`);
      });
    }
    syncBuiltinESMExports();
    for (const command of [targetCommand + '; echo unexpected', targetCommand + ' | echo unexpected', 'curl http://example.com']) {
      for (const field of ['targetCommand', 'regressionCommands'] as const) {
        await t.test(`${field} 拦截 ${command}`, async () => {
          const input = field === 'targetCommand'
            ? { targetCommand: command, regressionCommands: [normalCommand] }
            : { targetCommand, regressionCommands: [normalCommand, command] };
          calls.length = 0;
          await assert.rejects(
            () => executeLocalPairedVerification('local-paired-denied', root, input, t.signal),
            /命令|白名单|允许列表|shell|allowlist|whitelist|command/i,
          );
          assert.deepEqual(calls, [], '校验应在首次创建子进程前完成');
        });
      }
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
