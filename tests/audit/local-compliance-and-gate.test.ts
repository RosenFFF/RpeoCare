import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { LocalWorkspaceState } from '../../src/contracts/zones';

const sourcePath = 'src/index.ts';
const gitignore = [
  'node_modules/', '.next/', 'dist/', 'build/', 'coverage/', '*.log',
  '.env', '.env.*', '!.env.example', '*.pem', '*.key', '.DS_Store',
].join('\n') + '\n';
const packageName = 'offline-compliance-fixture';
const manifest = JSON.stringify({
  name: packageName,
  version: '1.0.0',
  private: true,
  scripts: { test: 'node --test', 'lint:offline': 'node --check src/index.ts' },
}, null, 2) + '\n';
const lockfile = JSON.stringify({
  name: packageName, version: '1.0.0', lockfileVersion: 3,
  packages: { '': { name: packageName, version: '1.0.0' } },
}, null, 2) + '\n';
const projectFiles = {
  '.gitignore': gitignore,
  'package.json': manifest,
  'package-lock.json': lockfile,
  'README.md': '# Offline fixture\n',
  [sourcePath]: 'export const version = 1;\n',
};

// node:test 默认串行执行本文件的顶层用例。数据库和 Git 配置位于工作树之外。
function createRepository(t: TestContext, files: Record<string, string>) {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'repocare-gate-')));
  const rootPath = join(sandbox, packageName);
  const environment = {
    REPOCARE_DB_PATH: join(sandbox, 'audit.sqlite'),
    GIT_CONFIG_GLOBAL: join(sandbox, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    XDG_CONFIG_HOME: sandbox,
  };
  // Git 钩子或上层工作树可能传入 GIT_DIR、GIT_INDEX_FILE 等重定向变量。
  const keys = new Set([...Object.keys(environment), ...Object.keys(process.env).filter(k => /^GIT_/i.test(k))]);
  const previous = new Map([...keys].map(key => [key, process.env[key]]));
  const offline = t.mock.method(globalThis, 'fetch', () => assert.fail('本机体检不应发起网络请求'));
  t.after(async () => {
    try {
      if (existsSync(environment.REPOCARE_DB_PATH)) {
        const { db } = await import('../../src/server/audit/store');
        db().close();
      }
      assert.equal(offline.mock.callCount(), 0, '即使调用方回退到本地，也应报告联网尝试');
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, environment);

  mkdirSync(rootPath);
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd: rootPath, encoding: 'utf8', windowsHide: true }).trim();
  }
  function write(path: string, content: string) {
    const target = join(rootPath, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
  git('init', '--initial-branch=main', '--template=');
  git('config', 'core.autocrlf', 'false');
  for (const [path, content] of Object.entries(files)) write(path, content);
  git('add', '--', '.');
  git('-c', 'user.name=RepoCare Test', '-c', 'user.email=qa@example.test', 'commit', '-m', 'Fixture baseline');
  const workspace: LocalWorkspaceState = {
    rootPath, repoName: packageName, fullName: `local/${packageName}`, branch: 'main',
    headSha: git('rev-parse', 'HEAD'), updatedAt: new Date().toISOString(),
  };
  return { rootPath, workspace, git, write };
}

async function connectAudit(t: TestContext, owner: string) {
  const { rootPath } = createRepository(t, projectFiles);
  const { connectLocalDirectory } = await import('../../src/server/local/bridge-service');
  const { getRun } = await import('../../src/server/audit/store');
  const { getSnapshot } = await import('../../src/server/workbench/store');
  const { auditRunId } = await connectLocalDirectory(owner, rootPath);
  const report = getRun(auditRunId, owner)?.report;
  const snapshot = getSnapshot(auditRunId);
  assert.ok(report, '本机直连应按 owner 和运行 ID 保存报告');
  assert.ok(snapshot, '同一运行 ID 应可读回仓库快照');
  assert.equal(snapshot.repository.sourceKind, 'local');
  return { report, snapshot };
}

test('Unified Diff 按目标文件行号解析多段修改，跳过文件头、删除行和换行提示', async () => {
  const { parseAddedLineNumbersFromUnifiedDiff } = await import('../../src/server/local/git-tree');
  const diff = [
    'diff --git a/src/index.ts b/src/index.ts', '--- a/src/index.ts', '+++ b/src/index.ts',
    '@@ -3,3 +3,4 @@', ' keep', '-old', '+new', '+inserted', ' context',
    '@@ -10 +11,2 @@', ' tail', '+last', '\\ No newline at end of file',
  ].join('\n');
  assert.deepEqual([...parseAddedLineNumbersFromUnifiedDiff(diff)], [4, 5, 12]);
  const deletion = '--- a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-removed\n';
  assert.deepEqual([...parseAddedLineNumbersFromUnifiedDiff(deletion)], []);
});

test('工作树将新增密钥和移位的存量 eval 精确归类，注释里的示例路径不扣分', async t => {
  const baseline = "export const version = 1;\nexport const legacy = eval('1');\n";
  const { workspace, write } = createRepository(t, { [sourcePath]: baseline });
  const { inspectLocalWorkingTree } = await import('../../src/server/local/git-tree');
  const changed = "export const key = 'sk-1234567890abcdefghijklmnop';\n" + baseline;
  write(sourcePath, changed);
  const control = inspectLocalWorkingTree(workspace, { focusPath: sourcePath }).focusedFile;
  assert.ok(control);

  write(sourcePath, changed + '// 参见 `src/non-existent-demo.ts`\n');
  const file = inspectLocalWorkingTree(workspace, { focusPath: sourcePath }).focusedFile;
  assert.ok(file);
  assert.equal(file.path, sourcePath);
  const findingAt = (rule: string, line: number) =>
    file.security.findings.find(f => f.filePath === sourcePath && f.line === line && f.rule === rule);
  assert.equal(findingAt('SECRET_EXPOSURE', 1)?.diffScope, 'added');
  assert.equal(findingAt('CODE_EXECUTION_RISK', 3)?.diffScope, 'legacy');
  assert.ok((file.diffNewFindingCount ?? 0) >= 1);
  assert.ok((file.legacyFindingCount ?? 0) >= 1);
  assert.equal(file.security.score, control.security.score, '单独追加示例路径注释应保持相同安全评分');
});

test('暂存一次修改后追加未暂存行，分别返回两段准确的差异', async t => {
  const baseline = 'export const version = 1;';
  const staged = 'export const version = 2;';
  const unstaged = 'export const nextVersion = version + 1;';
  const { workspace, git, write } = createRepository(t, { [sourcePath]: baseline + '\n' });
  const { inspectLocalWorkingTree } = await import('../../src/server/local/git-tree');
  write(sourcePath, staged + '\n');
  git('add', '--', sourcePath);
  write(sourcePath, staged + '\n' + unstaged + '\n');

  const tree = inspectLocalWorkingTree(workspace, { focusPath: sourcePath });
  const change = tree.files.find(file => file.path === sourcePath);
  assert.ok(change);
  assert.equal(change.staged, true);
  assert.equal(change.unstaged, true);
  const file = tree.focusedFile;
  assert.ok(file);
  assert.equal(file.path, sourcePath);
  assert.ok(file.stagedDiff && file.stagedDiff.trim(), '缺少已暂存差异');
  assert.ok(file.unstagedDiff && file.unstagedDiff.trim(), '缺少未暂存差异');
  const edits = (diff: string) => diff.split(/\r?\n/).filter(line =>
    /^[+-]/.test(line) && !/^(?:---|\+\+\+) /.test(line));
  assert.deepEqual(edits(file.stagedDiff), ['-' + baseline, '+' + staged]);
  assert.deepEqual(edits(file.unstagedDiff), ['+' + unstaged]);
});

test('工程门禁同时阻断未忽略的 .env 和合并标记，并提示多锁文件', async t => {
  const { rootPath, git, write } = createRepository(t, { ...projectFiles, '.gitignore': 'node_modules/\n' });
  const { runLocalEngineeringGate } = await import('../../src/server/local/engineering-gate');
  write('.env', 'APP_MODE=offline\n');
  write(sourcePath, [
    '<<<<<<< HEAD', 'export const version = 1;', '=======', 'export const version = 2;', '>>>>>>> branch', '',
  ].join('\n'));
  write('pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters:\n  .: {}\n");
  assert.equal(git('ls-files', '--others', '--exclude-standard', '--', '.env'), '.env');

  const gate = await runLocalEngineeringGate(rootPath);
  assert.equal(gate.readyForPr, false);
  assert.ok(gate.blockerCount >= 2);
  const status = (id: string) => gate.items.find(item => item.id === id)?.status;
  assert.equal(status('sensitive-files'), 'blocker');
  assert.equal(status('merge-conflict-markers'), 'blocker');
  assert.equal(status('lockfile-consistency'), 'needs_attention');
});

test('变更的 Markdown 文件含孤立的 ======= 标题下划线时不误报合并冲突阻断', async t => {
  const { rootPath, write } = createRepository(t, projectFiles);
  const { runLocalEngineeringGate } = await import('../../src/server/local/engineering-gate');
  write('README.md', ['Project Title', '=======', '', 'Normal paragraph.', ''].join('\n'));
  const gate = await runLocalEngineeringGate(rootPath);
  assert.equal(gate.items.find(item => item.id === 'merge-conflict-markers')?.status, 'pass');
  assert.equal(gate.readyForPr, true);
});

test('工作树干净、忽略配置齐全且只有一个锁文件时，工程门禁放行', async t => {
  const { rootPath, git } = createRepository(t, projectFiles);
  const { runLocalEngineeringGate } = await import('../../src/server/local/engineering-gate');
  assert.equal(git('status', '--porcelain'), '');
  const gate = await runLocalEngineeringGate(rootPath);
  assert.equal(gate.readyForPr, true);
  assert.equal(gate.blockerCount, 0);
  assert.equal(gate.items.find(item => item.id === 'lockfile-consistency')?.status, 'pass');
});

test('本机直连持久化工程门禁和完整小仓库快照，包括 package.json 原文', async t => {
  const { report, snapshot } = await connectAudit(t, 'offline-snapshot-owner');
  assert.ok(report.localEngineeringGate, '持久化报告应包含本次工程门禁结果');
  assert.equal(snapshot.treeTruncated, false);
  assert.ok(snapshot.files.length > 0);
  const paths = snapshot.files.map(file => file.path);
  assert.ok(paths.includes('README.md'));
  assert.ok(paths.includes('package.json'));
  assert.ok(!paths.includes('CONTRIBUTING.md'));
  const pkg = snapshot.contents.find(file => file.path === 'package.json');
  assert.ok(pkg);
  assert.equal(pkg.truncated, false);
  assert.equal(pkg.content, manifest, '快照应保留本机文件的完整正文');
});

test('Agent 从直连保存的快照为缺失的贡献指南起草，并引用项目特有的脚本', async t => {
  const owner = 'offline-contributing-owner';
  const { report, snapshot } = await connectAudit(t, owner);
  assert.equal(report.checks.find(check => check.id === 'contributing')?.status, 'needs_attention');
  const { runAuditCheckRemediationAgent } = await import('../../src/server/audit/remediation-agent');
  const draft = await runAuditCheckRemediationAgent({
    owner, report, snapshot, checkId: 'contributing', saveToDrafts: false,
  });
  assert.equal(draft.targetPath, 'CONTRIBUTING.md');
  assert.equal(draft.actionKind, 'create');
  assert.equal(draft.engine, 'local-pi-agent');
  assert.equal(draft.qualityPassed, true, draft.qualityNotes.join('\n'));
  assert.match(draft.content, /\bnpm (?:run )?test\b/);
  assert.match(draft.content, /\bnpm run lint:offline\b/);
  assert.doesNotMatch(draft.content, /\bnpm run build\b/);
});
