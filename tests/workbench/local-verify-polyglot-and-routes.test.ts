import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { NextRequest } from 'next/server';

const tempDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'repocare-polyglot-routes-')));
const environment = {
  REPOCARE_DB_PATH: join(tempDirectory, 'workbench.sqlite'),
  REPOCARE_AI_PROVIDER: '',
  GIT_CONFIG_GLOBAL: join(tempDirectory, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file',
  GIT_TERMINAL_PROMPT: '0',
};
const inheritedGitKeys = ['NODE_TEST_CONTEXT', ...Object.keys(process.env).filter(key => /^GIT_/i.test(key))];
const previousEnvironment = new Map([...inheritedGitKeys, ...Object.keys(environment)].map(key => [key, process.env[key]]));
const offline = mock.method(globalThis, 'fetch', () => assert.fail('多语言探测与本机路由测试不得访问公网'));

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function writeFiles(root: string, files: Record<string, string>) {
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

test('双版验证器自动探测 Go / Rust 项目并严格阻断高危运行器参数，支持历史记录回查', async () => {
  const {
    discoverLocalVerificationPlan,
    executeLocalPairedVerification,
    listRecentLocalVerifications,
  } = await import('../../src/server/local/paired-verification');

  // 1. Go 模块探测
  const goRepo = mkdtempSync(join(tempDirectory, 'go-repo-'));
  git(goRepo, 'init', '--initial-branch=main', '--template=');
  git(goRepo, 'config', 'user.name', 'Go Tester');
  git(goRepo, 'config', 'user.email', 'go@example.test');
  writeFiles(goRepo, {
    'go.mod': 'module example.com/calc\n\ngo 1.22\n',
    'pkg/calc/calc.go': 'package calc\nfunc Add(a, b int) int { return a + b }\n',
    'pkg/calc/calc_test.go': 'package calc\nimport "testing"\nfunc TestAdd(t *testing.T) {}\n',
  });
  git(goRepo, 'add', '.');
  git(goRepo, 'commit', '-m', 'feat: init go module');

  const goPlan = discoverLocalVerificationPlan(goRepo, ['pkg/calc/calc.go']);
  assert.equal(goPlan.available, true);
  assert.ok(goPlan.candidates.some(c => c.ecosystem === 'go' && c.framework === 'go-test' && c.command === 'go test ./...'));
  assert.ok(goPlan.candidates.some(c => c.command === 'go test ./pkg/calc'));

  // 2. Rust Cargo 模块探测
  const rustRepo = mkdtempSync(join(tempDirectory, 'rust-repo-'));
  git(rustRepo, 'init', '--initial-branch=main', '--template=');
  git(rustRepo, 'config', 'user.name', 'Rust Tester');
  git(rustRepo, 'config', 'user.email', 'rust@example.test');
  writeFiles(rustRepo, {
    'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
    'src/lib.rs': 'pub fn double(x: i32) -> i32 { x * 2 }\n#[cfg(test)]\nmod tests { #[test] fn it_works() {} }\n',
    'tests/api_smoke.rs': '#[test]\nfn smoke() { assert_eq!(2 + 2, 4); }\n',
  });
  git(rustRepo, 'add', '.');
  git(rustRepo, 'commit', '-m', 'feat: init cargo crate');

  const rustPlan = discoverLocalVerificationPlan(rustRepo, ['src/lib.rs']);
  assert.equal(rustPlan.available, true);
  assert.ok(rustPlan.candidates.some(c => c.ecosystem === 'rust' && c.framework === 'cargo-test' && c.command === 'cargo test'));
  assert.ok(rustPlan.candidates.some(c => c.command === 'cargo test --test api_smoke'));

  // 3. 恶意运行器标志必须在派生进程前立即阻断
  const dangerousCommands = [
    'go test -exec /bin/sh ./...',
    'go test -toolexec evil ./...',
    'go test -overlay hack.json ./...',
    'go test ../outside',
    'cargo test --config build.rustc="evil"',
    'cargo test --manifest-path ../Cargo.toml',
    'cargo test -Z unstable-options',
    'go test ./...; whoami',
  ];
  for (const cmd of dangerousCommands) {
    await assert.rejects(
      () => executeLocalPairedVerification('owner-sec', goRepo, { targetCommand: cmd }),
      /不在|禁止|元字符|安全/,
      `应当阻断高危命令: ${cmd}`,
    );
  }

  // 4. Node 仓库执行两次双版对照，验证 listRecentLocalVerifications 逆序返回历史记录
  const nodeRepo = mkdtempSync(join(tempDirectory, 'node-hist-repo-'));
  git(nodeRepo, 'init', '--initial-branch=main', '--template=');
  git(nodeRepo, 'config', 'user.name', 'Node Tester');
  git(nodeRepo, 'config', 'user.email', 'node@example.test');
  writeFiles(nodeRepo, {
    'package.json': JSON.stringify({ name: 'hist', private: true }),
    'src/val.mjs': 'export const val = 10;\n',
    'tests/val.test.mjs': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { val } from '../src/val.mjs';\ntest('positive', () => assert.ok(val > 0));\n",
  });
  git(nodeRepo, 'add', '.');
  git(nodeRepo, 'commit', '-m', 'init node repo');

  writeFileSync(join(nodeRepo, 'src/val.mjs'), 'export const val = 20;\n');
  const firstRun = await executeLocalPairedVerification('owner-hist', nodeRepo, {
    targetCommand: 'node --test tests/val.test.mjs',
  });
  writeFileSync(join(nodeRepo, 'src/val.mjs'), 'export const val = 30;\n');
  const secondRun = await executeLocalPairedVerification('owner-hist', nodeRepo, {
    targetCommand: 'node --test tests/val.test.mjs',
  });

  const history = listRecentLocalVerifications('owner-hist', nodeRepo, 5);
  assert.equal(history.length, 2);
  assert.equal(history[0].id, secondRun.id);
  assert.equal(history[1].id, firstRun.id);
});

test('新增本地主控台 API 路由强制拦截跨站请求与公网来源，并在回环会话下正确工作，同时 CLI local 子命令可用', async () => {
  const { connectLocalDirectory } = await import('../../src/server/local/bridge-service');
  const gitRoute = await import('../../src/app/api/workbench/local/git/route');
  const commitsRoute = await import('../../src/app/api/workbench/local/commits/route');
  const pulseRoute = await import('../../src/app/api/workbench/local/pulse/route');
  const aiRoute = await import('../../src/app/api/workbench/local/ai/route');
  const { runCli } = await import('../../src/cli/index');

  const owner = '77777777-7777-4777-8777-777777777777';
  const cookie = `repocare_audit_session=${owner}`;
  const repo = mkdtempSync(join(tempDirectory, 'route-repo-'));
  git(repo, 'init', '--initial-branch=main', '--template=');
  git(repo, 'config', 'user.name', 'Route QA');
  git(repo, 'config', 'user.email', 'route@example.test');
  writeFiles(repo, {
    '.gitignore': 'node_modules/\n.env\n',
    'src/hello.ts': 'export const msg = "hi";\n',
  });
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'feat: init route repo');

  await connectLocalDirectory(owner, repo);
  writeFileSync(join(repo, 'src/hello.ts'), 'export const msg = "updated";\n');

  // 1. 跨站 Origin 必须返回 403
  for (const [url, handler, payload] of [
    ['http://127.0.0.1:3000/api/workbench/local/git', gitRoute.POST, { action: 'stage-files', all: true }],
    ['http://127.0.0.1:3000/api/workbench/local/pulse', pulseRoute.POST, { action: 'resync-index' }],
    ['http://127.0.0.1:3000/api/workbench/local/ai', aiRoute.POST, { action: 'draft-commit' }],
  ] as const) {
    const csrfReq = new NextRequest(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
        Cookie: cookie,
      },
      body: JSON.stringify(payload),
    });
    const res = await handler(csrfReq);
    assert.equal(res.status, 403);
  }

  // 2. 非回环公网域名访问宿主机工作树必须被拒绝
  const remoteReq = new NextRequest('https://repocare.example.org/api/workbench/local/git', {
    headers: { Host: 'repocare.example.org', Cookie: cookie },
  });
  const remoteRes = await gitRoute.GET(remoteReq);
  assert.equal(remoteRes.status, 403);

  // 3. 合法本机回环请求全链路成功
  const gitGetRes = await gitRoute.GET(
    new NextRequest('http://127.0.0.1:3000/api/workbench/local/git', { headers: { Cookie: cookie } }),
  );
  assert.equal(gitGetRes.status, 200);
  const gitGetBody = (await gitGetRes.json()) as { overview: { currentBranch: string } };
  assert.equal(gitGetBody.overview.currentBranch, 'main');

  const stageRes = await gitRoute.POST(
    new NextRequest('http://127.0.0.1:3000/api/workbench/local/git', {
      method: 'POST',
      headers: {
        Host: '127.0.0.1:3000',
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:3000',
        Cookie: cookie,
      },
      body: JSON.stringify({ action: 'stage-files', paths: ['src/hello.ts'] }),
    }),
  );
  assert.equal(stageRes.status, 200);

  const pulseGetRes = await pulseRoute.GET(
    new NextRequest('http://127.0.0.1:3000/api/workbench/local/pulse', {
      headers: { Host: '127.0.0.1:3000', Cookie: cookie },
    }),
  );
  assert.equal(pulseGetRes.status, 200);
  const pulseBody = (await pulseGetRes.json()) as { pulse: { engineeringGate: { readyForPr: boolean } } };
  assert.equal(pulseBody.pulse.engineeringGate.readyForPr, true);

  const aiDraftRes = await aiRoute.POST(
    new NextRequest('http://127.0.0.1:3000/api/workbench/local/ai', {
      method: 'POST',
      headers: {
        Host: '127.0.0.1:3000',
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:3000',
        Cookie: cookie,
      },
      body: JSON.stringify({ action: 'draft-commit', preferredType: 'feat' }),
    }),
  );
  assert.equal(aiDraftRes.status, 200);
  const aiBody = (await aiDraftRes.json()) as { draft: { subject: string } };
  assert.match(aiBody.draft.subject, /^feat\(/);

  const commitsRes = await commitsRoute.GET(
    new NextRequest('http://127.0.0.1:3000/api/workbench/local/commits?limit=5', { headers: { Cookie: cookie } }),
  );
  assert.equal(commitsRes.status, 200);
  const commitsBody = (await commitsRes.json()) as { mounted: boolean; commits: Array<{ subject: string }> };
  assert.equal(commitsBody.mounted, true);
  assert.equal(commitsBody.commits.length, 1);

  const unmountedCommitsRes = await commitsRoute.GET(
    new NextRequest('http://127.0.0.1:3000/api/workbench/local/commits?limit=5', {
      headers: { Cookie: 'repocare_audit_session=88888888-8888-4888-8888-888888888888' },
    }),
  );
  assert.equal(unmountedCommitsRes.status, 200);
  const unmountedBody = (await unmountedCommitsRes.json()) as { mounted: boolean; commits: unknown[] };
  assert.equal(unmountedBody.mounted, false);
  assert.deepEqual(unmountedBody.commits, []);

  // 4. 验证 CLI `repocare local status --json`、`commit-draft`、未知子命令报错与 `--help`
  const outLines: string[] = [];
  const code1 = await runCli(['local', 'status', repo, '--json'], {
    cwd: repo,
    env: process.env,
    stdout: line => outLines.push(line),
    stderr: () => {},
  });
  assert.equal(code1, 0);
  const cliStatus = JSON.parse(outLines.join('\n')) as { stagedCount: number };
  assert.equal(cliStatus.stagedCount, 1);

  const commitLines: string[] = [];
  const code2 = await runCli(['local', 'commit-draft', repo, '--type', 'fix'], {
    cwd: repo,
    env: process.env,
    stdout: line => commitLines.push(line),
    stderr: () => {},
  });
  assert.equal(code2, 0);
  assert.match(commitLines.join('\n'), /^fix\(/);

  const unknownErrLines: string[] = [];
  const codeUnknown = await runCli(['local', 'stats'], {
    cwd: repo,
    env: process.env,
    stdout: () => {},
    stderr: line => unknownErrLines.push(line),
  });
  assert.equal(codeUnknown, 2);
  assert.ok(unknownErrLines.join('\n').includes('未知的 local 子命令'));

  const helpLines: string[] = [];
  const codeHelp = await runCli(['local', '--help'], {
    cwd: repo,
    env: process.env,
    stdout: line => helpLines.push(line),
    stderr: () => {},
  });
  assert.equal(codeHelp, 0);
  assert.ok(helpLines.join('\n').includes('repocare local'));

  // 5. 验证服务端 POST /api/workbench/local/git commit 的工程门禁阻断与回归硬阻断（不可通过取消勾选绕过）
  const verifyRoute = await import('../../src/app/api/workbench/local/verify/route');
  const { executeLocalPairedVerification } = await import('../../src/server/local/paired-verification');
  writeFiles(repo, {
    'src/calc.mjs': 'export function add(a, b) { return a + b; }\n',
    'tests/calc.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/calc.mjs';\ntest('add', () => assert.equal(add(1, 2), 3));\n",
  });
  git(repo, 'add', 'src/calc.mjs', 'tests/calc.test.mjs');
  git(repo, 'commit', '-m', 'feat: add calc test');

  // 门禁阻断：写入完整合并冲突块，服务端拒绝提交
  writeFileSync(join(repo, 'src/hello.ts'), '<<<<<<< HEAD\nexport const msg = "a";\n=======\nexport const msg = "b";\n>>>>>>> feature\n');
  const gateBlockedCommitRes = await gitRoute.POST(
    new NextRequest('http://127.0.0.1:3000/api/workbench/local/git', {
      method: 'POST',
      headers: {
        Host: '127.0.0.1:3000',
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:3000',
        Cookie: cookie,
      },
      body: JSON.stringify({ action: 'commit', message: 'fix: conflict commit', paths: ['src/hello.ts'] }),
    }),
  );
  assert.equal(gateBlockedCommitRes.status, 400);
  writeFileSync(join(repo, 'src/hello.ts'), 'export const msg = "updated";\n');

  // 回归硬阻断：破坏 add 产生 regressed，随后不传 localVerificationId 且传 forceOverrideGate: true，服务端仍强制阻断
  writeFileSync(join(repo, 'src/calc.mjs'), 'export function add(a, b) { return a - b; }\n');
  const regressedRec = await executeLocalPairedVerification(owner, repo, {
    targetCommand: 'node --test tests/calc.test.mjs',
  });
  assert.equal(regressedRec.regressed, true);

  const verifyGetBefore = await verifyRoute.GET(
    new NextRequest('http://127.0.0.1:3000/api/workbench/local/verify', {
      headers: { Host: '127.0.0.1:3000', Cookie: cookie },
    }),
  );
  assert.equal(verifyGetBefore.status, 200);
  const verifyBodyBefore = (await verifyGetBefore.json()) as { latestRecord: { matchesCurrentWorktree?: boolean } | null };
  assert.equal(verifyBodyBefore.latestRecord?.matchesCurrentWorktree, true);

  const regressedCommitRes = await gitRoute.POST(
    new NextRequest('http://127.0.0.1:3000/api/workbench/local/git', {
      method: 'POST',
      headers: {
        Host: '127.0.0.1:3000',
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:3000',
        Cookie: cookie,
      },
      body: JSON.stringify({ action: 'commit', message: 'fix: bypass regression', paths: ['src/calc.mjs'], forceOverrideGate: true }),
    }),
  );
  assert.equal(regressedCommitRes.status, 400);

  // 修改代码后 GET /verify 的 matchesCurrentWorktree 立刻变为 false
  writeFileSync(join(repo, 'src/calc.mjs'), 'export function add(a, b) { return a + b + 0; }\n');
  const verifyGetAfter = await verifyRoute.GET(
    new NextRequest('http://127.0.0.1:3000/api/workbench/local/verify', {
      headers: { Host: '127.0.0.1:3000', Cookie: cookie },
    }),
  );
  const verifyBodyAfter = (await verifyGetAfter.json()) as { latestRecord: { matchesCurrentWorktree?: boolean } | null };
  assert.equal(verifyBodyAfter.latestRecord?.matchesCurrentWorktree, false);
});
