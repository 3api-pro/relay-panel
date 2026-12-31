import { expect, test } from '@playwright/test';

test('read-only batch recovery preview never writes or closes demo incidents', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const base = 'http://127.0.0.1:17352';
  await page.goto(base + '/login?demo=1&lang=zh');
  await expect(page.getByText('Acme Relay').first()).toBeVisible({ timeout: 15000 });
  await page.goto(base + '/alerts');
  const panel = page.getByTestId('patrol');
  await expect(panel.getByRole('checkbox')).toHaveCount(5);
  await panel.getByRole('button', { name: /全选/ }).click();
  await panel.getByRole('button', { name: '只读预演' }).click();
  await expect(panel.getByTestId('patrol-results').getByRole('link')).toHaveCount(5);
  expect((await page.request.post(base + '/api/ops/patrol', { data: { mode: 'verify', slugs: ['acme-relay'] } })).status()).toBe(403);
  expect((await (await page.request.get(base + '/api/ops/patrol')).json()).history).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
