import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { after, before, mock, test } from 'node:test';
import type { DesktopRuntimeStatus, RepoCareDesktopApi } from '@/contracts/desktop';
import { db } from '@/server/audit/store';
import { emailDb } from '@/server/auth/email';
import { authenticateCliBearer } from '@/server/cli/store';
import { authDb, hash, saveGithubAccount } from '@/server/github/connection';
import {
  buildLocalWorkspaceRepoUrl,
  cleanupDesktopBridge,
  ensureDesktopBridge,
  importLocalRepositoryToDesktop,
  isOwnerClaimedByAccount,
  resolveDesktopSessionOwner,
  resolveLoginSessionOwner,
  syncDesktopBridgeSession,
} from '../../desktop/bridge-helper';
import {
  ALLOWED_FRONTEND_ROUTES,
  MAX_CLIPBOARD_CHARS,
  buildProtocolClientArgs,
  buildSplashDataUrl,
  classifyMainWindowNavigation,
  classifyOAuthWindowNavigation,
  evaluateCrashProtection,
  extractProtocolPathFromArgv,
  isAllowedFrontendPathname,
  isValidClipboardText,
  removeOwnedBridgeFileSync,
  resolveCliLaunchCommand,
  resolveProtocolLinkPath,
  shouldExecuteWindowsTaskkill,
} from '../../desktop/protocol-guard.mjs';

const webUrl = 'http://127.0.0.1:3210';
const root = mkdtempSync(join(tmpdir(), 'repocare-desktop-hardening-'));
const settings = {
  REPOCARE_DB_PATH: join(root, 'hardening.sqlite'),
  REPOCARE_MASTER_KEY: randomBytes(32).toString('hex'),
  REPOCARE_DESKTOP_BRIDGE_PATH: join(root, 'desktop-bridge.json'),
  REPOCARE_DESKTOP_OWNER_PATH: join(root, 'desktop-owner.json'),
};
const env: NodeJS.ProcessEnv = { ...process.env, ...settings };
const previous = Object.entries(settings).map(([key]) => [key, process.env[key]] as const);
const fetchGuard = mock.method(globalThis, 'fetch', () => {
  throw new Error('桌面加固单测禁止发起外部网络请求');
});

before(() => {
  Object.assign(process.env, settings);
});

after(() => {
  try {
    if (existsSync(settings.REPOCARE_DB_PATH)) db().close();
    rmSync(root, { recursive: true, force: true });
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fetchGuard.mock.restore();
  }
  assert.equal(fetchGuard.mock.callCount(), 0, '桌面加固测试必须全程离线运行');
});

test('repocare://open 白名单放行合法页面并阻断 /api/*、路径穿越与参数注入', () => {
  for (const route of ALLOWED_FRONTEND_ROUTES) {
    assert.equal(isAllowedFrontendPathname(route), true, `应允许合法前端路由 ${route}`);
    const encoded = encodeURIComponent(`${route}?from=cli#top`);
    assert.equal(resolveProtocolLinkPath(`repocare://open?path=${encoded}`), `${route}?from=cli#top`);
  }

  assert.equal(resolveProtocolLinkPath('repocare://open?path=%2Fdocs%2Farchitecture%3Ftab%3D1'), '/docs/architecture?tab=1');
  assert.equal(resolveProtocolLinkPath('repocare://chat'), '/chat');
  assert.equal(resolveProtocolLinkPath('repocare://studio'), '/studio');
  assert.equal(resolveProtocolLinkPath('repocare://zone?target=local'), '/local');
  assert.equal(resolveProtocolLinkPath('repocare://zone?target=remote'), '/overview');
  assert.equal(resolveProtocolLinkPath('repocare://flip', { getFlippedPath: () => '/overview' }), '/overview');

  const blockedPaths = [
    '/api/health',
    '/api/auth/github',
    '/api/workbench',
    '/docs/search-index',
    '/docs/source/architecture',
    '/_next/static/chunk.js',
    '/unknown-route',
    '//evil.example/phish',
    '/docs/../api/cli',
    '/chat\\..\\api',
    '/chat\u0000',
  ];
  for (const bad of blockedPaths) {
    assert.equal(
      resolveProtocolLinkPath(`repocare://open?path=${encodeURIComponent(bad)}`),
      undefined,
      `必须拦截非法或非页面路径：${bad}`,
    );
  }

  assert.equal(resolveProtocolLinkPath('repocare://user:pass@chat'), undefined);
  assert.equal(resolveProtocolLinkPath('repocare://chat:8080'), undefined);

  const clientArgs = buildProtocolClientArgs('desktop/main.mjs');
  assert.equal(clientArgs.length, 2);
  assert.equal(clientArgs[0], resolve('desktop/main.mjs'));
  assert.equal(clientArgs[1], '--', 'Windows defaultApp 协议注册末尾必须追加 -- 防止参数注入');

  const extracted = extractProtocolPathFromArgv(['electron.exe', 'desktop/main.mjs', '--', 'repocare://open?path=%2Flocal']);
  assert.equal(extracted, '/local');
});

