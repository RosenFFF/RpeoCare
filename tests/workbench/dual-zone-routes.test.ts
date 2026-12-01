import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { NextRequest } from 'next/server';
import type { Workbench } from '../../src/contracts/workbench';

const temporaryRoot = realpathSync(mkdtempSync(join(tmpdir(), 'repocare-dual-zone-routes-')));
const directory = join(temporaryRoot, 'repo');
const localHost = '127.0.0.1:3000';
const localPath = '/api/workbench/local';
const bridgePath = '/api/workbench/bridge';
const repoUrl = 'https://gitee.com/org/demo-repo';
const filePath = 'version.ts';
const original = 'export const version = 1;\n';
const updated = 'export const version = 2;\n';
const sessionName = 'repocare_audit_session';
const environment = {
  REPOCARE_DB_PATH: join(temporaryRoot, 'workbench.sqlite'),
  REPOCARE_MASTER_KEY: randomBytes(32).toString('hex'),
  REPOCARE_ALLOW_LOCAL_WORKSPACE: 'false',
  REPOCARE_REQUIRE_LOGIN: 'false',
  REPOCARE_GITEE_TOKEN: '',
  GIT_CONFIG_GLOBAL: join(temporaryRoot, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file',
};
const previousEnvironment = new Map(Object.keys(environment).map(key => [key, process.env[key]]));
const offline = mock.method(globalThis, 'fetch', () => assert.fail('本地路由意外发起了网络请求'));

before(() => {
  Object.assign(process.env, environment);
  mkdirSync(directory);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, windowsHide: true });
  git('init', '--initial-branch=main', '--template=');
  git('config', 'user.name', 'RepoCare');
  git('config', 'user.email', 'repocare@example.test');
  git('config', 'core.autocrlf', 'false');
  git('remote', 'add', 'origin', repoUrl + '.git');
  writeFileSync(join(directory, filePath), original);
  git('add', filePath);
  git('commit', '-m', '初始化版本文件');
  writeFileSync(join(directory, filePath), updated);
});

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
    rmSync(temporaryRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

function request(path: string, method: 'GET' | 'POST' | 'DELETE', options: {
  host?: string; forwardedFor?: string; cookie?: string; body?: unknown;
} = {}) {
  const host = options.host ?? localHost;
  const origin = 'http://' + host;
  const headers = new Headers({ host, origin });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.forwardedFor) headers.set('x-forwarded-for', options.forwardedFor);
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  return new NextRequest(origin + path, { method, headers, body: JSON.stringify(options.body) });
}

async function success(response: Response) {
  const body = await response.json();
  assert.equal(response.status, 200, body.error);
  return body;
}

for (const [label, host, forwardedFor] of [
  ['公网转发地址', localHost, '203.0.113.9'],
  ['代理链中间含公网地址', localHost, '127.0.0.1, 203.0.113.9, 10.0.0.1'],
  ['非本机主机名', 'example.com', undefined],
] as const) {
  test(`拒绝挂载：${label}返回 403 且不会保存工作区`, async () => {
    const local = await import('../../src/app/api/workbench/local/route');
    const cookie = sessionName + '=' + randomUUID();
    // 请求地址与来源同源，以便单独检验挂载边界。
    const response = await local.POST(request(localPath, 'POST', { host, forwardedFor, cookie, body: { directory } }));
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /挂载/);
    assert.deepEqual(await success(await local.GET(request(localPath, 'GET', { cookie }))), { workspace: null, tree: null });
  });
}

test('本机挂载返回工作树，同一会话从接单、生成草稿到清除桥接任务', async t => {
  const [local, bridge, workbench, gitee] = await Promise.all([
    import('../../src/app/api/workbench/local/route'),
    import('../../src/app/api/workbench/bridge/route'),
    import('../../src/app/api/workbench/route'),
    import('../../src/app/api/auth/gitee/route'),
  ]);
  const response = await local.POST(request(localPath, 'POST', { body: { directory } }));
  const { workspace, tree } = await success(response);
  assert.equal(workspace.rootPath, directory);
  assert.equal(workspace.detectedRemoteUrl, repoUrl);
  assert.partialDeepStrictEqual(tree, {
    workspace: { rootPath: directory }, isGitRepo: true, clean: false,
    files: [{ path: filePath, kind: 'modified' }],
  });
  const session = response.cookies.get(sessionName);
  assert.ok(session?.value, '挂载成功应签发会话');
  const cookie = session.name + '=' + session.value;
  const readWorkbench = async (): Promise<Workbench> =>
    success(await workbench.GET(request('/api/workbench', 'GET', { cookie })));

  const issueNumber = 18;
  const { bridge: task } = await success(await bridge.POST(request(bridgePath, 'POST', {
    cookie, body: { action: 'checkout-issue', repoUrl, issueNumber, issueTitle: '更新版本', relatedPaths: [filePath] },
  })));
  assert.ok(typeof task.id === 'string' && task.id.length > 0);
  assert.partialDeepStrictEqual(task, { issueNumber, remoteRepoUrl: repoUrl, status: 'active', direction: 'remote-to-local' });
  const checkedOut = await readWorkbench();
  assert.deepEqual(checkedOut.localProject, workspace);
  assert.deepEqual(checkedOut.activeBridge, task);

  const token = 'offline-route-test-token';
  const api = 'https://gitee.com/api/v5';
  const repositoryApi = api + '/repos/org/demo-repo';
  const branch = 'release';
  const baseSha = 'b'.repeat(40);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const outgoing = new Request(input, init);
    const url = new URL(outgoing.url);
    assert.equal(outgoing.method, 'GET');
    assert.equal(outgoing.headers.get('authorization'), 'token ' + token);
    if (url.href === api + '/user') return Response.json({ id: 14, login: 'maintainer' });
    if (url.href === repositoryApi) return Response.json({ default_branch: branch, private: true });
    if (url.origin + url.pathname === repositoryApi + '/commits' && url.searchParams.get('sha') === branch) {
      return Response.json([{ sha: baseSha }]);
    }
    assert.fail('未预期的 Gitee 请求：' + url.pathname);
  });
  const bound = await success(await gitee.POST(request('/api/auth/gitee', 'POST', { cookie, body: { token } })));
  assert.equal(bound.gitee.login, 'maintainer');
  const { result, bridge: promoted } = await success(await bridge.POST(request(bridgePath, 'POST', {
    cookie, body: { action: 'promote-local', paths: [filePath], bridgeTaskId: task.id },
  })));
  assert.partialDeepStrictEqual(result, { provider: 'gitee', targetRepoUrl: repoUrl, baseSha });
  assert.equal(promoted.id, task.id);
  assert.equal(promoted.status, 'promoted');
  const promotedState = await readWorkbench();
  assert.deepEqual(promotedState.activeBridge, promoted);
  assert.equal(promotedState.drafts.length, 1);
  const [draft] = promotedState.drafts;
  assert.ok(typeof draft.id === 'string' && draft.id.length > 0);
  assert.deepEqual(result.draftIds, [draft.id]);
  assert.partialDeepStrictEqual(draft, {
    kind: 'file', status: 'draft', path: filePath, before: original, content: updated, repoUrl, branch, baseSha,
    source: { type: 'local-bridge', bridgeTaskId: task.id, issueNumber, verified: false },
  });

  assert.deepEqual(await success(await bridge.DELETE(request(bridgePath, 'DELETE', { cookie }))), { bridge: null });
  const cleared = await readWorkbench();
  assert.equal(cleared.activeBridge, null);
  assert.deepEqual(cleared.localProject, workspace);
  assert.deepEqual(cleared.drafts, [draft]);
});
