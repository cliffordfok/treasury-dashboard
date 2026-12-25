import { expect, test } from '@playwright/test';
import {
  FIRESTORE_EMULATOR,
  KNOWN_BILL,
  KNOWN_NOTE,
  isoDate,
  makeSecuritiesFeed,
  openApp,
  readStoredTrade,
  removeStoredTrade,
  setupLedger,
  signIn,
  tradeRow,
  uniqueUid,
  updateMarketPrice,
} from './helpers.js';

const openLedger = (page) => page.getByRole('tab', { name: /債券帳本/ }).click();

const fillNewTrade = async (page, { price = '99.5' } = {}) => {
  await openLedger(page);
  await page.getByRole('button', { name: '新增交易' }).click();
  await page.locator('#trade-cusip').fill('NEWTRADE');
  await page.locator('#trade-maturity-date').fill(isoDate(700));
  await page.locator('#trade-clean-price').fill(price);
};

test('records a double-clicked trade once', async ({ page }) => {
  await setupLedger(page);
  await fillNewTrade(page);
  // Two clicks in the same task, before React can disable the button.
  await page.getByRole('button', { name: '儲存交易' }).evaluate((button) => { button.click(); button.click(); });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /活躍 \(4\)/ })).toBeVisible();
  await expect(tradeRow(page, 'NEWTRADE')).toHaveCount(1);
});

test('closes the form when the server cannot be reached and keeps the trade queued', async ({ page }) => {
  await setupLedger(page);
  await fillNewTrade(page);
  await page.route(`${FIRESTORE_EMULATOR}/**`, (route) => route.abort());
  const save = page.getByRole('button', { name: '儲存交易' });
  await save.click();
  await expect(save).toBeDisabled();
  // Anything typed now would be lost when the form closes.
  await expect(page.locator('#trade-clean-price')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(save).toBeVisible();

  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 10_000 });
  await expect(tradeRow(page, 'NEWTRADE')).toHaveCount(1);
  await expect(page.getByRole('status').filter({ hasText: '正在同步 1 項變更' })).toBeVisible();
});

test('leaves the profit of a future-dated close unrealized', async ({ page }) => {
  await setupLedger(page);
  const figure = (name) => page.locator('.hero-figures > div', { hasText: name });
  const realized = await figure('累計已實現利潤').locator('dd').first().textContent();
  await openLedger(page);
  await tradeRow(page, '91282NOTE').getByRole('button', { name: '平倉' }).click();
  await page.locator('#close-date').fill(isoDate(1));
  await page.getByRole('button', { name: '確認平倉' }).click();
  await page.getByRole('tab', { name: /已結算 \(2\)/ }).click();
  await expect(tradeRow(page, '91282NOTE')).toContainText(`待交收（${isoDate(1)}）`);
  await expect(tradeRow(page, 'CLOSEDOK')).toContainText('已平倉');

  await page.getByRole('tab', { name: /債券分析/ }).click();
  await expect(figure('累計已實現利潤').locator('dd').first()).toHaveText(realized);
  await expect(figure('未實現盈虧')).toContainText('包括 1 筆待交收平倉');
});

test('cancels a price edit without touching the quote', async ({ page }) => {
  const { uid } = await setupLedger(page);
  await openLedger(page);
  const bill = tradeRow(page, '912797STALE');
  const cell = bill.locator('td[data-label="市場淨價"]');
  for (const cancel of [() => cell.getByRole('button', { name: '取消' }).click(), () => page.keyboard.press('Escape')]) {
    await cell.getByRole('button').click();
    await bill.getByLabel('新市場價格').fill('50');
    await cancel();
    await expect(cell).toContainText('98.000');
    await expect(cell).toContainText(`報價日 ${isoDate(-270)}`);
  }
  expect((await readStoredTrade(uid, 'bill-stale')).priceUpdatedAt).toBeUndefined();
});

