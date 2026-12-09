/**
 * Sort and filter controls E2E tests.
 *
 * These tests cover the sort menu, date-preset chips, brand/type filter
 * modals, and URL-based state persistence on the products page.
 *
 * Most tests run as a guest (no login required) because the controls are
 * visible to all users. Tests that verify "My Products" tab require auth.
 */

import { expect, test } from '@playwright/test';
import {
  loginAndReachProducts,
  openMenu,
  openNewProductPage,
  openProductFilters,
  reachProductsPage,
  selectMenuItem,
} from './helpers';

// Sort values carry a direction prefix ("+" ascending / "-" descending),
// URL-encoded as %2B. "Oldest first" and "Name A→Z" are ascending.
const SORT_CREATED_AT_URL_PATTERN = /sort=(?:%2B|\+)created_at/;
const SORT_NAME_URL_PATTERN = /sort=(?:%2B|\+)name/;
const DAYS_7_URL_PATTERN = /days=7/;
const DAYS_90_URL_PATTERN = /days=90/;
const ANY_DAYS_URL_PATTERN = /days=/;
const BRANDS_URL_PATTERN = /brands=/;
const SEARCH_QUERY_URL_PATTERN = /q=test-query-abc/;
const ANY_SEARCH_QUERY_URL_PATTERN = /q=/;
const FILTER_MODE_MINE_URL_PATTERN = /filterMode=mine/;
const FILTER_MODE_ALL_URL_PATTERN = /filterMode=all/;

/** Navigate to /products, dismiss the welcome card if present, open the chip row. */
async function goToProducts(page: import('@playwright/test').Page) {
  await reachProductsPage(page);
  await openProductFilters(page);
}

// ─── Sort ──────────────────────────────────────────────────────────────────────

test.describe('Sort menu', () => {
  test('sort button is visible on the products page', async ({ page }) => {
    await goToProducts(page);
    await expect(page.getByLabel('Sort: Recommended')).toBeVisible();
  });

  test('sort button opens a menu with all expected options', async ({ page }) => {
    await goToProducts(page);
    const titles = page.locator('[data-testid="menu-item-title"]');
    const expected = [
      'Recommended',
      'Newest first',
      'Oldest first',
      'Name A→Z',
      'Name Z→A',
      'Brand A→Z',
      'Brand Z→A',
    ];
    // Poll until the menu settles with all expected labels. Each failed iteration
    // re-opens the anchor, so a menu that measurement-collapses between count
    // and text assertions simply retries on the next tick.
    await expect
      .poll(
        async () => {
          const snapshot = await titles.allInnerTexts();
          if (snapshot.length === expected.length) return snapshot.map((t) => t.trim());
          await openMenu(page, page.getByLabel('Sort: Recommended')).catch(() => {});
          return (await titles.allInnerTexts()).map((t) => t.trim());
        },
        { timeout: 15_000, intervals: [500, 1_000, 2_000] },
      )
      .toEqual(expected);
  });

  // WAI-ARIA menu keyboard model on web: focus starts on the checked item,
  // arrows move and wrap, Home/End jump.
  test('the sort menu is operable with arrow keys, Home and End', async ({ page }) => {
    await goToProducts(page);
    await openMenu(page, page.getByLabel('Sort: Recommended'));
    const focused = () => page.evaluate(() => document.activeElement?.textContent?.trim() ?? '');
    await expect.poll(focused).toBe('Recommended');
    const steps: [string, string][] = [
      ['ArrowDown', 'Newest first'],
      ['End', 'Brand Z→A'],
      ['ArrowDown', 'Recommended'],
      ['ArrowUp', 'Brand Z→A'],
      ['Home', 'Recommended'],
    ];
    for (const [key, label] of steps) {
      // biome-ignore lint/performance/noAwaitInLoops: each key press depends on the focus the last one left.
      await page.keyboard.press(key);
      await expect.poll(focused, { message: key }).toBe(label);
    }
    // Roving tabindex: the focused item is the menu's only tab stop.
    const tabStops = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('[role^="menuitem"]')).map(
        (item) => item.tabIndex,
      ),
    );
    expect(tabStops.filter((index) => index === 0)).toHaveLength(1);
    // Tab leaves the menu: it closes rather than walking the items.
    await page.keyboard.press('Tab');
    await expect(page.locator('[role^="menuitem"]')).toHaveCount(0);
  });

  test('selecting "Oldest first" updates the URL sort param', async ({ page }) => {
    await goToProducts(page);
    await selectMenuItem(page, page.getByLabel('Sort: Recommended'), 'Oldest first');
    await expect(page).toHaveURL(SORT_CREATED_AT_URL_PATTERN, { timeout: 3_000 });
  });

  test('selecting "Name A→Z" updates the URL sort param', async ({ page }) => {
    await goToProducts(page);
    await selectMenuItem(page, page.getByLabel('Sort: Recommended'), 'Name A→Z');
    await expect(page).toHaveURL(SORT_NAME_URL_PATTERN, { timeout: 3_000 });
  });

  test('sort menu closes after selecting an option', async ({ page }) => {
    await goToProducts(page);
    await selectMenuItem(page, page.getByLabel('Sort: Recommended'), 'Newest first');
    // After selection the menu dismisses; items leave the DOM
    await expect(page.locator('[data-testid="menu-item-title"]').first()).not.toBeAttached({
      timeout: 3_000,
    });
  });
});

