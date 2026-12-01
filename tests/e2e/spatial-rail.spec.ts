import { expect, test } from './fixtures';

const project = {
  repoUrl: 'https://github.com/example/spatial-rail',
  fullName: 'example/spatial-rail',
  branch: 'main',
  updatedAt: '2026-10-21T09:00:00Z',
};

test.beforeEach(async ({ page }) => {
  await page.route('**/api/workbench', route => route.fulfill({ json: {
    project, runs: [], drafts: [], github: null,
    usage: { calls: 0, inputTokens: 0, outputTokens: 0, failures: 0 },
  } }));
  await page.route('**/api/workbench/local', route => route.fulfill({ json: { workspace: null, tree: null } }));
  await page.route('**/api/workbench/overview', route => route.fulfill({ json: {
    project, report: null, latestRun: null, history: [], draftCount: 0, journey: null,
  } }));
  await page.route('**/api/workbench/counts', route => route.fulfill({ json: {
    repoUrl: project.repoUrl, issues: 0, pulls: 0, fetchedAt: project.updatedAt,
  } }));
  await page.route('**/api/workbench/activity', route => route.fulfill({ json: {
    scope: 'spatial-rail', repoUrl: project.repoUrl, branch: project.branch, items: [],
    modelConfigured: false, workerOnline: false, sandboxConfigured: false, reproductionWorkerOnline: false,
  } }));
});

test('Web 宽屏母轨双卡动态收起与悬停展开、顶栏单层圆角无杂边且零桌面端留白侵入', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/local');

  // 1. 纯 Web 环境隔离：无桌面端标记、无顶缘拖拽遮挡层、顶栏右侧无 138px 系统按钮留白
  const webEnv = await page.evaluate(() => {
    const rootStyle = getComputedStyle(document.documentElement);
    const shellBefore = getComputedStyle(document.querySelector('.main-shell')!, '::before');
    const topbarStyle = getComputedStyle(document.querySelector('.topbar')!);
    const searchRect = document.querySelector('.topbar .search-button')!.getBoundingClientRect();
    return {
      isDesktopAttr: document.documentElement.dataset.desktop ?? null,
      safeRight: rootStyle.getPropertyValue('--titlebar-safe-right').trim(),
      dragOverlayCount: document.querySelectorAll('.rc-desktop-top-drag').length,
      desktopPillCount: document.querySelectorAll('.desk-runtime-pill').length,
      shellBeforeContent: shellBefore.content,
      topbarShadow: topbarStyle.boxShadow,
      searchBtnHeight: searchRect.height,
    };
  });
  expect(webEnv.isDesktopAttr).toBeNull();
  expect(webEnv.safeRight).toBe('0px');
  expect(webEnv.dragOverlayCount).toBe(0);
  expect(webEnv.desktopPillCount).toBe(0);
  expect(webEnv.shellBeforeContent).toBe('none');
  expect(webEnv.topbarShadow).toBe('none');
  expect(webEnv.searchBtnHeight).toBeLessThanOrEqual(42);

  const rail = page.getByRole('navigation', { name: '一级空间轮转母轨', exact: true });
  const topCard = rail.locator('.rc-pole-card.is-slot-top');
  const bottomCard = rail.locator('.rc-pole-card.is-slot-bottom');
  await expect(rail).toBeVisible();
  await expect(topCard).toContainText('本地开发');
  await expect(topCard).toHaveAttribute('aria-pressed', 'true');
  await expect(bottomCard).toContainText('远端协同');

  // 2. 点击切换至远端协同 (/overview)：双卡互换后自动平滑收起为 56px 窄轨
  await rail.locator('.rc-hub-dial').click();
  await expect(page).toHaveURL('/overview');
  await expect(rail).toHaveAttribute('data-collapsed', 'true');
  await expect.poll(async () => Math.round((await rail.boundingBox())?.width ?? 0)).toBe(56);

  // 3. 鼠标移到左侧收起窄轨上：自动丝滑展开为 176px 完整双卡面板，并可切回本地开发 (/local)
  await page.mouse.move(600, 300);
  await rail.hover();
  await expect(rail).toHaveAttribute('data-collapsed', 'false');
  await expect.poll(async () => Math.round((await rail.boundingBox())?.width ?? 0)).toBe(176);
  await expect(topCard).toContainText('远端协同');
  await expect(bottomCard).toContainText('本地开发');

  await bottomCard.click();
  await expect(page).toHaveURL('/local');
  await expect(rail).toHaveAttribute('data-collapsed', 'true');

  // 4. 收起二级侧边栏后，最左空间母轨依然常驻视口可见且可悬停展开
  await page.getByRole('button', { name: '收起侧边栏', exact: true }).click();
  await expect(page.getByRole('button', { name: '展开侧边栏', exact: true })).toHaveAttribute('aria-expanded', 'false');
  await expect(rail).toBeVisible();
  await expect(rail).toBeInViewport();
  await page.mouse.move(600, 300);
  await rail.hover();
  await expect(rail).toHaveAttribute('data-collapsed', 'false');
});

