import { expect, test } from './fixtures';

test('a guest can connect from the welcome hint without starting a task', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const posts: string[] = [];
  page.on('request', request => { if (request.method() === 'POST') posts.push(new URL(request.url()).pathname); });
  await page.goto('/');
  const hint = page.getByRole('complementary', { name: '项目连接提示' });
  await expect(hint.getByRole('link', { name: '去连接项目' })).toBeInViewport();
  await hint.getByRole('link', { name: '去连接项目' }).click();
  await expect(page).toHaveURL(/\/overview#connect-project$/);
  await expect(page.getByLabel('GitHub 仓库地址')).toBeFocused();
  await expect(page.getByRole('region', { name: '项目维护地图' })).toBeVisible();
  expect(posts).toEqual([]);
});

test('the welcome hint can be dismissed for the tab and never covers account views', async ({ page }) => {
  await page.goto('/');
  const hint = page.getByRole('complementary', { name: '项目连接提示' });
  await hint.getByRole('button', { name: '本次不再提示连接项目' }).click();
  await expect(page.getByRole('link', { name: '开始使用' })).toBeFocused();
  await page.reload();
  await expect(page.getByText('公开仓库可直接开始体检')).toBeVisible();
  await expect(hint).toHaveCount(0);
  await page.getByRole('button', { name: '登录账户' }).click();
  await expect(page.getByRole('heading', { name: '登录 RepoCare', exact: true })).toBeVisible();
  await expect(hint).toHaveCount(0);
});

test('welcome uses the login step only when the workspace requires it', async ({ page }) => {
  await page.route('**/api/auth/session?view=welcome', route => route.fulfill({ json: { projectAction: 'login' } }));
  await page.goto('/');
  const hint = page.getByRole('complementary', { name: '项目连接提示' });
  await hint.getByRole('button', { name: '去登录' }).click();
  await expect(page).toHaveURL(/\/\?auth=login$/);
  await expect(page.getByRole('heading', { name: '登录 RepoCare', exact: true })).toBeVisible();
  await expect(hint).toHaveCount(0);
});

for (const width of [1440, 390]) {
  test(`brand sculpture stays mounted across account views at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    const brand = page.getByRole('region', { name: 'RepoCare 品牌展示' });
    await expect(page.getByRole('heading', { name: /让好的项目，.*一直生长。/ })).toBeVisible();
    await expect(brand.locator('canvas')).toBeVisible();
    const canvas = await brand.locator('canvas').elementHandle();
    await brand.getByRole('button', { name: '复位品牌雕塑' }).click();
    await expect(page.getByRole('link', { name: '开始使用' })).toHaveAttribute('href', '/workspace');
    await page.getByRole('button', { name: '登录账户' }).click();
    await expect(page.getByRole('heading', { name: '登录 RepoCare', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '使用 GitHub 授权登录' })).toBeVisible();
    const giteeLink = page.getByRole('link', { name: '连接 Gitee 私人令牌', exact: true });
    await expect(giteeLink).toBeVisible();
    await expect(giteeLink).toHaveAttribute('href', '/settings?section=gitee');
    await page.getByRole('button', { name: '邮箱注册' }).click();
    await expect(page.getByLabel('确认密码')).toBeVisible();
    await page.goBack();
    await page.getByRole('button', { name: '忘记密码？' }).click();
    await expect(page.getByRole('heading', { name: '找回登录密码', exact: true })).toBeVisible();
    expect(await brand.locator('canvas').evaluate((current, original) => current === original, canvas)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: '登录 RepoCare', exact: true })).toBeVisible();
    await expect(brand.locator('canvas')).toBeVisible();
  });
}