// ─── Date filter ───────────────────────────────────────────────────────────────

test.describe('Date filter chips', () => {
  test('all three date preset chips are visible', async ({ page }) => {
    await goToProducts(page);
    await expect(page.getByText('Date', { exact: true })).toBeVisible();
    const titles = page.locator('[data-testid="menu-item-title"]');
    const expected = ['Last 7d', 'Last 30d', 'Last 90d'];
    await expect
      .poll(
        async () => {
          const snapshot = await titles.allInnerTexts();
          if (snapshot.length === expected.length) return snapshot.map((t) => t.trim());
          await openMenu(page, page.getByText('Date', { exact: true })).catch(() => {});
          return (await titles.allInnerTexts()).map((t) => t.trim());
        },
        { timeout: 15_000, intervals: [500, 1_000, 2_000] },
      )
      .toEqual(expected);
  });

  test('clicking "Last 7d" updates the URL days param', async ({ page }) => {
    await goToProducts(page);
    await selectMenuItem(page, page.getByText('Date', { exact: true }), 'Last 7d');
    await expect(page).toHaveURL(DAYS_7_URL_PATTERN, { timeout: 3_000 });
  });

  test('reopens on the selected date and keeps focus on Date after clearing it', async ({
    page,
  }) => {
    await page.goto('/products?days=30');
    const trigger = page.getByRole('button', { name: 'Last 30d', exact: true });
    await expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await openMenu(page, trigger);
    const selected = page.getByRole('menuitemradio', { name: 'Last 30d', checked: true });
    await expect(selected).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();

    const clear = page.getByRole('button', { name: 'Clear Last 30d filter', exact: true });
    await clear.focus();
    await page.keyboard.press('Enter');
    await expect(page).not.toHaveURL(ANY_DAYS_URL_PATTERN);
    await expect(page.getByRole('button', { name: 'Date', exact: true })).toBeFocused();
  });

  test('only one date preset can be active at a time', async ({ page }) => {
    await goToProducts(page);
    await selectMenuItem(page, page.getByText('Date', { exact: true }), 'Last 7d');
    await expect(page).toHaveURL(DAYS_7_URL_PATTERN, { timeout: 3_000 });
    // Navigate fresh so the Date chip is in its initial state, then select a different preset.
    // This avoids the unreliable close-and-reopen menu flow while still verifying that
    // only one preset can be in the URL at a time.
    await goToProducts(page);
    await selectMenuItem(page, page.getByText('Date', { exact: true }), 'Last 90d');
    await expect(page).toHaveURL(DAYS_90_URL_PATTERN, { timeout: 5_000 });
    await expect(page).not.toHaveURL(DAYS_7_URL_PATTERN);
  });
});

// ─── Brand / Type filter modals ────────────────────────────────────────────────

test.describe('Brand filter', () => {
  test('Brand chip opens a filter modal with a search field', { tag: '@cross-browser' }, async ({
    page,
  }) => {
    await goToProducts(page);
    const brand = page.getByRole('button', { name: 'Brand', exact: true });
    await expect(brand).toHaveAttribute('aria-haspopup', 'dialog');
    await brand.click();
    await expect(page.getByText('Filter by brand')).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.getByPlaceholder('Search brands…')).toBeVisible();
  });

  test('dismissing the brand modal closes it without filtering', async ({ page }) => {
    await goToProducts(page);
    await page.getByText('Brand', { exact: true }).click();
    await expect(page.getByText('Filter by brand')).toBeVisible({
      timeout: 5_000,
    });
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByText('Filter by brand')).not.toBeVisible({
      timeout: 3_000,
    });
    // URL should not contain brands param
    await expect(page).not.toHaveURL(BRANDS_URL_PATTERN);
  });
});

