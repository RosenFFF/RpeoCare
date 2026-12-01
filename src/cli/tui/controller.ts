import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import { version } from '../../../package.json';
import type { CliAgentChatInput, CliCommandContext, CliCommandModule, ParsedCliArgs } from '../../contracts/cli-bridge';
import type { StudioTaskMode } from '../../contracts/studio';
import { flipWorkspaceZone, WORKSPACE_ZONE_META, type WorkspaceZone } from '../../contracts/zones';
import { auditCommand } from '../commands/audit';
import { bridgeCommands, draftsCommand, statusCommand } from '../commands/bridge';
import { scanCommand } from '../commands/scan';
import { doctorCommand } from '../commands/tooling';
import { verifyCommand } from '../commands/verify';
import { readActiveDesktopBridge, resolveWebEndpoint } from '../context';
import { acceptPaletteCandidate, applyActionToLineBuffer, detectActiveTrigger, parseTerminalKeyChunk, splitGraphemes } from './keymap';
import {
  clearCliModelConfig, probeCliModelConnection, resolveEffectiveCliConnection, saveCliModelConfig,
} from './model-hub';
import { launchRepoCareModule } from './module-launcher';
import { runRepoCarePiCliAgent } from './pi-cli-agent';
import {
  ansi, renderBrandBannerLines, renderClassicBottomRegion, renderFullscreenFrame, renderSingleEntryLines, truncateAnsi,
} from './theme';
import { TUI_SLASH_COMMANDS } from './types';
import type {
  TuiEffortLevel, TuiGitPulse, TuiKeyAction, TuiLineBuffer, TuiModelPreference, TuiPostureMode,
  TuiRendererMode, TuiRenderViewState, TuiTranscriptEntry,
} from './types';
import {
  appendProjectMemory, compactConversationHistory, extractPromptMentions, listMentionableFiles, loadProjectMemory,
  rankFileMentions, rankSlashCommands, readGitDiffPreview, readGitWorkingPulse, runShellPassthroughAsync,
} from './workspace-intel';

function renderer(value: unknown): TuiRendererMode {
  if (value === 'fullscreen' || value === 'classic') return value;
  throw new Error('--tui 可选 fullscreen 或 classic。');
}

function effort(value: unknown): TuiEffortLevel {
  if (value === 'low' || value === 'medium' || value === 'high') return value;
  throw new Error('推理深度可选 low、medium 或 high。');
}

function taskMode(value: unknown): StudioTaskMode {
  switch (value) {
    case 'explain': case 'chat': return 'chat';
    case 'review': case 'code-review': return 'code-review';
    case 'test': case 'unit-tests': return 'unit-tests';
    case 'api': case 'api-docs': return 'api-docs';
    case 'architecture': return 'architecture';
    default: throw new Error('分析模式可选 explain、review、architecture、test 或 api。');
  }
}

function connection(preference: TuiModelPreference, args: ParsedCliArgs, ctx: CliCommandContext) {
  const endpoint = preference === 'auto' ? resolveWebEndpoint(args.flags, ctx.env) : undefined;
  const pairedSource = endpoint?.source === 'desktop' ? 'desktop'
    : /^rc_cli_\S+$/.test(endpoint?.token ?? '') ? 'remote' : 'offline';
  const bridge = preference === 'auto' ? readActiveDesktopBridge(ctx.env) : null;
  const resolved = preference === 'auto'
    ? resolveEffectiveCliConnection({ cwd: ctx.cwd, env: ctx.env, desktopOwner: bridge?.owner })
    : { connection: null, source: 'none' as const };
  const activeModelLabel = resolved.connection
    ? `${resolved.connection.provider}/${resolved.connection.modelId} (pi-agent)`
    : pairedSource === 'desktop'
      ? 'Desktop 协同 · pi-agent'
      : pairedSource === 'remote'
        ? '远端工作台 · pi-agent'
        : '瓷核小智 · pi-agent 离线顾问';
  return {
    modelPreference: preference, pairedSource, webUrl: endpoint?.webUrl, desktopPid: endpoint?.desktopPid,
    activeModelLabel,
  } as const;
}

function placeholder(git: TuiGitPulse) {
  if (git.isGitRepo === false) {
    return '试试直接聊 "帮我们的项目找几个创新灵感"  ·  敲 /desktop 启动桌面端  ·  敲 / 打开命令面板';
  }
  const prompt = git.stagedCount + git.modifiedCount + git.untrackedCount
    ? '审查当前工作区的修改风险'
    : `为 ${git.repoName} 构思演进灵感或梳理核心架构`;
  return `试试输入 "${prompt}"  ·  @ 引用文件  ·  / 命令面板  ·  !git status`;
}

function terminalSize() {
  return { width: process.stdout.columns || 100, height: process.stdout.rows || 30 };
}