test('主窗口与 GitHub OAuth 模态子窗口导航守卫分类准确无死锁', () => {
  const splashUrl = buildSplashDataUrl('dark');
  assert.match(decodeURIComponent(splashUrl), /正在启动 RepoCare 本地守护引擎…/);
  assert.match(decodeURIComponent(splashUrl), /prefers-reduced-motion:\s*reduce/);

  assert.deepEqual(
    classifyMainWindowNavigation(splashUrl, webUrl, { splashUrl }),
    { action: 'allow' },
  );
  assert.deepEqual(
    classifyMainWindowNavigation(`${webUrl}/overview?tab=risks`, webUrl, { splashUrl }),
    { action: 'allow' },
  );
  assert.deepEqual(
    classifyMainWindowNavigation(`${webUrl}/api/auth/github?write=1`, webUrl),
    { action: 'oauth-modal', url: `${webUrl}/api/auth/github?write=1` },
  );
  assert.deepEqual(
    classifyMainWindowNavigation('https://github.com/login/oauth/authorize?client_id=abc&state=xyz', webUrl),
    { action: 'oauth-modal', url: 'https://github.com/login/oauth/authorize?client_id=abc&state=xyz' },
  );
  assert.deepEqual(
    classifyMainWindowNavigation('https://github.com/vercel/next.js/issues/42', webUrl),
    { action: 'open-external', url: 'https://github.com/vercel/next.js/issues/42' },
  );
  assert.deepEqual(
    classifyMainWindowNavigation('data:text/html,<h1>untrusted</h1>', webUrl, { splashUrl }),
    { action: 'block' },
  );
  assert.deepEqual(
    classifyMainWindowNavigation('file:///C:/Windows/System32/drivers/etc/hosts', webUrl),
    { action: 'block' },
  );

  // OAuth 模态子窗口内导航分类
  assert.deepEqual(
    classifyOAuthWindowNavigation(`${webUrl}/api/auth/github?write=1`, webUrl),
    { action: 'allow' },
  );
  assert.deepEqual(
    classifyOAuthWindowNavigation('https://github.com/login?return_to=%2Flogin%2Foauth%2Fauthorize', webUrl),
    { action: 'allow' },
  );
  assert.deepEqual(
    classifyOAuthWindowNavigation(`${webUrl}/api/auth/github/callback?code=123&state=456`, webUrl),
    { action: 'allow' },
  );
  assert.deepEqual(
    classifyOAuthWindowNavigation(`${webUrl}/workspace`, webUrl),
    { action: 'complete-oauth', targetPath: '/workspace' },
  );
  assert.deepEqual(
    classifyOAuthWindowNavigation('https://docs.github.com/en/site-policy/github-terms', webUrl),
    { action: 'open-external', url: 'https://docs.github.com/en/site-policy/github-terms' },
  );
});