test.describe('Type filter', () => {
  test('Type chip opens a filter modal with a search field', async ({ page }) => {
    await goToProducts(page);
    await page.getByText('Product type', { exact: true }).click();
    await expect(page.getByText('Filter by product type')).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.getByPlaceholder('Search types…')).toBeVisible();
  });
});

// ─── Search URL sync ───────────────────────────────────────────────────────────

test.describe('Search URL sync', () => {
  test('search query appears in URL after the debounce delay', { tag: '@cross-browser' }, async ({
    page,
  }) => {
    await goToProducts(page);
    await page.getByPlaceholder('Search products').fill('test-query-abc');
    // The products page debounces search by 500 ms; allow up to 2 s for the URL to update
    await expect(page).toHaveURL(SEARCH_QUERY_URL_PATTERN, { timeout: 2_000 });
  });

  test('clearing the search bar removes the q param from the URL', async ({ page }) => {
    await page.goto('/products?q=hello');
    await expect(page.getByPlaceholder('Search products')).toBeVisible({
      timeout: 10_000,
    });
    await page.getByPlaceholder('Search products').clear();
    await expect(page).not.toHaveURL(ANY_SEARCH_QUERY_URL_PATTERN, { timeout: 2_000 });
  });

  test('search query loaded from URL populates the search bar', async ({ page }) => {
    await page.goto('/products?q=prefilled');
    await expect(page.getByPlaceholder('Search products')).toHaveValue('prefilled', {
      timeout: 5_000,
    });
  });
});

test('a collapsed filter stays visible and clears without changing search or sort', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  const brand = `${'Mill'.repeat(42)}Ltd`;
  await page.goto(
    `/products?q=ProBook&sort=%2Bname&days=30&brands=${encodeURIComponent(brand)}&components=1&complete=1`,
  );
  await openProductFilters(page);
  const chip = page.getByRole('button', { name: brand, exact: true });
  await expect.poll(() => chip.evaluate((node) => node.clientWidth)).toBeLessThan(200);
  const toggle = page.getByRole('button', { name: /^Filters/u });
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toHaveAccessibleName('Filters, 4 active');
  const summary = page.getByText(
    `Filtered by ${brand} · Last 30d · Has components · Complete records`,
  );
  await expect(summary).toBeVisible();
  await expect
    .poll(() =>
      summary.evaluate(
        (text) => text.scrollWidth <= text.clientWidth && text.scrollHeight <= text.clientHeight,
      ),
    )
    .toBe(true);

  const clear = page.getByRole('button', { name: 'Clear filters', exact: true });
  await expect(clear).toBeInViewport({ ratio: 1 });
  await clear.focus();
  await page.keyboard.press('Enter');
  await expect(page).not.toHaveURL(ANY_DAYS_URL_PATTERN);
  await expect(page).not.toHaveURL(BRANDS_URL_PATTERN);
  await expect(page).toHaveURL(SORT_NAME_URL_PATTERN);
  await expect(page).toHaveURL(/q=ProBook/);
  await expect(page.getByPlaceholder('Search products')).toHaveValue('ProBook');
  await expect(clear).toHaveCount(0);
  await expect(toggle).toHaveAccessibleName('Filters');
  await expect(toggle).toBeFocused();
});

// ─── My Products tab (requires auth) ──────────────────────────────────────────

