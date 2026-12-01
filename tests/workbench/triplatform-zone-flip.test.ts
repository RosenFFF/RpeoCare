import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { bridgeCommands } from '../../src/cli/commands/bridge';
import { parseCliArgs } from '../../src/cli/context';
import { renderFullscreenFrame, stringDisplayWidth } from '../../src/cli/tui/theme';
import type { TuiRenderViewState } from '../../src/cli/tui/types';
import {
  flipWorkspaceZone, resolveZoneTransitionDirection, WORKSPACE_ZONE_META, type WorkspaceZone,
} from '../../src/contracts/zones';
import { navigation, resolveViewZone } from '../../src/shared/lib/navigation';

for (const [from, to] of [['local', 'remote'], ['remote', 'local']] as const) {
  test(`从 ${from} 翻转到 ${to} 后，默认路由归属于新分区`, () => {
    const next = flipWorkspaceZone(from);
    assert.equal(next, to);
    assert.equal(flipWorkspaceZone(next), from);
    assert.equal(resolveZoneTransitionDirection(next), `to-${to}`);

    const href = WORKSPACE_ZONE_META[next].defaultHref;
    const view = navigation.find(item => item.href === href);
    assert.ok(view, `默认路由 ${href} 缺少导航入口`);
    assert.equal(resolveViewZone(view.id, undefined, from), to);
  });
}

test('CLI open 通过存活的 Desktop 握手生成深层链接和 Web 回退地址', async t => {
  const open = bridgeCommands.find(command => command.name === 'open');
  assert.ok(open, '桥接命令缺少 open');

  const cwd = mkdtempSync(join(tmpdir(), 'repocare-zone-flip-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bridgePath = join(cwd, 'desktop-bridge.json');
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    REPOCARE_CONFIG_PATH: join(cwd, 'cli-config.json'),
    REPOCARE_DESKTOP_BRIDGE_PATH: bridgePath,
  };
  const webUrl = 'http://127.0.0.1:43761';
  writeFileSync(bridgePath, JSON.stringify({
    schemaVersion: 1, pid: process.pid, webUrl, owner: 'zone-flip-test',
    plainToken: 'rc_cli_' + 'a'.repeat(48),
  }), { mode: 0o600 });
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('open --dry-run 发起了网络请求'));

  for (const [args, routePath, protocolUrl] of [
    [['local'], '/local', 'repocare://open?path=%2Flocal'],
    [['gitee'], '/settings?section=gitee', 'repocare://open?path=%2Fsettings%3Fsection%3Dgitee'],
    [['remote'], '/overview', 'repocare://open?path=%2Foverview'],
    [['flip'], '/overview', 'repocare://flip'],
    [['flip', '--zone', 'local'], '/local', 'repocare://flip'],
  ] as const) {
    await t.test(`open ${args.join(' ')} --dry-run --json`, async () => {
      const stdout: string[] = [];
      const code = await open.run(parseCliArgs(['open', ...args, '--dry-run', '--json']), {
        cwd, env, stdout: line => stdout.push(line), stderr: line => assert.fail(line),
      });
      assert.equal(code, 0);
      assert.partialDeepStrictEqual(JSON.parse(stdout.join('\n')), {
        ok: true, dryRun: true, routePath, protocolUrl, webUrl: webUrl + routePath,
      });
    });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

function fullscreenState(width: number, activeZone: WorkspaceZone): TuiRenderViewState {
  return {
    activeZone, width, height: 24, rendererMode: 'fullscreen', version: 'test',
    posture: 'explain', taskMode: 'chat', effort: 'medium', modelPreference: 'local',
    activeModelLabel: '本地引擎', pairedSource: 'offline',
    git: {
      repoName: '双域工作树', rootDir: 'demo', branch: 'main', shortSha: '',
      stagedCount: 0, modifiedCount: 0, untrackedCount: 0,
    },
    memory: { sources: [], combinedExcerpt: '' }, pinnedFiles: [], entries: [],
    buffer: { text: '', cursor: 0 }, placeholder: '',
    palette: { open: false, title: '', items: [], selectedIndex: 0 },
    busy: { active: false, label: '', spinnerFrame: 0, startedAtMs: 0, nowMs: 0, liveSteps: [] },
    showDetails: false, showSidebar: true, scrollOffset: 0, totalTurns: 0, totalToolCalls: 0,
  };
}

for (const activeZone of ['local', 'remote'] as const) {
  for (const width of [80, 120]) {
    test(`TUI 在 ${width} 列标出 ${activeZone} 分区且每行均未越界`, () => {
      const state = fullscreenState(width, activeZone);
      const { lines } = renderFullscreenFrame(state);
      assert.equal(lines.length, state.height);
      const header = stripVTControlCharacters(lines[0]);
      assert.ok(header.includes(`[${WORKSPACE_ZONE_META[activeZone].shortLabel}]`), header);
      for (const [row, line] of lines.entries()) {
        const columns = stringDisplayWidth(line);
        assert.ok(columns <= width, `第 ${row + 1} 行占 ${columns} 列，超出 ${width} 列`);
      }
    });
  }
}
