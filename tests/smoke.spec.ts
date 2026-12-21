import { test, expect } from '@playwright/test';

test.describe('the app loads at all', () => {
  test('vendor list opens', async ({ page }) => {
    await page.goto('/vendors');
    await expect(page.getByText('Vendor Management Tool')).toBeVisible();
    await expect(page.getByRole('link', { name: '+ Add vendor' })).toBeVisible();
  });

  test('add vendor opens with its steps', async ({ page }) => {
    await page.goto('/vendors/new');
    await expect(page.getByRole('heading', { name: 'Add a vendor' })).toBeVisible();
    for (const label of ['Company & KYB', 'Facility', 'Payments'])
      await expect(page.getByRole('button', { name: label, exact: false }).first()).toBeVisible();
  });

  test('signing out sends you back to the login page', async ({ page }) => {
    await page.goto('/vendors');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);
  });

  test('a signed-out visitor cannot reach the vendor list', async ({ browser }) => {
    const fresh = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const page = await fresh.newPage();
    await page.goto('/vendors');
    await expect(page).toHaveURL(/\/login/);
    await fresh.close();
  });
});
