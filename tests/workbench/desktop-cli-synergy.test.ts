import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { NextRequest } from 'next/server';
import { z } from 'zod';
import { POST } from '@/app/api/cli/route';
import { readActiveDesktopBridge, resolveWebEndpoint } from '@/cli/context';
import { runCli } from '@/cli/index';
import type { CliAgentChatInput, CliAgentChatResponse, CliDoctorItem } from '@/contracts/cli-bridge';
import { db, getRun } from '@/server/audit/store';
import { authenticateCliBearer, listCliSyncEvents } from '@/server/cli/store';
import { getProject } from '@/server/workbench/store';
import { cleanupDesktopBridge, ensureDesktopBridge, importLocalRepositoryToDesktop } from '../../desktop/bridge-helper';

const webUrl = 'http://127.0.0.1:3210';
const prompt = '分析当前项目的接口路由与安全规范';
const repoName = 'desktop-demo';
const files = [
  { path: 'package.json', content: JSON.stringify({ name: repoName, scripts: { test: 'node --test', lint: 'eslint .' } }) },
  { path: 'README.md', content: '# Desktop Demo\n\n演示服务通过 /api/demo 返回模块信息。\n' },
  { path: 'src/service.ts', content: "export const service = () => ({ name: 'demo' });\n" },
  { path: 'src/app/api/demo/route.ts', content: "import { service } from '../../../service';\nexport function GET() { return Response.json(service()); }\n" },
];
const root = mkdtempSync(join(tmpdir(), 'repocare-desktop-cli-'));
const repoDir = join(root, repoName);
const settings = {
  REPOCARE_DB_PATH: join(root, 'test.sqlite'),
  REPOCARE_MASTER_KEY: randomBytes(32).toString('hex'),
  REPOCARE_DESKTOP_BRIDGE_PATH: join(root, 'desktop-bridge.json'),
  REPOCARE_DESKTOP_OWNER_PATH: join(root, 'desktop-owner.json'),
  REPOCARE_CONFIG_PATH: join(root, 'cli-config.json'),
};
const env: NodeJS.ProcessEnv = { ...process.env, ...settings };
delete env.REPOCARE_TOKEN;
delete env.REPOCARE_WEB_URL;
const previous = Object.entries(settings).map(([key]) => [key, process.env[key]] as const);
const fetchGuard = mock.method(globalThis, 'fetch', () => { throw new Error('桌面与 CLI 联动测试禁止联网'); });

before(() => {
  Object.assign(process.env, settings);
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '--initial-branch=main', '--template='], { cwd: repoDir, windowsHide: true });
  for (const { path, content } of files) {
    const target = join(repoDir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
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
  assert.equal(fetchGuard.mock.callCount(), 0, '所有命令与路由必须在进程内离线完成');
});

async function cli(argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    cwd: repoDir, env, stdout: line => stdout.push(line), stderr: line => stderr.push(line),
  });
  return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

const nonBlank = z.string().regex(/\S/);
const count = z.number().int().nonnegative();
const chatResponse = z.object({
  output: nonBlank, modelLabel: nonBlank, engineMode: z.literal('local-engine'),
  turns: z.number().int().positive(), toolCalls: z.number().int().positive(),
  verifiedFiles: z.array(nonBlank),
  steps: z.array(z.object({
    title: nonBlank, status: z.enum(['running', 'completed', 'failed']),
    toolName: z.string().optional(), summary: z.string().optional(), durationMs: z.number().nonnegative().optional(),
  })).min(1),
  usageStats: z.object({ inputTokens: count, outputTokens: count }).optional(),
}) satisfies z.ZodType<CliAgentChatResponse>;