test('keeps quotes in fractions of 1/64 exact', async ({ page }) => {
  const { uid } = await setupLedger(page);
  await fillNewTrade(page, { price: '99.265625' });
  await page.locator('#trade-clean-price').press('Enter');
  await expect(tradeRow(page, 'NEWTRADE').locator('td[data-label="成本淨價"]')).toHaveText('99.265625');

  const note = tradeRow(page, '91282NOTE');
  await updateMarketPrice(note, 100.015625);
  await expect(note.locator('td[data-label="市場淨價"]')).toContainText('100.015625');
  await expect.poll(async () => (await readStoredTrade(uid, 'note-fresh')).currentMarketPrice).toBe(100.015625);
});

test('refuses negative accrued interest', async ({ page }) => {
  await setupLedger(page);
  await fillNewTrade(page);
  await page.locator('#trade-accrued-interest').fill('-1');
  await page.getByRole('button', { name: '儲存交易' }).click();
  await expect(page.locator('#trade-accrued-interest:invalid')).toBeVisible();
  await expect(tradeRow(page, 'NEWTRADE')).toHaveCount(0);
  await page.locator('#trade-accrued-interest').fill('0.25');
  await page.getByRole('button', { name: '儲存交易' }).click();
  await expect(tradeRow(page, 'NEWTRADE')).toHaveCount(1);
});

test('shows the rest of the dashboard when the chart cannot load', async ({ page }) => {
  await page.route('**/YieldCurveChart.jsx*', (route) => route.abort());
  await openApp(page);
  await signIn(page, uniqueUid());
  await expect(page.getByRole('alert')).toContainText('圖表未能載入');
  await expect(page.getByText('美債組合市值')).toBeVisible();
});

for (const order of ['before', 'after']) {
  test(`retries the securities list without replacing terms typed ${order} the CUSIP`, async ({ page }) => {
    await openApp(page, { securities: null });
    await signIn(page, uniqueUid());
    await openLedger(page);
    await page.getByRole('button', { name: '新增交易' }).click();
    // Terms may be typed before the CUSIP, after it, or before it is corrected.
    if (order === 'before') await page.locator('#trade-maturity-date').fill(isoDate(900));
    await page.locator('#trade-cusip').fill(KNOWN_NOTE.cusip);
    await expect(page.getByText('暫時未能載入財政部國債資料')).toBeVisible();
    if (order === 'after') await page.locator('#trade-maturity-date').fill(isoDate(900));
    await page.locator('#trade-cusip').fill('91282');
    await page.locator('#trade-cusip').fill(KNOWN_NOTE.cusip);

    await page.route('**/treasury-securities.json*', (route) => route.fulfill({ json: makeSecuritiesFeed() }));
    await page.context().setOffline(true);
    await expect(page.getByText('離線模式')).toBeVisible();
    await page.context().setOffline(false);
    await expect(page.getByRole('button', { name: '帶入條款' })).toBeVisible();
    await expect(page.locator('#trade-maturity-date')).toHaveValue(isoDate(900));
  });
}

test('keeps the form open when an entry is outside the server limits', async ({ page }) => {
  const { dialogs } = await setupLedger(page);
  await fillNewTrade(page);
  await page.locator('#trade-cusip').fill('x'.repeat(121));
  await page.getByRole('button', { name: '儲存交易' }).click();
  await expect.poll(() => dialogs.at(-1)).toContain('CUSIP／名稱必須為 1 至 120 個字元');
  await expect(page.locator('#trade-clean-price')).toHaveValue('99.5');
});

test('saving one price leaves the editor of another row open', async ({ page }) => {
  await setupLedger(page);
  await openLedger(page);
  await page.route(`${FIRESTORE_EMULATOR}/**`, (route) => route.abort());
  const bill = tradeRow(page, '912797STALE');
  await updateMarketPrice(bill, 97.25);
  await expect(bill.locator('td[data-label="市場淨價"]')).toContainText('97.250');
  const note = tradeRow(page, '91282NOTE');
  await note.locator('td[data-label="市場淨價"] button').click();
  await note.getByLabel('新市場價格').fill('88');
  await page.waitForTimeout(5500);
  await expect(note.getByLabel('新市場價格')).toHaveValue('88');
});