test('Windows 进程树清理判断、30s 连续崩溃熔断、剪贴板上限与桥接直删逻辑', () => {
  // 即使包装进程自身已异常退出 (exitCode !== null)，只要有 PID 仍须执行 taskkill /T /F 清理孙进程
  assert.equal(shouldExecuteWindowsTaskkill({ pid: 43210, exitCode: 1, signalCode: null }), true);
  assert.equal(shouldExecuteWindowsTaskkill({ pid: 43210, exitCode: null, signalCode: 'SIGTERM' }), true);
  assert.equal(shouldExecuteWindowsTaskkill({ pid: undefined, exitCode: 1 }), false);
  assert.equal(shouldExecuteWindowsTaskkill(null), false);

  // 30 秒内连续崩溃保护：前 5 次指数退避，第 6 次触发熔断
  let history: number[] = [];
  const t0 = 1_000_000;
  const expectedDelays = [1000, 2000, 4000, 8000, 15000];
  for (let i = 0; i < 5; i++) {
    const step = evaluateCrashProtection(history, t0 + i * 2000);
    assert.equal(step.tripped, false);
    assert.equal(step.delayMs, expectedDelays[i]);
    history = step.recentCrashes;
  }
  const sixth = evaluateCrashProtection(history, t0 + 12_000);
  assert.equal(sixth.tripped, true, '30 秒内第 6 次崩溃必须触发熔断暂停');

  // 超过 30 秒窗口后恢复正常退避计数
  const recovered = evaluateCrashProtection(history, t0 + 45_000);
  assert.equal(recovered.tripped, false);
  assert.equal(recovered.delayMs, 1000);

  // 剪贴板 1_048_576 字符上限
  assert.equal(isValidClipboardText('RepoCare'), true);
  assert.equal(isValidClipboardText('a'.repeat(MAX_CLIPBOARD_CHARS)), true);
  assert.equal(isValidClipboardText('a'.repeat(MAX_CLIPBOARD_CHARS + 1)), false);
  assert.equal(isValidClipboardText(null), false);

  // 同步直接删除桥接文件（不拉起 tsx 子进程）
  const tempBridge = join(root, 'direct-cleanup-bridge.json');
  writeFileSync(tempBridge, JSON.stringify({ pid: 888888, owner: randomUUID() }));
  assert.equal(removeOwnedBridgeFileSync(tempBridge, process.pid), false, '不得误删其他 PID 的桥接文件');
  assert.equal(existsSync(tempBridge), true);
  assert.equal(removeOwnedBridgeFileSync(tempBridge, 888888), true);
  assert.equal(existsSync(tempBridge), false);

  // 智能 CLI 启动命令检测与兜底
  const emptyBinDir = join(root, 'empty-bin');
  mkdirSync(emptyBinDir, { recursive: true });
  assert.equal(resolveCliLaunchCommand({ PATH: emptyBinDir }, 'win32'), 'npm run repocare');

  const populatedBinDir = join(root, 'populated-bin');
  mkdirSync(populatedBinDir, { recursive: true });
  const fakeBin = join(populatedBinDir, process.platform === 'win32' ? 'repocare.cmd' : 'repocare');
  writeFileSync(fakeBin, '@echo off\r\n');
  if (process.platform !== 'win32') chmodSync(fakeBin, 0o755);
  assert.equal(
    resolveCliLaunchCommand({ PATH: `${emptyBinDir}${delimiter}${populatedBinDir}` }, process.platform),
    'repocare',
  );
});