test('Desktop 自动配对、doctor 脱敏与失效 PID 清理', async () => {
  const bridge = ensureDesktopBridge({ webUrl, pid: process.pid, env });
  assert.equal(existsSync(settings.REPOCARE_CONFIG_PATH), false);
  const endpoint = resolveWebEndpoint({}, env);
  assert.equal(endpoint.source, 'desktop');
  assert.equal(endpoint.webUrl, webUrl);
  assert.ok(endpoint.token && /^rc_cli_[a-f0-9]{48}$/i.test(endpoint.token));
  assert.equal(authenticateCliBearer(`Bearer ${endpoint.token}`)?.owner, bridge.owner);

  const doctor = await cli(['doctor', '--json']);
  assert.ok(![doctor.stdout, doctor.stderr].some(text => text.includes(bridge.plainToken)), 'doctor 泄露了明文令牌');
  const { items }: { items: CliDoctorItem[] } = JSON.parse(doctor.stdout);
  const item = items.find(entry => entry.id === 'desktop-bridge');
  assert.equal(item?.status, 'ok');
  assert.ok(item.detail.includes(webUrl), 'doctor 应识别活动桌面实例');

  const stalePid = 99999999;
  writeFileSync(settings.REPOCARE_DESKTOP_BRIDGE_PATH, JSON.stringify({ ...bridge, pid: stalePid }));
  assert.equal(readActiveDesktopBridge(env), null);
  assert.equal(cleanupDesktopBridge(process.pid, env), false, '旧实例不能移除其他 PID 的记录');
  assert.equal(cleanupDesktopBridge(stalePid, env), true);
  assert.equal(existsSync(settings.REPOCARE_DESKTOP_BRIDGE_PATH), false);
});

test('桌面原生目录导入保存本地项目与八项体检报告', async () => {
  const owner = randomUUID();
  const result = await importLocalRepositoryToDesktop({ owner, directory: repoDir });
  assert.equal(result.canceled, false);
  assert.ok((result.importedFiles ?? 0) >= 2);
  assert.ok(result.auditRunId && result.auditRunId.trim());
  assert.equal(getProject(owner)?.sourceKind, 'local');
  assert.equal(getRun(result.auditRunId, owner)?.report?.checks.length, 8);
});

test('-p 直达 ask 并完成三轮离线工具问答', async () => {
  const result = await cli(['-p', prompt, '--local-only', '--json']);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.ok(result.stdout.trimStart().startsWith('{'), '-p --json 应输出问答结果 JSON');
  const chat = chatResponse.parse(JSON.parse(result.stdout));
  assert.equal(chat.turns, 3);
});

test('agent-chat 使用桌面令牌分析本地文件并在同一工作区留下同步事件', async () => {
  const bridge = ensureDesktopBridge({ webUrl, pid: process.pid, env });
  const bearer = `Bearer ${bridge.plainToken}`;
  const auth = authenticateCliBearer(bearer);
  assert.ok(auth);
  const priorIds = new Set(listCliSyncEvents(bridge.owner).map(event => event.id));
  const input: CliAgentChatInput = {
    action: 'agent-chat', prompt, repoName, preferLocalEngine: true,
    files: files.map(({ path }) => ({ path, content: readFileSync(join(repoDir, path), 'utf8') })),
  };
  const response = await POST(new NextRequest(`${webUrl}/api/cli`, {
    method: 'POST', headers: { authorization: bearer, 'content-type': 'application/json' },
    body: JSON.stringify(input),
  }));
  assert.equal(response.status, 200);
  chatResponse.parse(await response.json());
  const events = listCliSyncEvents(bridge.owner);
  assert.ok(events.some(event => !priorIds.has(event.id) && event.kind === 'agent-chat' && event.tokenId === auth.token.id),
    '问答应新增一条与本次桌面令牌关联的同步事件');
});

test('open studio 预演返回工作台深链', async () => {
  const result = await cli(['open', 'studio', '--dry-run', '--json']);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const { routePath, protocolUrl } = JSON.parse(result.stdout);
  assert.equal(routePath, '/studio');
  assert.match(protocolUrl, /^repocare:\/\//);
});

test('chat --once 离线输出模块诊断并退出', async () => {
  const result = await cli(['chat', '--once', '检查模块结构', '--local-only']);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /源码检索与诊断|架构拓扑|模块规模|依赖边|耦合热点|src\/service\.ts|src\/app\/api\/demo\/route\.ts/);
});
