import { expect, test } from './fixtures';

test('a narrow-screen reader can inspect all three receipts without a model or project', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const requests: string[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) requests.push(request.url()); });
  await page.goto('/evidence');
  const cases = page.locator('.ev-case');
  await expect(cases.nth(0).getByRole('cell', { name: '断言失败 3/3' }).last()).toBeVisible();
  await cases.nth(1).locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(cases.nth(1).getByRole('table')).toBeVisible();
  await expect(cases.nth(0).getByRole('table')).not.toBeVisible();
  await cases.nth(2).locator('summary').click();
  await expect(cases.nth(2).getByRole('cell', { name: '受阻 3/3' }).first()).toBeVisible();
  const receipt = await page.request.get('/evidence/dotenv-blocked.json');
  expect((await receipt.json()).recordedState).toBe('blocked');
  await expect(page.getByRole('heading', { name: /跨生态 12 仓双版同测试对照基准/ })).toBeVisible();
  await expect(page.locator('.ev-bench-item')).toHaveCount(12);
  await expect(page.getByRole('heading', { name: /40 仓多语言开源治理体检与草稿复检基线/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  expect(requests.filter(url => /\/api\/(models|workbench|audit|mcp)/.test(url))).toEqual([]);
});
