import { expect, test } from '@playwright/test';
test('demo routing simulation shows cost recommendation and budget stop without changing channels', async ({
  page,
}) => {
  const base = 'http://127.0.0.1:17352';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base + '/login?demo=1&lang=zh');
  await expect(page.getByText('Acme Relay').first()).toBeVisible({ timeout: 15000 });
  await page.goto(base + '/alerts');
  await page.getByTestId('routing-site').selectOption('acme-relay');
  await expect(page.getByTestId('route-summary')).toContainText('Claude Backup');
  await page.getByTestId('routing-budget').fill('1');
  await page.getByTestId('simulate').click();
  await expect(page.getByTestId('route-summary')).toContainText('预算触发');
  expect(
    (await page.request.post(base + '/api/routing/acme-relay', { data: { action: 'submit' } })).status(),
  ).toBe(403);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