export function buildInitialTuiState(
  args: ParsedCliArgs, ctx: CliCommandContext, dimensions?: { width: number; height: number },
): TuiRenderViewState & { activeZone: WorkspaceZone } {
  const { flags } = args;
  const rendererMode = renderer(flags.tui ?? 'fullscreen');
  const level = effort(flags.effort ?? 'high');
  const mode = taskMode(flags.mode ?? 'chat');
  const git = readGitWorkingPulse(ctx.cwd);
  return {
    ...(dimensions ?? terminalSize()), version, rendererMode, taskMode: mode, effort: level,
    activeZone: 'local',
    posture: flags.mode === 'explain' ? 'explain' : 'review-guard',
    ...connection(flags['local-only'] === true ? 'local' : 'auto', args, ctx),
    git, memory: loadProjectMemory(ctx.cwd), placeholder: placeholder(git), pinnedFiles: [], entries: [],
    buffer: { text: '', cursor: 0 }, palette: { open: false, title: '', items: [], selectedIndex: 0 },
    busy: { active: false, label: '', spinnerFrame: 0, startedAtMs: 0, nowMs: 0, liveSteps: [] },
    showDetails: false, showSidebar: true, scrollOffset: 0, totalTurns: 0, totalToolCalls: 0,
  };
}

