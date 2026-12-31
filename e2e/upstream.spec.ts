import { test, expect } from '@playwright/test';

test('root can audit upstream rates and savings without mutating routes', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const base = 'http://127.0.0.1:17352';
  await page.goto(base + '/login?demo=1&lang=zh');
  await expect(page.getByText('Acme Relay').first()).toBeVisible({ timeout: 15000 });
  await page.goto(base + '/upstream');
  const panel = page.getByTestId('channel-analysis');
  await expect(panel.getByTestId('savings')).toContainText('Claude Backup');
  await expect(panel).toContainText('0.5 d');
  const primary = panel.locator('details').filter({ hasText: /claude-sonnet.*Claude Primary/ });
  await primary.locator('summary').click();
  await expect(primary).toContainText('25.00%');
  await panel.getByRole('button', { name: /30/ }).click();
  await expect(panel.getByTestId('savings')).toBeVisible();
  await expect(primary.locator('div')).toHaveCount(30);
  await panel.getByRole('combobox').first().selectOption('globex-api');
  await expect(panel).toContainText('当前没有满足条件的降本建议');
  await expect(panel.getByTestId('savings')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
