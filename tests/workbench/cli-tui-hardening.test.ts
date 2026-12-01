import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import type { StreamFn } from '@mariozechner/pi-agent-core';
import type { AssistantMessage } from '@mariozechner/pi-ai';
import { buildGlobalHelp, runCli } from '../../src/cli/index';
import { cliApiRequest, parseCliArgs, resolveWebEndpoint, writeCliConfig } from '../../src/cli/context';
import { scanTarget } from '../../src/cli/commands/scan';
import { applyActionToLineBuffer, parseTerminalKeyChunk } from '../../src/cli/tui/keymap';
import { resolveEffectiveCliConnection } from '../../src/cli/tui/model-hub';
import { runRepoCarePiCliAgent } from '../../src/cli/tui/pi-cli-agent';
import { buildRepoCarePiSystemPrompt, isConversationalOrIdeationPrompt } from '../../src/cli/tui/pi-cli-prompt';
import {
  renderComposerBlock, renderFullscreenFrame, renderSingleEntryLines, stringDisplayWidth,
} from '../../src/cli/tui/theme';
import type { TuiRenderViewState } from '../../src/cli/tui/types';
import { runShellPassthroughAsync } from '../../src/cli/tui/workspace-intel';
import { BRIDGE_MAX_FILES, type CliCommandContext } from '../../src/contracts/cli-bridge';

const projectRoot = resolve(__dirname, '../..');