// 渲染行只允许主题使用的 SGR 着色；仓库名、模型输出和命令回显均不能移动终端光标。
function displayLine(line: string) {
  return line.replace(/\x1b\[[0-9;]*m|[\x00-\x1f\x7f-\x9f]/g, match =>
    match.length > 1 ? match : match === '\t' ? ' ' : '');
}

export function renderInitialTuiSnapshot(args: ParsedCliArgs, ctx: CliCommandContext): number {
  const state = buildInitialTuiState(args, ctx, { width: 124, height: 32 });
  const lines = state.rendererMode === 'classic'
    ? [...renderBrandBannerLines(state, state.width), ...renderClassicBottomRegion(state).lines]
    : renderFullscreenFrame(state).lines;
  ctx.stdout(lines.map(displayLine).join('\n'));
  return 0;
}

const syncBegin = '\x1b[?2026h';
const syncEnd = '\x1b[?2026l';
const enterFullscreen = '\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[2J\x1b[H';
const leaveFullscreen = '\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l';
const up = (rows: number) => rows > 0 ? `\x1b[${rows}A` : '';

/** 内联模式只拥有底部动态区；已打印的消息属于终端滚动历史。 */
class TerminalCanvas {
  private mode?: TuiRendererMode;
  private lastClassicRows = 0;
  private classicCursorRow = 0;
  private printedEntries = 0;
  private restored = false;
  maxScrollOffset = 0;

  constructor(private state: TuiRenderViewState) {}

  private eraseBottom() {
    const erase = this.lastClassicRows ? `\r${up(this.classicCursorRow)}\x1b[J` : '';
    this.lastClassicRows = 0;
    this.classicCursorRow = 0;
    return erase;
  }

  resetEntries() {
    this.printedEntries = 0;
  }

  draw() {
    this.restored = false;
    const state = this.state;
    let prefix = '';
    const changed = this.mode !== state.rendererMode;
    if (changed) {
      if (this.mode === 'fullscreen') prefix = leaveFullscreen;
      if (this.mode === 'classic') prefix = this.eraseBottom();
      this.mode = state.rendererMode;
      this.resetEntries();
    }
    if (this.mode === 'fullscreen') {
      const frame = renderFullscreenFrame(state);
      this.maxScrollOffset = frame.maxScrollOffset;
      state.scrollOffset = Math.min(state.scrollOffset, this.maxScrollOffset);
      // 极小窗口下优先保留输入框，以免主题的最小画布把光标挤出屏幕。
      const start = Math.max(0, Math.min(frame.lines.length - state.height, frame.cursorRow - 1));
      const lines = frame.lines.slice(start, start + state.height).map(line =>
        (state.width < 48 ? truncateAnsi(displayLine(line), state.width, '') : displayLine(line)) + '\x1b[K');
      const cursor = `\x1b[${frame.cursorRow - start};${Math.min(state.width, frame.cursorCol)}H\x1b[?25h`;
      // 使用 DEC Synchronized Output (?2026h ... ?2026l) 原子包裹整帧输出，消除 80ms 定时刷新闪烁
      process.stdout.write(syncBegin + prefix + (changed ? enterFullscreen : '') + '\x1b[?25l\x1b[H' + lines.join('\r\n') + cursor + syncEnd);
      return;
    }

    this.maxScrollOffset = 0;
    const persistent = changed ? [...renderBrandBannerLines(state, state.width), ''] : [];
    for (const entry of state.entries.slice(this.printedEntries)) {
      persistent.push(...renderSingleEntryLines(entry, state.showDetails, state.width), '');
    }
    this.printedEntries = state.entries.length;
    const bottom = renderClassicBottomRegion(state);
    const dynamic: string[] = [];
    if (state.busy.active) {
      const { spinnerFrame, nowMs, startedAtMs, liveSteps, label, streamingPreview } = state.busy;
      if (streamingPreview?.trim()) {
        const lastLine = stripVTControlCharacters(streamingPreview.trim()).split(/\r?\n/).at(-1) ?? '';
        if (lastLine) dynamic.push(truncateAnsi(`  ${ansi.violet}✦${ansi.reset} ${ansi.fgSoft}${lastLine}${ansi.reset}`, state.width));
      }
      const step = liveSteps.at(-1)?.title ?? label;
      dynamic.push(`${ansi.amber}${'⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[spinnerFrame % 10]} ${step} · ${((nowMs - startedAtMs) / 1000).toFixed(1)}s${ansi.reset}`);
    }
    const cursorRow = dynamic.length + bottom.cursorRowFromTop;
    dynamic.push(...bottom.lines);
    const start = Math.max(0, Math.min(dynamic.length - state.height, cursorRow));
    const visible = dynamic.slice(start, start + state.height);
    const erase = this.eraseBottom();
    this.lastClassicRows = visible.length;
    this.classicCursorRow = cursorRow - start;
    const lines = persistent.concat(visible).map(line => truncateAnsi(displayLine(line), state.width, ''));
    const cursor = up(this.lastClassicRows - this.classicCursorRow - 1) + `\x1b[${Math.min(state.width, bottom.cursorCol)}G`;
    process.stdout.write(syncBegin + prefix + '\x1b[?25l' + erase + lines.join('\r\n') + cursor + '\x1b[?25h' + syncEnd);
  }

  close() {
    if (this.restored) return;
    this.restored = true;
    if (this.mode === 'fullscreen') process.stdout.write(syncEnd + leaveFullscreen + '\x1b[0m');
    if (this.mode === 'classic') process.stdout.write(syncEnd + this.eraseBottom() + '\x1b[0m\x1b[?25h\n');
    this.mode = undefined;
  }
}

const instantCommands = new Set([
  '/help', '/brainstorm', '/desktop', '/web', '/local', '/zone', '/bridge', '/studio', '/map', '/evidence', '/verify',
  '/audit', '/status', '/doctor', '/diff', '/compact', '/clear', '/sidebar', '/tui', '/exit', '/drafts',
]);
const postures: TuiPostureMode[] = ['explain', 'brainstorm', 'review-guard', 'draft-verify'];
const help = [
  ...TUI_SLASH_COMMANDS.map(spec => `${spec.command} ${spec.argHint ?? ''}  ${spec.summary}`),
  '', '@ 引用文件 · ! 执行本地命令（Esc 可随时中断） · Ctrl+K 命令面板 · Tab 补全',
  'Alt+1/2/Z 切换本地/远端/翻转 · Shift+Tab 切换姿态 · 鼠标滚轮/PgUp/PgDn 滚动全屏记录',
  'Ctrl+O 工具与命令详情 · Ctrl+B 侧栏 · ↑↓ 回溯输入 · Esc 中断分析 · Ctrl+D 退出',
].join('\n');

function lineBuffer(text: string): TuiLineBuffer {
  return { text, cursor: splitGraphemes(text).length };
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export async function runRepoCareTui(args: ParsedCliArgs, ctx: CliCommandContext): Promise<number> {
  const state = buildInitialTuiState(args, ctx);
  const canvas = new TerminalCanvas(state);
  const { stdin, stdout } = process;
  const bridgeFlags: ParsedCliArgs['flags'] = {};
  for (const key of ['web-url', 'token']) {
    if (args.flags[key] !== undefined) bridgeFlags[key] = args.flags[key];
  }

  let cachedFiles: ReturnType<typeof listMentionableFiles> | undefined;
  let history: NonNullable<CliAgentChatInput['history']> = [];
  const promptHistory: string[] = [];
  let historyIndex = 0;
  let unsent = '';
  let lastShellFailure = '';
  let lastInterrupt: number | undefined;
  let abortController: AbortController | undefined;
  let spinner: ReturnType<typeof setInterval> | undefined;
  let runningCommand = false;
  let closed = false;
  let finish!: () => void;
  let fail!: (error: unknown) => void;
  const done = new Promise<void>((resolvePromise, rejectPromise) => { finish = resolvePromise; fail = rejectPromise; });

  function syncRestore() {
    try { stdin.setRawMode(false); } catch { /* 忽略已关闭流 */ }
    try {
      stdout.write('\x1b[?2026l\x1b[?2004l\x1b[?1006l\x1b[?1000l\x1b[0m\x1b[?25h');
      canvas.close();
    } catch { /* 忽略退出期间的流写入异常 */ }
  }

  function stop() {
    closed = true;
    finish();
  }

  function fatal(error: unknown) {
    closed = true;
    fail(error);
  }

  function draw() {
    if (closed) return;
    try { canvas.draw(); } catch (error) { fatal(error); }
  }

  function append(entry: Omit<TuiTranscriptEntry, 'id' | 'timestamp'>) {
    if (closed) return;
    state.entries.push({ ...entry, id: randomUUID(), timestamp: new Date().toISOString() });
    state.scrollOffset = 0;
  }

  function system(content: string, tone: TuiTranscriptEntry['tone'] = 'neutral') {
    append({ role: 'system', content, tone });
  }

  function refreshWorkspace() {
    state.git = readGitWorkingPulse(ctx.cwd);
    state.placeholder = placeholder(state.git);
    cachedFiles = undefined;
  }

  function updateBuffer(buffer: TuiLineBuffer) {
    state.buffer = buffer;
    const trigger = detectActiveTrigger(buffer);
    let items: TuiRenderViewState['palette']['items'] = [];
    if (trigger?.kind === 'slash') items = rankSlashCommands(trigger.query);
    if (trigger?.kind === 'file') {
      cachedFiles ??= listMentionableFiles(ctx.cwd);
      items = rankFileMentions(cachedFiles, trigger.query, 20);
    }
    state.palette = {
      open: items.length > 0, title: trigger?.kind === 'file' ? '引用工作区文件' : '斜杠命令',
      items, selectedIndex: 0,
    };
  }

  function endTurn() {
    clearInterval(spinner);
    spinner = undefined;
    abortController = undefined;
    state.busy.active = false;
    state.busy.streamingPreview = undefined;
  }

  function interruptTurn() {
    abortController?.abort();
    endTurn();
    system('已中断当前任务。', 'warning');
    state.statusBanner = { text: '已中断当前任务。', tone: 'warning' };
  }

  async function ask(prompt: string) {
    const { cleanedPrompt, mentionedPaths, extraFiles } = extractPromptMentions(prompt, ctx.cwd);
    state.pinnedFiles = [...new Set([...state.pinnedFiles.filter(path => !mentionedPaths.includes(path)), ...mentionedPaths])].slice(-6);
    append({ role: 'user', content: prompt, mentionedFiles: mentionedPaths });
    let question = cleanedPrompt.trim() || prompt;
    if (state.posture === 'draft-verify') {
      question += '\n请给出供维护者审阅的受控草稿建议和双版同测试验证步骤，仅依据真实执行记录说明验证结果。';
    }
    if (lastShellFailure && /报错|错误|排查|失败|诊断|异常|error|debug|fail|troubleshoot/i.test(prompt)) {
      const excerpt = lastShellFailure.slice(0, Math.max(0, 6000 - question.length - 30));
      if (excerpt) question += '\n\n[上次命令失败输出，仅供诊断]\n' + excerpt;
    }
    lastShellFailure = '';
    const turn = new AbortController();
    abortController = turn;
    const now = Date.now();
    const busyLabel = state.posture === 'brainstorm' ? '瓷核小智正在构思灵感与方案' : 'Pi-Agent 正在思考与调度工具';
    state.busy = { active: true, label: busyLabel, spinnerFrame: 0, startedAtMs: now, nowMs: now, liveSteps: [], streamingPreview: undefined };
    const current = () => !closed && abortController === turn && !turn.signal.aborted;
    let lastStreamDraw = 0;
    spinner = setInterval(() => {
      state.busy.spinnerFrame++;
      state.busy.nowMs = Date.now();
      draw();
    }, 80);
    draw();
    try {
      const bridge = state.modelPreference === 'auto' ? readActiveDesktopBridge(ctx.env) : null;
      const effective = state.modelPreference === 'auto'
        ? resolveEffectiveCliConnection({ cwd: ctx.cwd, env: ctx.env, desktopOwner: bridge?.owner })
        : { connection: null };
      const result = await runRepoCarePiCliAgent({
        prompt: question, cwd: ctx.cwd, env: ctx.env, posture: state.posture, taskMode: state.taskMode,
        effort: state.effort, pairedSource: state.pairedSource, activeZone: state.activeZone,
        git: state.git, memory: state.memory,
        localOnly: state.modelPreference === 'local', connectionOverride: effective.connection,
        history, selectedPath: typeof args.flags.file === 'string' ? args.flags.file : undefined,
        extraFiles, signal: turn.signal,
        onStreamText: text => {
          if (!current()) return;
          state.busy.streamingPreview = text;
          const ts = Date.now();
          if (ts - lastStreamDraw >= 32) {
            lastStreamDraw = ts;
            state.busy.nowMs = ts;
            draw();
          }
        },
      }, step => {
        if (!current() || step.status === 'running') return;
        state.busy.liveSteps.push(step);
        draw();
      });
      // 远端请求可能在中断之后才返回；旧轮次不能污染新的对话、计数器或定时器。
      if (!current()) return;
      refreshWorkspace();
      Object.assign(state, connection(state.modelPreference, args, ctx));
      if (result.engineMode === 'llm') state.activeModelLabel = `${result.modelLabel} (pi-agent)`;
      append({
        role: 'assistant', content: result.output, modelBadge: `${result.modelLabel} · ${result.engineMode}`,
        steps: result.steps, verifiedFiles: result.verifiedFiles,
      });
      state.totalTurns += result.turns;
      state.totalToolCalls += result.toolCalls;
      history.push({ role: 'user', content: prompt }, { role: 'assistant', content: result.output });
      history = history.slice(-12);
    } catch (error) {
      if (current()) system(`执行未完成：${messageOf(error)}`, 'danger');
    } finally {
      if (abortController === turn) endTurn();
      draw();
    }
  }

  async function executeShellCommand(command: string) {
    const turn = new AbortController();
    abortController = turn;
    const now = Date.now();
    state.busy = { active: true, label: `正在运行本地命令：${command}`, spinnerFrame: 0, startedAtMs: now, nowMs: now, liveSteps: [] };
    spinner = setInterval(() => {
      state.busy.spinnerFrame++;
      state.busy.nowMs = Date.now();
      draw();
    }, 80);
    draw();
    try {
      const { output, aborted, ...shellMeta } = await runShellPassthroughAsync(command, ctx.cwd, {
        env: ctx.env,
        signal: turn.signal,
      });
      if (closed) return;
      if (!aborted) {
        append({ role: 'shell', content: output, shellMeta });
        if (shellMeta.exitCode !== 0) lastShellFailure = `$ ${command}（退出码 ${shellMeta.exitCode}）\n${stripVTControlCharacters(output)}`;
      }
      refreshWorkspace();
    } finally {
      if (abortController === turn) endTurn();
      draw();
    }
  }

  async function capture(module: CliCommandModule, options: Partial<ParsedCliArgs> = {}) {
    const output: string[] = [];
    const errors: string[] = [];
    const captureWidth = state.rendererMode === 'fullscreen' && state.showSidebar && state.width >= 110
      ? Math.max(48, state.width - 37)
      : Math.max(48, state.width - 4);
    const captureCtx: CliCommandContext = {
      ...ctx,
      env: { ...ctx.env, COLUMNS: String(captureWidth) },
      stdout: (line: string) => output.push(line),
      stderr: (line: string) => errors.push(line),
    };
    let code: number;
    runningCommand = true;
    state.statusBanner = { text: `正在执行 ${module.name}…`, tone: 'info' };
    draw();
    try {
      code = await module.run({ command: module.name, flags: {}, positionals: [], ...options }, captureCtx);
    } catch (error) {
      code = 1;
      errors.push(messageOf(error));
    } finally {
      runningCommand = false;
    }
    if (closed) return;
    state.statusBanner = undefined;
    system([`/${module.name}${options.subcommand ? ' ' + options.subcommand : ''} · 退出码 ${code}`, ...output, ...errors].join('\n'),
      code ? 'danger' : errors.length ? 'warning' : 'success');
    refreshWorkspace();
  }

  async function launchTarget(targetInput: string) {
    runningCommand = true;
    state.statusBanner = { text: `正在启动或唤醒模块 ${targetInput}…`, tone: 'info' };
    draw();
    try {
      const res = await launchRepoCareModule(targetInput, { env: ctx.env, flags: bridgeFlags });
      Object.assign(state, connection(state.modelPreference, args, ctx));
      refreshWorkspace();
      system(`### 模块调度完成（${res.target}）\n- **状态**：${res.summary}\n- **路由地址**：\`${res.url}\``, 'success');
    } finally {
      runningCommand = false;
      state.statusBanner = undefined;
    }
  }

  function applyZoneSwitch(action: 'local' | 'remote' | 'flip', fromShortcut = false) {
    const target = action === 'flip' ? flipWorkspaceZone(state.activeZone) : action;
    state.activeZone = target;
    const meta = WORKSPACE_ZONE_META[target];
    if (fromShortcut) {
      state.statusBanner = { text: `已切换至${meta.shortLabel}（${meta.badge} · ${meta.subtitle}）`, tone: 'success' };
    } else {
      system(`TUI 双叠空间已选中${meta.shortLabel}（${meta.badge}） · ${meta.subtitle}\n工作台快捷键 Alt+1 / Alt+2 / Alt+Z（本地 / 远端 / 翻转）`, 'success');
    }
    // 当已连接同机 Desktop 时，翻转操作静默同步触发 repocare://flip 双域卡片翻转
    if (action === 'flip') {
      if (readActiveDesktopBridge(ctx.env)) {
        void launchRepoCareModule('flip', { env: ctx.env, flags: bridgeFlags, zone: target, silent: true }).then(() => draw(), () => {});
      }
      return undefined;
    }
    if (!fromShortcut) return launchTarget(target === 'local' ? 'local' : 'overview');
    if (readActiveDesktopBridge(ctx.env)) {
      void launchRepoCareModule(target === 'local' ? 'local' : 'remote', { env: ctx.env, flags: bridgeFlags, silent: true }).then(() => draw(), () => {});
    }
    return undefined;
  }

  async function handleModelSlash(arg: string) {
    const tokens = arg.trim().split(/\s+/).filter(Boolean);
    const sub = tokens[0]?.toLowerCase();
    const bridge = readActiveDesktopBridge(ctx.env);
    if (!sub || sub === 'status') {
      const info = resolveEffectiveCliConnection({ cwd: ctx.cwd, env: ctx.env, desktopOwner: bridge?.owner });
      const detail = info.connection
        ? `当前已连接大模型：**${info.connection.provider} / ${info.connection.modelId}**（来源：\`${info.source}\` · 密钥：\`${info.maskedKey ?? '已就绪'}\` · 接口：\`${info.connection.baseUrl}\`）`
        : '当前尚未配置云端大模型，正在使用 **瓷核小智离线顾问引擎**。';
      system([
        '### Pi-Agent 模型连接中心',
        `- ${detail}`,
        `- **快速配置 API Key**：\`/model set <provider> <modelId> <apiKey> [baseUrl]\`（如 \`/model set deepseek deepseek-chat sk-xxx\`）`,
        `- **往返连通性测速**：\`/model test\`  ·  **切换通道**：\`/model auto\` | \`/model local\`  ·  **清除配置**：\`/model clear\``,
      ].join('\n'));
      return;
    }
    if (sub === 'local' || sub === 'auto') {
      Object.assign(state, connection(sub, args, ctx));
      system(`已切换模型偏好为：**${sub}**（${state.activeModelLabel}）`, 'success');
      return;
    }
    if (sub === 'clear') {
      const cleared = clearCliModelConfig(ctx.env);
      Object.assign(state, connection(state.modelPreference, args, ctx));
      system(cleared ? '已清除本地保存的 CLI 模型密钥配置。' : '本地尚未保存 CLI 模型配置文件。', 'neutral');
      return;
    }
    if (sub === 'set') {
      const [, provider, modelId, apiKey, baseUrl] = tokens;
      if (!provider || !modelId || !apiKey) {
        throw new Error('用法：/model set <provider> <modelId> <apiKey> [baseUrl]（支持 openai / deepseek / anthropic / openrouter 或自定义地址）');
      }
      const saved = saveCliModelConfig({ provider, modelId, apiKey, baseUrl }, ctx.env);
      Object.assign(state, connection('auto', args, ctx));
      system(`已安全保存模型配置（0600 权限）：**${provider}/${modelId}**（密钥 \`${saved.maskedKey}\`）。可输入 \`/model test\` 验证工具调用连通性！`, 'success');
      return;
    }
    if (sub === 'test') {
      const info = resolveEffectiveCliConnection({ cwd: ctx.cwd, env: ctx.env, desktopOwner: bridge?.owner });
      if (!info.connection) throw new Error('尚未检测到模型配置，请先执行 /model set <provider> <modelId> <apiKey> [baseUrl]。');
      runningCommand = true;
      state.statusBanner = { text: `正在对 ${info.connection.provider}/${info.connection.modelId} 执行两轮工具往返验证…`, tone: 'info' };
      draw();
      try {
        const probe = await probeCliModelConnection(info.connection);
        system(
          `### 模型连通性探测结果（${probe.latencyMs}ms）\n- **状态**：${probe.ok ? '通过' : '未通过'}\n- **详情**：${probe.message}`,
          probe.ok ? 'success' : 'danger',
        );
      } finally {
        runningCommand = false;
        state.statusBanner = undefined;
      }
      return;
    }
    throw new Error('用法：/model [status|auto|local|test|clear|set <provider> <modelId> <apiKey> [baseUrl]]');
  }

  function slash(command: string, arg: string) {
    const positionals = arg ? [arg.replace(/^(["'])(.*)\1$/, '$2')] : [];
    switch (command) {
      case '/help': system(help); break;
      case '/exit': case '/quit': stop(); break;
      case '/tui':
        state.rendererMode = arg ? renderer(arg) : state.rendererMode === 'classic' ? 'fullscreen' : 'classic';
        state.scrollOffset = 0;
        break;
      case '/sidebar': state.showSidebar = !state.showSidebar; break;
      case '/brainstorm':
        state.posture = 'brainstorm';
        state.taskMode = 'chat';
        if (arg.trim()) return ask(arg.trim());
        system('已切入 **灵感与共创（brainstorm & ideate）** 姿态！现在可以直接输入你的想法，一起为项目寻找创新功能或架构灵感。', 'success');
        break;
      case '/mode':
        state.taskMode = taskMode(arg);
        state.posture = state.taskMode === 'chat' ? 'explain' : 'review-guard';
        system(`分析模式：${state.taskMode}`);
        break;
      case '/effort':
        state.effort = effort(arg);
        system(`推理深度：${state.effort}`);
        break;
      case '/model':
        return handleModelSlash(arg);
      case '/memory': {
        if (arg && arg !== 'show') {
          const note = /^add\s+([\s\S]+)$/.exec(arg)?.[1];
          if (!note) throw new Error('用法：/memory [show|add <规则>]');
          const saved = appendProjectMemory(ctx.cwd, note);
          system(`已写入 ${saved.path}（${saved.lineCount} 行）。`, 'success');
        }
        state.memory = loadProjectMemory(ctx.cwd);
        if (!arg || arg === 'show') system(state.memory.combinedExcerpt || '尚未加载项目记忆。');
        break;
      }
      case '/compact': {
        const compact = compactConversationHistory(state.entries);
        history = compact.compactedHistory;
        state.entries = [];
        canvas.resetEntries();
        system(compact.summaryMarkdown);
        break;
      }
      case '/clear':
        state.entries = [];
        state.scrollOffset = 0;
        state.pinnedFiles = [];
        lastShellFailure = '';
        history = [];
        promptHistory.length = historyIndex = 0;
        canvas.resetEntries();
        state.statusBanner = { text: '已清空对话记录。', tone: 'info' };
        break;
      case '/diff': {
        if (arg && arg !== 'staged') throw new Error('用法：/diff [staged]');
        const diff = readGitDiffPreview(ctx.cwd, { staged: arg === 'staged' });
        system(diff.diffText ? [diff.summary, '```diff', diff.diffText, '```'].join('\n') : diff.summary);
        refreshWorkspace();
        break;
      }
      case '/launch':
        if (!arg.trim()) throw new Error('用法：/launch <desktop|web|studio|map|evidence|audit|issues|pulls|drafts|cli|docs|local|remote|flip|chat|gitee>');
        return launchTarget(arg.trim());
      case '/desktop': return launchTarget('desktop');
      case '/web': return launchTarget('web');
      case '/local': return launchTarget('local');
      case '/zone': {
        const action = arg.trim() || 'flip';
        if (action !== 'flip' && action !== 'local' && action !== 'remote') {
          throw new Error('用法：/zone [local|remote|flip]');
        }
        return applyZoneSwitch(action, false);
      }
      case '/studio': return launchTarget('studio');
      case '/map': return launchTarget('map');
      case '/evidence': return launchTarget('evidence');
      case '/verify': {
        const defaultBenchmark = join(resolve(dirname(__filename), '../../..'), 'public/evidence/benchmark-index.json');
        const verifyPos = positionals.length ? positionals : [defaultBenchmark];
        return capture(verifyCommand, { positionals: verifyPos });
      }
      case '/audit': return capture(auditCommand, { flags: { plan: true } });
      case '/scan': return capture(scanCommand, { positionals, flags: { diff: true } });
      case '/doctor': return capture(doctorCommand, { flags: args.flags['web-url'] ? { 'web-url': args.flags['web-url'] } : {} });
      case '/status': return capture(statusCommand, { flags: bridgeFlags });
      case '/bridge': {
        const subcommand = arg.trim() || 'status';
        if (!['status', 'checkout', 'push'].includes(subcommand)) throw new Error('用法：/bridge [status|checkout|push]');
        const bridge = bridgeCommands.find(module => module.name === 'bridge');
        if (!bridge) throw new Error('当前 CLI 尚未注册 bridge 命令。');
        return capture(bridge, { subcommand, flags: bridgeFlags });
      }
      case '/drafts': return capture(draftsCommand, { subcommand: 'list', flags: bridgeFlags });
      case '/push':
        if (!arg) throw new Error('用法：/push <file>');
        return capture(draftsCommand, { subcommand: 'push', flags: bridgeFlags, positionals });
      case '/open': return launchTarget(positionals[0] ?? 'overview');
      default: throw new Error('未知斜杠命令，输入 /help 查看清单。');
    }
  }

  function submit() {
    const prompt = state.buffer.text.trim();
    if (!prompt) return;
    if ((abortController || runningCommand) && prompt !== '/exit' && prompt !== '/quit') {
      state.statusBanner = { text: '请等待当前任务结束后再提交。', tone: 'warning' };
      return;
    }
    const safeHistoryEntry = /^\/model\s+set\s+\S+\s+\S+\s+\S+/i.test(prompt)
      ? prompt.replace(/^(\/model\s+set\s+\S+\s+\S+\s+)\S+/i, '$1***')
      : prompt;
    promptHistory.push(safeHistoryEntry);
    historyIndex = promptHistory.length;
    unsent = '';
    updateBuffer(lineBuffer(''));
    state.statusBanner = undefined;
    const report = (error: unknown) => { system(messageOf(error), 'danger'); draw(); };
    try {
      if (prompt.startsWith('/')) {
        const [, command, arg = ''] = /^(\/\S*)(?:\s+([\s\S]*))?$/.exec(prompt)!;
        const pending = slash(command, arg);
        if (pending) void pending.then(draw, report);
      } else if (prompt.startsWith('!')) {
        const command = prompt.slice(1).trim();
        if (!command) throw new Error('用法：!<本地命令>');
        void executeShellCommand(command).catch(report);
      } else {
        void ask(prompt).catch(report);
      }
    } catch (error) { report(error); }
  }

  function handleKey(action: TuiKeyAction) {
    const kind = action.kind;
    if (kind !== 'interrupt' && kind !== 'noop') lastInterrupt = undefined;
    if (kind === 'eof') return stop();
    if (kind === 'interrupt') {
      if (abortController) interruptTurn();
      else if (state.buffer.text) updateBuffer(lineBuffer(''));
      else {
        const now = Date.now();
        if (lastInterrupt !== undefined && now - lastInterrupt <= 3000) return stop();
        lastInterrupt = now;
        state.statusBanner = { text: '再按一次 Ctrl+C 或输入 /exit 退出 RepoCare TUI', tone: 'warning' };
      }
      return;
    }

    const palette = state.palette;
    if (palette.open) {
      if (kind === 'escape') { palette.open = false; return; }
      if (kind === 'up' || kind === 'down') {
        const count = palette.items.length;
        palette.selectedIndex = (palette.selectedIndex + count + (kind === 'up' ? -1 : 1)) % count;
        return;
      }
      if (kind === 'tab' || kind === 'submit') {
        const trigger = detectActiveTrigger(state.buffer);
        const candidate = palette.items[palette.selectedIndex];
        if (trigger && candidate) {
          const immediate = kind === 'submit' && candidate.kind === 'slash' && instantCommands.has(candidate.value)
            && /^\/\S*$/.test(state.buffer.text.trimStart())
            && trigger.endIndex === splitGraphemes(state.buffer.text).length;
          updateBuffer(acceptPaletteCandidate(state.buffer, trigger, candidate));
          state.palette.open = false;
          if (immediate) submit();
          return;
        }
      }
    }
    switch (kind) {
      case 'submit': submit(); break;
      case 'cycle-posture':
        state.posture = postures[(postures.indexOf(state.posture) + 1) % postures.length];
        state.taskMode = state.posture === 'explain' || state.posture === 'brainstorm' ? 'chat' : 'code-review';
        state.statusBanner = { text: `已切换协作姿态：${state.posture}`, tone: 'info' };
        break;
      case 'zone-local': applyZoneSwitch('local', true); break;
      case 'zone-remote': applyZoneSwitch('remote', true); break;
      case 'zone-flip': applyZoneSwitch('flip', true); break;
      case 'open-palette':
        updateBuffer(state.buffer.text ? state.buffer : lineBuffer('/'));
        break;
      case 'up': case 'down':
        if (historyIndex === promptHistory.length) unsent = state.buffer.text;
        historyIndex = Math.max(0, Math.min(promptHistory.length, historyIndex + (kind === 'up' ? -1 : 1)));
        updateBuffer(lineBuffer(promptHistory[historyIndex] ?? unsent));
        // 回溯斜杠命令时继续保留 ↑↓ 的历史导航语义。
        state.palette.open = false;
        break;
      case 'scroll-up': case 'scroll-down': {
        const delta = 3 * (kind === 'scroll-up' ? 1 : -1);
        state.scrollOffset = Math.max(0, Math.min(canvas.maxScrollOffset, state.scrollOffset + delta));
        break;
      }
      case 'page-up': case 'page-down': {
        const delta = Math.max(1, Math.floor(state.height / 2)) * (kind === 'page-up' ? 1 : -1);
        state.scrollOffset = Math.max(0, Math.min(canvas.maxScrollOffset, state.scrollOffset + delta));
        break;
      }
      case 'toggle-details': state.showDetails = !state.showDetails; break;
      case 'toggle-sidebar': state.showSidebar = !state.showSidebar; break;
      case 'clear-screen':
        if (state.rendererMode === 'classic') {
          // 只擦可见屏幕；终端自己的滚动历史仍由用户管理。
          stdout.write('\x1b[2J\x1b[H');
          canvas.resetEntries();
        }
        break;
      case 'escape':
        if (abortController) interruptTurn();
        else if (state.buffer.text) updateBuffer(lineBuffer(''));
        else state.statusBanner = undefined;
        break;
      default: {
        const next = applyActionToLineBuffer(state.buffer, action);
        if (state.buffer.text !== next.text || state.buffer.cursor !== next.cursor) {
          updateBuffer(next);
          historyIndex = promptHistory.length;
        }
      }
    }
  }

  const decoder = new StringDecoder('utf8');
  let pendingKeys = '';
  let pasteChunks: string[] | undefined;
  const pasteStart = '\x1b[200~';
  const pasteEnd = '\x1b[201~';
  let escapeTimer: ReturnType<typeof setTimeout> | undefined;
  function dispatch(keys: string) {
    if (!keys || closed) return;
    try {
      for (const action of parseTerminalKeyChunk(keys)) {
        if (closed) break;
        handleKey(action);
      }
      draw();
    } catch (error) { fatal(error); }
  }

  function onData(chunk: Buffer | string) {
    // UTF-8 字符、方向键和 SGR 鼠标 CSI 序列都可能被拆包。短暂等待后，单独的 ESC 才是取消键。
    clearTimeout(escapeTimer);
    let keys = pendingKeys + (typeof chunk === 'string' ? chunk : decoder.write(chunk));
    pendingKeys = '';
    // 一次粘贴可以跨越多个数据块，其中的回车必须作为文本交给 keymap。
    if (pasteChunks) {
      const end = keys.indexOf(pasteEnd);
      if (end < 0) {
        const split = Math.max(0, keys.length - pasteEnd.length + 1);
        pasteChunks.push(keys.slice(0, split));
        pendingKeys = keys.slice(split);
        return;
      }
      pasteChunks.push(keys.slice(0, end + pasteEnd.length));
      dispatch(pasteChunks.join(''));
      pasteChunks = undefined;
      keys = keys.slice(end + pasteEnd.length);
    }
    const start = keys.lastIndexOf(pasteStart);
    if (start >= 0 && !keys.includes(pasteEnd, start)) {
      dispatch(keys.slice(0, start));
      const split = Math.max(start + pasteStart.length, keys.length - pasteEnd.length + 1);
      pasteChunks = [keys.slice(start, split)];
      pendingKeys = keys.slice(split);
      return;
    }
    pendingKeys = /\x1b(?:\[[0-?]*[ -/]*|O)?$/.exec(keys)?.[0] ?? '';
    dispatch(keys.slice(0, keys.length - pendingKeys.length));
    if (pendingKeys && !closed) escapeTimer = setTimeout(() => {
      const rest = pendingKeys;
      pendingKeys = '';
      dispatch(rest);
    }, 32);
  }

  function resize() {
    Object.assign(state, terminalSize());
    draw();
  }

  try {
    stdin.on('data', onData);
    stdin.once('end', stop);
    stdin.once('close', stop);
    stdin.once('error', fatal);
    stdout.once('error', fatal);
    stdout.on('resize', resize);
    process.once('SIGTERM', stop);
    process.once('SIGHUP', stop);
    process.once('SIGINT', stop);
    process.once('uncaughtException', fatal);
    process.once('unhandledRejection', fatal);
    process.once('exit', syncRestore);
    stdin.setRawMode(true);
    stdin.resume();
    stdout.write('\x1b[?2004h');
    draw();
    await done;
    return 0;
  } finally {
    closed = true;
    abortController?.abort();
    endTurn();
    clearTimeout(escapeTimer);
    stdin.off('data', onData);
    stdin.off('end', stop);
    stdin.off('close', stop);
    stdin.off('error', fatal);
    stdout.off('error', fatal);
    stdout.off('resize', resize);
    process.off('SIGTERM', stop);
    process.off('SIGHUP', stop);
    process.off('SIGINT', stop);
    process.off('uncaughtException', fatal);
    process.off('unhandledRejection', fatal);
    process.off('exit', syncRestore);
    try { stdin.setRawMode(false); }
    finally {
      stdin.pause();
      stdout.write('\x1b[?2004l');
      canvas.close();
    }
  }
}
