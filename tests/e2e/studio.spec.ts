import { randomUUID } from 'node:crypto';
import { db } from '../../src/server/audit/store';
import { seedStudioSnapshot } from '../support/studio-snapshot';
import { expect, test, type Page } from './fixtures';

async function connectStudioFixture(page: Page) {
  process.env.REPOCARE_DB_PATH = process.env.REPOCARE_E2E_DB_PATH ?? 'test-results/e2e.sqlite';
  const owner = randomUUID();
  seedStudioSnapshot(owner, 'nextjs-taskhub');
  await page.context().addCookies([
    { name: 'repocare_audit_session', value: owner, domain: '127.0.0.1', path: '/' },
  ]);
}

test.afterAll(() => {
  try {
    db().close();
  } catch {
    /* Optional cleanup when SQLite was opened in test process. */
  }
});

test('two Studio workspaces keep review, tests, architecture and API workflows connected', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await connectStudioFixture(page);
  await page.goto('/studio');
  await expect(page.getByRole('heading', { level: 1, name: '代码审查与测试' })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "一级空间轮转母轨" })).toBeVisible();
  const sidebarNav = page.getByRole('navigation', { name: '本地开发流程' });
  const studioLinks = sidebarNav.locator('a[href^="/studio"]');
  await expect(studioLinks).toHaveText(['代码审查与测试', '架构与接口']);
  const tools = page.getByRole('navigation', { name: '工作台工具' });
  await expect(tools.getByRole('link')).toHaveText(['代码审查', '单元测试']);
  await expect(tools.getByRole('link', { name: '代码审查' })).toHaveAttribute('aria-current', 'page');

  await expect(
    page.locator('#main-content').getByText(/repocare-qa\/maintenance-tests/),
  ).toBeVisible();
  await expect(page.getByLabel('代码审查工程指标')).toBeVisible();
  await expect(page.getByLabel('架构依赖拓扑交互画布')).toHaveCount(0);

  const fileNav = page.getByLabel('待审查文件与问题列表', { exact: true });
  await expect(fileNav).toBeVisible();
  await expect(page.getByRole('region', { name: /源码审查画布/ })).toBeVisible();

  const fileItem = fileNav.getByRole('listitem').nth(1);
  const file = (await fileItem.getAttribute('title'))!;
  await fileItem.getByRole('button').click();
  await expect(page.getByRole('region', { name: `${file} 源码审查画布` })).toBeVisible();
  await tools.getByRole('link', { name: '单元测试' }).press('Enter');
  await expect(page.getByLabel('目标被测文件：')).toHaveValue(file);
  await expect(page.getByLabel('被测模块源码', { exact: true })).toHaveAttribute('inert', '');
  await expect(sidebarNav.getByRole('link', { name: '代码审查与测试' })).toHaveAttribute('aria-current', 'page');
  await page.goBack();
  await expect(page.getByRole('region', { name: `${file} 源码审查画布` })).toBeVisible();
  await page.goForward();
  await expect(page.getByLabel('目标被测文件：')).toHaveValue(file);

  await sidebarNav.getByRole('link', { name: '架构与接口' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '架构图' })).toBeVisible();
  await expect(tools.getByRole('link')).toHaveText(['API 调试与文档']);
  await expect(page.getByRole('tab', { name: '3D', exact: true })).toHaveAttribute('aria-selected', 'true');
  await tools.getByRole('link', { name: 'API 调试与文档' }).click();
  await expect(sidebarNav.getByRole('link', { name: '架构与接口' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByLabel('接口请求仿真链路')).toBeVisible();
  await expect(page.getByRole('button', { name: '复制 cURL' }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: '复制 Fetch' }).first()).toBeVisible();
  await page.getByRole('button', { name: '模拟请求', exact: true }).first().click();
  await expect(page.getByLabel('API 本地请求仿真')).toBeVisible();
  await expect(page.getByText(/HTTP 20\d/).first()).toBeVisible();

  await page.getByRole('button', { name: 'OpenAPI 3.0 文档' }).click();
  await expect(page.getByRole('region', { name: 'openapi.yaml 源码内容' })).toBeVisible();
  await tools.getByRole('link', { name: '架构与依赖图' }).click();
  await page.getByRole('tab', { name: 'Mermaid' }).click();
  const commandDock = page.getByRole('region', { name: '工程任务指令栏' });
  await expect(commandDock.getByRole('button', { name: '生成 Mermaid 架构图', exact: true })).toBeVisible();
  await commandDock.getByRole('checkbox', { name: '仅用本地静态+RAG引擎（离线零Token）', exact: true }).check();
  await commandDock.getByRole('button', { name: '开始流式分析', exact: true }).click();

  await expect(page.getByRole('region', { name: '架构产物静态检查' })).toBeVisible({ timeout: 15000 });
  await page.getByRole('button', { name: '执行记录', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Agent 执行阶段进度' })).toBeVisible();
  await expect(page.getByRole('button', { name: '核心请求时序图' })).toBeVisible();
  await expect(page.getByRole('region', { name: '模块依赖统计' })).toBeVisible();
  await page.getByRole('button', { name: '保存到草稿与交付' }).click();
  await expect(page.locator('.toast')).toContainText('已保存至「草稿与交付」');

  // 在完整 Diff 中应用全部补丁，检查剩余待处理问题数。
  await sidebarNav.getByRole('link', { name: '代码审查与测试' }).click();
  await page.getByRole('button', { name: '检查代码' }).click();
  await expect(page.getByRole('tab', { name: '完整 Diff' })).toBeVisible({ timeout: 15000 });
  await page.getByRole('tab', { name: '完整 Diff' }).click();
  await page.getByRole('button', { name: '应用全部补丁' }).click();
  await expect(page.getByText('待处理问题 0 项', { exact: true })).toBeVisible();

  await tools.getByRole('link', { name: '单元测试' }).click();
  await expect(tools.getByRole('link', { name: '单元测试' })).toHaveAttribute('aria-current', 'page');
  await page.getByRole('button', { name: /生成模块核心单测/ }).click();
  await expect(page.getByLabel('源码规则断言结果')).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('通过 4/4 项断言')).toBeVisible();
});