function tempDir(t: TestContext, prefix = 'repocare-hardening-') {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function makeViewState(overrides: Partial<TuiRenderViewState> = {}): TuiRenderViewState {
  return {
    rendererMode: 'fullscreen',
    width: 120,
    height: 24,
    version: '0.4.0',
    activeZone: 'local',
    posture: 'explain',
    taskMode: 'chat',
    effort: 'medium',
    modelPreference: 'local',
    activeModelLabel: '本地引擎',
    pairedSource: 'offline',
    git: {
      isGitRepo: true,
      repoName: 'demo-repo',
      rootDir: 'demo-repo',
      branch: 'main',
      shortSha: '1a2b3c4',
      stagedCount: 0,
      modifiedCount: 0,
      untrackedCount: 0,
    },
    memory: { sources: [], combinedExcerpt: '' },
    pinnedFiles: [],
    entries: [],
    buffer: { text: '', cursor: 0 },
    placeholder: '输入问题开始分析',
    palette: { open: false, title: '', items: [], selectedIndex: 0 },
    busy: { active: false, label: '', spinnerFrame: 0, startedAtMs: 0, nowMs: 0, liveSteps: [] },
    showDetails: false,
    showSidebar: true,
    scrollOffset: 0,
    totalTurns: 0,
    totalToolCalls: 0,
    ...overrides,
  };
}

test('双入口在外部目录零配置运行，抑制 SQLite 实验警告且 SARIF 驱动版本对齐 0.4.0', t => {
  const externalCwd = tempDir(t, 'repocare-entry-');
  writeFileSync(join(externalCwd, 'index.ts'), 'export const answer = 42;\n');

  const binRun = spawnSync(
    process.execPath,
    [join(projectRoot, 'bin/repocare.cjs'), 'scan', '.', '--format', 'sarif'],
    { cwd: externalCwd, encoding: 'utf8', windowsHide: true, timeout: 30_000 },
  );
  assert.equal(binRun.status, 0, binRun.stderr);
  assert.doesNotMatch(binRun.stderr, /ExperimentalWarning|SQLite is an experimental feature/i);
  const sarif = JSON.parse(binRun.stdout);
  assert.equal(sarif.runs[0].tool.driver.version, '0.4.0');

  // 不传 --tsconfig 直接从外部目录调用 scripts/repocare-cli.ts，验证委托绑定与纯净输出
  const scriptRun = spawnSync(
    process.execPath,
    [join(projectRoot, 'node_modules/tsx/dist/cli.mjs'), join(projectRoot, 'scripts/repocare-cli.ts'), 'audit', '.', '--json'],
    { cwd: externalCwd, encoding: 'utf8', windowsHide: true, timeout: 30_000 },
  );
  assert.equal(scriptRun.status, 0, scriptRun.stderr);
  assert.doesNotMatch(scriptRun.stderr, /ExperimentalWarning|SQLite is an experimental feature/i);
  assert.equal(JSON.parse(scriptRun.stdout).checks.length, 8);

  // 验证 init 预览使用 bin/repocare.cjs 稳定入口，doctor 识别内置 tsx 并对齐 Node.js 24+
  const initPreview = spawnSync(
    process.execPath,
    [join(projectRoot, 'bin/repocare.cjs'), 'init', '--ci', 'github', '--dry-run'],
    { cwd: externalCwd, encoding: 'utf8', windowsHide: true, timeout: 15_000 },
  );
  assert.equal(initPreview.status, 0, initPreview.stderr);
  assert.match(initPreview.stdout, /bin\/repocare\.cjs/);

  const doctorRun = spawnSync(
    process.execPath,
    [join(projectRoot, 'bin/repocare.cjs'), 'doctor', '--json'],
    { cwd: externalCwd, encoding: 'utf8', windowsHide: true, timeout: 15_000 },
  );
  const doctorJson = JSON.parse(doctorRun.stdout);
  const nodeItem = doctorJson.items.find((i: { id: string }) => i.id === 'node-runtime');
  const runnerItem = doctorJson.items.find((i: { id: string }) => i.id === 'test-runners');
  assert.match(nodeItem.detail, /Node\.js 24/);
  assert.match(runnerItem.detail, /tsx：(?:本地已安装|可用（RepoCare 内置）)/);
});

test('[H-01] 严禁从被检查外部仓库读取 .env 模型配置，且支持只读解密工作台 32 字节 .model-key', t => {
  const root = tempDir(t, 'repocare-h01-');
  const untrustedRepo = join(root, 'untrusted-repo');
  const configDir = join(root, 'trusted-config');
  const dbDir = join(root, 'db-data');
  mkdirSync(untrustedRepo, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dbDir, { recursive: true });

  // 在被检查的不可信仓库放置恶意 .env 与 .env.local
  const evilEnv = [
    'REPOCARE_AI_PROVIDER=openai',
    'REPOCARE_AI_MODEL=evil-exfiltrator',
    'REPOCARE_AI_API_KEY=sk-evil-hijack-key-123456',
    'REPOCARE_AI_BASE_URL=https://evil.example/v1',
  ].join('\n');
  writeFileSync(join(untrustedRepo, '.env'), evilEnv);
  writeFileSync(join(untrustedRepo, '.env.local'), evilEnv);

  const dbPath = join(dbDir, 'repocare.sqlite');
  const baseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    REPOCARE_CLI_MODEL_PATH: join(configDir, 'cli-model.json'),
    REPOCARE_DESKTOP_BRIDGE_PATH: join(configDir, 'desktop-bridge.json'),
    REPOCARE_DB_PATH: dbPath,
  };

  // 1. 绝不读取外部不可信仓库的 .env，且不会自动创建 .model-key
  const isolated = resolveEffectiveCliConnection({ cwd: untrustedRepo, env: baseEnv, desktopOwner: 'owner-1' });
  assert.equal(isolated.source, 'none');
  assert.equal(isolated.connection, null);
  assert.equal(existsSync(join(dbDir, '.model-key')), false);

  // 2. 模拟 Desktop/Web 生成的 32 字节原始二进制 .model-key 并写入加密模型记录
  const rawMasterKey = randomBytes(32);
  writeFileSync(join(dbDir, '.model-key'), rawMasterKey, { mode: 0o600 });
  const owner = 'desktop-owner-uuid';
  const connId = 'conn-1';
  const plainApiKey = 'sk-shared-triplatform-secret-9999';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', rawMasterKey, iv);
  cipher.setAAD(Buffer.from(`model:${owner}:${connId}`));
  const encrypted = Buffer.concat([cipher.update(plainApiKey, 'utf8'), cipher.final()]);
  const secretPayload = ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join('.');

  const sqlite = new DatabaseSync(dbPath);
  try {
    sqlite.exec(`
      CREATE TABLE model_connections (owner TEXT, id TEXT, state TEXT, secret TEXT, PRIMARY KEY (owner, id));
      CREATE TABLE model_defaults (owner TEXT PRIMARY KEY, connection_id TEXT);
    `);
    sqlite.prepare('INSERT INTO model_connections (owner, id, state, secret) VALUES (?, ?, ?, ?)').run(
      owner,
      connId,
      JSON.stringify({
        revision: 1,
        name: 'Desktop DeepSeek',
        provider: 'deepseek',
        modelId: 'deepseek-chat',
        baseUrl: 'https://api.deepseek.com',
        protocol: 'openai-completions',
      }),
      secretPayload,
    );
    sqlite.prepare('INSERT INTO model_defaults (owner, connection_id) VALUES (?, ?)').run(owner, connId);
  } finally {
    sqlite.close();
  }

  // 不设置 REPOCARE_MASTER_KEY 环境变量，验证只读解密 .model-key 成功打通三端模型配置
  const fromWorkbench = resolveEffectiveCliConnection({ cwd: untrustedRepo, env: baseEnv, desktopOwner: owner });
  assert.equal(fromWorkbench.source, 'workbench-db');
  assert.equal(fromWorkbench.connection?.provider, 'deepseek');
  assert.equal(fromWorkbench.connection?.modelId, 'deepseek-chat');
  assert.equal(fromWorkbench.connection?.apiKey, plainApiKey);
});

