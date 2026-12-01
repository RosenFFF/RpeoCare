import { expect, test } from './fixtures';

test('project modules share one mobile connection form and keep independent features available', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  for (const path of ['/overview', '/studio', '/studio?panel=explore', '/issues', '/pull-requests', '/improvements', '/audit?new=1', '/settings?section=policy']) {
    await page.goto(path);
    const panel = page.getByRole('region', { name: '尚未连接项目', exact: true });
    await expect(panel).toBeVisible();
    const input = panel.getByLabel('GitHub 仓库地址');
    if (path !== '/overview') {
      const shortcut = panel.getByRole('button', { name: '快速连接' });
      await expect(shortcut).toHaveAttribute('aria-expanded', 'false');
      await expect(input).toBeHidden();
      await shortcut.click();
      await expect(input).toBeFocused();
    }
    await expect(input).toHaveValue('');
    await expect(panel.getByRole('button', { name: '连接项目' })).toBeDisabled();
    const bounds = await input.boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
    if (path === '/overview') {
      await expect(panel.getByText('先连接 GitHub 仓库，再开始体检或代码审查。')).toBeVisible();
      await expect(input).toBeInViewport({ ratio: 1 });
      await expect(panel.getByRole('button', { name: '连接项目' })).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole('region', { name: '项目维护地图' })).toBeVisible();
    }
    if (path.startsWith('/audit')) {
      await expect(page.locator('.as-composer')).toHaveCount(0);
      await page.getByText('离线验证', { exact: true }).click();
      await expect(page.getByRole('button', { name: /体检内置示例/ })).toBeVisible();
    }
  }
  await page.goto('/settings?section=models');
  await expect(page.locator('#sv-panel-models')).toBeVisible();
  await expect(page.getByRole('region', { name: '尚未连接项目' })).toHaveCount(0);
});

test('audit keeps input on failure and connects in place without starting a run', async ({ page }) => {
  const repoUrl = 'https://github.com/example/my-project';
  const project = { repoUrl, fullName: 'example/my-project', branch: 'main', sourceKind: 'github' };
  let attempts = 0, starts = 0;
  await page.route('**/api/workbench', route => {
    if (route.request().method() === 'POST') {
      attempts++;
      return route.fulfill(attempts === 1 ? { status: 502, json: { error: '仓库暂时不可用' } } : { json: project });
    }
    return route.fulfill({ json: { project: attempts === 2 ? project : null, github: null, drafts: [], runs: [], usage: {} } });
  });
  page.on('request', req => { if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/audit/runs') starts++; });
  await page.goto('/audit?new=1');
  const panel = page.getByRole('region', { name: '尚未连接项目' });
  await panel.getByRole('button', { name: '快速连接' }).click();
  await panel.getByLabel('GitHub 仓库地址').fill(repoUrl);
  await panel.getByRole('button', { name: '连接项目' }).click();
  await expect(panel.getByRole('alert')).toHaveText('仓库暂时不可用');
  await expect(panel.getByLabel('GitHub 仓库地址')).toHaveValue(repoUrl);
  await panel.getByRole('button', { name: '收起' }).click();
  await expect(panel.getByRole('textbox')).toHaveCount(0);
  await panel.getByRole('button', { name: '快速连接' }).click();
  await expect(panel.getByLabel('GitHub 仓库地址')).toHaveValue(repoUrl);
  await panel.getByRole('button', { name: '连接项目' }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.locator('#as-repo-url')).toHaveValue(repoUrl);
  await expect(page).toHaveURL(/\/audit\?new=1$/);
  expect(starts).toBe(0);
});