test('窄屏概览无横向溢出，可从导航抽屉切换至本地空间', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/overview');
  await expect(page.getByRole('heading', { name: 'spatial-rail', exact: true })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  await page.getByRole('button', { name: '打开导航', exact: true }).click();
  const switcher = page.locator('#workspace-sidebar').getByRole('region', { name: '双域工作空间卡片切换器', exact: true });
  await expect(switcher).toBeVisible();
  await switcher.getByRole('button', { name: /^本地开发/, pressed: false }).click();
  await expect(page).toHaveURL('/local');
});

test('母轨收起后连续点击切换多个子模块，左侧母轨与二级栏全程持久挂载、零弹开闪烁', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route('**/api/workbench/items**', route => route.fulfill({ json: { items: [], hasNext: false } }));
  await page.route('**/api/workbench/drafts**', route =>
    route.fulfill({ json: { drafts: [], report: null, total: 0, projectTotal: 0, offset: 0, hasNext: false, siblingCounts: {} } }),
  );
  await page.goto('/local');

  const rail = page.getByRole('navigation', { name: '一级空间轮转母轨', exact: true });
  await rail.locator('.rc-hub-dial').click();
  await expect(page).toHaveURL('/overview');
  await expect(rail).toHaveAttribute('data-collapsed', 'true');
  await expect.poll(async () => Math.round((await rail.boundingBox())?.width ?? 0)).toBe(56);

  // 将鼠标保持在主内容区域，启动逐帧宽度与 DOM 实例监控
  await page.mouse.move(720, 320);
  await page.evaluate(() => {
    const win = window as unknown as {
      __railNode?: Element | null;
      __sidebarNode?: Element | null;
      __railWidths?: number[];
      __collapsedStates?: string[];
      __stopMonitor?: boolean;
    };
    const railEl = document.querySelector('.rc-spatial-rail')!;
    const sidebarEl = document.querySelector('#workspace-sidebar')!;
    win.__railNode = railEl;
    win.__sidebarNode = sidebarEl;
    win.__railWidths = [];
    win.__collapsedStates = [];
    win.__stopMonitor = false;
    const sample = () => {
      if (win.__stopMonitor) return;
      const curRail = document.querySelector('.rc-spatial-rail');
      if (curRail) {
        win.__railWidths!.push(Math.round(curRail.getBoundingClientRect().width));
        win.__collapsedStates!.push(curRail.getAttribute('data-collapsed') || '');
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });

  const sidebar = page.locator('#workspace-sidebar');
  for (const [label, expectedUrl] of [
    ['项目体检', /\/audit\?zone=remote/],
    ['Issue 分诊', /\/issues$/],
    ['PR 检查', /\/pull-requests$/],
    ['草稿与交付', /\/improvements$/],
    ['项目概览', /\/overview$/],
  ] as const) {
    await sidebar.getByRole('link', { name: label, exact: true }).click();
    await expect(page).toHaveURL(expectedUrl);
  }

  const report = await page.evaluate(() => {
    const win = window as unknown as {
      __railNode?: Element | null;
      __sidebarNode?: Element | null;
      __railWidths?: number[];
      __collapsedStates?: string[];
      __stopMonitor?: boolean;
    };
    win.__stopMonitor = true;
    return {
      sameRailDom: document.querySelector('.rc-spatial-rail') === win.__railNode,
      sameSidebarDom: document.querySelector('#workspace-sidebar') === win.__sidebarNode,
      maxWidth: Math.max(...(win.__railWidths || [0])),
      minWidth: Math.min(...(win.__railWidths || [0])),
      everExpanded: (win.__collapsedStates || []).some(state => state !== 'true'),
    };
  });

  expect(report.sameRailDom).toBe(true);
  expect(report.sameSidebarDom).toBe(true);
  expect(report.everExpanded).toBe(false);
  expect(report.minWidth).toBe(56);
  expect(report.maxWidth).toBe(56);
});