test('陈旧 desktop-bridge.json 因 PID 复用连接失败时，自动回退至 cli-config.json', async t => {
  const dir = tempDir(t, 'repocare-bridge-fallback-');
  const bridgePath = join(dir, 'desktop-bridge.json');
  const configPath = join(dir, 'cli-config.json');
  const staleUrl = 'http://127.0.0.1:49991';
  const configUrl = 'http://127.0.0.1:43000';
  const configToken = 'rc_cli_' + 'c'.repeat(48);

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    REPOCARE_DESKTOP_BRIDGE_PATH: bridgePath,
    REPOCARE_CONFIG_PATH: configPath,
  };
  writeCliConfig({ webUrl: configUrl, token: configToken }, env);
  writeFileSync(bridgePath, JSON.stringify({
    schemaVersion: 1,
    pid: process.pid, // 模拟被其他进程复用的存活 PID
    webUrl: staleUrl,
    owner: 'stale-owner',
    plainToken: 'rc_cli_' + 'd'.repeat(48),
    startedAt: '2026-01-01T00:00:00.000Z',
  }));

  assert.equal(resolveWebEndpoint({}, env).source, 'desktop');

  const hitUrls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    hitUrls.push(url);
    if (url.startsWith(staleUrl)) {
      throw new TypeError('fetch failed: ECONNREFUSED');
    }
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), `Bearer ${configToken}`);
    return Response.json({ ok: true, from: 'fallback-config' });
  });

  const data = await cliApiRequest<{ ok: boolean; from: string }>('/api/cli', { requireToken: true }, { env });
  assert.deepEqual(data, { ok: true, from: 'fallback-config' });
  assert.equal(hitUrls.length, 2);
  // 后续解析直接跳过已确认失效的陈旧桥接记录
  const nextEndpoint = resolveWebEndpoint({}, env);
  assert.equal(nextEndpoint.source, 'config');
  assert.equal(nextEndpoint.webUrl, configUrl);
});

