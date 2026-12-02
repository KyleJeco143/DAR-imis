// The "Document Tracking (ODTS)" button injected by odts-nav.js.
const { test, expect, loginAs } = require('./support/fixtures');

const ACTIVE_BG = 'rgb(14, 77, 43)';

test.describe('ODTS sidebar button', () => {
  test.beforeEach(async ({ page, supabase }) => {
    await page.goto('/index.html');
    await loginAs(page, supabase);
    await expect(page.locator('#odts-nav-button')).toBeVisible();
  });

  test('sits in its own Records group just above the GIS group', async ({ page }) => {
    await page.waitForTimeout(500);
    const next = await page.evaluate(() => document.getElementById('odts-nav-group').nextElementSibling?.id);
    expect(next).toBe('gis-nav-group');
  });

  test('opens ODTS in the main area, is the only highlighted item, and closes when another item is clicked', async ({ page }) => {
    await page.locator('#odts-nav-button').click();
    await expect(page.locator('.imis-main iframe[src="odts.html"]')).toBeVisible();
    await expect(page.locator('#odts-nav-button')).toHaveAttribute('aria-current', 'page');
    await expect.poll(() => page.$$eval('.imis-sidebar button', (bs) =>
      bs.filter((b) => getComputedStyle(b).backgroundColor === 'rgb(14, 77, 43)').map((b) => b.id || b.innerText.trim())))
      .toEqual(['odts-nav-button']);

    await page.getByRole('button', { name: /^Calendar/ }).click();
    await expect(page.locator('.imis-main iframe[src="odts.html"]')).toHaveCount(0);
    await expect(page.locator('.imis-titleblock')).toContainText('Project Calendar');
    await expect(page.locator('#odts-nav-button')).not.toHaveAttribute('aria-current', 'page');
    const bg = await page.locator('#odts-nav-button').evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bg).not.toBe(ACTIVE_BG);
  });

  test('switching between ODTS and the map shows only one panel', async ({ page }) => {
    await page.locator('#odts-nav-button').click();
    await expect(page.locator('.imis-main iframe[src="odts.html"]')).toBeVisible();
    await page.locator('#gis-nav-button').click();
    await expect(page.locator('#gis-workspace')).toBeVisible();
    await expect(page.locator('.imis-main iframe[src="odts.html"]')).toHaveCount(0);
    await page.locator('#odts-nav-button').click();
    await expect(page.locator('#gis-workspace')).toHaveCount(0);
    await expect(page.locator('.imis-main iframe[src="odts.html"]')).toBeVisible();
  });
});
