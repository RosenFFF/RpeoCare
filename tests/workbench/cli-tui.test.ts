import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { runCli } from '../../src/cli/index';
import {
  acceptPaletteCandidate, applyActionToLineBuffer, detectActiveTrigger, parseTerminalKeyChunk,
} from '../../src/cli/tui/keymap';
import {
  ansi, padAnsiRight, renderClassicBottomRegion, renderFullscreenFrame, stringDisplayWidth, truncateAnsi,
} from '../../src/cli/tui/theme';
import type { TuiRenderViewState } from '../../src/cli/tui/types';
import {
  appendProjectMemory, compactConversationHistory, extractPromptMentions, listMentionableFiles,
  loadProjectMemory, rankFileMentions, rankSlashCommands, runShellPassthrough,
} from '../../src/cli/tui/workspace-intel';
import type { CliCommandContext } from '../../src/contracts/cli-bridge';

function temporaryRepo(t: TestContext) {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'repocare-tui-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test('终端按显示列计数，截断中文和补齐空格时保留 TrueColor 与复位码', () => {
  assert.equal(stringDisplayWidth('RepoCare'), 8);
  assert.equal(stringDisplayWidth('审查模块'), 8);
  const colored = ansi.emerald + 'A中B文' + ansi.reset;
  assert.equal(stringDisplayWidth(colored), 6);

  // 五列容不下六列原文，预算两列只够保留 "A" 加 "..."（四列），右侧补一格空格对齐五列。
  for (const [width, visible, aligned] of [[5, 'A...', 'A... '], [4, 'A...', 'A...']] as const) {
    const clipped = truncateAnsi(colored, width);
    const padded = padAnsiRight(colored, width);
    for (const output of [clipped, padded]) {
      assert.ok(output.startsWith(ansi.emerald + 'A'));
      assert.ok(output.includes('\x1b[0m'));
    }
    assert.equal(stripVTControlCharacters(clipped), visible);
    assert.ok(stringDisplayWidth(clipped) <= width);
    assert.equal(stripVTControlCharacters(padded), aligned);
    assert.equal(stringDisplayWidth(padded), width);
  }
  assert.equal(padAnsiRight(colored, 8), colored + '  ');
});

test('Raw Mode 区分修饰键、单独的 Esc、带边界粘贴和 UTF-8 中文输入', () => {
  for (const [input, kind] of [
    ['\x1b[Z', 'cycle-posture'], ['\x1b', 'escape'],
    ['\x0f', 'toggle-details'], ['\x02', 'toggle-sidebar'],
  ]) {
    assert.deepEqual(parseTerminalKeyChunk(input), [{ kind }]);
  }
  assert.deepEqual(parseTerminalKeyChunk('\x1b[200~审查模块\x1b[201~'), [{ kind: 'insert', text: '审查模块' }]);
  assert.deepEqual(parseTerminalKeyChunk(Buffer.from('源码', 'utf8')), [{ kind: 'insert', text: '源码' }]);
});

test('左右移动、退格及按词删除均按码点编辑，保留光标后的文本', () => {
  const text = '中🙂文';
  const beforeEmoji = applyActionToLineBuffer({ text, cursor: 2 }, { kind: 'left' });
  assert.deepEqual(beforeEmoji, { text, cursor: 1 });
  const afterEmoji = applyActionToLineBuffer(beforeEmoji, { kind: 'right' });
  assert.deepEqual(afterEmoji, { text, cursor: 2 });
  assert.deepEqual(applyActionToLineBuffer(afterEmoji, { kind: 'backspace' }), { text: '中文', cursor: 1 });
  assert.deepEqual(applyActionToLineBuffer({ text: '保留 审🙂查 结尾', cursor: 6 }, { kind: 'delete-word' }), {
    text: '保留  结尾', cursor: 3,
  });
});

test('命令和文件触发器只替换当前词，并把光标移至补全后的空格', () => {
  for (const [text, kind, query, startIndex, value, expected] of [
    ['/aud', 'slash', 'aud', 0, '/audit', '/audit '],
    ['请审查 @src/ser', 'file', 'src/ser', 4, 'src/service.ts', '请审查 @src/service.ts '],
  ] as const) {
    const buffer = { text, cursor: Array.from(text).length };
    const trigger = detectActiveTrigger(buffer);
    assert.ok(trigger);
    assert.deepEqual(trigger, { kind, query, startIndex, endIndex: buffer.cursor });
    const [candidate] = kind === 'slash'
      ? rankSlashCommands(trigger.query)
      : rankFileMentions([{ path: value, language: 'typescript', size: 32 }], trigger.query);
    assert.equal(candidate?.value, value);
    assert.equal(candidate.kind, kind);
    assert.deepEqual(acceptPaletteCandidate(buffer, trigger, candidate), {
      text: expected, cursor: Array.from(expected).length,
    });
  }
});