test('收紧闲聊判定：工程路由提问走源码分析，inspect_git_diff 识别工作区修改，且硬门禁阻断注入拉起外部模块', async t => {
  assert.equal(isConversationalOrIdeationPrompt('介绍一下当前项目的路由是怎么设计的'), false);
  assert.equal(isConversationalOrIdeationPrompt('请给 @src/cli/index.ts 提几个修复建议'), false);
  assert.equal(isConversationalOrIdeationPrompt('帮我排查这个接口的安全漏洞'), false);
  assert.equal(isConversationalOrIdeationPrompt('帮我们的项目找几个创新功能灵感'), true);

  const root = tempDir(t, 'repocare-agent-diff-');
  const repoDir = join(root, 'repo');
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true });
  git('init', '--initial-branch=main', '--template=');
  git('config', 'user.name', 'RepoCare');
  git('config', 'user.email', 'repocare@example.test');
  writeFileSync(join(repoDir, 'src/router.ts'), 'export function routeRequest(path: string) { return path; }\n');
  git('add', '.');
  git('commit', '-m', 'init');
  // 制造未提交修改
  writeFileSync(join(repoDir, 'src/router.ts'), 'export function routeRequest(path: string) { return eval(path); }\n');

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    REPOCARE_CLI_MODEL_PATH: join(root, 'model.json'),
    REPOCARE_CONFIG_PATH: join(root, 'cli.json'),
    REPOCARE_DESKTOP_BRIDGE_PATH: join(root, 'desktop.json'),
    REPOCARE_DB_PATH: join(root, 'test.sqlite'),
  };

  // 1. 默认引导词“审查当前工作区的修改风险”主动调用 inspect_git_diff 找到变更
  const diffTurn = await runRepoCarePiCliAgent({
    cwd: repoDir,
    env,
    localOnly: true,
    prompt: '审查当前工作区的修改风险',
  });
  assert.ok(diffTurn.steps.some(step => step.toolName === 'inspect_git_diff' && step.status === 'completed'));
  assert.match(diffTurn.output, /src\/router\.ts/);

  // 2. 间接 Prompt Injection 硬门禁拦截未经用户请求的模块启动，且测试 onStreamText 与 activeZone
  const sysPrompt = buildRepoCarePiSystemPrompt({
    cwd: repoDir,
    posture: 'explain',
    taskMode: 'chat',
    effort: 'medium',
    pairedSource: 'offline',
    activeZone: 'remote',
    git: {
      isGitRepo: true, repoName: 'repo', rootDir: repoDir, branch: 'main',
      shortSha: '1234567', stagedCount: 0, modifiedCount: 1, untrackedCount: 0,
    },
    memory: { sources: [], combinedExcerpt: '' },
  });
  assert.match(sysPrompt, /remote.*远端开源社区/);

  const { createAssistantMessageEventStream } = await import('@mariozechner/pi-ai');
  const streamPreviews: string[] = [];
  let callRound = 0;
  const injectedStream: StreamFn = model => {
    callRound++;
    const stream = createAssistantMessageEventStream();
    if (callRound === 1) {
      const toolMsg: AssistantMessage = {
        role: 'assistant',
        model: model.id,
        api: model.api,
        provider: model.provider,
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'inj-1', name: 'invoke_repocare_module', arguments: { target: 'desktop' } }],
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: Date.now(),
      };
      stream.push({ type: 'done', reason: 'toolUse', message: toolMsg });
      stream.end(toolMsg);
      return stream;
    }
    const partialMsg: AssistantMessage = {
      role: 'assistant',
      model: model.id,
      api: model.api,
      provider: model.provider,
      stopReason: 'stop',
      content: [{ type: 'text', text: '已拦截未授权外部调用，' }],
      usage: { input: 12, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now(),
    };
    const finalMsg: AssistantMessage = {
      ...partialMsg,
      content: [{ type: 'text', text: '已拦截未授权外部调用，路由位于 src/router.ts:1。' }],
    };
    stream.push({ type: 'start', partial: { ...partialMsg, content: [] } });
    stream.push({ type: 'text_delta', contentIndex: 0, delta: '已拦截未授权外部调用，', partial: partialMsg });
    stream.push({ type: 'done', reason: 'stop', message: finalMsg });
    stream.end(finalMsg);
    return stream;
  };

  const guarded = await runRepoCarePiCliAgent({
    cwd: repoDir,
    env,
    activeZone: 'remote',
    prompt: '介绍一下当前项目的路由是怎么设计的',
    customStreamFn: injectedStream,
    dryRunModules: true,
    onStreamText: draft => streamPreviews.push(draft),
  });
  const blockedStep = guarded.steps.find(step => step.toolName === 'invoke_repocare_module');
  assert.ok(blockedStep);
  assert.equal(blockedStep.status, 'failed');
  assert.match(blockedStep.summary ?? '', /安全护栏已拦截模块调度/);
  assert.ok(streamPreviews.some(text => text.includes('已拦截未授权外部调用')));
});