test('MCP tools are available by direct link and through settings navigation', async ({
  page,
}) => {
  await connectStudioFixture(page);
  await page.goto('/settings?section=mcp');
  const mcpHeading = page.getByRole('heading', { level: 2, name: 'MCP 标准协议与端侧协同', exact: true });
  await expect(mcpHeading).toBeVisible();
  await expect(page.getByText('rag_search_code')).toBeVisible();
  await page.getByRole('button', { name: '试跑验证' }).first().click();
  await expect(page.getByText(/工具返回：/)).toBeVisible();

  const sidebar = page.getByRole('complementary', { name: '主导航' });
  await sidebar.getByRole('link', { name: '工作区设置（MCP）', exact: true }).click();
  await expect(page.locator('#sv-nav-models')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#sv-panel-models')).toBeVisible();
  const settingsNav = page.getByRole('navigation', { name: '设置模块' });
  const mcpButton = settingsNav.getByRole('button', { name: /^MCP 与端侧引擎/ });
  await mcpButton.click();
  await expect(mcpButton).toHaveAttribute('aria-pressed', 'true');
  await expect(mcpHeading).toBeVisible();
});

test('3D layered architecture deck, slide-over module drawer, CareCore mascot & 390px layout work cleanly', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const paths = ['ui/Home.tsx', 'ui/Settings.tsx', 'app/api/users.ts', 'app/api/tasks.ts', 'lib/service.ts', 'lib/security.ts', 'tests/users.spec.ts'];
  let includeEdges = true;
  await page.addInitScript(() => {
    const state = Object.assign(window, { architectureDraws: 0 });
    const original = WebGL2RenderingContext.prototype.drawElements;
    WebGL2RenderingContext.prototype.drawElements = function (...args) {
      if (this.canvas instanceof HTMLCanvasElement && this.canvas.closest('.hcg-stage')) state.architectureDraws++;
      return original.apply(this, args);
    };
  });
  const files = paths.map(path => ({ path, language: 'typescript', size: 1200 }));
  await page.route('**/api/workbench/studio', route => route.fulfill({ json: route.request().method() === 'GET' ? {
    project: { repoUrl: 'https://github.com/example/architecture', fullName: 'example/architecture', branch: 'main', sha: 'a'.repeat(40), sourceKind: 'github' },
    files, ragIndex: null, modelConfigured: false, endpointsPreview: [], fileRisks: [],
    architectureGraph: { nodes: paths.map(path => ({ id: path, path, layer: 'module' })), edges: includeEdges ? [{ from: paths[0], to: paths[2] }, { from: paths[2], to: paths[4] }] : [] },
  } : { file: { content: 'export const version = 1;' } } }));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1366, height: 860 });
  await page.goto('/studio?panel=explore');
  await expect(page.getByRole('heading', { level: 1, name: '架构图' })).toBeVisible();
  await expect(page.getByRole('tab', { name: '3D', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByLabel('架构依赖拓扑交互画布').locator('canvas')).toBeVisible({ timeout: 15000 });
  const canvas = page.locator('.hcg-stage canvas');
  const bounds = await canvas.boundingBox();
  expect(bounds!.y).toBeLessThan(180);
  expect(bounds!.height).toBeGreaterThan(860 * 0.65);
  await expect(page.getByRole('button', { name: '复位视角' })).toBeEnabled();
  await page.getByRole('button', { name: '复位视角' }).click();
  const relation = page.getByRole('region', { name: '图中依赖' });
  await expect(relation).toContainText('7 个文件 · 2 条连线');
  await expect(relation.locator('.hcg-relation-path button')).toHaveText(['Home.tsx', 'users.ts']);
  await relation.getByRole('button', { name: '下一条依赖' }).click();
  await expect(relation.locator('.hcg-relation-path button')).toHaveText(['users.ts', 'service.ts']);
  const scene = page.locator('.hcg-root');
  await expect(scene).toHaveAttribute('data-flow', 'paused');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(scene).toHaveAttribute('data-flow', 'running');
  const drawsOverFrames = () => page.evaluate(async () => {
    const state = window as Window & { architectureDraws?: number };
    const start = state.architectureDraws ?? 0;
    for (let frame = 0; frame < 6; frame++) await new Promise(requestAnimationFrame);
    return (state.architectureDraws ?? 0) - start;
  });
  await expect.poll(drawsOverFrames).toBeGreaterThan(0);
  await page.mouse.move(0, 0);
  const animatedFrame = await canvas.screenshot();
  await expect.poll(async () => !(await canvas.screenshot()).equals(animatedFrame)).toBe(true);
  await page.getByRole('button', { name: '暂停流动', exact: true }).click();
  await expect(scene).toHaveAttribute('data-flow', 'paused');
  await page.mouse.move(0, 0);
  await expect.poll(drawsOverFrames).toBe(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: '播放流向', exact: true }).click();
  await expect.poll(drawsOverFrames).toBeGreaterThan(0);
  await page.getByRole('button', { name: '暂停流动', exact: true }).click();
  await page.getByRole('button', { name: '显示所有文件名' }).click();
  await expect(page.locator('.hcg-node-tag')).toHaveCount(files.length);
  await expect(scene.getByRole('button', { name: '测试文件：tests/users.spec.ts', exact: true })).toBeVisible();
  await expect(scene.getByRole('button', { name: '业务模块：lib/service.ts', exact: true })).toBeVisible();
  const sourceLabel = scene.getByRole('button', { name: '界面组件：ui/Home.tsx', exact: true });
  const anchor = () => sourceLabel.evaluate(element => element.style.left + ':' + element.style.top);
  const homeAnchor = await anchor();
  await canvas.hover({ position: { x: 32, y: 90 } });
  await page.mouse.wheel(0, -240);
  await expect.poll(anchor).not.toBe(homeAnchor);
  await page.mouse.move(0, 0);
  await expect.poll(drawsOverFrames).toBe(0);
  const zoomedAnchor = await anchor();
  const originalCanvas = await canvas.elementHandle();
  const lightFrame = await canvas.screenshot();
  await page.locator('.theme-toggle:visible').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(scene).toHaveAttribute('data-flow', 'paused');
  await expect.poll(async () => !(await canvas.screenshot()).equals(lightFrame)).toBe(true);
  expect(await canvas.evaluate((current, original) => current === original, originalCanvas)).toBe(true);
  expect(await anchor()).toBe(zoomedAnchor);
  await page.screenshot({ path: test.info().outputPath('architecture-dark.png') });
  await page.locator('.theme-toggle:visible').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: '复位视角' }).click();
  await page.locator('.hcg-node-tag').filter({ hasText: 'Home.tsx' }).click();
  await expect(page.locator('.scdr-panel')).toHaveClass(/is-open/);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '显示所有文件名' }).click();
  await page.screenshot({ path: test.info().outputPath('architecture-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(canvas).toBeInViewport();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
  await page.screenshot({ path: test.info().outputPath('architecture-mobile.png') });
  includeEdges = false;
  await page.reload();
  await expect(page.locator('.hcg-root')).toHaveAttribute('data-scene', 'ready');
  await expect(relation).toContainText('当前图中的文件未匹配到导入关系');
  await expect(page.getByRole('button', { name: '播放流向' })).toBeDisabled();
  await expect(scene).toHaveAttribute('data-flow', 'unavailable');
  includeEdges = true;
  await page.reload();
  await page.setViewportSize({ width: 1366, height: 860 });
  await expect(scene).toHaveAttribute('data-scene', 'ready');
  await canvas.dispatchEvent('webglcontextlost', { cancelable: true });
  await expect(scene).toHaveAttribute('data-scene', 'fallback');
  await expect(scene.locator('.hcg-fallback-grid button')).toHaveCount(files.length);
  await expect(scene.getByRole('button', { name: '测试文件：tests/users.spec.ts', exact: true })).toBeVisible();

  // 切换至 2D 四层架构泳道并开启请求流仿真
  await page.getByRole('tab', { name: 'Mermaid' }).click();
  await expect(page.locator('.cs-egw-blueprint-stage')).toBeVisible();
  await expect(page.getByRole('link', { name: 'API 调试与文档', exact: true })).toHaveAttribute('href', /panel=api/);
  await page.getByRole('tab', { name: '2D 泳道' }).click();
  await page.getByRole('button', { name: /模拟请求流/ }).click();
  await expect(page.getByRole('button', { name: /停止仿真/ })).toBeVisible();

  // 点击底部模块文件条，自动平滑滑出右侧模块详情与源码抽屉
  await page.locator('.studio-file-btn').first().click();
  const drawer = page.getByLabel('模块调用影响与源码检视', { exact: true });
  await expect(drawer).toHaveClass(/is-open/);
  await expect(drawer.getByRole('region', { name: /源码内容/ })).toBeVisible();
  await drawer.getByRole('button', { name: '收起源码侧边栏' }).click();
  await expect(drawer).not.toHaveClass(/is-open/);

  // 验证可拖拽品牌桌宠与 390px 窄屏零横向溢出
  const mascot = page.getByRole('button', { name: '打开 AI 代码问答小助手' });
  await mascot.focus();
  await mascot.press('Enter');
  await expect(page.getByLabel('CareCore 快捷星盘导航')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(mascot).toHaveAttribute('aria-expanded', 'false');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const shell = document.querySelector('.main-shell');
        const margin = shell ? getComputedStyle(shell).marginLeft : '0px';
        return margin === '0px'
          ? document.documentElement.scrollWidth - window.innerWidth
          : 999;
      }),
    )
    .toBeLessThanOrEqual(1);
});

