import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { AssistantMessage } from '@mariozechner/pi-ai';
import { NextRequest } from 'next/server';
import { BRIDGE_MAX_FILES, type WorkbenchSyncDigest } from '../../src/contracts/cli-bridge';
import type { StudioStreamEvent } from '../../src/contracts/studio';

const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'repocare-backend-sec-sync-')));
const dbPath = join(tempRoot, 'workbench.sqlite');

const testEnv: Record<string, string> = {
  REPOCARE_DB_PATH: dbPath,
  REPOCARE_MASTER_KEY: randomBytes(32).toString('hex'),
  REPOCARE_ALLOW_LOCAL_WORKSPACE: 'false',
  REPOCARE_REQUIRE_LOGIN: 'false',
  REPOCARE_GITEE_TOKEN: '',
  REPOCARE_GITHUB_TOKEN: '',
  GITHUB_CLIENT_ID: 'test-gh-client-id',
  GITHUB_CLIENT_SECRET: 'test-gh-secret-do-not-leak',
  SMTP_PASSWORD: 'test-smtp-secret-do-not-leak',
  GIT_CONFIG_GLOBAL: join(tempRoot, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_TERMINAL_PROMPT: '0',
};

const inheritedGitKeys = Object.keys(process.env).filter(k => /^GIT_/i.test(k));
const savedEnv = new Map<string, string | undefined>(
  [
    ...inheritedGitKeys,
    ...Object.keys(testEnv),
    'NODE_ENV',
    'NODE_TEST_CONTEXT',
    'REPOCARE_APP_URL',
    'REPOCARE_ALLOW_LOCAL_MCP',
    'REPOCARE_TRUST_PROXY',
  ].map(k => [k, process.env[k]]),
);

before(() => {
  for (const key of inheritedGitKeys) delete process.env[key];
  Object.assign(process.env, testEnv);
  writeFileSync(testEnv.GIT_CONFIG_GLOBAL, '[core]\n\tautocrlf = false\n');
});

after(async () => {
  try {
    if (existsSync(dbPath)) {
      const { db } = await import('../../src/server/audit/store');
      db().close();
    }
  } finally {
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function createGitRepo(folderName: string, files: Record<string, string> = { 'README.md': '# Demo\n' }) {
  const repoDir = join(tempRoot, folderName);
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, 'init', '--initial-branch=main', '--template=');
  git(repoDir, 'config', 'user.name', 'RepoCare Test');
  git(repoDir, 'config', 'user.email', 'qa@example.test');
  git(repoDir, 'config', 'core.autocrlf', 'false');
  for (const [relPath, content] of Object.entries(files)) {
    const target = join(repoDir, relPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
  git(repoDir, 'add', '--', '.');
  git(repoDir, 'commit', '-m', 'initial commit');
  return repoDir;
}

describe('后端安全守卫、多进程并发、Gitee 双平台网关与三端协同回归测试', { concurrency: false }, () => {
  test('1. 统一本机访问守卫拒绝私网网段、代理转发伪造与无 Origin 写请求', async () => {
    const { isLocalLoopbackHeaders, allowsLocalWorkspaceRequest } = await import('../../src/server/local/access-guard');
    const localRoute = await import('../../src/app/api/workbench/local/route');
    const repoDir = createGitRepo('guard-repo');

    // 私网与链路本地网段一律拒绝
    for (const privateIp of ['10.0.0.1', '172.16.0.5', '192.168.1.8', '169.254.10.2', 'fc00::1', 'fe80::1']) {
      assert.equal(isLocalLoopbackHeaders(new Headers({ host: '127.0.0.1:3000', 'x-forwarded-for': privateIp })), false);
      assert.equal(isLocalLoopbackHeaders(new Headers({ host: '127.0.0.1:3000', 'x-real-ip': privateIp })), false);
    }
    assert.equal(
      isLocalLoopbackHeaders(new Headers({ host: '127.0.0.1:3000', 'x-forwarded-host': '192.168.1.8:3000' })),
      false,
    );
    assert.equal(
      isLocalLoopbackHeaders(new Headers({ host: '127.0.0.1:3000', forwarded: 'for=192.168.1.8;proto=http' })),
      false,
    );
    assert.equal(
      isLocalLoopbackHeaders(new Headers({ host: '127.0.0.1:3000', forwarded: 'for=127.0.0.1;host=127.0.0.1:3000;proto=http' })),
      true,
    );

    const mutableEnv = process.env as Record<string, string | undefined>;
    const prevNodeEnv = mutableEnv.NODE_ENV;
    mutableEnv.NODE_ENV = 'production';
    try {
      // 模拟局域网 curl -H "Host: 127.0.0.1:3000" 无 Origin 伪造请求
      const spoofedReq = new NextRequest('http://127.0.0.1:3000/api/workbench/local', {
        method: 'POST',
        headers: { host: '127.0.0.1:3000', 'content-type': 'application/json' },
        body: JSON.stringify({ directory: repoDir }),
      });
      assert.equal(allowsLocalWorkspaceRequest(spoofedReq), false);
      const deniedRes = await localRoute.POST(spoofedReq);
      assert.equal(deniedRes.status, 403);

      // 携带同源 Origin 时允许挂载
      const validReq = new NextRequest('http://127.0.0.1:3000/api/workbench/local', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ directory: repoDir }),
      });
      const okRes = await localRoute.POST(validReq);
      assert.equal(okRes.status, 200);
    } finally {
      if (prevNodeEnv === undefined) delete mutableEnv.NODE_ENV;
      else mutableEnv.NODE_ENV = prevNodeEnv;
    }

    // 确认已彻底移除 NODE_ENV === 'test' 豁免后门：即使测试环境下无 Origin 的写请求也必须被拒绝
    const testEnvSpoofedReq = new NextRequest('http://127.0.0.1:3000/api/workbench/local', {
      method: 'POST',
      headers: { host: '127.0.0.1:3000', 'content-type': 'application/json' },
      body: JSON.stringify({ directory: repoDir }),
    });
    assert.equal(allowsLocalWorkspaceRequest(testEnvSpoofedReq), false);
  });

  test('2. 中文目录名虚拟 repoUrl 防碰撞与 Windows 盘符大小写兼容受控写盘', async () => {
    const { buildLocalWorkspaceRepoUrl } = await import('../../src/server/local/git-tree');
    const { writeControlledLocalFile } = await import('../../src/server/local/controlled-write');

    assert.equal(buildLocalWorkspaceRepoUrl('repocare-core', 'C:\\work\\repocare-core'), 'https://github.com/local-workspace/repocare-core');
    const urlA = buildLocalWorkspaceRepoUrl('测试项目', 'C:\\workspace-a\\测试项目');
    const urlB = buildLocalWorkspaceRepoUrl('测试项目', 'C:\\workspace-b\\测试项目');
    assert.notEqual(urlA, urlB, '不同路径下的同名纯中文目录不得发生虚拟 URL 碰撞');
    assert.match(urlA, /^https:\/\/github\.com\/local-workspace\/repo-[0-9a-f]{8}$/);

    // Windows 盘符大小写归一化一致性
    assert.equal(
      buildLocalWorkspaceRepoUrl('AIC示例项目', 'C:\\Users\\developer\\AIC示例项目'),
      buildLocalWorkspaceRepoUrl('AIC示例项目', 'c:/Users/developer/AIC示例项目'),
    );
    assert.match(buildLocalWorkspaceRepoUrl('AIC示例项目', 'c:/Users/developer/AIC示例项目'), /\/local-workspace\/AIC-[0-9a-f]{8}$/);

    const repoDir = createGitRepo('盘符测试仓库', { 'src/app.ts': 'export const v = 1;\n' });
    const flippedCaseRoot = /^[A-Za-z]:\\/.test(repoDir)
      ? (repoDir[0] === repoDir[0].toUpperCase() ? repoDir[0].toLowerCase() : repoDir[0].toUpperCase()) + repoDir.slice(1)
      : repoDir;

    const created = writeControlledLocalFile(flippedCaseRoot, {
      path: 'src/nested/new-file.ts',
      content: 'export const ok = true;\n',
      source: 'studio-patch',
    });
    assert.equal(created.action, 'created');
    assert.equal(readFileSync(join(repoDir, 'src/nested/new-file.ts'), 'utf8'), 'export const ok = true;\n');
  });

  test('3. 本机双版对照隔离服务端敏感环境变量并拒绝代码注入参数标志', async t => {
    const { executeLocalPairedVerification } = await import('../../src/server/local/paired-verification');
    const repoDir = createGitRepo('paired-sec-repo', {
      'src/calc.mjs': 'export const check = () => true;\n',
      'tests/env.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "test('isolated subprocess env', () => {",
        "  assert.equal(process.env.GITHUB_CLIENT_SECRET, undefined);",
        "  assert.equal(process.env.REPOCARE_MASTER_KEY, undefined);",
        "  assert.equal(process.env.SMTP_PASSWORD, undefined);",
        "  assert.equal(process.env.NODE_ENV, 'test');",
        "  assert.equal(process.env.CI, '1');",
        "  assert.equal(process.env.GIT_TERMINAL_PROMPT, '0');",
        '});',
        '',
      ].join('\n'),
    });
    writeFileSync(join(repoDir, 'src/calc.mjs'), 'export const check = () => Boolean(1);\n');

    for (const dangerousCmd of [
      'node --test --eval "process.exit(0)" tests/env.test.mjs',
      'node --test -e "1" tests/env.test.mjs',
      'node --test --require ./ preload.js tests/env.test.mjs',
      'node --test --import ./hook.mjs tests/env.test.mjs',
      'node --test --env-file=.env tests/env.test.mjs',
      'npx vitest run -c evil.config.ts tests/env.test.mjs',
      'pytest --import-mode=importlib tests/test_demo.py',
      'npm test -- --eval=1',
    ]) {
      await assert.rejects(
        () => executeLocalPairedVerification('sec-owner', repoDir, { targetCommand: dangerousCmd }, t.signal),
        /白名单|不允许|危险参数/,
        `必须拦截危险标志命令: ${dangerousCmd}`,
      );
    }

    const prevNodeTestCtx = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    try {
      const record = await executeLocalPairedVerification(
        'sec-owner',
        repoDir,
        { targetCommand: 'node --test tests/env.test.mjs' },
        t.signal,
      );
      assert.equal(record.verdict, 'regression-clean', record.verdictDetail);
      assert.equal(record.baselineSteps[0]?.ok, true);
      assert.equal(record.candidateSteps[0]?.ok, true);
    } finally {
      if (prevNodeTestCtx !== undefined) process.env.NODE_TEST_CONTEXT = prevNodeTestCtx;
    }
  });

  test('4. Gitee Issue AI 分诊、PR 审查上下文网关及 GitHub OAuth 动态回环源适配', async t => {
    const { saveProject, saveConnection } = await import('../../src/server/workbench/store').then(async m => ({
      ...m,
      ...(await import('../../src/server/models/store')),
    }));
    const { POST: triagePost } = await import('../../src/app/api/workbench/triage/route');
    const { GET: reviewGet } = await import('../../src/app/api/workbench/review/route');
    const { oauthConfig } = await import('../../src/server/github/oauth');

    // 验证 OAuth 动态回环端口推导与防 Host 毒化
    const prevAppUrl = process.env.REPOCARE_APP_URL;
    delete process.env.REPOCARE_APP_URL;
    try {
      const desktopReq = new NextRequest('http://127.0.0.1:3210/api/auth/github', {
        headers: { host: '127.0.0.1:3210' },
      });
      const desktopOauth = oauthConfig(desktopReq);
      assert.equal(desktopOauth.origin, 'http://127.0.0.1:3210');
      assert.equal(desktopOauth.callback, 'http://127.0.0.1:3210/api/auth/github/callback');

      const poisonedReq = new NextRequest('http://evil.attacker.example/api/auth/github', {
        headers: { host: 'evil.attacker.example' },
      });
      const safeFallback = oauthConfig(poisonedReq);
      assert.equal(safeFallback.origin, 'http://127.0.0.1:3000');
    } finally {
      if (prevAppUrl !== undefined) process.env.REPOCARE_APP_URL = prevAppUrl;
    }

    // 验证 Gitee Issue 分诊与 Gitee PR Review Context
    const owner = randomUUID();
    const giteeRepoUrl = 'https://gitee.com/openatom/demo-service';
    saveProject(owner, {
      repoUrl: giteeRepoUrl,
      fullName: 'openatom/demo-service',
      branch: 'master',
      sourceKind: 'gitee',
      provider: 'gitee',
    });
    saveConnection(owner, {
      name: 'MockTriageLLM',
      provider: 'custom',
      protocol: 'openai-completions',
      baseUrl: 'https://llm.example.test/v1',
      modelId: 'mock-model',
      apiKey: 'mock-key',
      keyAction: 'replace',
    });

    const { listGiteeItemsPage } = await import('../../src/server/gitee/api');
    const headSha = 'a'.repeat(40);
    const baseSha = 'b'.repeat(40);

    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === 'https://gitee.com') {
        if (url.pathname === '/api/v5/repos/openatom/demo-service/issues' && url.searchParams.get('page') === '1') {
          return Response.json([
            {
              number: 'I9ABC1',
              title: '分页参数为空时报错 500',
              body: '访问 /api/items?page= 时抛出异常，期望返回第 1 页列表，Node 24 Windows 11。',
              state: 'open',
              updated_at: '2026-11-29T10:00:00Z',
              user: { login: 'reporter' },
              labels: [{ name: 'bug' }],
            },
          ]);
        }
        if (url.pathname === '/api/v5/repos/openatom/demo-service/issues/I9ABC1') {
          return Response.json({
            number: 'I9ABC1',
            title: '分页参数为空时报错 500',
            body: '访问 /api/items?page= 时抛出异常，期望返回第 1 页列表，Node 24 Windows 11。',
            state: 'open',
            updated_at: '2026-11-29T10:00:00Z',
            user: { login: 'reporter' },
            labels: [{ name: 'bug' }],
          });
        }
        if (url.pathname === '/api/v5/repos/openatom/demo-service/issues/I9ABC1/comments') {
          return Response.json([]);
        }
        if (url.pathname === '/api/v5/repos/openatom/demo-service/pulls/7') {
          return Response.json({
            number: 7,
            title: 'fix: 兜底空分页参数',
            body: '修复空 page 参数解析',
            state: 'open',
            updated_at: '2026-11-29T11:00:00Z',
            user: { login: 'contributor' },
            head: { sha: headSha, ref: 'fix/page' },
            base: { sha: baseSha, ref: 'master' },
            changed_files: 1,
            labels: [],
          });
        }
        if (url.pathname === '/api/v5/repos/openatom/demo-service/pulls/7/files') {
          return Response.json([
            {
              filename: 'src/items.ts',
              status: 'modified',
              additions: 2,
              deletions: 1,
              patch: '@@ -1,2 +1,3 @@\n-const page = Number(q.page);\n+const page = Math.max(1, Number(q.page || 1));\n return page;',
            },
          ]);
        }
      }
      throw new Error(`未预期的远端请求: ${url.href}`);
    });

    const sdk = await import('@mariozechner/pi-ai');
    const originalProvider = sdk.getApiProvider('openai-completions')!;
    const triagePayload = {
      category: 'bug',
      priority: 'high',
      confidence: 'high',
      needsMoreInfo: false,
      language: 'zh-CN',
      titleZh: '分页参数为空时返回 500 错误',
      summaryZh: '空分页参数未做数值兜底导致接口报错。',
      bodyZh: '访问空 page 参数触发异常。',
      actualBehavior: '返回 500 异常',
      expectedBehavior: '默认回退第 1 页',
      environment: 'Node 24, Windows 11',
      providedInformation: ['接口路径', '运行环境'],
      missingInformation: [],
      suggestedLabels: ['bug'],
      suggestedAction: 'investigate',
      commentsZh: [],
    };
    const mockStream = () => {
      const message: AssistantMessage = {
        role: 'assistant',
        api: 'openai-completions',
        provider: 'custom',
        model: 'mock-model',
        stopReason: 'stop',
        timestamp: Date.now(),
        content: [{ type: 'text', text: JSON.stringify(triagePayload) }],
        usage: { input: 12, output: 24, cacheRead: 0, cacheWrite: 0, totalTokens: 36, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = sdk.createAssistantMessageEventStream();
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end(message);
      return stream;
    };
    sdk.registerApiProvider({ api: 'openai-completions', stream: mockStream, streamSimple: mockStream });

    try {
      const page = await listGiteeItemsPage(owner, giteeRepoUrl, 'issues', 1);
      const mappedIssueNumber = page.items[0]!.number;

      const triageRes = await triagePost(
        new NextRequest('http://127.0.0.1:3000/api/workbench/triage', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3000',
            origin: 'http://127.0.0.1:3000',
            'content-type': 'application/json',
            cookie: `repocare_audit_session=${owner}`,
          },
          body: JSON.stringify({ action: 'analyze', number: mappedIssueNumber }),
        }),
      );
      assert.equal(triageRes.status, 200);
      const triageJson = await triageRes.json();
      assert.equal(triageJson.triage.category, 'bug');
      assert.equal(triageJson.triage.repoUrl, giteeRepoUrl);

      const prCtxRes = await reviewGet(
        new NextRequest('http://127.0.0.1:3000/api/workbench/review?number=7&context=1', {
          headers: { cookie: `repocare_audit_session=${owner}` },
        }),
      );
      assert.equal(prCtxRes.status, 200);
      const prCtxJson = await prCtxRes.json();
      assert.equal(prCtxJson.item.headSha, headSha);
      assert.equal(prCtxJson.item.baseSha, baseSha);
      assert.equal(prCtxJson.item.checksAvailable, false);
      assert.equal(prCtxJson.item.files.length, 1);
    } finally {
      sdk.registerApiProvider(originalProvider);
    }
  });

  test('5. 三端协同：20 文件桥接、宿主机真实路径保留、双域 Studio 切换、originalCode 补丁、邮箱回退与 SSE 同步流', async t => {
    const { proxy } = await import('../../src/proxy');
    const { issueCliToken, authenticateCliBearer } = await import('../../src/server/cli/store');
    const { emailDb, login, passwordHash } = await import('../../src/server/auth/email');
    const { GET: sessionGet } = await import('../../src/app/api/auth/session/route');
    const { POST: cliPost } = await import('../../src/app/api/cli/route');
    const { POST: desktopChatPost } = await import('../../src/app/api/workbench/desktop-chat/route');
    const { GET: studioGet } = await import('../../src/app/api/workbench/studio/route');
    const { POST: studioStreamPost } = await import('../../src/app/api/workbench/studio/stream/route');
    const { GET: syncStreamGet, getWorkbenchSyncDigest } = await import('../../src/app/api/workbench/stream/route');
    const { getLocalWorkspace } = await import('../../src/server/local/bridge-service');
    const { getStudioProject, saveProject, createDraft } = await import('../../src/server/workbench/store');
    const { saveConnection } = await import('../../src/server/models/store');

    // 5a. 邮箱账户登录领养匿名工作区 + session 回退邮箱摘要 + REQUIRE_LOGIN 下 CLI 令牌归属校验
    const guestOwner = randomUUID();
    saveProject(guestOwner, {
      repoUrl: 'https://github.com/example/guest-repo',
      fullName: 'example/guest-repo',
      branch: 'main',
      sourceKind: 'github',
      provider: 'github',
      sourceSha: 'c'.repeat(40),
    });

    const verifiedOwner = randomUUID();
    emailDb()
      .prepare('INSERT INTO email_accounts VALUES (?, ?, ?, ?, 1)')
      .run('maintainer@example.test', verifiedOwner, '开源维护者', await passwordHash('StrongPass123!'));
    const loginSessionToken = await login('maintainer@example.test', 'StrongPass123!', guestOwner);

    const sessionRes = await sessionGet(
      new NextRequest('http://127.0.0.1:3000/api/auth/session', {
        headers: { cookie: `repocare_login=${loginSessionToken}` },
      }),
    );
    const sessionJson = await sessionRes.json();
    assert.equal(sessionJson.signedIn, true);
    assert.deepEqual(sessionJson.account, { login: '开源维护者', canWrite: false });
    assert.equal(getStudioProject(verifiedOwner, 'remote')?.fullName, 'example/guest-repo');

    const { plainToken: anonCliToken } = issueCliToken(randomUUID(), { label: 'anon', scopes: ['read', 'sync'] });
    const { plainToken: userCliToken } = issueCliToken(verifiedOwner, { label: 'verified', scopes: ['read', 'sync'] });

    process.env.REPOCARE_REQUIRE_LOGIN = 'true';
    try {
      // proxy 拦截未登录 /chat 与 /local，放行带 rc_cli_ 前缀的 /api/cli 与 /api/mcp
      assert.equal(proxy(new NextRequest('http://127.0.0.1:3000/chat')).status, 307);
      assert.equal(proxy(new NextRequest('http://127.0.0.1:3000/local')).status, 307);
      assert.equal(
        proxy(
          new NextRequest('http://127.0.0.1:3000/api/cli', {
            headers: { authorization: `Bearer ${userCliToken}` },
          }),
        ).status,
        200,
      );
      assert.equal(authenticateCliBearer(`Bearer ${anonCliToken}`), null, '开启登录门禁时必须拒绝匿名会话签发的令牌');
      assert.equal(authenticateCliBearer(`Bearer ${userCliToken}`)?.owner, verifiedOwner);
    } finally {
      process.env.REPOCARE_REQUIRE_LOGIN = 'false';
    }

    // 5b. 同机回环 CLI import-local-repo 保留真实宿主机 rootPath，远程转发不覆写已挂载真实目录
    const realLocalRepo = createGitRepo('synergy-local-repo', { 'src/index.ts': 'export const localReady = 1;\n' });
    const importRes = await cliPost(
      new NextRequest('http://127.0.0.1:3000/api/cli', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          authorization: `Bearer ${userCliToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'import-local-repo',
          repoName: 'synergy-local-repo',
          localRootPath: realLocalRepo,
          branch: 'main',
          commitSha: 'd'.repeat(40),
          checks: [],
          files: [{ path: 'src/index.ts', content: 'export const localReady = 1;\n' }],
        }),
      }),
    );
    assert.equal(importRes.status, 200);
    assert.equal(getLocalWorkspace(verifiedOwner)?.rootPath, realLocalRepo);

    // 来自外网转发的远程同步不得把已挂载的真实宿主机 rootPath 篡改为攻击路径或覆盖为快照占位符
    const remoteSyncRes = await cliPost(
      new NextRequest('http://127.0.0.1:3000/api/cli', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          'x-forwarded-for': '203.0.113.77',
          authorization: `Bearer ${userCliToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'import-local-repo',
          repoName: 'synergy-local-repo',
          localRootPath: tempRoot,
          branch: 'main',
          commitSha: 'd'.repeat(40),
          checks: [],
          files: [{ path: 'src/index.ts', content: 'export const localReady = 1;\n' }],
        }),
      }),
    );
    assert.equal(remoteSyncRes.status, 200);
    assert.equal(getLocalWorkspace(verifiedOwner)?.rootPath, realLocalRepo);

    // 5c. CLI bridge-promote 支持 20 个文件（BRIDGE_MAX_FILES）
    const targetRemote = 'https://github.com/example/target-20';
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/repos/example/target-20') {
        return Response.json({ full_name: 'example/target-20', default_branch: 'main', private: false });
      }
      if (url.pathname === '/repos/example/target-20/commits') {
        return Response.json([{ sha: 'e'.repeat(40) }]);
      }
      throw new Error(`Unexpected fetch: ${url.href}`);
    });

    const twentyFiles = Array.from({ length: BRIDGE_MAX_FILES }, (_, idx) => ({
      path: `src/mod-${idx + 1}.ts`,
      beforeContent: `export const m${idx} = 0;\n`,
      afterContent: `export const m${idx} = 1;\n`,
      securityScore: 100,
      securityPassed: true,
    }));
    const promote20Res = await cliPost(
      new NextRequest('http://127.0.0.1:3000/api/cli', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          authorization: `Bearer ${userCliToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'bridge-promote',
          repoName: 'synergy-local-repo',
          localBranch: 'main',
          localHeadSha: 'd'.repeat(40),
          targetRepoUrl: targetRemote,
          files: twentyFiles,
        }),
      }),
    );
    assert.equal(promote20Res.status, 200);
    const promote20Json = await promote20Res.json();
    assert.equal(promote20Json.draftIds.length, 20);

    // 超过 20 个文件（21 个）应被拒绝返回 400
    const promote21Res = await cliPost(
      new NextRequest('http://127.0.0.1:3000/api/cli', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          authorization: `Bearer ${userCliToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          action: 'bridge-promote',
          repoName: 'synergy-local-repo',
          localBranch: 'main',
          localHeadSha: 'd'.repeat(40),
          targetRepoUrl: targetRemote,
          files: [...twentyFiles, { path: 'src/mod-21.ts', beforeContent: '', afterContent: 'export const extra = 1;\n', securityScore: 100, securityPassed: true }],
        }),
      }),
    );
    assert.equal(promote21Res.status, 400);

    // 5d. Desktop connect-sample 保持 sourceKind: 'sample' 且不删本地工作树 + Studio 双域切换 + originalCode
    const cookieHeader = `repocare_login=${loginSessionToken}`;
    const sampleRes = await desktopChatPost(
      new NextRequest('http://127.0.0.1:3000/api/workbench/desktop-chat', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ action: 'connect-sample', sampleId: 'nextjs-taskhub' }),
      }),
    );
    assert.equal(sampleRes.status, 200);
    const sampleJson = await sampleRes.json();
    assert.equal(sampleJson.project.sourceKind, 'local');
    assert.equal(getLocalWorkspace(verifiedOwner)?.rootPath, realLocalRepo, '连接演练工程不得清除已挂载的本机工作树');

    const localStudioCtx = await (
      await studioGet(
        new NextRequest('http://127.0.0.1:3000/api/workbench/studio?zone=local', {
          headers: { host: '127.0.0.1:3000', cookie: cookieHeader },
        }),
      )
    ).json();
    assert.equal(localStudioCtx.activeZone, 'local');
    assert.equal(localStudioCtx.project.sourceKind, 'local');
    assert.ok(localStudioCtx.availableProjects?.local);
    assert.ok(localStudioCtx.availableProjects?.remote);

    const remoteStudioCtx = await (
      await studioGet(
        new NextRequest('http://127.0.0.1:3000/api/workbench/studio?zone=remote', {
          headers: { host: '127.0.0.1:3000', cookie: cookieHeader },
        }),
      )
    ).json();
    assert.equal(remoteStudioCtx.activeZone, 'remote');
    assert.equal(remoteStudioCtx.project.sourceKind, 'local');

    // Studio code-review 在 remote 演练工程上仅针对选中目标生成补丁并附带 originalCode
    const reviewStreamRes = await studioStreamPost(
      new NextRequest('http://127.0.0.1:3000/api/workbench/studio/stream', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          mode: 'code-review',
          zone: 'remote',
          selectedPath: 'src/app/api/tasks/route.ts',
          prompt: '审查分页上限',
          preferLocalEngine: true,
        }),
      }),
    );
    assert.equal(reviewStreamRes.status, 200);
    const streamEvents = (await reviewStreamRes.text())
      .split('\n\n')
      .filter(b => b.startsWith('data: '))
      .map(b => JSON.parse(b.slice(6)) as StudioStreamEvent);
    const reviewArtifact = streamEvents.find(
      (e): e is Extract<StudioStreamEvent, { type: 'artifact' }> => e.type === 'artifact',
    )?.artifact;
    assert.ok(reviewArtifact);
    assert.equal(reviewArtifact.patchedFilePath, 'src/app/api/tasks/route.ts');
    assert.ok(reviewArtifact.patchedCode?.includes('Math.min(100'));
    assert.ok(reviewArtifact.originalCode?.includes('export async function GET'));
    assert.notEqual(reviewArtifact.originalCode, reviewArtifact.patchedCode);

    // Desktop free-chat 在云端连接报错时先发降级说明 stage 事件，再平滑切换本地确定性引擎
    saveConnection(
      verifiedOwner,
      {
        name: 'UnreachableCloud',
        provider: 'custom',
        protocol: 'openai-completions',
        baseUrl: 'https://unreachable.example.test/v1',
        modelId: 'cloud-x',
        apiKey: 'broken-key',
        keyAction: 'replace',
      },
      undefined,
      undefined,
      { makeDefault: true },
    );
    const chatRes = await desktopChatPost(
      new NextRequest('http://127.0.0.1:3000/api/workbench/desktop-chat', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          cookie: cookieHeader,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ prompt: '探讨模块化架构分层设计', posture: 'architecture' }),
      }),
    );
    const chatEvents = (await chatRes.text())
      .split('\n\n')
      .filter(b => b.startsWith('data: '))
      .map(b => JSON.parse(b.slice(6)) as StudioStreamEvent);
    assert.ok(
      chatEvents.some(e => e.type === 'stage' && /本地确定性引擎/.test(e.label)),
      '云端模型异常时应先发送切换本地确定性引擎的 stage 事件',
    );
    assert.ok(chatEvents.some(e => e.type === 'done' && e.mode === 'local-engine'));

    // 5e. /api/workbench/stream ?once=1 与 SSE 实时增量推送
    const onceRes = await syncStreamGet(
      new NextRequest('http://127.0.0.1:3000/api/workbench/stream?once=1', {
        headers: { authorization: `Bearer ${userCliToken}` },
      }),
    );
    assert.equal(onceRes.status, 200);
    const initialDigest = (await onceRes.json()) as WorkbenchSyncDigest;
    assert.equal(initialDigest.localRootPath, realLocalRepo);
    assert.equal(initialDigest.revision, getWorkbenchSyncDigest(verifiedOwner).revision);

    const abortController = new AbortController();
    const sseRes = syncStreamGet(
      new NextRequest('http://127.0.0.1:3000/api/workbench/stream', {
        headers: { authorization: `Bearer ${userCliToken}` },
        signal: abortController.signal,
      }),
    );
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
    const reader = sseRes.body!.getReader();
    const decoder = new TextEncoder();
    void decoder;
    const textDecoder = new TextDecoder();

    const firstChunk = await reader.read();
    const firstFrame = textDecoder.decode(firstChunk.value);
    assert.match(firstFrame, /^event: sync\ndata: /);
    const frame1Digest = JSON.parse(firstFrame.replace(/^event: sync\ndata: /, '').trim()) as WorkbenchSyncDigest;
    assert.equal(frame1Digest.revision, initialDigest.revision);

    // 写入一份新草稿触发 revision 变更，等待 2s 轮询推送第二帧
    createDraft(verifiedOwner, {
      kind: 'file',
      repoUrl: targetRemote,
      branch: 'main',
      baseSha: 'e'.repeat(40),
      path: 'README.md',
      before: '',
      content: '# Synced\n',
      title: 'SSE 联动草稿',
    });
    const secondChunk = await reader.read();
    const secondFrame = textDecoder.decode(secondChunk.value);
    assert.match(secondFrame, /^event: sync\ndata: /);
    const frame2Digest = JSON.parse(secondFrame.replace(/^event: sync\ndata: /, '').trim()) as WorkbenchSyncDigest;
    assert.notEqual(frame2Digest.revision, frame1Digest.revision);
    assert.equal(frame2Digest.activeDraftCount, frame1Digest.activeDraftCount + 1);
    abortController.abort();
    await reader.cancel();
  });

  test('6. SQLite WAL/busy_timeout 与嵌套事务防重入、MCP Bearer 鉴权及回环 SSRF 门控', async () => {
    const { db, createRun } = await import('../../src/server/audit/store');
    const { saveConnection } = await import('../../src/server/models/store');
    const { workbenchTransaction } = await import('../../src/server/workbench/store');
    const { issueCliToken } = await import('../../src/server/cli/store');
    const { POST: mcpPost } = await import('../../src/app/api/mcp/route');
    const { validateMcpEndpointUrl } = await import('../../src/server/mcp/registry');

    const journalMode = db().prepare('PRAGMA journal_mode').get() as { journal_mode?: string };
    const busyTimeout = db().prepare('PRAGMA busy_timeout').get() as { timeout?: number };
    assert.equal(String(journalMode.journal_mode || '').toLowerCase(), 'wal');
    assert.equal(Number(busyTimeout.timeout), 15000);

    // 在外层事务开启期间调用 createRun 与 saveConnection 不应发生 cannot start a transaction within a transaction
    const txOwner = randomUUID();
    const nestedResult = workbenchTransaction(() => {
      const run = createRun(txOwner, 'https://github.com/example/nested-tx');
      const conn = saveConnection(txOwner, {
        name: 'NestedConn',
        provider: 'openai',
        protocol: 'openai-completions',
        baseUrl: 'https://api.openai.com/v1',
        modelId: 'gpt-4o-mini',
        apiKey: 'sk-test-nested',
        keyAction: 'replace',
      });
      return { runId: run.id, connId: conn.id };
    });
    assert.ok(nestedResult.runId);
    assert.ok(nestedResult.connId);

    // MCP 支持 Authorization: Bearer rc_cli_... 鉴权（无需浏览器同源头，跨站头也不拦截合法 CLI 令牌）
    const { plainToken } = issueCliToken(txOwner, { label: 'mcp-cli', scopes: ['read'] });
    const mcpBearerRes = await mcpPost(
      new NextRequest('http://127.0.0.1:3000/api/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${plainToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' }),
      }),
    );
    assert.equal(mcpBearerRes.status, 200);
    const mcpJson = await mcpBearerRes.json();
    assert.ok(Array.isArray(mcpJson.result.tools) && mcpJson.result.tools.length >= 5);

    const mcpBadBearerRes = await mcpPost(
      new NextRequest('http://127.0.0.1:3000/api/mcp', {
        method: 'POST',
        headers: {
          authorization: 'Bearer rc_cli_invalid',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'tools/list' }),
      }),
    );
    assert.equal(mcpBadBearerRes.status, 401);

    // MCP 回环地址 SSRF 门控：生产环境下未开启 REPOCARE_ALLOW_LOCAL_MCP=true 时拒绝 localhost / 127.0.0.1 / [::1]
    const mutableEnv = process.env as Record<string, string | undefined>;
    const prevEnv = mutableEnv.NODE_ENV;
    const prevAllowMcp = mutableEnv.REPOCARE_ALLOW_LOCAL_MCP;
    try {
      mutableEnv.NODE_ENV = 'production';
      delete mutableEnv.REPOCARE_ALLOW_LOCAL_MCP;
      for (const localUrl of ['http://127.0.0.1:8080', 'http://localhost:8080', 'http://[::1]:8080', 'https://127.0.0.1:8443']) {
        assert.throws(() => validateMcpEndpointUrl(localUrl), /不允许/);
      }
      mutableEnv.REPOCARE_ALLOW_LOCAL_MCP = 'true';
      assert.equal(validateMcpEndpointUrl('http://127.0.0.1:8080/mcp'), 'http://127.0.0.1:8080/mcp');
    } finally {
      if (prevEnv === undefined) delete mutableEnv.NODE_ENV;
      else mutableEnv.NODE_ENV = prevEnv;
      if (prevAllowMcp === undefined) delete mutableEnv.REPOCARE_ALLOW_LOCAL_MCP;
      else mutableEnv.REPOCARE_ALLOW_LOCAL_MCP = prevAllowMcp;
    }
  });
});