test('项目记忆自动发现 AGENTS.md，并保留已有规则和追加的本地记忆', t => {
  const cwd = temporaryRepo(t);
  const rule = '用中文编写测试说明。';
  writeFileSync(join(cwd, 'AGENTS.md'), rule);
  const initial = loadProjectMemory(cwd);
  assert.deepEqual(initial.sources.map(source => source.path), ['AGENTS.md']);
  assert.ok(initial.combinedExcerpt.includes(rule));

  const memoryPath = '.repocare/memory.md';
  const note = '默认使用离线模型。';
  assert.equal(appendProjectMemory(cwd, note).path, memoryPath);
  const file = join(cwd, memoryPath);
  const previous = readFileSync(file, 'utf8');
  assert.ok(previous.includes(note));
  appendProjectMemory(cwd, '新增回归用例。');
  const stored = readFileSync(file, 'utf8');
  assert.ok(stored.startsWith(previous));
  assert.ok(stored.slice(previous.length).includes('新增回归用例。'));
  const reloaded = loadProjectMemory(cwd);
  assert.deepEqual(reloaded.sources.map(source => source.path).sort(), [memoryPath, 'AGENTS.md']);
  assert.ok(reloaded.combinedExcerpt.includes(rule));
  assert.ok(reloaded.combinedExcerpt.includes(note));
  assert.equal(readFileSync(join(cwd, 'AGENTS.md'), 'utf8'), rule);
});

test('文件面板按文件名找到嵌套路由，@ 引用只挂载指定文件的原文', t => {
  const cwd = temporaryRepo(t);
  const service = 'export const 标识 = "离线服务";\n';
  mkdirSync(join(cwd, 'src/app/api'), { recursive: true });
  writeFileSync(join(cwd, 'src/service.ts'), service);
  writeFileSync(join(cwd, 'src/app/api/route.ts'), 'export function GET() {}\n');
  const files = listMentionableFiles(cwd);
  assert.ok(files.some(file => file.path === 'src/service.ts'));
  const routes = rankFileMentions(files, 'route');
  assert.deepEqual(routes.map(({ kind, value }) => ({ kind, value })), [
    { kind: 'file', value: 'src/app/api/route.ts' },
  ]);

  const { mentionedPaths, extraFiles } = extractPromptMentions('检查 @src/service.ts 的导出', cwd);
  assert.deepEqual(mentionedPaths, ['src/service.ts']);
  assert.deepEqual(extraFiles.map(({ path, content }) => ({ path, content })), [
    { path: 'src/service.ts', content: service },
  ]);
});

