import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, mock, test } from 'node:test';

const tempDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'repocare-local-ai-pulse-')));
const environment = {
  REPOCARE_DB_PATH: join(tempDirectory, 'workbench.sqlite'),
  REPOCARE_AI_PROVIDER: '',
  GIT_CONFIG_GLOBAL: join(tempDirectory, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_TERMINAL_PROMPT: '0',
};
const inheritedGitKeys = Object.keys(process.env).filter(key => /^GIT_/i.test(key));
const previousEnvironment = new Map([...inheritedGitKeys, ...Object.keys(environment)].map(key => [key, process.env[key]]));

const remoteHeadSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const fetchMock = mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url === 'https://api.github.com/repos/org/demo') {
    return new Response(JSON.stringify({ full_name: 'org/demo', default_branch: 'main', private: false }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (url === 'https://api.github.com/repos/org/demo/commits?sha=main&per_page=1') {
    return new Response(JSON.stringify([{ sha: remoteHeadSha }]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  throw new Error(`意外的外部请求: ${url}`);
});

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function writeRepoFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

before(() => {
  for (const key of inheritedGitKeys) delete process.env[key];
  Object.assign(process.env, environment);
  writeFileSync(environment.GIT_CONFIG_GLOBAL, '[core]\n\tautocrlf = false\n');
});

after(async () => {
  try {
    if (existsSync(environment.REPOCARE_DB_PATH)) {
      const { db } = await import('../../src/server/audit/store');
      db().close();
    }
  } finally {
    fetchMock.mock.restore();
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tempDirectory, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('同屏工程脉冲聚合 6 项门禁与爆炸半径，支持一键重同步最新磁盘快照', async () => {
  const { connectLocalDirectory } = await import('../../src/server/local/bridge-service');
  const { computeLocalCockpitPulse, resyncLocalStudioIndex } = await import('../../src/server/local/cockpit-pulse');

  const owner = '44444444-4444-4444-8444-444444444444';
  const repo = mkdtempSync(join(tempDirectory, 'pulse-repo-'));
  git(repo, 'init', '--initial-branch=main', '--template=');
  git(repo, 'config', 'user.name', 'Pulse Tester');
  git(repo, 'config', 'user.email', 'pulse@example.test');
  writeRepoFiles(repo, {
    '.gitignore': 'node_modules/\n.env\n',
    'package.json': JSON.stringify({ name: 'pulse-demo', scripts: { test: 'node --test' } }),
    'src/lib/math.ts': 'export function calc(x: number) { return x * 2; }\n',
    'src/app/api/calc/route.ts': "import { calc } from '../../../lib/math';\nexport async function GET() { return Response.json({ v: calc(3) }); }\n",
    'tests/math.test.ts': "import { calc } from '../src/lib/math';\nconsole.log(calc(2));\n",
  });
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'feat(core): 初始化模块结构');

  await connectLocalDirectory(owner, repo);

  // 修改底层被引用模块，并故意制造合并冲突标记触发门禁阻断
  writeFileSync(
    join(repo, 'src/lib/math.ts'),
    'export function calc(x: number) {\n<<<<<<< HEAD\n  return x * 2;\n=======\n  return x * 3;\n>>>>>>> topic\n}\n',
  );

  const pulseDirty = computeLocalCockpitPulse(owner);
  assert.equal(pulseDirty.engineeringGate.readyForPr, false);
  assert.ok(pulseDirty.engineeringGate.blockerCount >= 1);
  assert.ok(
    pulseDirty.engineeringGate.items.some(
      item => item.id === 'merge-conflict-markers' && item.status === 'blocker',
    ),
  );
  assert.ok(pulseDirty.blastRadius);
  assert.ok(pulseDirty.blastRadius.directDependents.includes('src/app/api/calc/route.ts'));
  assert.equal(pulseDirty.indexFreshness.stale, true);

  // 修复冲突并在外部产生新 Commit，验证 resyncLocalStudioIndex 追平最新 HEAD
  writeFileSync(join(repo, 'src/lib/math.ts'), 'export function calc(x: number) { return x * 4; }\n');
  git(repo, 'add', 'src/lib/math.ts');
  git(repo, 'commit', '-m', 'fix(math): 更新倍率');
  const latestHead = git(repo, 'rev-parse', 'HEAD');

  const resync = await resyncLocalStudioIndex(owner);
  assert.equal(resync.headSha, latestHead);
  assert.equal(resync.pulse.engineeringGate.blockerCount, 0);
  assert.equal(resync.pulse.indexFreshness.syncedHeadSha, latestHead);
  assert.equal(resync.pulse.indexFreshness.stale, false);
});

test('AI × 开源规范融合：起草 Conventional Commit 说明、验证指纹核验与安全确定性快修边界', async () => {
  const { bridgeIssueToLocal } = await import('../../src/server/local/bridge-service');
  const { composeLocalCommitDraft, proposeLocalQuickFix } = await import('../../src/server/local/ai-composer');
  const { executeLocalPairedVerification } = await import('../../src/server/local/paired-verification');

  const owner = '55555555-5555-4555-8555-555555555555';
  const repo = mkdtempSync(join(tempDirectory, 'ai-repo-'));
  git(repo, 'init', '--initial-branch=main', '--template=');
  git(repo, 'config', 'user.name', 'AI Maintainer');
  git(repo, 'config', 'user.email', 'ai@example.test');
  writeRepoFiles(repo, {
    'CONTRIBUTING.md': '# 贡献指南\n提交请遵守 Conventional Commits（如 feat(scope): 摘要）并附带 DCO Signed-off-by。\n',
    'src/auth/verify.ts': 'export function parsePayload(raw: string) { return JSON.parse(raw); }\n',
    'src/auth/secret.ts': 'export const token = "";\n',
    'src/auth/secret.py': 'TOKEN = ""\n',
    'tests/verify.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('smoke', () => assert.equal(1, 1));\n",
  });
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'feat(auth): 初始化载荷解析器');

  bridgeIssueToLocal(owner, {
    repoUrl: 'https://github.com/org/demo',
    issueNumber: 42,
    issueTitle: '消除动态求值安全风险',
  });

  // 1. eval 属于语义重构风险，确定性规则绝不强行改坏为 JSON.parse，仅给出人工修复建议
  writeFileSync(
    join(repo, 'src/auth/verify.ts'),
    'export function parsePayload(raw: string) {\n  return eval(raw);\n}\n',
  );

  const evalAdvice = await proposeLocalQuickFix(owner, repo, {
    path: 'src/auth/verify.ts',
    rule: 'CODE_EXECUTION_RISK',
    line: 2,
    message: '检测到动态代码求值 eval。',
    suggestion: '改用 JSON.parse 或受控解析器。',
  });
  assert.equal(evalAdvice.path, 'src/auth/verify.ts');
  assert.equal(evalAdvice.expectedBeforeSha256.length, 64);
  assert.equal(evalAdvice.engineMode, 'none');
  assert.equal(evalAdvice.applicable, false);
  assert.equal(evalAdvice.advisoryOnly, true);
  assert.equal(evalAdvice.proposedContent, evalAdvice.beforeContent);
  assert.equal(evalAdvice.diff, '');

  // 2. 硬编码敏感密钥属于不破坏语义的确定性安全收敛，并严格区分 TS 与 Python 语法
  const fakeKey = 'sk-AbCdEf1234567890GhIjKlMn';
  writeFileSync(join(repo, 'src/auth/secret.ts'), `export const token = "${fakeKey}";\nexport const other = "${fakeKey}";\n`);
  const tsKeyFix = await proposeLocalQuickFix(owner, repo, {
    path: 'src/auth/secret.ts',
    rule: 'HARDCODED_SECRET',
    line: 1,
    message: '检测到硬编码 API 密钥。',
  });
  assert.equal(tsKeyFix.engineMode, 'regex-rule');
  assert.equal(tsKeyFix.applicable, true);
  assert.ok(tsKeyFix.proposedContent.includes("export const token = process.env.API_SECRET_KEY ?? '';"));
  // 严格只改目标行，不误改第二行
  assert.ok(tsKeyFix.proposedContent.includes(`export const other = "${fakeKey}";`));

  writeFileSync(join(repo, 'src/auth/secret.py'), `TOKEN = "${fakeKey}"\n`);
  const pyKeyFix = await proposeLocalQuickFix(owner, repo, {
    path: 'src/auth/secret.py',
    rule: 'HARDCODED_SECRET',
    line: 1,
    message: '检测到硬编码 API 密钥。',
  });
  assert.equal(pyKeyFix.engineMode, 'regex-rule');
  assert.equal(pyKeyFix.applicable, true);
  assert.ok(pyKeyFix.proposedContent.includes('os.environ.get("API_SECRET_KEY", "")'));

  // 3. 验证回执指纹核验：regression-clean 写 Checked-by；验证后代码再改动则拒绝写入验证脚注
  const guardRecord = await executeLocalPairedVerification(owner, repo, {
    targetCommand: 'node --test tests/verify.test.mjs',
  });
  assert.equal(guardRecord.verdict, 'regression-clean');

  const draftMatched = await composeLocalCommitDraft(owner, repo, {
    attachIssue: true,
    localVerificationId: guardRecord.id,
  });
  assert.match(draftMatched.subject, /^fix\(/);
  assert.equal(draftMatched.attachedIssueRef, 'Refs #42');
  assert.equal(draftMatched.verificationMatched, true);
  assert.ok(draftMatched.attachedVerificationSummary?.startsWith('Checked-by:'));
  assert.ok(!draftMatched.fullMessage.includes('Verified-by:'));
  assert.ok(draftMatched.detectedConventions.some(c => c.includes('Conventional Commits')));

  // 验证后继续修改文件，旧验证回执指纹立即失效，绝不伪造附带脚注
  writeFileSync(join(repo, 'src/auth/verify.ts'), 'export function parsePayload(raw: string) {\n  return raw.trim();\n}\n');
  const draftStale = await composeLocalCommitDraft(owner, repo, {
    attachIssue: true,
    localVerificationId: guardRecord.id,
  });
  assert.equal(draftStale.verificationMatched, false);
  assert.equal(draftStale.attachedVerificationSummary, undefined);
  assert.ok(draftStale.verificationSkippedReason && /指纹|变动|修改/.test(draftStale.verificationSkippedReason));
  assert.ok(!draftStale.fullMessage.includes('Verified-by:') && !draftStale.fullMessage.includes('Checked-by:'));
});

test('跨区桥接自动赋予统一 bridgeBatchId，超过 8 个文件自动按单 PR 上限切分原子批次', async () => {
  const { connectLocalDirectory, promoteLocalChangesToDrafts } = await import('../../src/server/local/bridge-service');
  const { listDrafts } = await import('../../src/server/workbench/store');

  const owner = '66666666-6666-4666-8666-666666666666';
  const repo = mkdtempSync(join(tempDirectory, 'batch-repo-'));
  git(repo, 'init', '--initial-branch=main', '--template=');
  git(repo, 'config', 'user.name', 'Batch Maintainer');
  git(repo, 'config', 'user.email', 'batch@example.test');
  git(repo, 'remote', 'add', 'origin', 'https://github.com/org/demo.git');
  writeFileSync(join(repo, 'README.md'), '# Demo\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'chore: init');

  await connectLocalDirectory(owner, repo);

  const tenPaths: string[] = [];
  for (let i = 1; i <= 10; i += 1) {
    const rel = `src/mod-${i}.ts`;
    tenPaths.push(rel);
    writeRepoFiles(repo, { [rel]: `export const m${i} = ${i};\n` });
  }

  // 先测 3 个文件合并在单批次
  const smallPromote = await promoteLocalChangesToDrafts(owner, {
    paths: tenPaths.slice(0, 3),
    titlePrefix: '修复模块',
  });
  assert.equal(smallPromote.draftIds.length, 3);
  const allAfterSmall = listDrafts(owner, 'https://github.com/org/demo');
  const smallDrafts = allAfterSmall.filter(d => smallPromote.draftIds.includes(d.id));
  const firstBatchId = smallDrafts[0]?.source?.type === 'local-bridge' ? smallDrafts[0].source.bridgeBatchId : undefined;
  assert.ok(firstBatchId);
  for (const d of smallDrafts) {
    assert.equal(d.source?.type, 'local-bridge');
    if (d.source?.type === 'local-bridge') {
      assert.equal(d.source.bridgeBatchId, firstBatchId);
      assert.equal(d.source.batchSize, 3);
    }
  }

  // 再测 10 个文件自动拆成 8 + 2 两个原子批次
  const largePromote = await promoteLocalChangesToDrafts(owner, {
    paths: tenPaths,
    titlePrefix: '批量升级',
  });
  assert.equal(largePromote.draftIds.length, 10);
  assert.ok(largePromote.warnings.some(w => w.includes('8 个文件')));
  const largeDrafts = listDrafts(owner, 'https://github.com/org/demo').filter(d =>
    largePromote.draftIds.includes(d.id),
  );
  const batchGroups = new Map<string, number>();
  for (const d of largeDrafts) {
    if (d.source?.type === 'local-bridge' && d.source.bridgeBatchId) {
      batchGroups.set(d.source.bridgeBatchId, (batchGroups.get(d.source.bridgeBatchId) ?? 0) + 1);
    }
  }
  assert.deepEqual([...batchGroups.values()].sort((a, b) => a - b), [2, 8]);
  void unlinkSync;
});