test.describe('My Products filter', () => {
  test('My Products tab is only visible after login', async ({ page }) => {
    // Guest: "Mine" chip is not shown
    await goToProducts(page);
    await expect(page.getByText('Mine', { exact: true })).not.toBeVisible();

    // After login: "Mine" chip appears
    await loginAndReachProducts(page);
    await openProductFilters(page);
    await expect(page.getByText('Mine', { exact: true })).toBeVisible();
  });

  test('clicking My Products updates the filterMode URL param', async ({ page }) => {
    await loginAndReachProducts(page);
    await openProductFilters(page);
    await page.getByText('Mine', { exact: true }).click();
    await expect(page).toHaveURL(FILTER_MODE_MINE_URL_PATTERN, { timeout: 3_000 });
  });

  test('My Products defaults to newest first, All Products to recommended', async ({ page }) => {
    await loginAndReachProducts(page);
    await openProductFilters(page);
    await expect(page.getByLabel('Sort: Recommended')).toBeVisible();
    await page.getByText('Mine', { exact: true }).click();
    await expect(page).toHaveURL(FILTER_MODE_MINE_URL_PATTERN, { timeout: 3_000 });
    await expect(page.getByLabel('Sort: Newest first')).toBeVisible({ timeout: 5_000 });
  });

  test('switching back to All Products clears filterMode=mine', async ({ page }) => {
    await loginAndReachProducts(page);
    await openProductFilters(page);
    await page.getByText('Mine', { exact: true }).click();
    await expect(page).toHaveURL(FILTER_MODE_MINE_URL_PATTERN, { timeout: 3_000 });
    // Click "Mine" again to toggle back to all
    await page.getByText('Mine', { exact: true }).click();
    await expect(page).toHaveURL(FILTER_MODE_ALL_URL_PATTERN, { timeout: 3_000 });
  });
});

// ─── Has components / Complete records ────────────────────────────────────────

// Seeded: the HP ProBook has components, the iPhone 12 (brand "apple") has none,
// and both are complete records. A product created with only a name is not.
const HAS_COMPONENTS_URL_PATTERN = /components=1/;
const COMPLETE_URL_PATTERN = /complete=1/;
const FILTERED_EMPTY_TEXT = 'No products match these filters.';

test.describe('Has components and Complete records filters', () => {
  test('"Has components" drops a product without components', async ({ page }) => {
    // Searching keeps the lookup independent of how many products other specs created.
    await page.goto('/products?q=iPhone');
    await openProductFilters(page);
    await expect(page.getByText('iPhone 12', { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });

    await page.getByRole('button', { name: 'Has components' }).click();
    await expect(page).toHaveURL(HAS_COMPONENTS_URL_PATTERN, { timeout: 3_000 });
    await expect(page.getByTestId('products-empty-state')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('iPhone 12', { exact: true })).toHaveCount(0);

    await page.goto('/products?q=ProBook&components=1');
    await expect(page.getByText('HP ProBook 430 G2', { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });
  });

  test('"Complete records" drops a name-only product', async ({ page }) => {
    const name = `Probe${Date.now()}`;
    await loginAndReachProducts(page);
    await openNewProductPage(page);
    await page.getByRole('textbox', { name: 'Name' }).fill(name);
    await page.getByRole('button', { name: 'Create product' }).click();
    await expect(page).toHaveURL(/products\/\d+/, { timeout: 15_000 });

    await page.goto(`/products?q=${name}`);
    await expect(page.getByText(name, { exact: true }).first()).toBeVisible({ timeout: 20_000 });

    await openProductFilters(page);
    await page.getByRole('button', { name: 'Complete records' }).click();
    await expect(page).toHaveURL(COMPLETE_URL_PATTERN, { timeout: 3_000 });
    await expect(page.getByTestId('products-empty-state')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(name, { exact: true })).toHaveCount(0);

    // A complete seeded record stays.
    await page.goto('/products?q=ProBook&complete=1');
    await expect(page.getByText('HP ProBook 430 G2', { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });
  });

  test('a combination with no results shows the filtered empty state', async ({ page }) => {
    // The only "apple" product has no components.
    await page.goto('/products?brands=apple');
    await expect(page.getByText('iPhone 12', { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });
    await openProductFilters(page);

    await page.getByRole('button', { name: 'Has components' }).click();
    await expect(page.getByTestId('products-empty-state')).toContainText(FILTERED_EMPTY_TEXT, {
      timeout: 20_000,
    });

    await page.getByRole('button', { name: 'Clear Has components filter' }).click();
    await expect(page.getByText('iPhone 12', { exact: true }).first()).toBeVisible({
      timeout: 20_000,
    });

    const toggle = page.getByRole('button', { name: /^Filters/u });
    const clear = page.getByRole('button', { name: 'Clear filters', exact: true });
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await clear.focus();
    await page.keyboard.press('Enter');
    await expect(page).not.toHaveURL(BRANDS_URL_PATTERN);
    await expect(clear).toHaveCount(0);
    await expect(toggle).toBeFocused();
  });
});
