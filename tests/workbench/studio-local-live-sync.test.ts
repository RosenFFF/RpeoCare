import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import type { StudioProjectFile } from '../../src/contracts/studio';

function createFixture(t: TestContext) {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'repocare-studio-live-')));
  const repoDir = join(temporary, 'repo');
  const databasePath = join(temporary, 'workbench.sqlite');
  const environment = {
    REPOCARE_DB_PATH: databasePath,
    // 提供虚拟模型配置，使忽略 forceLocalEngine 的实现无法靠缺少密钥降级通过。
    REPOCARE_AI_PROVIDER: 'offline-fixture',
    REPOCARE_AI_PROTOCOL: 'openai-completions',
    REPOCARE_AI_MODEL: 'fixture-model',
    REPOCARE_AI_API_KEY: 'fixture-only',
    REPOCARE_AI_BASE_URL: 'http://127.0.0.1:0/v1',
    GIT_CONFIG_GLOBAL: join(temporary, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_TERMINAL_PROMPT: '0',
  };
  // 从 Git hook 启动测试时，继承的 GIT_DIR 或 GIT_INDEX_FILE 可能指向真实仓库。
  const gitKeys = Object.keys(process.env).filter(key => /^GIT_/i.test(key));
  const saved = new Map([...gitKeys, ...Object.keys(environment)].map(key => [key, process.env[key]]));
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('本机测试发起了网络请求'));
  t.after(async () => {
    try {
      if (existsSync(databasePath)) {
        const { db } = await import('../../src/server/audit/store');
        db().close();
      }
      assert.equal(network.mock.callCount(), 0, '被业务代码捕获的网络请求也应使测试失败');
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  for (const key of gitKeys) delete process.env[key];
  Object.assign(process.env, environment);
  mkdirSync(repoDir);

  function write(path: string, content: string) {
    const destination = join(repoDir, path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, content, 'utf8');
  }

  function git(...args: string[]) {
    return execFileSync('git', args, {
      cwd: repoDir, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd();
  }

  function commitFiles(files: Record<string, string>) {
    git('init', '--initial-branch=main', '--template=');
    git('config', 'core.autocrlf', 'false');
    for (const [path, content] of Object.entries(files)) write(path, content);
    git('add', '--', ...Object.keys(files));
    git('-c', 'user.name=RepoCare', '-c', 'user.email=studio@example.test', 'commit', '-m', 'Fixture baseline');
    return git('rev-parse', 'HEAD');
  }

  async function mount(owner: string) {
    const { connectLocalDirectory } = await import('../../src/server/local/bridge-service');
    const { getStudioProject } = await import('../../src/server/workbench/store');
    await connectLocalDirectory(owner, repoDir);
    const project = getStudioProject(owner);
    assert.ok(project);
    assert.equal(project.sourceKind, 'local');
    assert.equal(project.branch, 'main');
    return { repoUrl: project.repoUrl, branch: project.branch };
  }

  return { repoDir, write, git, commitFiles, mount };
}

describe('CodeStudio 本机工作树离线同步', { concurrency: false }, () => {
  test('采集 Go、Rust、Vue 和 TypeScript 正文并将源码排在 Markdown 前面', async t => {
    const { repoDir, write } = createFixture(t);
    const { collectStudioFiles } = await import('../../src/cli/commands/scan');
    const docPath = '00-guide.md';
    write(docPath, '# Guide\n');
    const sources = [
      { path: 'src/main.go', language: 'go', content: 'package main\nfunc main() {}\n' },
      { path: 'src/lib.rs', language: 'rust', content: 'pub fn version() -> u8 { 1 }\n' },
      { path: 'ui/View.vue', language: 'vue', content: '<template><main>RepoCare</main></template>\n' },
      { path: 'web/main.ts', language: 'typescript', content: 'export const version = 1;\n' },
    ];
    for (const source of sources) write(source.path, source.content);
    const files = collectStudioFiles(repoDir);
    const docIndex = files.findIndex(file => file.path === docPath);
    assert.ok(docIndex >= 0, '扫描结果应包含对照文档');
    for (const source of sources) {
      const index = files.findIndex(file => file.path === source.path);
      assert.ok(index >= 0, `未采集 ${source.path}`);
      assert.ok(index < docIndex, `${source.path} 应排在 ${docPath} 之前`);
      assert.equal(files[index].language, source.language, source.path);
      assert.equal(files[index].content, source.content, source.path);
    }
  });

  test('只挂载一次，已跟踪文件的等长编辑及未跟踪文件的新增均刷新内容摘要', async t => {
    const { write, git, commitFiles, mount } = createFixture(t);
    const { resolveProjectFiles } = await import('../../src/server/studio/sample-projects');
    const owner = 'studio-live-sync';
    const tracked = 'src/version.ts';
    const untracked = 'src/new-helper.ts';
    const original = 'export const version = 1;\n';
    const updated = 'export const version = 2;\n';
    const added = 'export const helper = true;\n';
    const head = commitFiles({ [tracked]: original });
    const { repoUrl, branch } = await mount(owner);

    const baseline = await resolveProjectFiles(owner, repoUrl, branch);
    assert.ok(baseline.commitSha);
    assert.equal(baseline.files.find(file => file.path === tracked)?.content, original);
    assert.ok(!baseline.files.some(file => file.path === untracked));

    write(tracked, updated);
    const edited = await resolveProjectFiles(owner, repoUrl, branch);
    assert.equal(edited.files.find(file => file.path === tracked)?.content, updated);
    assert.ok(edited.commitSha);
    assert.notEqual(edited.commitSha, baseline.commitSha);

    write(untracked, added);
    const expanded = await resolveProjectFiles(owner, repoUrl, branch);
    assert.equal(expanded.files.find(file => file.path === tracked)?.content, updated);
    assert.equal(expanded.files.find(file => file.path === untracked)?.content, added);
    assert.ok(expanded.commitSha);
    assert.notEqual(expanded.commitSha, edited.commitSha);
    const unchanged = await resolveProjectFiles(owner, repoUrl, branch);
    assert.equal(unchanged.commitSha, expanded.commitSha, '相同的工作树内容应生成相同的摘要');
    assert.equal(git('ls-files', '--others', '--exclude-standard'), untracked);
    assert.equal(git('rev-parse', 'HEAD'), head, '整个同步过程应处于同一 Git 提交');
  });

  test('联合差异区分文档、两级业务依赖、受影响端点和关联测试', async t => {
    createFixture(t);
    const { computeDiffBlastRadius, extractApiEndpoints } = await import('../../src/server/studio/analyzers');
    const core = 'src/db/core.ts';
    const service = 'src/services/order.ts';
    const route = 'src/app/api/orders/route.ts';
    const regression = 'tests/order.test.ts';
    const health = 'src/app/api/health/route.ts';
    const contents: Record<string, string> = {
      [core]: 'export function rows() { return []; }',
      [service]: "import { rows } from '../db/core';\nexport function orders() { return rows(); }",
      [route]: "import { orders } from '../../../services/order';\nexport function GET() { return Response.json(orders()); }",
      [regression]: `import { GET } from '../src/app/api/orders/route';
import { test } from 'node:test';
import assert from 'node:assert/strict';
test('orders', async () => assert.deepEqual(await GET().json(), []));`,
      [health]: "export function GET() { return new Response('ok'); }",
      'tests/health.test.ts': `import { GET } from '../src/app/api/health/route';
import { test } from 'node:test';
import assert from 'node:assert/strict';
test('health', async () => assert.equal(await GET().text(), 'ok'));`,
      'README.md': '# Orders\n',
    };
    const files: StudioProjectFile[] = Object.entries(contents).map(([path, content]) => ({
      path, content, size: Buffer.byteLength(content), language: path.endsWith('.md') ? 'markdown' : 'typescript',
    }));
    const endpoints = extractApiEndpoints(files);
    assert.deepEqual(endpoints.map(endpoint => endpoint.sourceFile).sort(), [health, route]);
    const report = computeDiffBlastRadius(files, [core, 'README.md'], endpoints);

    assert.deepEqual(report.changedPaths, [core]);
    assert.deepEqual(report.nonCodeChangedPaths, ['README.md']);
    assert.deepEqual(report.directDependents, [service]);
    assert.deepEqual(report.transitiveDependents, [route]);
    assert.deepEqual(report.affectedEndpoints.map(({ method, path, sourceFile }) => ({ method, path, sourceFile })), [
      { method: 'GET', path: '/api/orders', sourceFile: route },
    ]);
    assert.deepEqual(report.recommendedTestFiles, [regression]);
  });

  test('单点读取在挂载后发现新文件，文件删除后立即返回 null', async t => {
    const { repoDir, write, commitFiles, mount } = createFixture(t);
    const { readSingleProjectFileLive } = await import('../../src/server/studio/sample-projects');
    const owner = 'studio-live-single-file';
    commitFiles({ 'src/main.ts': 'export const ready = true;\n' });
    const { repoUrl, branch } = await mount(owner);
    const path = 'src/nested/on-demand.ts';
    const read = () => readSingleProjectFileLive(owner, repoUrl, branch, path);
    assert.equal(await read(), null);

    const content = "export const label = '本机正文';\n";
    write(path, content);
    const file = await read();
    assert.ok(file);
    assert.equal(file.path, path);
    assert.equal(file.content, content);
    assert.equal(file.language, 'typescript');

    unlinkSync(join(repoDir, path));
    assert.equal(await read(), null);
  });

  test('离线 Agent 的流式正文点名工作树中实际修改的文件', async t => {
    const { write, git, commitFiles, mount } = createFixture(t);
    const { runStudioStream } = await import('../../src/server/studio/engine');
    const owner = 'studio-live-chat';
    // 普通文本不在源码采集列表中，文件名也不出现在提示词里。
    const changed = 'notes/dispatch-ledger.txt';
    commitFiles({ 'src/main.ts': 'export const ready = true;\n', [changed]: 'pending\n' });
    write(changed, 'dispatched\n');
    await mount(owner);
    assert.equal(git('diff', '--name-only', 'HEAD'), changed);

    const request = {
      owner, mode: 'chat' as const, forceLocalEngine: true,
      prompt: '我刚改了哪些未提交文件？请查看工作树 git diff',
    };
    const deltas: string[] = [];
    const completedModes: string[] = [];
    await runStudioStream(request, event => {
      if (event.type === 'error') assert.fail(event.message);
      if (event.type === 'delta') deltas.push(event.text);
      if (event.type === 'done') completedModes.push(event.mode);
    }, t.signal);
    assert.deepEqual(completedModes, ['local-engine']);
    assert.ok(deltas.join('').includes(basename(changed)), `回复正文应包含 ${changed} 的文件名`);
  });
});