test('workspace retains both the evidence shortcut and direct Studio guides', async ({ page }) => {
  await page.goto('/overview');
  await expect(page.getByRole('link', { name: '验证案例' })).toHaveAttribute('href', '/evidence');
  await page.keyboard.press('Control+k');
  await page.getByRole('textbox', { name: '搜索页面' }).fill('验证案例');
  await page.getByRole('button', { name: /验证案例/ }).click();
  await expect(page).toHaveURL(/\/evidence$/);
  await page.goto('/docs/studio');
  await expect(page.getByRole('heading', { level: 1, name: '代码开发辅助' })).toBeVisible();
});

test('mobile navigation and search reach both workspaces before connecting a project', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/studio?panel=workbench&mode=unit-tests');
  const tools = page.getByRole('navigation', { name: '工作台工具' });
  await expect(tools.getByRole('link', { name: '单元测试' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: '尚未连接项目' })).toBeVisible();
  await page.getByRole('button', { name: '打开导航' }).click();
  const sidebar = page.getByRole('navigation', { name: '本地开发流程' });
  await expect(sidebar.getByRole('link', { name: '代码审查与测试' })).toHaveAttribute('aria-current', 'page');
  await sidebar.getByRole('link', { name: '架构与接口' }).click();
  await expect(page.getByRole('navigation', { name: '工作台工具' }).getByRole('link', { name: 'API 调试与文档' })).toBeVisible();
  await page.keyboard.press('Control+k');
  await page.getByRole('textbox', { name: '搜索页面' }).fill('OpenAPI');
  const results = page.getByRole('dialog');
  await expect(results.getByRole('button', { name: /API 调试与文档/ })).toHaveCount(1);
  await results.getByRole('button', { name: /API 调试与文档/ }).press('Enter');
  await expect(tools.getByRole('link', { name: 'API 调试与文档' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: '尚未连接项目' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
});

test('a bookmarked architecture source and an API-to-test handoff use the intended file', async ({ page }) => {
  await connectStudioFixture(page);
  const routeFile = 'src/app/api/tasks/[id]/route.ts';
  await page.goto(`/studio?panel=workbench&mode=architecture&file=${encodeURIComponent(routeFile)}`);
  await expect(page.getByRole('tab', { name: 'Mermaid' })).toHaveAttribute('aria-selected', 'true');
  const drawer = page.getByLabel('模块调用影响与源码检视', { exact: true });
  await expect(drawer.getByRole('combobox')).toHaveValue(routeFile);
  await expect(page.locator('.scdr-panel')).toHaveCount(1);
  await drawer.getByRole('button', { name: '收起源码侧边栏' }).click();
  await page.getByRole('checkbox', { name: '仅用本地静态+RAG引擎（离线零Token）', exact: true }).check();
  const tools = page.getByRole('navigation', { name: '工作台工具' });
  await tools.getByRole('link', { name: 'API 调试与文档' }).click();
  const row = page.getByRole('list', { name: '提取出的后端 API 路由列表' }).getByRole('listitem').first();
  const source = await row.getByRole('button', { name: /route\.ts:\d+/ }).getAttribute('title');
  const file = source!.replace(/^定位至源码：/, '').replace(/:\d+$/, '');
  expect(file).not.toBe(routeFile);
  const request = page.waitForRequest((req) => req.url().endsWith('/api/workbench/studio/stream') && req.method() === 'POST');
  await row.getByRole('button', { name: '测此接口' }).click();
  expect((await request).postDataJSON()).toMatchObject({ selectedPath: file, mode: 'unit-tests', preferLocalEngine: true });
  await expect(page.getByLabel('目标被测文件：')).toHaveValue(file);
  await expect(page.getByLabel('源码规则断言结果')).toContainText(file);
  await page.getByLabel('目标被测文件：').selectOption(routeFile);
  await expect(page.getByLabel('源码规则断言结果')).toHaveCount(0);
  await tools.getByRole('link', { name: '代码审查' }).click();
  await expect(page.getByRole('region', { name: `${routeFile} 源码审查画布` })).toBeVisible();
});
