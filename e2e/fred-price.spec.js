import { expect, test } from '@playwright/test';
import { isoDate, makeCurve, readStoredTrade, setupLedger, tradeRow, updateMarketPrice } from './helpers.js';

const priceCell = (row) => row.locator('td[data-label="市場淨價"]');

test('follows the FRED price for valuation without overwriting stored quotes', async ({ page }) => {
  const { uid } = await setupLedger(page);
  const marketValue = page.locator('.hero-detail').first();
  const originalValue = await marketValue.textContent();
  await page.getByRole('tab', { name: /債券帳本/ }).click();
  const bill = tradeRow(page, '912797STALE');
  await expect(bill.locator('td[data-label="FRED 理論淨價"]')).toContainText(`觀察日 ${isoDate(-1)}`);
  await expect(priceCell(bill)).toContainText('98.000');
  // The estimate is derived on screen; writing it back would retry forever if rejected.
  expect(await readStoredTrade(uid, 'bill-stale')).not.toHaveProperty('fredEstimatedPrice');

  const toggle = page.getByRole('checkbox', { name: /自動採用 FRED 理論價/ });
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect(priceCell(bill)).toContainText(`FRED 自動 · 觀察日 ${isoDate(-1)}`);
  await expect(priceCell(bill)).not.toContainText('98.000');
  // This quote has the same date as the curve, so the user's price wins.
  await expect(priceCell(tradeRow(page, '91282SHORT'))).toContainText('100.400');
  expect((await readStoredTrade(uid, 'bill-stale')).currentMarketPrice).toEqual('98');

  // The choice survives a reload and reaches the portfolio totals.
  await page.reload();
  await expect(marketValue).toContainText('3 筆活躍持倉');
  await expect(marketValue).not.toHaveText(originalValue);
  await page.getByRole('tab', { name: /債券帳本/ }).click();
  await expect(toggle).toBeChecked();

  await updateMarketPrice(bill, 97.5);
  await expect(priceCell(bill)).toContainText(`97.500`);
  await expect(priceCell(bill)).toContainText(`報價日 ${isoDate(0)}`);
  await toggle.uncheck();
  await expect(priceCell(tradeRow(page, '91282NOTE'))).toContainText('100.250');
});

test('re-reads the curve when the app returns to the foreground', async ({ page }) => {
  await setupLedger(page);
  await page.getByRole('tab', { name: /債券帳本/ }).click();
  const estimate = tradeRow(page, '91282NOTE').locator('td[data-label="FRED 理論淨價"]');
  await expect(estimate).toContainText(`觀察日 ${isoDate(-1)}`);

  let requests = 0;
  await page.route('**/yield-curve.json*', (route) => {
    requests += 1;
    return route.fulfill({ json: makeCurve(isoDate(0)) });
  });
  const returnToApp = () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await returnToApp();
  await page.waitForTimeout(300);
  expect(requests).toBe(0);

  await page.evaluate(() => {
    const now = Date.now.bind(Date);
    Date.now = () => now() + 11 * 60_000;
  });
  await returnToApp();
  await expect(estimate).toContainText(`觀察日 ${isoDate(0)}`);
  expect(requests).toBe(1);
});
