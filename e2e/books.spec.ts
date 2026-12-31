import { test, expect } from '@playwright/test';
test('demo monthly books and mobile layout', async ({ page }) => {
  const base = 'http://127.0.0.1:17352';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base + '/login?demo=1&lang=zh');
  await expect(page.getByText('Acme Relay').first()).toBeVisible({ timeout: 15000 });
  await page.goto(base + '/customers');
  await page.getByTestId('book-site').selectOption('acme-relay');
  await expect(page.getByTestId('book-totals')).toBeVisible();
  const url = base + '/api/customers/books/acme-relay';
  const r = await page.request.get(url + '?month=2026-10');
  expect((await r.json()).summary.mismatches).toBe(1);
  expect((await page.request.post(url + '/collect', { data: {} })).status()).toBe(403);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