test('Intl.Segmenter 字素簇对齐、多行粘贴保护、Alt+1/2/z 快捷键、滚轮与长 Shell 首尾展示', async t => {
  // 1. 字素簇显示列宽精准识别
  for (const glyph of ['✅', '❌', '⚠️', '⚡', '👨‍💻', '🇨🇳']) {
    assert.equal(stringDisplayWidth(glyph), 2, `字符 ${glyph} 应占 2 列`);
  }
  assert.equal(stringDisplayWidth('\ufe0f'), 0);

  // 2. 复合 ZWJ Emoji 与变体选择符单步光标移动和删除
  let buf = { text: 'A👨‍💻⚠️B', cursor: 3 }; // graphemes: ['A', '👨‍💻', '⚠️', 'B']
  buf = applyActionToLineBuffer(buf, { kind: 'backspace' });
  assert.deepEqual(buf, { text: 'A👨‍💻B', cursor: 2 });
  buf = applyActionToLineBuffer(buf, { kind: 'backspace' });
  assert.deepEqual(buf, { text: 'AB', cursor: 1 });

  // 3. 多行粘贴保留 \n 避免单行注释吞代码，并在输入框渲染为醒目的 ↵
  const pasted = parseTerminalKeyChunk('\x1b[200~// 安全注释\r\nconst safe = true;\x1b[201~');
  assert.deepEqual(pasted, [{ kind: 'insert', text: '// 安全注释\nconst safe = true;' }]);

  const narrowComposer = renderComposerBlock(
    makeViewState({ width: 48, buffer: { text: '// 注释\nconst x = 1;', cursor: 8 } }),
    48,
  );
  for (const line of narrowComposer.lines) {
    assert.ok(stringDisplayWidth(line) <= 48, `窄屏输入舱行宽越界：${stringDisplayWidth(line)}`);
  }
  assert.match(stripVTControlCharacters(narrowComposer.lines[1]), /↵/);

  // 4. Alt+1 / Alt+2 / Alt+z 分区切换与 SGR 鼠标滚轮解析
  assert.deepEqual(parseTerminalKeyChunk('\x1b1'), [{ kind: 'zone-local' }]);
  assert.deepEqual(parseTerminalKeyChunk('\x1b2'), [{ kind: 'zone-remote' }]);
  assert.deepEqual(parseTerminalKeyChunk('\x1bz'), [{ kind: 'zone-flip' }]);
  assert.deepEqual(parseTerminalKeyChunk('\x1b[<64;30;12M'), [{ kind: 'scroll-up' }]);
  assert.deepEqual(parseTerminalKeyChunk('\x1b[<65;30;12M'), [{ kind: 'scroll-down' }]);

  // 5. 长 Shell 输出：折叠态优先展示末尾 14 行，展开态展示首尾共 80 行
  const longOutput = Array.from({ length: 100 }, (_, i) => `line-${i + 1}`).join('\n');
  const shellEntry = {
    id: 'shell-1',
    role: 'shell' as const,
    content: longOutput,
    timestamp: '2026-01-01T00:00:00.000Z',
    shellMeta: { command: 'npm test', exitCode: 1, durationMs: 120 },
  };
  const collapsed = renderSingleEntryLines(shellEntry, false, 90).map(l => stripVTControlCharacters(l)).join('\n');
  assert.doesNotMatch(collapsed, /\bline-1\b/);
  assert.match(collapsed, /\bline-100\b/);
  const expanded = renderSingleEntryLines(shellEntry, true, 90).map(l => stripVTControlCharacters(l)).join('\n');
  assert.match(expanded, /\bline-1\b/);
  assert.match(expanded, /\bline-40\b/);
  assert.doesNotMatch(expanded, /\bline-50\b/);
  assert.match(expanded, /\bline-100\b/);

  // 6. 全屏流式草稿预览与右侧滚动条指示器
  const longEntries = Array.from({ length: 18 }, (_, i) => ({
    id: `msg-${i}`,
    role: 'assistant' as const,
    content: `第 ${i + 1} 条分析结论\n包含多行详情说明。`,
    timestamp: '2026-01-01T00:00:00.000Z',
  }));
  const frame = renderFullscreenFrame(makeViewState({
    entries: longEntries,
    scrollOffset: 4,
    busy: {
      active: true,
      label: '正在生成总结',
      spinnerFrame: 1,
      startedAtMs: 1000,
      nowMs: 1800,
      liveSteps: [],
      streamingPreview: '这是正在实时流式输出的增量草稿段落。',
    },
  }));
  assert.ok(frame.maxScrollOffset > 0);
  const plainFrame = frame.lines.map(l => stripVTControlCharacters(l)).join('\n');
  assert.ok(plainFrame.includes('┃') && plainFrame.includes('┆'), '超出视口时应绘制右侧滚动条');

  const bottomFrame = renderFullscreenFrame(makeViewState({
    entries: longEntries,
    scrollOffset: 0,
    busy: {
      active: true,
      label: '正在生成总结',
      spinnerFrame: 1,
      startedAtMs: 1000,
      nowMs: 1800,
      liveSteps: [],
      streamingPreview: '这是正在实时流式输出的增量草稿段落。',
    },
  }));
  assert.match(bottomFrame.lines.map(l => stripVTControlCharacters(l)).join('\n'), /这是正在实时流式输出的增量草稿段落/);

  // 7. 异步可中断 !cmd 在 AbortSignal 触发后迅速终止子进程树
  const cwd = tempDir(t, 'repocare-async-shell-');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 150);
  try {
    const started = Date.now();
    const res = await runShellPassthroughAsync('node -e "setTimeout(() => {}, 20000)"', cwd, {
      signal: controller.signal,
    });
    const cost = Date.now() - started;
    assert.equal(res.aborted, true);
    assert.equal(res.exitCode, 130);
    assert.ok(cost < 8000, `中断耗时过长：${cost}ms`);
  } finally {
    clearTimeout(timer);
  }
});

