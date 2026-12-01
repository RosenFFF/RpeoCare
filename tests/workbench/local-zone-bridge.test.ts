import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

const tempDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'repocare-local-zone-')));
const giteeUrl = 'https://gitee.com/org/demo-repo';
const indexPath = 'src/index.ts';
const helperPath = 'src/helper.ts';
const originalIndex = 'export const version = 1;\n';
const updatedIndex = 'export const version = 2;\n';
const helperContent = 'export const double = (value: number) => value * 2;\n';

const environment = {
  REPOCARE_DB_PATH: join(tempDirectory, 'workbench.sqlite'),
  GIT_CONFIG_GLOBAL: join(tempDirectory, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file',
};
const previousEnvironment = new Map(Object.keys(environment).map(key => [key, process.env[key]]));
const offline = mock.method(globalThis, 'fetch', () => assert.fail('本地操作不应发出网络请求'));

function createRepository(indexContent = updatedIndex) {
  const repositoryPath = mkdtempSync(join(tempDirectory, 'demo-repo-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repositoryPath, encoding: 'utf8', windowsHide: true }).trim();
  mkdirSync(join(repositoryPath, 'src'));
  git('init', '--initial-branch=main', '--template=');
  git('config', 'user.name', 'RepoCare');
  git('config', 'user.email', 'repocare@example.test');
  git('remote', 'add', 'origin', 'git@gitee.com:org/demo-repo.git');
  writeFileSync(join(repositoryPath, 'README.md'), '# demo-repo\n');
  writeFileSync(join(repositoryPath, indexPath), originalIndex);
  git('add', 'README.md', indexPath);
  git('commit', '-m', '初始化测试仓库');
  writeFileSync(join(repositoryPath, indexPath), indexContent);
  writeFileSync(join(repositoryPath, helperPath), helperContent);
  return { repositoryPath, headSha: git('rev-parse', 'HEAD') };
}

before(() => { Object.assign(process.env, environment); });

after(async () => {
  try {
    const { db } = await import('../../src/server/audit/store');
    db().close();
    assert.equal(offline.mock.callCount(), 0, '本地操作应完全离线');
  } finally {
    offline.mock.restore();
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tempDirectory, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('识别 Gitee 远端，读取工作树变更、选中文件差异和安全评分', async () => {
  const { probeLocalGitDirectory, inspectLocalWorkingTree } = await import('../../src/server/local/git-tree');
  // 这段源码仅供静态扫描。直接调用函数构造器会触发语法树检查。
  const source = "export const readVersion = Function('return 2');\n";
  const { repositoryPath, headSha } = createRepository(source);
  const probed = probeLocalGitDirectory(repositoryPath);
  assert.equal(probed.detectedProvider, 'gitee');
  assert.equal(probed.detectedRemoteUrl, giteeUrl);
  assert.equal(probed.headSha, headSha);

  const workspace = { ...probed, updatedAt: new Date().toISOString() };
  const tree = inspectLocalWorkingTree(workspace, { focusPath: indexPath });
  assert.equal(tree.clean, false);
  assert.deepEqual(tree.files.map(file => [file.path, file.kind]).sort(), [
    [helperPath, 'untracked'], [indexPath, 'modified'],
  ]);
  assert.ok(tree.diffPreview.trim(), '工作树必须有差异预览');
  const file = tree.focusedFile;
  assert.ok(file);
  assert.equal(file.path, indexPath);
  assert.equal(file.beforeContent, originalIndex);
  assert.equal(file.afterContent, source);
  assert.ok(file.diff.includes('+' + source.trim()));
  assert.equal(file.security.passed, false);
  assert.ok(Number.isFinite(file.security.score) && file.security.score >= 0 && file.security.score < 100);
  assert.ok(file.security.findings.some(finding =>
    finding.rule === 'CODE_EXECUTION_RISK' && finding.filePath === indexPath && finding.line === 1));
});

test('挂载本地仓库后工作台优先读取本地槽，远端槽完整保留原 GitHub 项目', async () => {
  const { saveProject, getRemoteProject, getStudioProject } = await import('../../src/server/workbench/store');
  const { connectLocalDirectory, getLocalWorkspace } = await import('../../src/server/local/bridge-service');
  const owner = 'local-zone-slots';
  const { repositoryPath } = createRepository();
  const remote = saveProject(owner, {
    repoUrl: 'https://github.com/upstream/oss', fullName: 'upstream/oss',
    sourceKind: 'github', provider: 'github', branch: 'stable', sourceSha: 'a'.repeat(40),
  });
  assert.deepEqual(getRemoteProject(owner), remote);

  await connectLocalDirectory(owner, repositoryPath);
  assert.equal(getLocalWorkspace(owner)?.rootPath, repositoryPath);
  const studio = getStudioProject(owner);
  assert.equal(studio?.sourceKind, 'local');
  assert.equal(studio.localPath, repositoryPath);
  assert.deepEqual(getRemoteProject(owner), remote, '挂载本地 Gitee 仓库不应改写远端 GitHub 项目的任何字段');
});

test('接入 Issue #18 后将两项本地变更转为未验证草稿，并回写桥接任务状态', async t => {
  const { connectLocalDirectory, bridgeIssueToLocal, getActiveBridgeTask, promoteLocalChangesToDrafts } =
    await import('../../src/server/local/bridge-service');
  const { listDrafts } = await import('../../src/server/workbench/store');
  const owner = 'local-zone-issue';
  const { repositoryPath, headSha } = createRepository();
  await connectLocalDirectory(owner, repositoryPath);
  const task = bridgeIssueToLocal(owner, {
    repoUrl: giteeUrl, issueNumber: 18, issueTitle: '更新版本并增加辅助函数',
    issueUrl: giteeUrl + '/issues/18', relatedPaths: [indexPath, helperPath],
  });
  assert.equal(task.direction, 'remote-to-local');
  assert.equal(task.issueNumber, 18);
  assert.equal(task.status, 'active');
  assert.equal(getActiveBridgeTask(owner)?.id, task.id);

  // 使用不同的分支和提交，确保草稿能区分远端基准与本地证据。
  const baseSha = 'b'.repeat(40);
  const defaultBranch = 'release';
  const api = 'https://gitee.com/api/v5/repos/org/demo-repo';
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.equal(request.method, 'GET');
    if (url.href === api) return Response.json({ default_branch: defaultBranch, private: false });
    if (url.origin + url.pathname === api + '/commits' && url.searchParams.get('sha') === defaultBranch) {
      return Response.json([{ sha: baseSha }]);
    }
    assert.fail(`未预期的桥接请求：${url.origin}${url.pathname}`);
  });

  const result = await promoteLocalChangesToDrafts(owner, { paths: [indexPath, helperPath] }, t.signal);
  assert.equal(result.provider, 'gitee');
  assert.equal(result.targetRepoUrl, giteeUrl);
  assert.equal(result.baseSha, baseSha);
  assert.equal(result.draftIds.length, 2);
  const drafts = listDrafts(owner);
  assert.deepEqual(drafts.map(draft => draft.id).sort(), [...result.draftIds].sort());
  assert.deepEqual(drafts.map(draft => draft.path).sort(), [helperPath, indexPath]);
  for (const draft of drafts) {
    assert.equal(draft.kind, 'file');
    assert.equal(draft.status, 'draft');
    assert.equal(draft.repoUrl, giteeUrl);
    assert.equal(draft.branch, defaultBranch);
    assert.equal(draft.baseSha, baseSha);
    assert.equal(draft.before, draft.path === indexPath ? originalIndex : '');
    assert.equal(draft.content, draft.path === indexPath ? updatedIndex : helperContent);
    assert.ok(draft.source?.type === 'local-bridge');
    assert.equal(draft.source.verified, false);
    assert.equal(draft.source.securityPassed, true);
    assert.equal(draft.source.localBranch, 'main');
    assert.equal(draft.source.localHeadSha, headSha);
    assert.equal(draft.source.bridgeTaskId, task.id);
    assert.equal(draft.source.issueNumber, 18);
  }
  const promoted = getActiveBridgeTask(owner);
  assert.equal(promoted?.id, task.id);
  assert.equal(promoted.status, 'promoted');
});
