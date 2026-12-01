import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { completionCommand } from '../../src/cli/commands/tooling';
import { parseCliArgs } from '../../src/cli/context';
import { launchRepoCareModule, parseModuleTarget, resolveModuleRoute } from '../../src/cli/tui/module-launcher';
import { TUI_SLASH_COMMANDS } from '../../src/cli/tui/types';

function isolatedContext(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'repocare-launcher-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bridgePath = join(cwd, 'desktop-bridge.json');
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    REPOCARE_DESKTOP_BRIDGE_PATH: bridgePath,
    REPOCARE_CONFIG_PATH: join(cwd, 'cli-config.json'),
  };
  return { cwd, bridgePath, env };
}

for (const [input, expectedTarget, expectedRoute] of [
  ['local', 'local', '/local'],
  ['tree', 'local', '/local'],
  ['工作树', 'local', '/local'],
  ['gitee', 'gitee', '/settings?section=gitee'],
  ['码云', 'gitee', '/settings?section=gitee'],
  ['chat', 'chat', '/chat'],
] as const) {
  test(`模块名「${input}」解析为 ${expectedTarget} 并映射到 ${expectedRoute}`, () => {
    const target = parseModuleTarget(input);
    assert.equal(target, expectedTarget);
    assert.equal(resolveModuleRoute(target), expectedRoute);
  });
}

test('存在存活的桌面桥接时，工作树使用桌面深层链接', async t => {
  const { bridgePath, env } = isolatedContext(t);
  writeFileSync(bridgePath, JSON.stringify({
    schemaVersion: 1,
    pid: process.pid,
    webUrl: 'http://127.0.0.1:3000',
    owner: 'launcher-test',
    plainToken: 'rc_cli_' + 'a'.repeat(48),
  }), { mode: 0o600 });

  const result = await launchRepoCareModule('local', { env, dryRun: true });
  assert.equal(result.url, 'repocare://open?path=%2Flocal');
});

test('没有桌面桥接文件时，工作树使用显式指定的网页地址', async t => {
  const { env } = isolatedContext(t);
  const result = await launchRepoCareModule('local', {
    env, flags: { 'web-url': 'https://repocare.example.org' }, dryRun: true,
  });
  assert.equal(result.url, 'https://repocare.example.org/local');
});

for (const command of ['/local', '/bridge']) {
  test(`终端斜杠命令注册表包含 ${command}`, () => {
    assert.ok(TUI_SLASH_COMMANDS.some(entry => entry.command === command), `缺少斜杠命令 ${command}`);
  });
}

for (const [shell, registration] of [
  ['bash', 'complete '],
  ['zsh', '#compdef repocare'],
  ['powershell', 'Register-ArgumentCompleter'],
] as const) {
  test(`${shell} 补全脚本提供 bridge、local 和 gitee 词条`, async t => {
    const output: string[] = [];
    const code = await completionCommand.run(parseCliArgs(['completion', shell]), {
      ...isolatedContext(t),
      stdout: line => output.push(line),
      stderr: line => assert.fail(line),
    });
    assert.equal(code, 0);
    const script = output.join('\n');
    assert.ok(script.includes(registration), `缺少 ${shell} 的补全注册声明`);

    // 只提取候选列表，避免把局部变量声明或选项的一部分当成补全词条。
    const lists = shell === 'powershell'
      ? /^\s*'[^'\r\n]+'\s*=\s*'([^'\r\n]*)'/gm
      : /\bchoices=\(([^)\r\n]*)\)/g;
    const candidates = new Set(Array.from(script.matchAll(lists)).flatMap(match => match[1].split(/\s+/)));
    const missing = ['bridge', 'local', 'gitee'].filter(word => !candidates.has(word));
    assert.deepEqual(missing, [], `${shell} 缺少补全词条：${missing.join('、')}`);
  });
}