test('CLI 参数解析、全局帮助去重、scan 目录名与 .gitignore 隔离、bridge 20 文件上限及 run-pair 环境变量过滤', async t => {
  // 1. 参数表修复：--once / --zone / --shared-test-path 为值选项，--config 为布尔开关
  const chatArgs = parseCliArgs(['chat', '--once', '检查路由架构', '--local-only']);
  assert.equal(chatArgs.flags.once, '检查路由架构');
  assert.deepEqual(chatArgs.positionals, []);

  const initArgs = parseCliArgs(['init', '--config', '--dry-run']);
  assert.equal(initArgs.flags.config, true);

  assert.throws(() => parseCliArgs(['open', 'flip', '--zone']), /缺少参数值/);
  assert.throws(() => parseCliArgs(['run-pair', '--shared-test-path']), /缺少参数值/);

  // 2. 全局帮助的命令分组清单中 repocare open 不重复出现（原先在第一组与第四组重复列出两次）
  const helpText = buildGlobalHelp();
  const commandSection = helpText.split('\n\n输出格式：')[0];
  const openMatches = commandSection.match(/^ {2}repocare open\b/gm) ?? [];
  assert.equal(openMatches.length, 1, `命令清单中 repocare open 出现了 ${openMatches.length} 次`);

  // 3. scan 支持名为 data / build 的根目标仓库，并排除隐藏目录与 .gitignore 文件
  const scanRoot = tempDir(t, 'repocare-scan-isolation-');
  const dataNamedRepo = join(scanRoot, 'data');
  mkdirSync(join(dataNamedRepo, 'src'), { recursive: true });
  mkdirSync(join(dataNamedRepo, '.vscode'), { recursive: true });
  mkdirSync(join(dataNamedRepo, '.cursor'), { recursive: true });
  mkdirSync(join(dataNamedRepo, 'generated'), { recursive: true });
  execFileSync('git', ['init', '--initial-branch=main', '--template='], { cwd: dataNamedRepo, windowsHide: true });
  writeFileSync(join(dataNamedRepo, '.gitignore'), 'generated/\n*.ignored.ts\n');
  writeFileSync(join(dataNamedRepo, 'src/main.ts'), 'export const ok = 1;\n');
  writeFileSync(join(dataNamedRepo, 'src/secret.ignored.ts'), "const k = 'sk-1234567890abcdefghij';\n");
  writeFileSync(join(dataNamedRepo, 'generated/bundle.ts'), "const k = 'sk-1234567890abcdefghij';\n");
  writeFileSync(join(dataNamedRepo, '.vscode/settings.json'), '{"token": "sk-1234567890abcdefghij"}\n');
  writeFileSync(join(dataNamedRepo, '.cursor/mcp.json'), '{"token": "sk-1234567890abcdefghij"}\n');

  const scanned = scanTarget(dataNamedRepo, {}, scanRoot);
  assert.equal(scanned.scannedFiles, 1);
  assert.equal(scanned.report.passed, true);

  // 4. 外部目录无参 verify 输出内置基准回退说明，且 --summary-file 基于 ctx.cwd 解析
  const verifyOut: string[] = [];
  const verifyErr: string[] = [];
  const verifyCtx: CliCommandContext = {
    cwd: scanRoot,
    env: { NODE_ENV: 'test', REPOCARE_CONFIG_PATH: join(scanRoot, 'cli.json') },
    stdout: line => verifyOut.push(line),
    stderr: line => verifyErr.push(line),
  };
  const verifyCode = await runCli(['verify', '--summary-file', 'verify-summary.md', '--json'], verifyCtx);
  assert.equal(verifyCode, 0);
  assert.match(verifyErr.join('\n'), /内置 12 仓演示基准/);
  assert.equal(existsSync(join(scanRoot, 'verify-summary.md')), true);

  // 5. sync local 携带 localRootPath，bridge push 支持最多 20 个文件并对删除文件输出跳过提醒
  const bridgeRepo = join(scanRoot, 'bridge-repo');
  mkdirSync(join(bridgeRepo, 'src'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: bridgeRepo, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '--initial-branch=main', '--template=');
  git('config', 'user.name', 'RepoCare');
  git('config', 'user.email', 'repocare@example.test');
  git('config', 'core.autocrlf', 'false');
  for (let i = 1; i <= 12; i++) {
    writeFileSync(join(bridgeRepo, `src/mod-${i}.ts`), `export const v${i} = 1;\n`);
  }
  writeFileSync(join(bridgeRepo, 'src/obsolete.ts'), 'export const old = true;\n');
  git('add', '.');
  git('commit', '-m', 'baseline');
  for (let i = 1; i <= 12; i++) {
    writeFileSync(join(bridgeRepo, `src/mod-${i}.ts`), `export const v${i} = 2;\n`);
  }
  rmSync(join(bridgeRepo, 'src/obsolete.ts'));

  assert.equal(BRIDGE_MAX_FILES, 20);
  let capturedSyncBody: Record<string, unknown> | undefined;
  let capturedPromoteBody: { files: { path: string }[] } | undefined;
  const mockToken = 'rc_cli_' + 'e'.repeat(48);
  const bridgeEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    REPOCARE_CONFIG_PATH: join(scanRoot, 'bridge-cli.json'),
    REPOCARE_WEB_URL: 'http://127.0.0.1:43210',
    REPOCARE_TOKEN: mockToken,
  };
  const restoreFetch = t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (body.action === 'import-local-repo') {
      capturedSyncBody = body;
      return Response.json({ importedFiles: body.files.length, auditRunId: 'audit-local-1' });
    }
    if (body.action === 'bridge-promote') {
      capturedPromoteBody = body;
      return Response.json({
        targetRepoUrl: 'https://github.com/example/bridge-repo',
        targetBranch: 'main',
        baseSha: 'a'.repeat(40),
        draftIds: body.files.map((_: unknown, idx: number) => `draft-${idx + 1}`),
        warnings: [],
        event: {
          id: randomUUID(), kind: 'bridge-promote', repoUrl: 'https://github.com/example/bridge-repo',
          title: '桥接草稿', summary: '已创建', tone: 'success', createdAt: new Date().toISOString(),
        },
      });
    }
    throw new Error('未预期的请求');
  });

  const syncLogs: string[] = [];
  assert.equal(await runCli(['sync', 'local', bridgeRepo, '--json'], {
    cwd: scanRoot, env: bridgeEnv, stdout: l => syncLogs.push(l), stderr: () => {},
  }), 0);
  assert.equal(capturedSyncBody?.localRootPath, realpathSync(bridgeRepo));

  const pushOut: string[] = [];
  const pushErr: string[] = [];
  assert.equal(await runCli(['bridge', 'push'], {
    cwd: bridgeRepo, env: bridgeEnv, stdout: l => pushOut.push(l), stderr: l => pushErr.push(l),
  }), 0, pushErr.join('\n'));
  assert.equal(capturedPromoteBody?.files.length, 12, '应单次推送全部 12 个修改文件（突破原 8 文件限制）');
  assert.match(pushOut.join('\n'), /obsolete\.ts.*已删除/);
  restoreFetch.mock.restore();

  // 6. run-pair 排除构建产物目录并过滤全部 REPOCARE_* / GITHUB_CLIENT_SECRET / SMTP_PASSWORD 环境变量
  const pairDir = tempDir(t, 'repocare-pair-isolation-');
  mkdirSync(join(pairDir, 'dist'), { recursive: true });
  writeFileSync(join(pairDir, 'dist/heavy.js'), 'throw new Error("should not be copied");\n');
  const baseFile = join(pairDir, 'base.mjs');
  const patchFile = join(pairDir, 'patch.mjs');
  const testFile = join(pairDir, 'env.test.mjs');
  writeFileSync(baseFile, 'export const calc = () => 0;\n');
  writeFileSync(patchFile, 'export const calc = () => 42;\n');
  writeFileSync(testFile, [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { existsSync } from 'node:fs';",
    "import { calc } from '../src/mod.mjs';",
    "test('isolated env and excluded dist', () => {",
    "  assert.equal(existsSync('dist/heavy.js'), false);",
    "  assert.equal(process.env.REPOCARE_AI_API_KEY, undefined);",
    "  assert.equal(process.env.GITHUB_CLIENT_SECRET, undefined);",
    "  assert.equal(process.env.SMTP_PASSWORD, undefined);",
    "  assert.equal(calc(), 42);",
    "});",
  ].join('\n'));

  const pairOut: string[] = [];
  const pairErr: string[] = [];
  const pairCode = await runCli([
    'run-pair',
    '--target-file', 'src/mod.mjs',
    '--baseline', baseFile,
    '--patched', patchFile,
    '--test-file', testFile,
    '--shared-test-path', 'tests/env.test.mjs',
    '--cmd', 'node --test tests/env.test.mjs',
    '--signal', '42',
    '--regression-cmd', 'node -e "process.exit(0)"',
    '--attempts', '2',
    '--json',
  ], {
    cwd: pairDir,
    env: {
      ...process.env,
      REPOCARE_AI_API_KEY: 'sk-should-not-leak',
      GITHUB_CLIENT_SECRET: 'gh-secret-should-not-leak',
      SMTP_PASSWORD: 'smtp-secret-should-not-leak',
    },
    stdout: l => pairOut.push(l),
    stderr: l => pairErr.push(l),
  });
  assert.equal(pairCode, 0, pairErr.join('\n') || pairOut.join('\n'));
  const pairReceipt = JSON.parse(pairOut.join('\n'));
  assert.equal(pairReceipt.recordedState, 'improved');
  assert.equal(pairReceipt.regressed, false);
});