test('ignores a hidden accrued interest once a T-Bill is entered in the calculator', async ({ page }) => {
  await openApp(page);
  await signIn(page, uniqueUid());
  await page.getByRole('tab', { name: /試算/ }).click();
  await page.locator('#ytm-accrued-interest').fill('-1');
  await expect(page.getByText('請輸入有效的到期日')).toBeVisible();
  await page.locator('#ytm-cusip').fill(KNOWN_BILL.cusip);
  await page.locator('#ytm-clean-price').fill('98');
  await expect(page.getByText('扣除結算成本後 YTM')).toBeVisible();
});

test('gives a refused price back for correction', async ({ page }) => {
  const { dialogs } = await setupLedger(page);
  await openLedger(page);
  const note = tradeRow(page, '91282NOTE');
  await updateMarketPrice(note, 2_000_000);
  await expect.poll(() => dialogs.at(-1)).toContain('市場淨價必須介乎');
  await expect(note.getByLabel('新市場價格')).toHaveValue('2000000');
  await note.getByLabel('新市場價格').fill('99.5');
  await note.getByRole('button', { name: '儲存' }).click();
  await expect(note.locator('td[data-label="市場淨價"]')).toContainText('99.500');
});

test('fills the terms after reconnecting even if the first request hangs', async ({ page }) => {
  await openApp(page);
  await signIn(page, uniqueUid());
  let hanging = true;
  await page.route('**/treasury-securities.json*', (route) => (
    hanging ? undefined : route.fulfill({ json: makeSecuritiesFeed() })
  ));
  await openLedger(page);
  await page.getByRole('button', { name: '新增交易' }).click();
  await page.locator('#trade-cusip').fill(KNOWN_NOTE.cusip);
  await page.context().setOffline(true);
  await expect(page.getByText('離線模式')).toBeVisible();
  hanging = false;
  await page.context().setOffline(false);
  await expect(page.locator('#trade-maturity-date')).toHaveValue(KNOWN_NOTE.maturityDate);
});

test('reports every change the server refuses late', async ({ page }) => {
  const { uid } = await setupLedger(page);
  await openLedger(page);
  await page.context().setOffline(true);
  await expect(page.getByText('離線模式')).toBeVisible();
  await updateMarketPrice(tradeRow(page, '91282NOTE'), 99);
  await updateMarketPrice(tradeRow(page, '912797STALE'), 97);
  await expect(page.getByRole('status').filter({ hasText: '2 項待同步' })).toBeVisible();
  // Take both trades away on the server, so the queued updates are refused.
  await removeStoredTrade(uid, 'note-fresh');
  await removeStoredTrade(uid, 'bill-stale');
  await page.context().setOffline(false);
  const banner = page.getByRole('alert');
  await expect(banner).toContainText('91282NOTE', { timeout: 30_000 });
  await expect(banner).toContainText('912797STALE');
});

test('leaves the trade form usable while the calculator is still saving', async ({ page }) => {
  await setupLedger(page);
  await page.getByRole('tab', { name: /試算/ }).click();
  await page.locator('#ytm-cusip').fill('FROMCALC');
  await page.locator('#ytm-maturity-date').fill(isoDate(700));
  await page.route(`${FIRESTORE_EMULATOR}/**`, (route) => route.abort());
  const add = page.getByRole('button', { name: '加入債券帳本' });
  await add.click();
  await expect(add).toBeDisabled();
  await openLedger(page);
  await page.getByRole('button', { name: '新增交易' }).click();
  await page.locator('#trade-cusip').fill('SECOND');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(tradeRow(page, 'FROMCALC')).toHaveCount(1);

  // The save finishing in the background must not move the user.
  await page.getByRole('tab', { name: /債券分析/ }).click();
  await page.waitForTimeout(6000);
  await expect(page.getByText('美債組合市值')).toBeVisible();
});
