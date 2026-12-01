import { isUtf8 } from 'node:buffer';
import { fork, spawnSync } from 'node:child_process';
import {
  closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync,
  readSync, realpathSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import type {
  CliAgentChatInput, CliAgentChatResponse, CliCommandContext, CliCommandModule, ParsedCliArgs,
} from '../../contracts/cli-bridge';
import type { RuntimeConnection } from '../../contracts/models';
import type { StudioProjectFile, StudioTaskMode } from '../../contracts/studio';
import {
  assertSafeRelativeRepoPath, cliApiRequest, detectLocalGitMeta, readActiveDesktopBridge, resolveWebEndpoint,
} from '../context';
import { openCommand } from '../tui/module-launcher';
import { auditCommand } from './audit';
import { draftsCommand, statusCommand } from './bridge';
import { scanCommand } from './scan';

export { openCommand };

type Flags = ParsedCliArgs['flags'];
type Turn = Pick<CliAgentChatInput, 'prompt' | 'mode' | 'selectedPath' | 'history'> & {
  localOnly?: boolean;
  flags?: Flags;
  effort?: 'low' | 'medium' | 'high';
  extraFiles?: StudioProjectFile[];
  memoryContext?: string;
  signal?: AbortSignal;
};
type Step = CliAgentChatResponse['steps'][number];
type OnStep = (step: Step) => void;

const modeNames = {
  chat: 'explain', 'code-review': 'review', architecture: 'architecture', 'unit-tests': 'test', 'api-docs': 'api',
} as const satisfies Record<StudioTaskMode, string>;

function parseMode(value: string | undefined): StudioTaskMode {
  if (value === undefined) return 'chat';
  for (const mode of Object.keys(modeNames) as StudioTaskMode[]) {
    if (value === mode || value === modeNames[mode]) return mode;
  }
  throw new Error('分析模式可选 explain、review、architecture、test 或 api。');
}

function flagText(flags: Flags, key: string) {
  const value = flags[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new Error(`--${key} 需要参数值。`);
  return value.trim();
}

const languages = new Map(Object.entries({
  '.ts': 'typescript', '.tsx': 'typescript', '.js': 'javascript', '.jsx': 'javascript',
  '.mjs': 'javascript', '.cjs': 'javascript', '.py': 'python', '.rs': 'rust', '.go': 'go',
  '.java': 'java', '.md': 'markdown', '.mdx': 'markdown', '.json': 'json', '.css': 'css',
  '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'yaml',
}));
const ignored = new Set(['node_modules', 'dist', 'build', 'coverage', 'data', '_local_archive',
  'output', 'test-results', 'vendor', 'target', '__pycache__', 'package-lock.json', 'pnpm-lock.yaml']);
const fileLimit = 60 * 1024;

function collectFiles(cwd: string, selectedPath?: string, maxFiles = 25, extraFiles?: StudioProjectFile[]) {
  const root = resolve(cwd);
  if (relative(root, realpathSync.native(root))) throw new Error('工作目录不能位于符号链接中。');
  const files: StudioProjectFile[] = [];
  const seen = new Set<string>();
  if (extraFiles?.length) {
    for (const extra of extraFiles) {
      if (files.length >= maxFiles || seen.has(extra.path)) continue;
      seen.add(extra.path);
      files.push(extra);
    }
  }
  function excluded(name: string) {
    return name.startsWith('.') || ignored.has(name.toLowerCase()) ||
      /(?:^|[._-])(?:credentials?|secrets?|private[-_]?key)(?:[._-]|$)/i.test(name);
  }

  function readFile(path: string) {
    if (seen.has(path)) return;
    const language = languages.get(extname(path).toLowerCase());
    if (!language || path.split('/').some(excluded) || path.length > 240) return;
    const absolute = join(root, path);
    const before = lstatSync(absolute, { throwIfNoEntry: false });
    if (!before?.isFile() || before.size > fileLimit || relative(absolute, realpathSync.native(absolute))) return;
    const fd = openSync(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > fileLimit || stat.ino !== before.ino || stat.dev !== before.dev ||
          relative(absolute, realpathSync.native(absolute))) return;
      const buffer = Buffer.alloc(stat.size + 1);
      let size = 0;
      while (size < buffer.length) {
        const count = readSync(fd, buffer, size, buffer.length - size, size);
        if (!count) break;
        size += count;
      }
      const bytes = buffer.subarray(0, size);
      if (size === stat.size && isUtf8(bytes) && !bytes.includes(0)) {
        seen.add(path);
        files.push({ path, language, size, content: bytes.toString('utf8') });
      }
    } finally {
      closeSync(fd);
    }
  }

  if (selectedPath) {
    readFile(selectedPath);
    if (!seen.has(selectedPath)) throw new Error(`无法读取选定文件（需为目录内不超过 60 KiB 的源码或文档）：${selectedPath}`);
  }
  // 优先保留显式文件、核心源码目录和项目说明，再读取其他模块。
  const priority = (name: string) => /^(src|lib|app|readme\.md)$/i.test(name) ? 0 : 1;
  function visit(directory: string) {
    const absolute = join(root, directory);
    if (relative(absolute, realpathSync.native(absolute))) return;
    const entries = readdirSync(absolute, { withFileTypes: true });
    entries.sort((a, b) => priority(a.name) - priority(b.name) || a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      if (excluded(entry.name) || entry.isSymbolicLink() || /[\\:\p{Cc}]/u.test(entry.name)) continue;
      const path = directory ? directory + '/' + entry.name : entry.name;
      if (path.length > 240) continue;
      try {
        if (entry.isDirectory()) visit(path);
        else if (entry.isFile() && path !== selectedPath) readFile(path);
      } catch (error) {
        // 编辑器可能在遍历期间替换文件；单个不可读文件不应中断其余快照。
        const code = (error as NodeJS.ErrnoException).code;
        if (!code || !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(code)) throw error;
      }
    }
  }
  visit('');
  return files;
}

type LocalTurn = { mode: StudioTaskMode; prompt: string } & Pick<Turn, 'history' | 'selectedPath'> & {
  git: ReturnType<typeof detectLocalGitMeta>;
  files: StudioProjectFile[];
  connection?: RuntimeConnection | null;
  localOnly?: boolean;
};
type LocalMessage = { step: Step } | { response: CliAgentChatResponse } | { error: string };

async function runLocal(input: LocalTurn, onStep: OnStep): Promise<CliAgentChatResponse> {
  const [{ runPiStudioAgent }, { environmentConnection }, { saveProject }, { saveLocalWorkspaceFiles }, { resolveEffectiveCliConnection }] =
    await Promise.all([import('../../server/studio/pi-studio-agent'), import('../../server/models/adapter'),
      import('../../server/workbench/store'), import('../../server/studio/sample-projects'), import('../tui/model-hub')]);
  const { git, files, mode, prompt, history, selectedPath } = input;
  const owner = 'cli-local';
  const repoUrl = git.repoUrl || 'local://' + encodeURIComponent(git.repoName);
  const branch = git.branch || 'local';
  const commitSha = git.commitSha || 'working-tree';
  const targetFile = selectedPath ? files.find(file => file.path === selectedPath) :
    files.find(file => !['markdown', 'json', 'yaml'].includes(file.language)) || files[0];
  saveProject(owner, { repoUrl, fullName: git.repoName, branch, sourceKind: 'local', connectedRepoUrl: repoUrl });
  saveLocalWorkspaceFiles(owner, repoUrl, commitSha, files, branch);
  // 打通 ~/.repocare/cli-model.json、受信任环境变量与工作台数据库模型连接；--local-only 时强制本地确定性引擎
  const resolvedConn = input.localOnly
    ? null
    : input.connection !== undefined
      ? input.connection
      : (resolveEffectiveCliConnection({
        cwd: git.rootDir,
        env: process.env,
        desktopOwner: readActiveDesktopBridge(process.env)?.owner,
      }).connection ?? environmentConnection());
  const steps: Step[] = [];
  const result = await runPiStudioAgent({
    owner, fullName: git.repoName, repoUrl, branch, commitSha, sourceKind: 'local',
    mode, userPrompt: prompt, selectedPath, targetFile, history, files,
    connection: resolvedConn, preferLocalEngine: Boolean(input.localOnly || !resolvedConn), startedAt: Date.now(),
  }, event => {
    if (event.type !== 'agent_step' || event.step.status === 'running') return;
    const { title, toolName, status, resultSummary: summary, durationMs } = event.step;
    const step = { title, toolName, status, summary, durationMs };
    steps.push(step);
    onStep(step);
  });
  return {
    output: result.fullOutput, engineMode: result.engineMode, modelLabel: result.modelLabel,
    turns: result.summary.turns, toolCalls: result.summary.toolCalls, steps,
    verifiedFiles: result.collected.verifiedFiles, usageStats: result.usageStats,
  };
}

// Studio 的 MCP 检索通过进程级 SQLite 连接读取工作区。每轮隔离快照与环境，
// 既不会读取 Web 会话的源码，也不会在被分析仓库里初始化数据库。
if (process.send && process.argv[1] === __filename && process.argv[2] === '--studio-turn') {
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const msg = typeof warning === 'string' ? warning : warning?.message ?? '';
    if (/SQLite is an experimental feature/i.test(msg)) return;
    return Reflect.apply(originalEmitWarning, process, [warning, ...rest]);
  }) as typeof process.emitWarning;
  process.once('message', async (input: LocalTurn) => {
    let reply: LocalMessage;
    try {
      reply = { response: await runLocal(input, step => process.send!({ step })) };
    } catch (error) {
      reply = { error: error instanceof Error ? error.message : '本地引擎执行失败。' };
    }
    process.send!(reply, () => process.disconnect());
  });
}

