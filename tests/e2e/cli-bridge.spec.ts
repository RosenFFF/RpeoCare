import { randomUUID } from 'node:crypto';
import revised from '../../public/evidence/dotenv-revised.json';
import first from '../../public/evidence/dotenv-first.json';
import { db } from '../../src/server/audit/store';
import { seedStudioSnapshot } from '../support/studio-snapshot';
import { expect, test, type Page } from './fixtures';

async function connectCliSession(page: Page) {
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

test('CLI ecosystem settings issues token, blocks regressed receipt, and links synced drafts cleanly on desktop & 390px', async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  await connectCliSession(page);

  await page.setViewportSize({ width: 1366, height: 860 });
  await page.goto('/settings?section=cli');

  await expect(
    page.getByRole('heading', { name: 'RepoCare CLI 生态与 Web 双向联动中心' }),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: '工作区设置（CLI）' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(
    page.getByRole('navigation', { name: '设置模块' }).getByRole('button', { name: /^CLI 与终端联动/ }),
  ).toHaveAttribute('aria-pressed', 'true');

  // 1. 在 Web 界面签发一枚双向同步 CLI 访问令牌
  await page.getByLabel('终端标识名称').fill('E2E 联动终端');
  await page.getByRole('button', { name: '签发 CLI 令牌' }).click();

  const banner = page.locator('.cli-secret-banner');
  await expect(banner).toBeVisible();
  const plainToken = (await banner.locator('code').first().textContent())?.trim() || '';
  expect(plainToken).toMatch(/^rc_cli_[a-f0-9]{48}$/);

  // 2. 模拟本地 CLI 携带 Bearer Token 推送含回归的候选回执 -> 服务端硬阻断 (HTTP 422)
  const regressedReceipt = {
    schemaVersion: 1 as const,
    id: 'e2e-regressed-pair',
    generatedAt: new Date().toISOString(),
    provenance: 'cli-local-runner' as const,
    repoUrl: 'https://github.com/repocare-qa/maintenance-tests',
    branch: 'main',
    title: '引入回归的补丁候选',
    ecosystem: 'python' as const,
    framework: 'pytest' as const,
    productionPath: 'src/dotenv/main.py',
    beforeContent: 'def load():\n    return False\n',
    afterContent: 'def load():\n    return True\n',
    patchDiff: '--- a/src/dotenv/main.py\n+++ b/src/dotenv/main.py\n@@ -1,2 +1,2 @@\n-    return False\n+    return True\n',
    sharedTestCode: 'def test_load(): assert True\n',
    recordedState: first.recordedState as 'improved',
    regressed: true,
    expectedDecisionTone: 'danger' as const,
    metrics: {
      attemptsPerVersion: 3,
      baselineDurationMs: 120,
      patchedDurationMs: 125,
      changedFiles: 1,
      diffLines: 2,
    },
    context: first.context,
    jobs: first.jobs,
  };

  const blockedRes = await request.post('/api/cli', {
    headers: { Authorization: `Bearer ${plainToken}` },
    data: {
      action: 'sync-receipt',
      receipt: regressedReceipt,
      createDraft: true,
    },
  });
  expect(blockedRes.status()).toBe(422);

  // 3. 模拟本地 CLI 推送改善且无回归的回执并创建待复核草稿 -> 成功入库并标记 cli-sync (verified: false)
  const improvedReceipt = {
    ...regressedReceipt,
    id: 'e2e-improved-pair',
    title: '修复覆盖语义且无回归的候选',
    recordedState: revised.recordedState as 'improved',
    regressed: false,
    expectedDecisionTone: 'success' as const,
    context: revised.context,
    jobs: revised.jobs,
  };

  const syncRes = await request.post('/api/cli', {
    headers: { Authorization: `Bearer ${plainToken}` },
    data: {
      action: 'sync-receipt',
      receipt: improvedReceipt,
      createDraft: true,
    },
  });
  expect(syncRes.ok()).toBeTruthy();

  // 4. 刷新 Web 面板，验证实时联动事件流与跳转草稿溯源标记
  await page.getByRole('button', { name: '刷新状态' }).click();
  const eventsList = page.getByRole('list', { name: 'CLI 同步事件列表' });
  await expect(eventsList).toBeVisible();
  await expect(eventsList).toContainText('E2E 联动终端');

  // 切换窄屏 390px 验证无横向溢出且交互可用
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() =>
      page.evaluate(() => {
        if (document.documentElement.scrollWidth <= window.innerWidth + 2) return null;
        return Array.from(document.querySelectorAll('*'))
          .filter(el => el.getBoundingClientRect().right > window.innerWidth + 2)
          .slice(0, 5)
          .map(el => `${el.tagName}.${el.className}:${Math.round(el.getBoundingClientRect().right)}`);
      }),
    )
    .toEqual(null);

  // 点击事件流中的「审阅草稿」直达草稿与交付工作台，验证诚实溯源徽章
  await eventsList.getByRole('link', { name: /审阅草稿/ }).first().click();
  await expect(page.getByText('CLI 本地同步 · 待工作台复核')).toBeVisible();
  await expect(page.getByRole('region', { name: 'CLI 终端联动溯源摘要' })).toBeVisible();
});
