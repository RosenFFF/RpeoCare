import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { NextRequest } from 'next/server';
import { importLocalRepositoryToDesktop } from '../../desktop/bridge-helper';
import { GET } from '../../src/app/workspace/route';
import { db } from '../../src/server/audit/store';
import { saveGiteeToken } from '../../src/server/gitee/connection';
import { connectLocalDirectory, getLocalWorkspace } from '../../src/server/local/bridge-service';
import { getRemoteProject, saveProject } from '../../src/server/workbench/store';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'repocare-workspace-routing-')));
const directory = join(root, 'desk-repo');
const origin = 'http://localhost:3000';
const environment = {
  REPOCARE_DB_PATH: join(root, 'workbench.sqlite'),
  REPOCARE_MASTER_KEY: randomBytes(32).toString('hex'),
  REPOCARE_REQUIRE_LOGIN: 'false',
  GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file',
};
const previousEnvironment = new Map(Object.keys(environment).map(key => [key, process.env[key]]));
const offline = mock.method(globalThis, 'fetch', () => assert.fail('测试意外发起了网络请求'));

before(() => {
  Object.assign(process.env, environment);
  mkdirSync(directory);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, windowsHide: true });
  git('init', '--initial-branch=main', '--template=');
  git('remote', 'add', 'origin', 'git@gitee.com:org/desk-repo.git');
  writeFileSync(join(directory, 'README.md'), '# 桌面导入测试\n');
  git('add', 'README.md');
  git('-c', 'user.name=RepoCare', '-c', 'user.email=test@example.test', 'commit', '-m', '初始化');
});

after(() => {
  try {
    db().close();
    assert.equal(offline.mock.callCount(), 0, '所有操作都应在本机完成');
  } finally {
    offline.mock.restore();
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

function bindGitHubProject(owner: string) {
  return saveProject(owner, {
    repoUrl: 'https://github.com/upstream/web-repo', fullName: 'upstream/web-repo',
    sourceKind: 'github', provider: 'github', branch: 'stable', sourceSha: 'a'.repeat(40),
  });
}

async function assertWorkspaceRedirect(owner: string, destination: string, query = '') {
  const request = new NextRequest(origin + '/workspace' + query, {
    headers: { cookie: 'repocare_audit_session=' + owner },
  });
  const response = await GET(request);
  assert.ok([301, 302, 303, 307, 308].includes(response.status), `预期重定向，实际状态码为 ${response.status}`);
  assert.equal(response.headers.get('location'), origin + destination);
}

test('桌面导入 Gitee 工作树后持久化本地槽位，并完整保留原 GitHub 项目', async () => {
  const owner = randomUUID();
  const remote = bindGitHubProject(owner);
  await importLocalRepositoryToDesktop({ owner, directory });

  // 重新打开数据库，从两个槽位分别读回导入后的状态。
  db().close();
  const local = getLocalWorkspace(owner);
  assert.ok(local, '本地工作区应已写入数据库');
  assert.equal(local.rootPath, directory);
  assert.equal(local.detectedProvider, 'gitee');
  assert.deepEqual(getRemoteProject(owner), remote);
});

test('已连接远端项目时，显式选择本地区仍跳转至 /local', async () => {
  const owner = randomUUID();
  bindGitHubProject(owner);
  await assertWorkspaceRedirect(owner, '/local', '?zone=local');
});

test('新用户仅挂载本地工作区时跳转至 /local', async () => {
  const owner = randomUUID();
  await connectLocalDirectory(owner, directory);
  assert.equal(getRemoteProject(owner), null, '检测到 Git 远端地址不等于已绑定远端项目');
  await assertWorkspaceRedirect(owner, '/local');
});

test('仅绑定 Gitee 令牌且尚无项目时跳转至 /projects', async t => {
  const owner = randomUUID();
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(request.url, 'https://gitee.com/api/v5/user');
    return Response.json({ id: 16, login: 'maintainer' });
  }, { times: 1 });
  await saveGiteeToken(owner, 'offline-gitee-token');
  assert.equal(getRemoteProject(owner), null);
  await assertWorkspaceRedirect(owner, '/projects');
});

test('已连接远端仓库时跳转至 /overview', async () => {
  const owner = randomUUID();
  bindGitHubProject(owner);
  await assertWorkspaceRedirect(owner, '/overview');
});