test('/compact 将多轮记录压缩为两条历史，摘要保留问题、核验路径与结论', () => {
  const timestamp = '2026-01-01T00:00:00Z';
  const question = '检查 @src/service.ts 的导出';
  const finding = '路由使用了服务导出。';
  const { summaryMarkdown, compactedHistory } = compactConversationHistory([
    { id: '1', timestamp, role: 'user', content: question },
    { id: '2', timestamp, role: 'assistant', content: '服务提供一个具名导出。' },
    { id: '3', timestamp, role: 'user', content: '路由如何调用它？' },
    { id: '4', timestamp, role: 'assistant', content: finding, verifiedFiles: ['src/app/api/route.ts'] },
  ]);
  assert.match(summaryMarkdown, /^#{1,6} .+\n- /m);
  for (const fact of [question, 'src/app/api/route.ts', finding]) assert.ok(summaryMarkdown.includes(fact), fact);
  assert.deepEqual(compactedHistory.map(entry => entry.role), ['user', 'assistant']);
  assert.ok(compactedHistory[0].content.includes(question));
  assert.equal(compactedHistory[1].content, summaryMarkdown);
});

test('!cmd 在临时工作区运行本地 Node，并返回实际退出码与标准输出', t => {
  const cwd = temporaryRepo(t);
  const { exitCode, output } = runShellPassthrough('node -e "console.log(40 + 2)"', cwd);
  assert.equal(exitCode, 0, output);
  assert.equal(output.trim(), '42');
});

function viewState(rendererMode: TuiRenderViewState['rendererMode']): TuiRenderViewState {
  return {
    rendererMode, width: 120, height: 24, version: '0.4.0',
    posture: 'explain', taskMode: 'chat', effort: 'medium', modelPreference: 'local',
    activeModelLabel: '本地引擎', pairedSource: 'offline',
    git: {
      repoName: 'demo', rootDir: 'demo', branch: 'main', shortSha: '',
      stagedCount: 0, modifiedCount: 0, untrackedCount: 0,
    },
    memory: { sources: [], combinedExcerpt: '' }, pinnedFiles: [], entries: [],
    buffer: { text: '审🙂查', cursor: 2 }, placeholder: '',
    palette: { open: false, title: '', items: [], selectedIndex: 0 },
    busy: { active: false, label: '', spinnerFrame: 0, startedAtMs: 0, nowMs: 0, liveSteps: [] },
    showDetails: false, showSidebar: false, scrollOffset: 0, totalTurns: 0, totalToolCalls: 0,
  };
}

test('双渲染器绘制圆角闭合输入舱，并将光标精确定位到 Emoji 之后', () => {
  for (const mode of ['fullscreen', 'classic'] as const) {
    const state = viewState(mode);
    const frame = mode === 'fullscreen' ? renderFullscreenFrame(state) : renderClassicBottomRegion(state);
    const lines = frame.lines.map(line => stripVTControlCharacters(line).trimEnd());
    // 全屏光标行号从 1 起算，内联光标则相对于底部区首行。
    const row = 'cursorRow' in frame ? frame.cursorRow - 1 : frame.cursorRowFromTop;
    assert.match(lines[row - 1], /^ ╭─ .* ─+╮$/);
    assert.match(lines[row], /^ │ ❯ 审🙂查\s+│$/);
    assert.equal(lines[row + 1], ` ╰${'─'.repeat(state.width - 4)}╯`);
    assert.equal(frame.cursorCol, 10);
    assert.match(lines[row + 2], /shift\+tab.*\/effort/);
    assert.ok(lines[row + 2].includes(mode + ' · /tui'));
    if (mode === 'fullscreen') {
      assert.equal(lines.length, state.height);
      assert.match(lines[0], /RepoCare TUI/);
      assert.ok(lines.some(line => line.includes('▄▀▀▀▀▀▀▄') || line.includes('████')));
    }
  }
});

async function cliSnapshot(t: TestContext, argv: string[]) {
  const cwd = temporaryRepo(t);
  writeFileSync(join(cwd, 'AGENTS.md'), '默认运行离线测试。\n');
  const stdout: string[] = [];
  const stderr: string[] = [];
  const ctx: CliCommandContext = {
    cwd,
    env: {
      NODE_ENV: 'test',
      REPOCARE_CONFIG_PATH: join(cwd, 'cli-config.json'),
      REPOCARE_DESKTOP_BRIDGE_PATH: join(cwd, 'desktop-bridge.json'),
    },
    stdout: line => stdout.push(line),
    stderr: line => stderr.push(line),
  };
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('本地快照发起了网络请求'));
  const code = await runCli(argv, ctx);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(code, 0, stderr.join('\n'));
  return stripVTControlCharacters(stdout.join('\n')).replace(/\r\n/g, '\n');
}

test('chat 默认全屏快照包含品牌、绿色 C 形像素吉祥物和姿态、推理深度及渲染模式提示', async t => {
  const canvas = await cliSnapshot(t, ['chat', '--tui-snapshot', '--local-only']);
  assert.match(canvas, /RepoCare TUI/);
  assert.match(canvas, /████/);
  assert.match(canvas, /shift\+tab.*\/effort.*fullscreen · \/tui/);
});

test('chat 经典内联快照展示绿色 C 形吉祥物、已加载记忆和圆角闭合输入舱', async t => {
  const canvas = await cliSnapshot(t, ['chat', '--tui', 'classic', '--tui-snapshot', '--local-only']);
  assert.match(canvas, /████/);
  assert.match(canvas, /Loaded AGENTS\.md/);
  assert.match(canvas, /^ ╭─ .* ─+╮[ \t]*\n │ ❯ .* │[ \t]*\n ╰─+╯[ \t]*$/m);
  assert.match(canvas, /classic · \/tui/);
});
