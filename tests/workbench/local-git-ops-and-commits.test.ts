import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

const tempDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'repocare-local-gitops-')));
const environment = {
  REPOCARE_DB_PATH: join(tempDirectory, 'workbench.sqlite'),
  GIT_CONFIG_GLOBAL: join(tempDirectory, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_TERMINAL_PROMPT: '0',
};
const inheritedGitKeys = Object.keys(process.env).filter(key => /^GIT_/i.test(key));
const previousEnvironment = new Map([...inheritedGitKeys, ...Object.keys(environment)].map(key => [key, process.env[key]]));
const offline = mock.method(globalThis, 'fetch', () => assert.fail('受控 Git 操作与历史审查不得发起网络请求'));

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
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
    assert.equal(offline.mock.callCount(), 0);
  } finally {
    offline.mock.restore();
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tempDirectory, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('空仓库（Unborn HEAD）读取分支、贮藏与提交历史不崩溃且支持创建切换分支', async () => {
  const { getLocalGitOverview, executeLocalGitAction } = await import('../../src/server/local/git-ops');
  const { countUnpushedCommits, listLocalCommitHistory } = await import('../../src/server/local/commit-history');

  const emptyRepo = mkdtempSync(join(tempDirectory, 'empty-repo-'));
  git(emptyRepo, 'init', '--initial-branch=main', '--template=');

  const overview = getLocalGitOverview(emptyRepo);
  assert.equal(overview.currentBranch, 'main');
  assert.equal(overview.headSha, '0'.repeat(40));
  assert.equal(overview.branches.length, 1);
  assert.equal(overview.branches[0].shortSha, 'unborn');
  assert.deepEqual(overview.stashes, []);
  assert.equal(countUnpushedCommits(emptyRepo), 0);
  assert.deepEqual(listLocalCommitHistory(emptyRepo), []);

  const switched = executeLocalGitAction(emptyRepo, {
    action: 'create-branch',
    branch: 'feat/bootstrap',
    checkout: true,
  });
  assert.equal(switched.branch, 'feat/bootstrap');
});

test('分支新建与切换、暂存/取消暂存、单文件放弃修改与 Stash 完整闭环', async () => {
  const {
    executeLocalGitAction,
    getLocalGitOverview,
    listLocalStashes,
  } = await import('../../src/server/local/git-ops');

  const repo = mkdtempSync(join(tempDirectory, 'ops-repo-'));
  mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, 'init', '--initial-branch=main', '--template=');
  git(repo, 'config', 'user.name', 'Dev User');
  git(repo, 'config', 'user.email', 'dev@example.test');
  writeFileSync(join(repo, 'src/app.ts'), 'export const v = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'chore: init');

  // 拦截恶意分支名
  assert.throws(
    () => executeLocalGitAction(repo, { action: 'create-branch', branch: '-evil' }),
    /分支名称/,
  );
  assert.throws(
    () => executeLocalGitAction(repo, { action: 'create-branch', branch: 'bad..name' }),
    /分支名称/,
  );

  // 新建并切入接单分支，再切回 main
  const created = executeLocalGitAction(repo, {
    action: 'create-branch',
    branch: 'fix/issue-42',
    checkout: true,
  });
  assert.equal(created.branch, 'fix/issue-42');

  const back = executeLocalGitAction(repo, {
    action: 'switch-branch',
    branch: 'main',
  });
  assert.equal(back.branch, 'main');

  // 修改已跟踪文件并创建未跟踪文件，验证 Stage / Unstage / Discard
  writeFileSync(join(repo, 'src/app.ts'), 'export const v = 2;\n');
  writeFileSync(join(repo, 'src/temp.ts'), 'export const tmp = true;\n');

  executeLocalGitAction(repo, { action: 'stage-files', paths: ['src/app.ts', 'src/temp.ts'] });
  const stagedNames = git(repo, 'diff', '--cached', '--name-only').split(/\r?\n/).filter(Boolean).sort();
  assert.deepEqual(stagedNames, ['src/app.ts', 'src/temp.ts']);

  executeLocalGitAction(repo, { action: 'unstage-files', paths: ['src/app.ts', 'src/temp.ts'] });
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), '');

  // 未显式确认删除未跟踪文件时拒绝移除
  assert.throws(
    () => executeLocalGitAction(repo, { action: 'discard-files', paths: ['src/temp.ts'], includeUntracked: false }),
    /未跟踪/,
  );

  const discardRes = executeLocalGitAction(repo, {
    action: 'discard-files',
    paths: ['src/app.ts', 'src/temp.ts'],
    includeUntracked: true,
  });
  assert.equal(readFileSync(join(repo, 'src/app.ts'), 'utf8'), 'export const v = 1;\n');
  assert.equal(existsSync(join(repo, 'src/temp.ts')), false);
  assert.match(discardRes.recoveryStashSha ?? '', /^[0-9a-f]{40}$/i, '丢弃已跟踪修改前应生成 40 位恢复快照 SHA');

  // 校验 discard-files 对已暂存新文件（A ）与重命名文件（R ）的正确还原
  writeFileSync(join(repo, 'src/staged-new.ts'), 'export const newlyStaged = true;\n');
  executeLocalGitAction(repo, { action: 'stage-files', paths: ['src/staged-new.ts'] });
  assert.throws(
    () => executeLocalGitAction(repo, { action: 'discard-files', paths: ['src/staged-new.ts'], includeUntracked: false }),
    /新加入暂存区|确认删除/,
  );
  executeLocalGitAction(repo, { action: 'discard-files', paths: ['src/staged-new.ts'], includeUntracked: true });
  assert.equal(existsSync(join(repo, 'src/staged-new.ts')), false);
  assert.equal(git(repo, 'status', '--porcelain=v1'), '');

  git(repo, 'mv', 'src/app.ts', 'src/app-renamed.ts');
  executeLocalGitAction(repo, { action: 'discard-files', paths: ['src/app-renamed.ts'] });
  assert.equal(existsSync(join(repo, 'src/app.ts')), true);
  assert.equal(existsSync(join(repo, 'src/app-renamed.ts')), false);
  assert.equal(git(repo, 'status', '--porcelain=v1'), '');

  // 校验 switch-branch 工作树冲突时能透传 stderr 并提示使用「临时贮藏 (Stash)」
  executeLocalGitAction(repo, { action: 'create-branch', branch: 'feat/conflict-branch', checkout: true });
  writeFileSync(join(repo, 'src/app.ts'), 'export const v = 777;\n');
  executeLocalGitAction(repo, { action: 'commit', message: 'feat: diverge branch', paths: ['src/app.ts'] });
  executeLocalGitAction(repo, { action: 'switch-branch', branch: 'main' });
  writeFileSync(join(repo, 'src/app.ts'), 'export const v = 888;\n');
  assert.throws(
    () => executeLocalGitAction(repo, { action: 'switch-branch', branch: 'feat/conflict-branch' }),
    /临时贮藏 \(Stash\)/,
  );
  executeLocalGitAction(repo, { action: 'discard-files', paths: ['src/app.ts'] });

  // 验证即使未配置本地 user.name，Stash Push 与 Pop 依然可用
  git(repo, 'config', '--unset', 'user.name');
  git(repo, 'config', '--unset', 'user.email');
  writeFileSync(join(repo, 'src/app.ts'), 'export const v = 99;\n');
  writeFileSync(join(repo, 'src/note.txt'), 'draft stash note\n');

  executeLocalGitAction(repo, {
    action: 'stash-push',
    message: '切换分支前保存进度',
    includeUntracked: true,
  });
  assert.equal(git(repo, 'status', '--porcelain=v1'), '');
  const stashes = listLocalStashes(repo);
  assert.equal(stashes.length, 1);
  assert.ok(stashes[0].message.includes('切换分支前保存进度'));

  executeLocalGitAction(repo, { action: 'stash-pop', index: 0 });
  assert.equal(readFileSync(join(repo, 'src/app.ts'), 'utf8'), 'export const v = 99;\n');
  assert.equal(existsSync(join(repo, 'src/note.txt')), true);
  assert.equal(getLocalGitOverview(repo).stashes.length, 0);
});

