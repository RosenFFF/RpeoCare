import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { applyPatch } from 'diff';
import type { LocalWorkspaceState } from '../../src/contracts/zones';

const tempDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'repocare-mount-write-')));
const branch = 'qa/local-mount';
const settings = {
  REPOCARE_DB_PATH: join(tempDirectory, 'workbench.sqlite'),
  REPOCARE_AI_PROVIDER: '',
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_CONFIG_GLOBAL: join(tempDirectory, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_CEILING_DIRECTORIES: tempDirectory,
  GIT_TERMINAL_PROMPT: '0',
  XDG_CONFIG_HOME: join(tempDirectory, 'config'),
};
// 清除调用方可能继承的 GIT_DIR、GIT_WORK_TREE 和 GIT_INDEX_FILE，避免碰到真实索引。
const inheritedGitKeys = Object.keys(process.env).filter(key => /^GIT_/i.test(key));
const previous = new Map([...inheritedGitKeys, ...Object.keys(settings)].map(key => [key, process.env[key]]));
const offline = mock.method(globalThis, 'fetch', () => assert.fail('本机挂载和写回不得发送网络请求'));

before(() => {
  for (const key of inheritedGitKeys) delete process.env[key];
  Object.assign(process.env, settings);
  writeFileSync(settings.GIT_CONFIG_GLOBAL, '[core]\n\tautocrlf = false\n');
});

after(async () => {
  try {
    if (existsSync(settings.REPOCARE_DB_PATH)) {
      const { db } = await import('../../src/server/audit/store');
      db().close();
    }
    assert.equal(offline.mock.callCount(), 0, '即使业务捕获异常，联网尝试也应导致失败');
  } finally {
    offline.mock.restore();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tempDirectory, { recursive: true, force: true, maxRetries: 3 });
  }
});