test('Preload 隔离桥接完整暴露 onRuntimeChange、onWorkspaceSync 与剪贴板限长拦截', async () => {
  const ipcEmitter = new EventEmitter();
  const invokedCalls: Array<{ channel: string; args: unknown[] }> = [];
  let exposedName = '';
  let exposedApi: RepoCareDesktopApi | undefined;

  const mockElectron = {
    contextBridge: {
      exposeInMainWorld(name: string, api: RepoCareDesktopApi) {
        exposedName = name;
        exposedApi = api;
      },
    },
    ipcRenderer: {
      invoke(channel: string, ...args: unknown[]) {
        invokedCalls.push({ channel, args });
        return Promise.resolve(true);
      },
      on(channel: string, listener: (...args: unknown[]) => void) {
        ipcEmitter.on(channel, listener);
      },
      removeListener(channel: string, listener: (...args: unknown[]) => void) {
        ipcEmitter.removeListener(channel, listener);
      },
    },
  };

  const moduleLoader = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    _cache: Record<string, unknown>;
  };
  const originalLoad = moduleLoader._load;
  const preloadPath = resolve('desktop/preload.cjs');
  delete moduleLoader._cache[preloadPath];

  moduleLoader._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') return mockElectron;
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    moduleLoader._load(preloadPath, null, false);
  } finally {
    moduleLoader._load = originalLoad;
  }

  assert.equal(exposedName, 'repocareDesktop');
  assert.ok(exposedApi);
  assert.equal(Object.isFrozen(exposedApi), true);
  assert.equal(typeof exposedApi.onRuntimeChange, 'function');
  assert.equal(typeof exposedApi.onWorkspaceSync, 'function');

  const receivedStatuses: DesktopRuntimeStatus[] = [];
  const offRuntime = exposedApi.onRuntimeChange!((snapshot) => {
    receivedStatuses.push(snapshot);
  });
  const sampleStatus: DesktopRuntimeStatus = {
    isDesktop: true,
    appVersion: '0.4.0',
    platform: 'win32',
    pid: process.pid,
    webUrl,
    bridgePath: settings.REPOCARE_DESKTOP_BRIDGE_PATH,
    tokenPrefix: 'rc_cli_1234',
    shortcut: 'CommandOrControl+Shift+R',
    protocol: 'repocare://',
    activeOwner: randomUUID(),
    fullscreen: true,
    maximized: false,
    workers: { web: true, audit: true, agent: true, repro: false },
  };
  ipcEmitter.emit('desktop:runtime-change', {}, sampleStatus);
  assert.equal(receivedStatuses.length, 1);
  assert.equal(receivedStatuses[0].fullscreen, true);
  assert.equal(receivedStatuses[0].activeOwner, sampleStatus.activeOwner);
  offRuntime();
  ipcEmitter.emit('desktop:runtime-change', {}, sampleStatus);
  assert.equal(receivedStatuses.length, 1, '取消订阅后不应再收到 runtime-change 事件');

  let syncCount = 0;
  const offSync = exposedApi.onWorkspaceSync!(() => {
    syncCount += 1;
  });
  ipcEmitter.emit('desktop:workspace-sync', {});
  assert.equal(syncCount, 1);
  offSync();
  ipcEmitter.emit('desktop:workspace-sync', {});
  assert.equal(syncCount, 1, '取消订阅后不应再收到 workspace-sync 事件');

  const oversized = await exposedApi.copyText('x'.repeat(MAX_CLIPBOARD_CHARS + 1));
  assert.equal(oversized, false);
  assert.equal(invokedCalls.some(call => call.channel === 'desktop:copy-text'), false, '超长文本应在 Preload 直接拦截');
});

test('纯中文与特殊字符本地仓库生成唯一 SHA-256 后缀 URL 并完成原生导入', async () => {
  assert.equal(
    buildLocalWorkspaceRepoUrl('repocare-desktop', join(root, 'repocare-desktop')),
    'https://github.com/local-workspace/repocare-desktop',
  );

  const dashUrl = buildLocalWorkspaceRepoUrl('----', join(root, 'dashes'));
  assert.doesNotMatch(dashUrl, /\/-+$/, '全横杠名称不得退化为 ----');
  assert.match(dashUrl, /^https:\/\/github\.com\/local-workspace\/repo-[a-f0-9]{8}$/);

  const cnRepoA = join(root, 'group-a', '开源维护工作台');
  const cnRepoB = join(root, 'group-b', '开源维护工作台');
  const urlA = buildLocalWorkspaceRepoUrl('开源维护工作台', cnRepoA);
  const urlB = buildLocalWorkspaceRepoUrl('开源维护工作台', cnRepoB);
  assert.match(urlA, /^https:\/\/github\.com\/local-workspace\/repo-[a-f0-9]{8}$/);
  assert.match(urlB, /^https:\/\/github\.com\/local-workspace\/repo-[a-f0-9]{8}$/);
  assert.notEqual(urlA, urlB, '不同目录下的同名纯中文仓库必须生成互不碰撞的虚拟 URL');

  mkdirSync(cnRepoA, { recursive: true });
  execFileSync('git', ['init', '--initial-branch=main', '--template='], { cwd: cnRepoA, windowsHide: true });
  writeFileSync(join(cnRepoA, 'package.json'), JSON.stringify({ name: 'cn-demo', version: '1.0.0' }));
  writeFileSync(join(cnRepoA, 'README.md'), '# 中文目录导入验证\n');

  const imported = await importLocalRepositoryToDesktop({ owner: randomUUID(), directory: cnRepoA });
  assert.equal(imported.canceled, false);
  assert.equal(imported.repoUrl, urlA);
  assert.ok(imported.auditRunId);
});