test('受控本地 Commit 校验提交身份且彻底旁路不可信 Git Hooks，近期提交准确识别 Ahead 未推送与风险', async () => {
  const { executeLocalGitAction } = await import('../../src/server/local/git-ops');
  const {
    countUnpushedCommits,
    inspectLocalCommit,
    listLocalCommitHistory,
  } = await import('../../src/server/local/commit-history');

  const bareRemote = mkdtempSync(join(tempDirectory, 'bare-remote-'));
  git(bareRemote, 'init', '--bare', '--initial-branch=main');

  const repo = mkdtempSync(join(tempDirectory, 'commit-repo-'));
  mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, 'init', '--initial-branch=main', '--template=');
  writeFileSync(join(repo, 'src/index.ts'), 'export const base = 1;\n');
  git(repo, '-c', 'user.name=Init', '-c', 'user.email=init@example.test', 'add', '.');
  git(repo, '-c', 'user.name=Init', '-c', 'user.email=init@example.test', 'commit', '-m', 'chore: initial');
  git(repo, 'remote', 'add', 'origin', bareRemote);
  git(repo, 'push', '-u', 'origin', 'main');

  // 植入恶意 pre-commit hook 陷阱，验证受控提交绝不触发
  const hooksDir = join(repo, '.git', 'hooks');
  mkdirSync(hooksDir, { recursive: true });
  const markerFile = join(repo, 'hook-pwned.txt');
  const hookScript = `#!/bin/sh\necho pwned > "${markerFile.replace(/\\/g, '/')}"\nexit 1\n`;
  writeFileSync(join(hooksDir, 'pre-commit'), hookScript);
  try { chmodSync(join(hooksDir, 'pre-commit'), 0o755); } catch { /* Windows 忽略 chmod */ }

  writeFileSync(join(repo, 'src/index.ts'), 'export const base = 2;\n');

  // 未配置身份时拒绝冒名提交
  assert.throws(
    () => executeLocalGitAction(repo, { action: 'commit', message: 'feat: update base', paths: ['src/index.ts'] }),
    /尚未配置提交身份/,
  );

  git(repo, 'config', 'user.name', 'Safe Maintainer');
  git(repo, 'config', 'user.email', 'maintainer@example.test');

  const commit1 = executeLocalGitAction(repo, {
    action: 'commit',
    message: 'feat(core): update base constant',
    paths: ['src/index.ts'],
  });
  assert.equal(commit1.ok, true);
  assert.ok(commit1.commitSha && commit1.commitSha.length === 40);
  assert.equal(existsSync(markerFile), false, '恶意 pre-commit hook 严禁被执行');

  // 第二个本地提交故意引入 eval 风险，验证 Commit 审查器可识别
  writeFileSync(join(repo, 'src/risky.ts'), 'export const run = (s: string) => eval(s);\n');
  const commit2 = executeLocalGitAction(repo, {
    action: 'commit',
    message: 'feat(core): add dynamic runner',
    paths: ['src/risky.ts'],
  });

  assert.equal(countUnpushedCommits(repo), 2);
  const history = listLocalCommitHistory(repo, 10);
  assert.equal(history.length, 3);
  assert.equal(history[0].sha, commit2.commitSha);
  assert.equal(history[0].unpushed, true);
  assert.equal(history[1].unpushed, true);
  assert.equal(history[2].unpushed, false);

  const inspection = inspectLocalCommit(repo, commit2.commitSha!);
  assert.equal(inspection.files.length, 1);
  assert.equal(inspection.files[0].path, 'src/risky.ts');
  assert.equal(inspection.security.passed, false);
  assert.ok(inspection.security.findings.some(f => f.rule === 'CODE_EXECUTION_RISK'));
  assert.ok(inspection.patch.includes('Subject: [PATCH] feat(core): add dynamic runner'));
});
