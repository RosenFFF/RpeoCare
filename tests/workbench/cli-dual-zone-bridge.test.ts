import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/cli/route';
import { runCli } from '@/cli';
import { writeCliConfig } from '@/cli/context';
import { db } from '@/server/audit/store';
import { issueCliToken } from '@/server/cli/store';
import { bridgeIssueToLocal, getActiveBridgeTask, getLocalWorkspace } from '@/server/local/bridge-service';
import { getRemoteProject, listDrafts, saveProject } from '@/server/workbench/store';

test('终端同步本地 Gitee 仓库，接取远端 Issue 并将工作树改动推为待审草稿', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'repocare-cli-dual-zone-')));
  const repoDir = join(root, 'cli-demo');
  const settings = {
    REPOCARE_DB_PATH: join(root, 'workbench.sqlite'),
    REPOCARE_MASTER_KEY: randomBytes(32).toString('hex'),
    REPOCARE_GITEE_TOKEN: '',
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file',
  };
  const previous = Object.keys(settings).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, settings);
  t.after(() => {
    try {
      db().close();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  const owner = randomUUID();
  const webUrl = 'http://127.0.0.1:3000';
  const repoUrl = 'https://gitee.com/openatom/cli-demo';
  const repositoryApi = 'https://gitee.com/api/v5/repos/openatom/cli-demo';
  const targetBranch = 'release';
  const remoteSha = 'b'.repeat(40);
  const { token, plainToken } = issueCliToken(owner, { label: '测试终端', scopes: ['read', 'sync'] });
  const env = {
    ...process.env, REPOCARE_CONFIG_PATH: join(root, 'cli.json'),
    REPOCARE_WEB_URL: '', REPOCARE_TOKEN: '', REPOCARE_DESKTOP_BRIDGE_PATH: '',
  };
  writeCliConfig({ webUrl, token: plainToken }, env);

  const calls: string[] = [];
  const rejected: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === webUrl && url.pathname === '/api/cli' &&
        request.headers.get('authorization') === `Bearer ${plainToken}` && !request.headers.has('cookie')) {
      if (request.method === 'GET') {
        calls.push('GET /api/cli');
        return GET(new NextRequest(request));
      }
      if (request.method === 'POST') {
        const { action } = await request.clone().json();
        calls.push('POST ' + action);
        return POST(new NextRequest(request));
      }
    }
    if (request.method === 'GET' && url.href === repositoryApi) {
      calls.push('读取 Gitee 仓库详情');
      return Response.json({ default_branch: targetBranch, private: false });
    }
    if (request.method === 'GET' && url.origin + url.pathname === repositoryApi + '/commits' &&
        url.searchParams.get('sha') === targetBranch) {
      calls.push('读取 Gitee 分支提交');
      return Response.json([{ sha: remoteSha }]);
    }
    // 即使命令捕获了请求错误，测试也必须报告越界请求或错误的鉴权方式。
    rejected.push(`${request.method} ${url.origin}${url.pathname}`);
    throw new Error('离线测试拒绝该请求');
  });

  async function cli(cwd: string, args: string[], ...expectedCalls: string[]): Promise<unknown> {
    const stdout: string[] = [], stderr: string[] = [];
    calls.length = 0;
    const code = await runCli([...args, '--json'], {
      cwd, env, stdout: line => stdout.push(line), stderr: line => stderr.push(line),
    });
    assert.deepEqual(rejected.splice(0), [], '出现非预期请求或请求未使用配置中的令牌');
    assert.equal(code, 0, [args.join(' '), ...stderr, ...stdout].join('\n'));
    for (const call of expectedCalls) assert.ok(calls.includes(call), `${args.join(' ')} 缺少请求：${call}`);
    return JSON.parse(stdout.join('\n'));
  }

  const filePath = 'src/version.ts';
  const before = 'export const version = 1;\n';
  const after = 'export const version = 2;\n';
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '--initial-branch=main', '--template=');
  git('config', 'user.name', 'RepoCare');
  git('config', 'user.email', 'repocare@example.test');
  git('config', 'core.autocrlf', 'false');
  git('remote', 'add', 'origin', 'git@gitee.com:openatom/cli-demo.git');
  writeFileSync(join(repoDir, filePath), before);
  git('add', '--', filePath);
  git('commit', '-m', '初始化版本文件');
  const headSha = git('rev-parse', 'HEAD');
  writeFileSync(join(repoDir, filePath), after);

  const remote = saveProject(owner, {
    repoUrl: 'https://github.com/example/other-repo', fullName: 'example/other-repo',
    sourceKind: 'github', provider: 'github', branch: 'stable', sourceSha: 'a'.repeat(40),
  });
  const workspace = { detectedRemoteUrl: repoUrl, detectedProvider: 'gitee', branch: 'main', headSha };
  await t.test('终端从临时配置读取令牌，服务端确认读写权限', async () => {
    const identity = await cli(repoDir, ['whoami'], 'GET /api/cli');
    assert.partialDeepStrictEqual(identity, { activeToken: { id: token.id, scopes: ['read', 'sync'] } });
  });

  await t.test('同步后本地工作区与原远端仓库共存', async () => {
    assert.equal(getLocalWorkspace(owner), null);
    await cli(root, ['sync', 'local', repoDir], 'POST import-local-repo');
    assert.partialDeepStrictEqual(getLocalWorkspace(owner), workspace);
    assert.deepEqual(getRemoteProject(owner), remote);
  });

  const task = bridgeIssueToLocal(owner, {
    repoUrl, issueNumber: 29, issueTitle: '更新版本号', relatedPaths: [filePath],
  });
  const activeBridge = { id: task.id, issueNumber: 29, status: 'active' };
  for (const args of [['bridge', 'status'], ['status']]) {
    await t.test(`${args.join(' ')} 使用令牌读取本地工作区与当前 Issue`, async () => {
      const status = await cli(repoDir, args, 'GET /api/cli');
      assert.partialDeepStrictEqual(status, { localProject: workspace, activeBridge });
    });
  }

  await t.test('应用接单操作后本地 Git 已切换至修复分支', async () => {
    assert.equal(git('branch', '--show-current'), 'main');
    await cli(repoDir, ['bridge', 'checkout', '--apply']);
    assert.equal(git('branch', '--show-current'), 'fix/issue-29');
  });

  await t.test('推送读取远端基准，生成未验证草稿并更新同一桥接任务', async () => {
    assert.equal(listDrafts(owner).length, 0);
    const result = await cli(repoDir, ['bridge', 'push'], 'POST bridge-promote', '读取 Gitee 仓库详情', '读取 Gitee 分支提交');
    const drafts = listDrafts(owner);
    assert.equal(drafts.length, 1);
    assert.partialDeepStrictEqual(result, { targetRepoUrl: repoUrl, baseSha: remoteSha, draftIds: [drafts[0].id] });
    assert.partialDeepStrictEqual(drafts[0], {
      kind: 'file', status: 'draft', repoUrl, branch: targetBranch, baseSha: remoteSha,
      path: filePath, before, content: after,
      source: {
        type: 'local-bridge', verified: false, bridgeTaskId: task.id, issueNumber: 29,
        localBranch: 'fix/issue-29', localHeadSha: headSha,
      },
    });
    assert.partialDeepStrictEqual(getActiveBridgeTask(owner), { ...activeBridge, status: 'promoted' });
  });
});