test('窗口会话登录切换、CLI 令牌重签与登出后已占用匿名 UUID 自动轮换闭环', () => {
  // 1. 初始匿名启动
  const initialBridge = ensureDesktopBridge({ webUrl, pid: process.pid, env });
  const initialAnonOwner = initialBridge.owner;
  assert.equal(isOwnerClaimedByAccount(initialAnonOwner), false);
  assert.equal(authenticateCliBearer(`Bearer ${initialBridge.plainToken}`)?.owner, initialAnonOwner);

  // 2. 用户使用 GitHub 登录，原匿名 owner 被该 GitHub 账号领养绑定
  const githubSessionToken = saveGithubAccount('99887766', 'octocat-finalist', 'gho_mock_token', true, initialAnonOwner);
  assert.equal(resolveLoginSessionOwner(githubSessionToken), initialAnonOwner);
  assert.equal(isOwnerClaimedByAccount(initialAnonOwner), true, '匿名 UUID 已被 GitHub 账户绑定占用');

  const syncedGithub = syncDesktopBridgeSession({
    webUrl,
    pid: process.pid,
    loginToken: githubSessionToken,
    env,
  });
  assert.equal(syncedGithub.authenticated, true);
  assert.equal(syncedGithub.record.owner, initialAnonOwner);
  assert.equal(syncedGithub.reissued, false, 'owner 未变且令牌有效时应幂等复用现有桥接记录');

  // 3. 切换到另一个邮箱账户登录，验证桥接 owner 与 CLI Bearer 令牌实时跟随切换，旧令牌被吊销
  const emailOwner = randomUUID();
  const emailLoginToken = randomBytes(32).toString('hex');
  const database = emailDb();
  database
    .prepare('INSERT INTO email_accounts (email, owner, name, password, verified) VALUES (?, ?, ?, ?, 1)')
    .run('finalist@example.com', emailOwner, 'Finalist', '00:00');
  database
    .prepare('INSERT INTO login_sessions (hash, owner, expires) VALUES (?, ?, ?)')
    .run(hash(emailLoginToken), emailOwner, Date.now() + 60_000);

  assert.equal(isOwnerClaimedByAccount(emailOwner), true);
  const syncedEmail = syncDesktopBridgeSession({
    webUrl,
    pid: process.pid,
    loginToken: emailLoginToken,
    env,
  });
  assert.equal(syncedEmail.authenticated, true);
  assert.equal(syncedEmail.reissued, true);
  assert.equal(syncedEmail.record.owner, emailOwner);
  assert.equal(authenticateCliBearer(`Bearer ${initialBridge.plainToken}`), null, '切换账号后旧桌面桥接令牌必须吊销');
  assert.equal(authenticateCliBearer(`Bearer ${syncedEmail.record.plainToken}`)?.owner, emailOwner);

  // 4. 用户退出登录（无 loginToken）：原 desktop-owner.json 中的 initialAnonOwner 已被 GitHub 账号占用，必须自动轮换全新匿名 UUID
  authDb().prepare('DELETE FROM login_sessions WHERE hash = ?').run(hash(emailLoginToken));
  const afterLogout = syncDesktopBridgeSession({
    webUrl,
    pid: process.pid,
    env,
  });
  assert.equal(afterLogout.authenticated, false);
  assert.equal(afterLogout.rotatedAnonymous, true, '已被账号占用的匿名 UUID 在登出后必须自动轮换');
  assert.notEqual(afterLogout.record.owner, initialAnonOwner);
  assert.notEqual(afterLogout.record.owner, emailOwner);
  assert.equal(isOwnerClaimedByAccount(afterLogout.record.owner), false);

  const persistedOwnerFile = JSON.parse(readFileSync(settings.REPOCARE_DESKTOP_OWNER_PATH, 'utf8')) as { owner: string };
  assert.equal(persistedOwnerFile.owner, afterLogout.record.owner);
  assert.equal(resolveDesktopSessionOwner({ env }).owner, afterLogout.record.owner);
  assert.equal(authenticateCliBearer(`Bearer ${afterLogout.record.plainToken}`)?.owner, afterLogout.record.owner);

  assert.equal(cleanupDesktopBridge(process.pid, env), true);
});