function git(cwd: string, args: string[], input?: string) {
  return execFileSync('git', args, { cwd, input, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
}

function createRepository(name: string, files: Record<string, string> = { 'README.md': '# RepoCare\n' }) {
  const root = join(tempDirectory, name);
  mkdirSync(root);
  git(root, ['init', '--template=', '--initial-branch=' + branch]);
  git(root, ['config', 'user.name', 'RepoCare QA']);
  git(root, ['config', 'user.email', 'qa@example.test']);
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  git(root, ['add', '--', '.']);
  git(root, ['commit', '-m', 'baseline']);
  return root;
}

function head(root: string) {
  return git(root, ['rev-parse', 'HEAD']).trim();
}

function sha256(content: string | Buffer) {
  return createHash('sha256').update(content).digest('hex');
}

function assertSubdirectoryMount(workspace: Omit<LocalWorkspaceState, 'updatedAt'> | null, root: string) {
  assert.ok(workspace);
  assert.equal(workspace.rootPath, root);
  assert.equal(workspace.resolvedFromSubdir, true);
  assert.equal(workspace.repoName, basename(root));
  assert.equal(workspace.branch, branch);
  assert.equal(workspace.headSha, head(root));
}

test('普通 Downloads 目录在根探测、工作台和桌面入口均被拒绝，不产生伪项目', async () => {
  const { resolveGitRepositoryRoot } = await import('../../src/server/local/git-tree');
  const { connectLocalDirectory, getLocalWorkspace } = await import('../../src/server/local/bridge-service');
  const { getStudioProject } = await import('../../src/server/workbench/store');
  const { importLocalRepositoryToDesktop } = await import('../../desktop/bridge-helper');
  const { listRecentLocalWorkspaces } = await import('../../src/server/local/recent-workspaces');
  const directory = join(tempDirectory, 'Downloads');
  mkdirSync(directory);
  writeFileSync(join(directory, 'README.md'), '# Ordinary folder\n');

  assert.throws(() => resolveGitRepositoryRoot(directory), /git|仓库/i);
  await assert.rejects(() => connectLocalDirectory('reject-web', directory), /git|仓库/i);
  await assert.rejects(() => importLocalRepositoryToDesktop({ owner: 'reject-desktop', directory }), /git|仓库/i);
  for (const owner of ['reject-web', 'reject-desktop']) {
    assert.equal(getLocalWorkspace(owner), null);
    assert.equal(getStudioProject(owner), null, '不能留下 local/Downloads 或 local 分支的兜底项目');
    assert.deepEqual(listRecentLocalWorkspaces(owner), []);
  }
});

test('探测和工作台挂载从 packages/core/src 向上定位并记住真实仓库根', async () => {
  const { probeLocalGitDirectory } = await import('../../src/server/local/git-tree');
  const { connectLocalDirectory, getLocalWorkspace } = await import('../../src/server/local/bridge-service');
  const root = createRepository('web-subdir', { 'packages/core/src/main.ts': 'export const main = 1;\n' });
  const directory = join(root, 'packages/core/src');

  assertSubdirectoryMount(probeLocalGitDirectory(directory), root);
  const { workspace } = await connectLocalDirectory('web-subdir', directory);
  assertSubdirectoryMount(workspace, root);
  assertSubdirectoryMount(getLocalWorkspace('web-subdir'), root);
});

test('桌面从 packages/core/src 导入时，持久化根目录、吸附标记及真实 HEAD', async () => {
  const { importLocalRepositoryToDesktop } = await import('../../desktop/bridge-helper');
  const { getLocalWorkspace } = await import('../../src/server/local/bridge-service');
  const root = createRepository('desktop-subdir', { 'packages/core/src/main.ts': 'export const main = 1;\n' });
  const result = await importLocalRepositoryToDesktop({ owner: 'desktop-subdir', directory: join(root, 'packages/core/src') });

  assert.equal(result.canceled, false);
  assert.equal(result.repoName, basename(root));
  assert.equal(result.branch, branch);
  assert.equal(result.commitSha, head(root));
  assertSubdirectoryMount(getLocalWorkspace('desktop-subdir'), root);
});

test('断开无 origin 的本机 Git 仓库后，工作区和工作台项目均恢复为空', async () => {
  const { connectLocalDirectory, clearLocalWorkspace, getLocalWorkspace } = await import('../../src/server/local/bridge-service');
  const { getStudioProject } = await import('../../src/server/workbench/store');
  const owner = 'disconnect';
  const root = createRepository(owner);
  assert.equal(git(root, ['remote']), '');
  assert.equal(getStudioProject(owner), null);

  await connectLocalDirectory(owner, root);
  assert.equal(getLocalWorkspace(owner)?.rootPath, root);
  assert.equal(getStudioProject(owner)?.localPath, root);
  clearLocalWorkspace(owner);
  assert.equal(getLocalWorkspace(owner), null);
  assert.equal(getStudioProject(owner), null);
});

test('断开本机仓库时，已有的远端项目重新成为工作台项目', async () => {
  const { connectLocalDirectory, clearLocalWorkspace } = await import('../../src/server/local/bridge-service');
  const { getStudioProject, saveProject } = await import('../../src/server/workbench/store');
  const owner = 'disconnect-with-remote';
  const root = createRepository(owner);
  const remote = saveProject(owner, {
    repoUrl: 'https://github.com/example/upstream', fullName: 'example/upstream',
    sourceKind: 'github', provider: 'github', branch: 'stable', sourceSha: 'a'.repeat(40),
  });
  await connectLocalDirectory(owner, root);
  assert.equal(getStudioProject(owner)?.localPath, root);
  clearLocalWorkspace(owner);
  assert.deepEqual(getStudioProject(owner), remote);
});

test('历史按最近打开时间倒序去重，实时探测目录，并按 owner 移除', async t => {
  const { recordRecentLocalWorkspace, listRecentLocalWorkspaces, removeRecentLocalWorkspace } =
    await import('../../src/server/local/recent-workspaces');
  const { probeLocalGitDirectory } = await import('../../src/server/local/git-tree');
  const a = { ...probeLocalGitDirectory(createRepository('history-a')), updatedAt: new Date().toISOString() };
  const b = { ...probeLocalGitDirectory(createRepository('history-b')), updatedAt: a.updatedAt };
  const owner = 'history';
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  recordRecentLocalWorkspace(owner, a);
  t.mock.timers.tick(1000);
  recordRecentLocalWorkspace(owner, b);
  assert.deepEqual(listRecentLocalWorkspaces(owner).map(entry => entry.rootPath), [b.rootPath, a.rootPath]);
  t.mock.timers.tick(1000);
  recordRecentLocalWorkspace(owner, a);
  recordRecentLocalWorkspace('second-owner', b);
  const entries = listRecentLocalWorkspaces(owner);
  assert.deepEqual(entries.map(entry => [entry.rootPath, entry.exists]), [[a.rootPath, true], [b.rootPath, true]]);
  assert.ok(Date.parse(entries[0].lastOpenedAt) > Date.parse(entries[1].lastOpenedAt));

  renameSync(b.rootPath, join(tempDirectory, 'history-b-moved'));
  assert.deepEqual(listRecentLocalWorkspaces(owner).map(entry => [entry.rootPath, entry.exists]),
    [[a.rootPath, true], [b.rootPath, false]]);
  removeRecentLocalWorkspace(owner, b.rootPath);
  assert.deepEqual(listRecentLocalWorkspaces(owner).map(entry => entry.rootPath), [a.rootPath]);
  assert.deepEqual(listRecentLocalWorkspaces('second-owner').map(entry => entry.rootPath), [b.rootPath]);
});

test('历史目录仍在但 .git 已移走时，重新列出应报告仓库不可用', async () => {
  const { recordRecentLocalWorkspace, listRecentLocalWorkspaces } = await import('../../src/server/local/recent-workspaces');
  const { probeLocalGitDirectory } = await import('../../src/server/local/git-tree');
  const owner = 'history-metadata';
  const root = createRepository(owner);
  recordRecentLocalWorkspace(owner, { ...probeLocalGitDirectory(root), updatedAt: new Date().toISOString() });
  assert.equal(listRecentLocalWorkspaces(owner)[0]?.exists, true);

  renameSync(join(root, '.git'), join(tempDirectory, 'detached-metadata'));
  assert.deepEqual(listRecentLocalWorkspaces(owner).map(entry => [entry.rootPath, entry.exists]), [[root, false]]);
});

test('新建受控文件写入准确的 UTF-8 字节，工作树未暂存且 HEAD 未变', async () => {
  const { writeControlledLocalFile } = await import('../../src/server/local/controlled-write');
  const root = createRepository('write-create');
  const path = 'release.md';
  const content = '# 发布说明\n';
  const baseline = head(root);
  const written = writeControlledLocalFile(root, { path, content, source: 'studio-patch' });

  assert.equal(written.action, 'created');
  assert.equal(written.path, path);
  assert.equal(written.afterSha256, sha256(content));
  assert.equal(written.bytesWritten, Buffer.byteLength(content));
  assert.deepEqual(readFileSync(join(root, path)), Buffer.from(content));
  assert.equal(git(root, ['status', '--porcelain=v1', '--', path]).trimEnd(), '?? ' + path);
  assert.equal(git(root, ['diff', '--cached', '--name-only']), '');
  assert.equal(head(root), baseline);
});

test('覆盖需要显式授权及匹配的乐观锁，回执 diff 对应磁盘上的最近版本', async () => {
  const { writeControlledLocalFile } = await import('../../src/server/local/controlled-write');
  const path = 'version.ts';
  const original = 'export const version = 1;\n';
  const edited = 'export const version = 2;\n';
  const content = 'export const version = 3;\n';
  const root = createRepository('write-overwrite', { [path]: original });
  const target = join(root, path);
  const input = { path, content, source: 'studio-patch' } as const;
  const baseline = head(root);

  assert.throws(() => writeControlledLocalFile(root, input));
  assert.equal(readFileSync(target, 'utf8'), original);
  writeFileSync(target, edited); // 模拟读取原始哈希后，编辑器先保存了另一个版本。
  assert.throws(() => writeControlledLocalFile(root, {
    ...input, allowOverwrite: true, expectedBeforeSha256: sha256(original),
  }), /冲突|并发|变化|变更|修改|更改|刷新|不匹配|sha-?256|conflict|stale|changed|mismatch/i);
  assert.equal(readFileSync(target, 'utf8'), edited);

  const written = writeControlledLocalFile(root, { ...input, allowOverwrite: true, expectedBeforeSha256: sha256(edited) });
  assert.equal(written.action, 'updated');
  assert.equal(written.afterSha256, sha256(content));
  assert.equal(readFileSync(target, 'utf8'), content);
  assert.equal(applyPatch(edited, written.diff), content, '将回执差异应用于写入前的工作树，应精确重建新文件');
  const changedLines = written.diff.split(/\r?\n/).filter(line => /^[+-](?![+-])/.test(line));
  assert.deepEqual(changedLines, ['-' + edited.trimEnd(), '+' + content.trimEnd()]);
  assert.equal(git(root, ['diff', '--cached', '--name-only']), '');
  assert.equal(head(root), baseline);
});

test('即使已授权覆盖并提供正确哈希，也拒绝路径穿越、Git 配置与绝对路径', async () => {
  const { writeControlledLocalFile } = await import('../../src/server/local/controlled-write');
  const root = createRepository('write-paths');
  const outside = join(tempDirectory, 'escape.ts');
  writeFileSync(outside, 'export const sentinel = true;\n');
  for (const [path, target] of [
    ['../escape.ts', outside], ['.git/config', join(root, '.git', 'config')],
    [outside, outside], [join(root, 'README.md'), join(root, 'README.md')],
  ]) {
    const before = readFileSync(target);
    assert.throws(() => writeControlledLocalFile(root, {
      path, content: 'replacement\n', source: 'studio-patch', allowOverwrite: true, expectedBeforeSha256: sha256(before),
    }), `受控写入必须拒绝 ${path}`);
    assert.deepEqual(readFileSync(target), before, `拒绝后必须保留 ${path} 的原始字节`);
  }
  assert.equal(git(root, ['status', '--porcelain=v1']), '');
});

test('修改、未跟踪新增和删除可一次导出，在干净本地克隆通过 git apply --check 并完整重放', async () => {
  const { buildLocalPatchBundle } = await import('../../src/server/local/controlled-write');
  const modified = 'src/version.ts';
  const added = 'src/new module.ts';
  const removed = 'obsolete.md';
  const root = createRepository('bundle', {
    [modified]: 'export const version = 1;\n', [removed]: '# Obsolete\n', 'README.md': '# Unchanged\n',
  });
  const clone = join(tempDirectory, 'bundle-clone');
  git(tempDirectory, ['clone', '--quiet', '--no-hardlinks', '--template=', '--', root, clone]);
  const status = ['status', '--porcelain=v1', '--untracked-files=all'];
  assert.equal(git(clone, status), '');
  const baseline = head(clone);
  const updatedContent = 'export const version = 2;\n';
  const addedContent = 'export const greeting = "你好";\n';
  writeFileSync(join(root, modified), updatedContent);
  writeFileSync(join(root, added), addedContent);
  rmSync(join(root, removed));
  const expectedStatus = git(root, status);

  const bundle = buildLocalPatchBundle(root);
  assert.equal(bundle.headSha, baseline);
  assert.equal(bundle.fileCount, 3);
  assert.deepEqual([...bundle.paths].sort(), [modified, added, removed].sort());
  assert.equal(bundle.patchSha256, sha256(bundle.patch));
  git(clone, ['apply', '--check', '-'], bundle.patch);
  git(clone, ['apply', '-'], bundle.patch);
  assert.equal(readFileSync(join(clone, modified), 'utf8'), updatedContent);
  assert.equal(readFileSync(join(clone, added), 'utf8'), addedContent);
  assert.equal(existsSync(join(clone, removed)), false);
  assert.equal(readFileSync(join(clone, 'README.md'), 'utf8'), '# Unchanged\n');
  assert.equal(git(clone, status), expectedStatus);
  assert.equal(git(root, status), expectedStatus);
});