async function isolatedLocalTurn(input: LocalTurn, ctx: CliCommandContext, onStep?: OnStep, signal?: AbortSignal) {
  if (signal?.aborted) throw new Error('已中断本轮推理。');
  const directory = mkdtempSync(join(tmpdir(), 'repocare-agent-'));
  try {
    return await new Promise<CliAgentChatResponse>((accept, reject) => {
      const child = fork(__filename, ['--studio-turn'], {
        cwd: resolve(dirname(__filename), '../../..'),
        env: { ...ctx.env, REPOCARE_DB_PATH: join(directory, 'studio.sqlite') },
        execArgv: ['--import', pathToFileURL(require.resolve('tsx')).href],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 80_000,
      });
      let result: CliAgentChatResponse | undefined;
      let failure: string | undefined;
      const abortHandler = () => {
        failure = '已中断本轮推理。';
        child.kill();
      };
      signal?.addEventListener('abort', abortHandler, { once: true });
      child.on('message', (message: LocalMessage) => {
        if ('step' in message) onStep?.(message.step);
        else if ('error' in message) failure = message.error;
        else result = message.response;
      });
      child.once('error', err => {
        signal?.removeEventListener('abort', abortHandler);
        reject(err);
      });
      child.once('exit', (code, exitSignal) => {
        signal?.removeEventListener('abort', abortHandler);
        if (!failure && code === 0 && result) accept(result);
        else reject(new Error(failure || `本地引擎异常退出（${exitSignal || code}）。`));
      });
      child.send(input);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function executeCliAgentTurn(
  input: Turn, ctx: CliCommandContext, onStep?: OnStep,
): Promise<CliAgentChatResponse> {
  const { flags = {}, localOnly, signal } = input;
  if (signal?.aborted) throw new Error('已中断本轮推理。');
  const mode = parseMode(input.mode);
  const rawPrompt = input.prompt.trim();
  if (!rawPrompt || rawPrompt.length > 6000) throw new Error('请输入 1 到 6000 字的问题。');
  const prompt = input.memoryContext
    ? `${rawPrompt}\n\n[项目记忆规范摘要]\n${input.memoryContext.slice(0, 1200)}`.slice(0, 6000)
    : rawPrompt;
  const maxFiles = input.effort === 'low' ? 12 : input.effort === 'high' ? 35 : 25;
  const git = detectLocalGitMeta(ctx.cwd);
  const selectedPath = input.selectedPath === undefined ? undefined : assertSafeRelativeRepoPath(input.selectedPath);
  const files = collectFiles(ctx.cwd, selectedPath, maxFiles, input.extraFiles);
  const history = input.history?.slice(-12);
  const { isConversationalOrIdeationPrompt } = await import('../tui/pi-cli-prompt');
  const wantsWorkingDiff = /审查当前工作区的修改风险|未提交.*(?:修改|改动)|工作区.*(?:修改|改动|变更)风险|\bgit\s+diff\b/i.test(rawPrompt);
  if (!files.length || isConversationalOrIdeationPrompt(rawPrompt) || wantsWorkingDiff) {
    const { runRepoCarePiCliAgent } = await import('../tui/pi-cli-agent');
    return runRepoCarePiCliAgent({
      prompt: rawPrompt, cwd: ctx.cwd, env: ctx.env, taskMode: mode, effort: input.effort,
      posture: isConversationalOrIdeationPrompt(rawPrompt)
        ? 'brainstorm'
        : wantsWorkingDiff || mode !== 'chat'
          ? 'review-guard'
          : 'explain',
      history, extraFiles: input.extraFiles, selectedPath, localOnly, signal,
    }, onStep);
  }
  if (!localOnly) {
    const { webUrl, token, source } = resolveWebEndpoint(flags, ctx.env);
    if (flags.token !== undefined && !/^rc_cli_\S+$/.test(flagText(flags, 'token') ?? '')) {
      throw new Error('请提供工作台签发的 rc_cli_ 令牌。');
    }
    if (token && (source === 'desktop' || /^rc_cli_\S+$/.test(token))) {
      try {
        const response = await cliApiRequest<CliAgentChatResponse>('/api/cli', {
          method: 'POST', webUrl, token, timeoutMs: 65_000,
          body: {
            // Web 路由接收用户可见的模式名，最多接受十条历史消息。
            action: 'agent-chat', prompt, mode: modeNames[mode], selectedPath, history: history?.slice(-10),
            repoName: git.repoName, repoUrl: git.repoUrl, branch: git.branch, commitSha: git.commitSha,
            files: files.map(({ path, content }) => ({ path, content })),
          },
        }, ctx);
        if (signal?.aborted) throw new Error('已中断本轮推理。');
        if (!response?.output || !Array.isArray(response.steps)) throw new Error('工作台未返回有效的分析结果。');
        if (onStep) response.steps.forEach(onStep);
        return response;
      } catch (error) {
        if (signal?.aborted) throw new Error('已中断本轮推理。');
        if (flags.token !== undefined || !(error instanceof Error) || !error.message.startsWith('无法连接 RepoCare Web 服务')) throw error;
        ctx.stderr('工作台暂时无法连接，本轮使用本地独立通道。');
      }
    }
  }
  // 在进入隔离 SQLite 子进程前先解析主环境与工作台数据库的模型配置，确保离线路径共享同一模型中心
  const resolvedConnection = localOnly
    ? null
    : (await import('../tui/model-hub')).resolveEffectiveCliConnection({
      cwd: ctx.cwd,
      env: ctx.env,
      desktopOwner: readActiveDesktopBridge(ctx.env)?.owner,
    }).connection;
  return isolatedLocalTurn(
    { prompt, mode, git, files, history, selectedPath, connection: resolvedConnection, localOnly },
    ctx,
    onStep,
    signal,
  );
}

function displayTrace(ctx: CliCommandContext): OnStep {
  let number = 0;
  return step => {
    if (!step.toolName || step.status === 'running') return;
    const marker = step.status === 'failed' ? '×' : '●';
    const title = step.status === 'failed' ? step.title + '（失败）' : step.title;
    ctx.stdout(stripVTControlCharacters(`  ${marker} [${++number}] ${title}  ${step.summary || ''}`).trimEnd());
  };
}

async function answer(input: Turn, ctx: CliCommandContext) {
  const json = input.flags?.json === true;
  const response = await executeCliAgentTurn(input, ctx, json ? undefined : displayTrace(ctx));
  if (json) ctx.stdout(JSON.stringify({ ok: true, ...response }));
  else ctx.stdout(stripVTControlCharacters(`[${response.engineMode} · ${response.modelLabel}]\n${response.output}`));
  return response;
}

export const askCommand: CliCommandModule = {
  name: 'ask', summary: '检索当前仓库源码，执行工具分析并回答问题。',
  usage: ['repocare ask <问题> [--mode <explain|review|architecture|test|api>] [--file <path>] [--local-only] [--json]',
    'repocare ask --prompt <问题>（支持 -p）'],
  async run({ flags, positionals }, ctx) {
    await answer({
      prompt: flagText(flags, 'prompt') ?? flagText(flags, 'p') ?? positionals.join(' '),
      mode: parseMode(flagText(flags, 'mode')), selectedPath: flagText(flags, 'file'),
      localOnly: flags['local-only'] === true, flags,
    }, ctx);
    return 0;
  },
};

const slashHelp = '/status  /audit  /scan [path]  /drafts  /push <file>  /open [page]\n/mode <mode>  /clear  /help  /exit（或 /quit）';

export async function runInteractiveRepl(args: ParsedCliArgs, ctx: CliCommandContext): Promise<number> {
  const { flags } = args;
  const git = detectLocalGitMeta(ctx.cwd);
  const localOnly = flags['local-only'] === true;
  const endpoint = localOnly ? undefined : resolveWebEndpoint(flags, ctx.env);
  const paired = Boolean(endpoint?.token?.startsWith('rc_cli_'));
  const status = paired ? endpoint?.source === 'desktop' ? '● 已自动配对 RepoCare Desktop' : '● 已连接远端工作台' : '○ 本地离线静态+RAG引擎';
  const gitLabel = stripVTControlCharacters(`${git.repoName} · ${git.branch || '无 Git 分支'}`);
  if (!flags['no-banner']) ctx.stdout(`RepoCare Interactive CLI\n${gitLabel}  ${status}\n输入问题直接分析源码，输入 /help 查看斜杠命令，/exit 退出`);
  let mode = parseMode(flagText(flags, 'mode'));
  const selectedPath = flagText(flags, 'file');
  const history: NonNullable<Turn['history']> = [];
  const bridgeFlags: Flags = {};
  for (const key of ['web-url', 'token']) if (flags[key] !== undefined) bridgeFlags[key] = flags[key];
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'repocare> ' });
  try {
    rl.prompt();
    for await (const line of rl) {
      const prompt = line.trim();
      try {
        if (prompt.startsWith('/')) {
          const [, command, rest = ''] = /^(\/\S*)(?:\s+([\s\S]*))?$/.exec(prompt)!;
          const arg = rest.replace(/^(["'])(.*)\1$/, '$2');
          const call = (module: CliCommandModule, options: Partial<ParsedCliArgs> = {}) =>
            module.run({ command: module.name, positionals: [], flags: {}, ...options }, ctx);
          switch (command) {
            case '/exit': case '/quit': return 0;
            case '/help': ctx.stdout(slashHelp); break;
            case '/status':
              if (paired) await call(statusCommand, { flags: bridgeFlags });
              else ctx.stdout(`${gitLabel}\n目录：${ctx.cwd}\n${status}`);
              break;
            case '/scan': await call(scanCommand, { positionals: arg ? [arg] : [], flags: { diff: true } }); break;
            case '/audit': await call(auditCommand, { flags: { plan: true } }); break;
            case '/drafts': await call(draftsCommand, { subcommand: 'list', flags: bridgeFlags }); break;
            case '/push':
              if (!arg) throw new Error('用法：/push <file>');
              await call(draftsCommand, { subcommand: 'push', flags: bridgeFlags, positionals: [arg] });
              break;
            case '/open': await call(openCommand, { flags: bridgeFlags, positionals: arg ? [arg] : [] }); break;
            case '/mode': mode = parseMode(arg); ctx.stdout(`分析模式：${modeNames[mode]}`); break;
            case '/clear': history.length = 0; ctx.stdout('已清空对话历史。'); break;
            default: ctx.stderr('未知斜杠命令，输入 /help 查看清单。');
          }
        } else if (prompt) {
          const response = await answer({ prompt, history, mode, flags, selectedPath, localOnly }, ctx);
          history.push({ role: 'user', content: prompt }, { role: 'assistant', content: response.output });
          if (history.length > 12) history.splice(0, history.length - 12);
        }
      } catch (error) {
        ctx.stderr(stripVTControlCharacters('本轮执行失败：' + (error instanceof Error ? error.message : '请重试。')));
      }
      rl.prompt();
    }
    return 0;
  } finally {
    rl.close();
  }
}

export const chatCommand: CliCommandModule = {
  name: 'chat', summary: '启动全屏/内联双模交互式 TUI 智能体工作台（对标 Claude CLI）。',
  usage: [
    'repocare',
    'repocare chat [--tui <fullscreen|classic>] [--mode <mode>] [--effort <low|medium|high>] [--local-only] [--once <prompt>]',
  ],
  async run(args, ctx) {
    const { once, prompt, p } = args.flags;
    if (once !== undefined || prompt !== undefined || p !== undefined) {
      const flags = { ...args.flags };
      if (typeof once === 'string') flags.prompt = once;
      return askCommand.run({ ...args, command: 'ask', flags }, ctx);
    }
    if (args.flags['tui-snapshot'] === true) {
      const { renderInitialTuiSnapshot } = await import('../tui/controller');
      return renderInitialTuiSnapshot(args, ctx);
    }
    const canRunRawTui = Boolean(
      args.flags['no-tui'] !== true &&
      process.stdin.isTTY &&
      process.stdout.isTTY &&
      typeof process.stdin.setRawMode === 'function' &&
      ctx.stdout === console.log &&
      !ctx.env.REPOCARE_NON_INTERACTIVE,
    );
    if (canRunRawTui) {
      const { runRepoCareTui } = await import('../tui/controller');
      return runRepoCareTui(args, ctx);
    }
    return runInteractiveRepl(args, ctx);
  },
};

export const agentCommands: CliCommandModule[] = [chatCommand, askCommand, openCommand];