test('bridge-helper CLI 子命令 init-bridge、sync-session、resolve-owner 与 cleanup-bridge 端到端契约验证', () => {
  const tsxCli = resolve('node_modules/tsx/dist/cli.mjs');
  const helperFile = resolve('desktop/bridge-helper.ts');
  const runCliHelper = (args: string[]) => {
    const output = execFileSync(process.execPath, [tsxCli, helperFile, ...args], {
      cwd: resolve('.'),
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    return JSON.parse(output.trim());
  };

  const initRecord = runCliHelper(['init-bridge', '--web-url', webUrl, '--pid', String(process.pid), '--version', '0.4.0']);
  assert.equal(initRecord.pid, process.pid);
  assert.equal(initRecord.webUrl, webUrl);
  assert.equal(initRecord.appVersion, '0.4.0');

  const resolvedAnon = runCliHelper(['resolve-owner']);
  assert.equal(resolvedAnon.owner, initRecord.owner);
  assert.equal(resolvedAnon.authenticated, false);

  const syncedSame = runCliHelper(['sync-session', '--web-url', webUrl, '--pid', String(process.pid), '--version', '0.4.0']);
  assert.equal(syncedSame.record.owner, initRecord.owner);
  assert.equal(syncedSame.reissued, false);

  const cleaned = runCliHelper(['cleanup-bridge', '--pid', String(process.pid)]);
  assert.equal(cleaned.cleaned, true);
});

test('主进程关键安全配置与高分屏双倍率图标契约静态回归校验', () => {
  const mainSource = readFileSync(resolve('desktop/main.mjs'), 'utf8');
  assert.match(mainSource, /loadEnvConfig\(root\)/, '启动前应通过 @next/env 加载 .env.local');
  assert.match(mainSource, /REPOCARE_APP_URL:\s*explicitAppUrl\s*\|\|\s*webUrl/, '应向子进程环境注入桌面端 webUrl 作为默认 OAuth 应用地址');
  assert.match(mainSource, /REPOCARE_PARENT_WATCH:\s*'1'/, '应注入父子生命线环境变量 REPOCARE_PARENT_WATCH');
  assert.match(mainSource, /\['pipe',\s*'inherit',\s*'inherit'\]/, 'supervise 应使用 pipe stdin 维护内核级生命线');
  assert.match(mainSource, /setPermissionRequestHandler/, '应注册默认会话权限请求拦截');
  assert.match(mainSource, /setPermissionCheckHandler/, '应注册默认会话权限检查拦截');
  assert.match(mainSource, /will-attach-webview/, '应拦截 webview 挂载');
  assert.match(mainSource, /scaleFactor:\s*1\.0/, '托盘图标应提供 1.0x 16x16 缩放帧');
  assert.match(mainSource, /scaleFactor:\s*2\.0/, '托盘图标应提供 2.0x 32x32 高分屏缩放帧');
});
