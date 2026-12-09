/**
 * Product detail page E2E tests.
 *
 * Covers: creating a new product via capture-first creation (name → Create),
 * verifying the detail page loads in edit mode, editing fields, and the
 * unsaved-changes guard.
 *
 * The test user (e2e-admin) is a verified superuser, so the "Create New
 * Product" dialog is always accessible without the email-verification gate.
 */

import { expect, test } from '@playwright/test';
import {
  loginAndReachProducts,
  openNewProductPage,
  openSeededProductFromProductsPage,
  reachProductsPage,
} from './helpers';

test.setTimeout(60_000);

const SEEDED_PRODUCT_NAME_PATTERN = /^(HP ProBook 430 G2|iPhone 12)$/;
const PRODUCT_DETAIL_URL_PATTERN = /products\/\d+/;
const PRODUCTS_LIST_URL_PATTERN = /\/products$|\/products\?/;
// The header back affordance is a Pressable (accessibilityRole="button", label "Go back"),
// not a link; see HeaderBackButton.
const BACK_CONTROL_NAME_PATTERN = /back/i;
const PRODUCT_ID_LABEL = 'Product ID:';
const SHOW_EDIT_HISTORY = /Show edit history/;
// The status line under the title in edit mode (SpecHeader); "Saving…" and
// the offline label are its other states.
const SAVED_STATUS_PATTERN = /^Saved · ID \d+$/;
const PRODUCT_IMAGE_UPLOAD_PATH_PATTERN = /\/v1\/products\/\d+\/images$/;
// Empty optional sections collapse to a single "Add …" row in edit mode
// (Section.tsx showAddRow); pressing it reveals the real fields. View mode is
// unaffected: Properties in particular always renders its spec rows there.
const ADD_DESCRIPTION_LABEL = 'Add a description';
// Measurements and circularity notes share one Properties section, so one
// add-row opens both blocks.
const ADD_PROPERTIES_LABEL = 'Add properties';
const DESCRIPTION_PLACEHOLDER = 'Add a product description';

// Stage 1 of capture-first creation: fill the name on the capture screen and
// press Create. The backend saves immediately and the app redirects to the
// new product's detail page in edit mode (?edit=1). Granular capture-form
// validation (short names, Create disabled/enabled) is unit-tested on
// CaptureScreen itself; this only proves the real navigation round-trip.
async function createProduct(page: import('@playwright/test').Page, name: string): Promise<void> {
  await openNewProductPage(page);
  await page.getByRole('textbox', { name: 'Name' }).fill(name);
  await page.getByRole('button', { name: 'Create product' }).click();
  await expect(page).toHaveURL(PRODUCT_DETAIL_URL_PATTERN, { timeout: 15_000 });
}

// Stage 2: detail-in-edit. The product already exists at this point, so this
// is an ordinary existing-record edit, same "Add …" row pattern as any other
// empty section (see the 2a add-row coverage below). Text and number fields
// save on blur; the status line flips back to "Saved" once the PATCH lands.
async function fillRequiredProductFields(
  page: import('@playwright/test').Page,
  name: string,
): Promise<void> {
  await createProduct(page, name);
  await page.getByRole('button', { name: ADD_PROPERTIES_LABEL }).click();
  const weightInput = page.getByPlaceholder('e.g. 12').first();
  await weightInput.fill('42');
  await weightInput.blur();
  await expect(page.getByTestId('save-status')).toHaveText(SAVED_STATUS_PATTERN, {
    timeout: 10_000,
  });
}

// Nothing is left unsaved after the blur-save, so the button reads Done and
// only closes the editor.
async function saveNewProduct(page: import('@playwright/test').Page, name: string): Promise<void> {
  await fillRequiredProductFields(page, name);
  await expect(page.getByRole('button', { name: 'Done' })).toBeEnabled({ timeout: 5_000 });
  await page.getByRole('button', { name: 'Done' }).click();
}

// ─── Product detail navigation ─────────────────────────────────────────────────

test.describe('Product detail: navigation', () => {
  test('clicking a product card navigates to the detail page', { tag: '@cross-browser' }, async ({
    page,
  }) => {
    await reachProductsPage(page);
    await openSeededProductFromProductsPage(page);
  });

  test('product detail page shows the product name in the header', async ({ page }) => {
    await reachProductsPage(page);
    await openSeededProductFromProductsPage(page);
    await expect(
      page.getByRole('heading', { name: SEEDED_PRODUCT_NAME_PATTERN }).last(),
    ).toBeVisible({ timeout: 5_000 });
  });
});

test('saved weight is hidden from guests and after sign-out in another tab', async ({
  browser,
  page,
}) => {
  await loginAndReachProducts(page);
  await saveNewProduct(page, `Weight history ${Date.now()}`);
  await expect(page).toHaveURL(/\/products\/\d+$/);
  await page.getByRole('button', { name: SHOW_EDIT_HISTORY }).click();
  await expect(page.getByText('Weight saved: 42 g')).toBeVisible();

  const guest = await browser.newPage();
  try {
    await guest.goto(page.url());
    await guest.getByRole('button', { name: SHOW_EDIT_HISTORY }).click();
    await expect(guest.getByText('Changed weight')).toBeVisible();
    await expect(guest.getByText('Weight saved: 42 g')).toHaveCount(0);
  } finally {
    await guest.close();
  }

  const [account] = await Promise.all([
    page.waitForEvent('popup'),
    page.evaluate(() => {
      window.open('/account');
    }),
  ]);
  try {
    await account.getByRole('button', { name: 'Sign out, Switch to another account' }).click();
    await account.getByRole('button', { name: 'Sign out', exact: true }).last().click();
    await expect(account).toHaveURL(PRODUCTS_LIST_URL_PATTERN);
    await expect(page.getByText('Weight saved: 42 g')).toHaveCount(0);
    await page.getByRole('button', { name: SHOW_EDIT_HISTORY }).click();
    await expect(page.getByText('Changed weight')).toBeVisible();
    await expect(page.getByText('Weight saved: 42 g')).toHaveCount(0);
    await expect(page).toHaveURL(/\/products\/\d+$/);
  } finally {
    await account.close();
  }
});

// ─── Section nav anchors ────────────────────────────────────────────────────
// Regression net for the section-anchor coordinate bug: Section registered
// its onLayout y relative to its parent View, not the scroll content, so
// chip taps landed roughly one section short (missing the gallery height).
test.describe('Product detail: section navigation', () => {
  test('clicking the Properties chip scrolls that section to the top of the viewport', async ({
    page,
  }) => {
    await reachProductsPage(page);
    await openSeededProductFromProductsPage(page);

    // Properties always renders in view mode (unset measurements read "—"), so
    // the section and its nav chip/outline entry are there without editing.
    await page.getByRole('button', { name: 'Properties' }).click();

    // The chip/outline entry and the Section heading share the same text; the
    // Section heading is the last match in DOM order (nav renders first).
    const heading = page.getByText('Properties', { exact: true }).last();
    await expect(heading).toBeVisible({ timeout: 5_000 });
    // The heading settles just under the sticky chrome (top nav + product header
    // + chip bar), so the ceiling is measured from that chrome rather than a
    // magic number that drifts every time the header changes height. Pre-fix the
    // scroll landed ~a full section short, hundreds of px below this bound.
    const chipBar = await page.getByRole('button', { name: 'Properties' }).boundingBox();
    const chromeBottom = (chipBar?.y ?? 0) + (chipBar?.height ?? 0);
    // Poll: scrollTo animates, so the heading needs a moment to settle.
    await expect
      .poll(async () => (await heading.boundingBox())?.y ?? Number.POSITIVE_INFINITY, {
        timeout: 5_000,
      })
      .toBeLessThan(chromeBottom + 100);
  });
});

// ─── Chunking at phone width ────────────────────────────────────────────────
// The chip count varies with the account: lab accounts (every superuser, so
// the E2E account too) get a fifth chip, Research files, which does not fit
// 390pt. The row scrolls sideways instead, with its scrollbar showing, and
// keyboard focus brings each chip into view. Checked in edit mode, where every
// section, empty or not, is present.
test.describe('Product detail: phone chunking', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('the section chip row scrolls sideways and every chip is reachable at 390pt', async ({
    page,
  }) => {
    await loginAndReachProducts(page);
    await createProduct(page, `E2E Chunk ${Date.now()}`);
    const row = page.getByTestId('section-nav-chips');
    const chips = row.getByRole('button');
    await expect(chips).toHaveCount(5);

    const scroller = await row.evaluate((el) => {
      const node = [el, ...el.querySelectorAll('*')].find((candidate) =>
        ['auto', 'scroll'].includes(getComputedStyle(candidate).overflowX),
      );
      if (!node) return null;
      return {
        overflows: node.scrollWidth > node.clientWidth,
        scrollbarHidden: getComputedStyle(node).scrollbarWidth === 'none',
      };
    });
    expect(scroller).toEqual({ overflows: true, scrollbarHidden: false });
    // The page itself never scrolls sideways; only the chip row does.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );

    // Tab through the row: each chip scrolls fully on screen, with room for its
    // 4px focus ring (2px outline at a 2px offset).
    const all = await chips.all();
    await all[0].focus();
    for (const [index, chip] of all.entries()) {
      // biome-ignore lint/performance/noAwaitInLoops: sequential: each Tab must land before the next is pressed.
      if (index > 0) await page.keyboard.press('Tab');
      await expect(chip).toBeFocused();
      await expect
        .poll(async () => {
          const box = await chip.boundingBox();
          return box !== null && box.x >= 4 && box.x + box.width <= 390 - 4;
        })
        .toBe(true);
    }
  });

  test('edit mode has exactly one name control, at title scale', async ({ page }) => {
    await loginAndReachProducts(page);
    await createProduct(page, `E2E Name ${Date.now()}`);
    const nameInputs = page.getByRole('textbox', { name: 'Product name' });
    await expect(nameInputs).toHaveCount(1);
    const fontSize = await nameInputs.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    // The `title` step (24), not `display` (38): display cut long names off
    // mid-word at phone width, so edit mode steps down one rung while view mode
    // keeps the display heading (see SpecHeader). Still well above body (16).
    expect(fontSize).toBeGreaterThanOrEqual(24);
  });

  test('compact empty gallery keeps the product name in the first viewport', async ({ page }) => {
    await loginAndReachProducts(page);
    await createProduct(page, `E2E Gallery ${Date.now()}`);

    const gallery = page.getByTestId('empty-gallery-actions');
    const productName = page.getByRole('textbox', { name: 'Product name' });
    const [galleryBox, nameBox] = await Promise.all([
      gallery.boundingBox(),
      productName.boundingBox(),
    ]);
    expect(galleryBox).not.toBeNull();
    expect(galleryBox?.height ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(112);
    expect(nameBox).not.toBeNull();
    expect((nameBox?.y ?? 0) + (nameBox?.height ?? 0)).toBeLessThanOrEqual(844);
  });

  // The Save bar floats over the content on phones. Fields may pass under it while scrolling;
  // scrolled to the end, the content's bottom padding must lift the last control clear of it.
  test('Properties has internal hierarchy and the form end scrolls clear of the Save bar', async ({
    page,
  }) => {
    await loginAndReachProducts(page);
    await createProduct(page, `E2E Properties ${Date.now()}`);
    await page.getByRole('button', { name: ADD_PROPERTIES_LABEL }).click();

    await expect(page.getByText('Measurements', { exact: true })).toBeVisible();
    await expect(page.getByText('Circularity notes', { exact: true })).toBeVisible();

    await expect(page.locator('textarea')).toHaveCount(3);
    // Delete is the last control in edit mode.
    const lastControl = page.getByRole('button', { name: 'Delete product' });
    await lastControl.scrollIntoViewIfNeeded();
    // To the end of the scroller, whatever its length.
    await lastControl.hover();
    await page.mouse.wheel(0, 10_000);

    const saveRow = page.getByTestId('save-bar-row');
    await expect
      .poll(async () => {
        const [fieldBox, saveBox] = await Promise.all([
          lastControl.boundingBox(),
          saveRow.boundingBox(),
        ]);
        if (!(fieldBox && saveBox)) return Number.NaN;
        return saveBox.y - (fieldBox.y + fieldBox.height);
      })
      .toBeGreaterThanOrEqual(0);
  });
});

// ─── Product creation flow ─────────────────────────────────────────────────────
// Capture-form-level validation (short names, Create disabled/enabled, 100-char
// behavior) is unit-tested on CaptureScreen; these only prove the real
// capture → detail round-trip through the app and backend.

test.describe('Product creation', () => {
  test('creating a product via capture lands on its saved detail page in edit mode', {
    tag: ['@cross-browser', '@auth'],
  }, async ({ page }) => {
    await loginAndReachProducts(page);
    const productName = `E2E Test ${Date.now()}`;
    await createProduct(page, productName);

    // In edit mode the header *is* the name field (a textbox), not a
    // static heading; see productPageHelpers.tsx's useProductPageHeader.
    await expect(page.getByRole('textbox', { name: 'Product name' })).toHaveValue(productName, {
      timeout: 10_000,
    });
    // The record exists: the status line says so and the button closes, not saves.
    await expect(page.getByTestId('save-status')).toHaveText(SAVED_STATUS_PATTERN);
    await expect(page.getByRole('button', { name: 'Done' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save product' })).toBeHidden();
  });

  test('discarding the capture draft returns to the products page', async ({ page }) => {
    await loginAndReachProducts(page);
    await openNewProductPage(page);
    await page.getByRole('textbox', { name: 'Name' }).fill('Discard me');
    // Unlike the detail screen (a custom Pressable back button), the capture
    // screen always renders its own back control in the stack header.
    await page.getByRole('button', { name: BACK_CONTROL_NAME_PATTERN }).click();
    await expect(page.getByText('Discard changes?')).toBeVisible({
      timeout: 10_000,
    });
    await page.getByRole('button', { name: 'Discard' }).click();
    await expect(page).toHaveURL(PRODUCTS_LIST_URL_PATTERN, {
      timeout: 10_000,
    });
  });

  test('saving physical properties on a freshly created product persists them', async ({
    page,
  }) => {
    await loginAndReachProducts(page);
    await saveNewProduct(page, `E2E Test ${Date.now()}`);

    await expect(page.getByRole('button', { name: 'Properties' })).toBeVisible({
      timeout: 10_000,
    });
  });
});

// ─── Product detail edit mode ──────────────────────────────────────────────────
// Carried over from 2a-T7 almost verbatim: once a product exists (whether just
// created via capture or opened from the list) its detail-in-edit behavior
// (collapsed "Add …" rows, the unsaved-changes guard) is identical.

test.describe('Product detail: edit mode', () => {
  test('a freshly created product opens in edit mode with collapsed optional sections', async ({
    page,
  }) => {
    await loginAndReachProducts(page);
    await createProduct(page, `E2E Test ${Date.now()}`);

    // A fresh product's optional sections are all empty, so they collapse to a
    // single "Add …" row (Section.tsx showAddRow) instead of their full
    // content. Assert the row for Overview, then press it to prove it
    // actually reveals the description field.
    const addDescriptionRow = page.getByRole('button', { name: ADD_DESCRIPTION_LABEL });
    await expect(addDescriptionRow).toBeVisible({ timeout: 10_000 });
    await addDescriptionRow.click();
    await expect(page.getByPlaceholder(DESCRIPTION_PLACEHOLDER)).toBeVisible({
      timeout: 5_000,
    });

    // Other empty sections stay collapsed but present.
    await expect(page.getByRole('button', { name: ADD_PROPERTIES_LABEL })).toBeVisible({
      timeout: 5_000,
    });
    // The metadata footer (dates, owner, id) is not a section and never
    // collapses; its always-present "Product ID" row proves it rendered.
    await expect(page.getByText(PRODUCT_ID_LABEL, { exact: true })).toBeVisible({ timeout: 5_000 });
  });

  test('a blurred text field saves itself and leaving afterwards never prompts', async ({
    page,
  }) => {
    await loginAndReachProducts(page);
    await createProduct(page, `E2E Test ${Date.now()}`);

    await page.getByRole('button', { name: ADD_DESCRIPTION_LABEL }).click();
    const descriptionInput = page.getByPlaceholder(DESCRIPTION_PLACEHOLDER);
    await expect(descriptionInput).toBeVisible({ timeout: 10_000 });
    await descriptionInput.fill('test description');
    const [patch] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === 'PATCH' && PRODUCT_DETAIL_URL_PATTERN.test(r.url()),
        { timeout: 15_000 },
      ),
      descriptionInput.blur(),
    ]);
    expect(patch.status()).toBeLessThan(300);
    await expect(page.getByTestId('save-status')).toHaveText(SAVED_STATUS_PATTERN, {
      timeout: 10_000,
    });

    // Everything is saved, so the back control leaves without a discard prompt.
    await page.getByRole('button', { name: BACK_CONTROL_NAME_PATTERN }).click();
    await expect(page).toHaveURL(PRODUCTS_LIST_URL_PATTERN, { timeout: 10_000 });
    await expect(page.getByText('Discard changes?')).toBeHidden();
  });

  test('unsaved-changes guard blocks navigation while a photo is staged', async ({ page }) => {
    await loginAndReachProducts(page);
    await createProduct(page, `E2E Test ${Date.now()}`);

    // Text fields save on blur; a picked photo is what stays unsaved until
    // Save uploads it, so it is what arms the guard.
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: 'Add photos from gallery' }).click(),
    ]);
    await chooser.setFiles('e2e/fixtures/test-image.png');
    await expect(page.getByRole('button', { name: 'Save product' })).toBeVisible({
      timeout: 20_000,
    });

    // Attempt to leave via the in-app header back control; the unsaved-changes guard should intercept.
    await page.getByRole('button', { name: BACK_CONTROL_NAME_PATTERN }).click();
    await expect(page.getByText('Discard changes?')).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole('button', { name: "Don't leave" })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Discard' })).toBeVisible();

    // Choose "Don't leave"; stays on the product page
    await page.getByRole('button', { name: "Don't leave" }).click();
    await expect(page.getByText('Discard changes?')).not.toBeVisible();
    await expect(page).toHaveURL(PRODUCT_DETAIL_URL_PATTERN);
  });
});

// ─── Adding a child component ──────────────────────────────────────────────────
// Composing a product out of parts is the whole point of the data model, and no
// spec drove it end to end: the add affordance, the child capture screen, the
// parent-child link, and the parent's rendering of it were all only unit-tested
// against mocks.

const COMPONENT_DETAIL_URL_PATTERN = /components\/\d+/;
const NEW_COMPONENT_URL_PATTERN = /\/products\/\d+\/components\/new$/;
// No ?edit=1: the product detail page after the save round-trip has completed.
const SAVED_PRODUCT_URL_PATTERN = /\/products\/\d+$/;

test.describe('Product detail: components', () => {
  test('the keyboard can find a hidden direct component and clear back to the finder', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const components = Array.from({ length: 10 }, (_, index) => ({
      id: 8_000 + index,
      name: `Direct test part ${index + 1}`,
      parent_id: 1,
      amount_in_parent: 1,
      version: 1,
    }));
    await page.route('**/v1/products/1', (route) =>
      route.fulfill({ json: { id: 1, name: 'Test assembly', version: 1, components } }),
    );
    await page.route('**/v1/components/8008', (route) =>
      route.fulfill({
        json: {
          ...components[8],
          components: [
            { id: 9_001, parent_id: 8_008, name: 'Retaining clip', amount_in_parent: 1 },
          ],
        },
      }),
    );
    await page.goto('/products/1');
    const finder = page.getByRole('textbox', { name: 'Find direct components' });
    const last = page.getByRole('link', { name: 'Direct test part 9' });
    const child = page.getByRole('link', { name: 'Retaining clip' });

    await expect(last).toHaveCount(0);
    await finder.fill('part 9');
    await expect(last).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Clear search', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(finder).toBeFocused();
    await expect(last).toHaveCount(0);
    await page.keyboard.type('part 9');
    await page
      .getByRole('button', { name: 'Show components of Direct test part 9' })
      .press('Enter');
    await expect(child).toBeVisible();
    await finder.fill('retaining clip');
    await expect(page.getByText('No direct components match')).toBeVisible();
    await expect(last).toBeHidden();
    await expect(child).toBeHidden();
    await finder.fill('part 9');
    await expect(child).toBeVisible();

    await finder.fill('part');
    await page
      .getByRole('button', { name: 'Hide components of Direct test part 9' })
      .press('Enter');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Direct test part 10' })).toBeFocused();
    await finder.fill('part 9');
    await finder.press('Tab');
    await page.keyboard.press('Tab');
    await expect(last).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/components\/8008$/);
  });

  test('adding a component links it to the parent product', async ({ page }) => {
    await loginAndReachProducts(page);
    const componentName = `E2E Component ${Date.now()}`;
    await saveNewProduct(page, `E2E Parent ${Date.now()}`);

    // "Add component" only renders once the save has dropped ?edit=1
    // (a component needs a persisted parent), so this also waits out the save.
    // The name is unambiguous: the Components section's info tooltip, whose
    // label used to contain this one, is edit-mode only.
    const addComponent = page.getByRole('button', { name: 'Add component' });
    await expect(addComponent).toBeVisible({ timeout: 15_000 });
    await addComponent.click();

    // Wait for the capture screen before touching it. Without this a lost
    // navigation surfaces 60s later as "Create component not found", pointing at
    // the wrong step entirely: the parent page has no such button.
    await expect(page).toHaveURL(NEW_COMPONENT_URL_PATTERN, { timeout: 15_000 });

    // The child capture screen is the same CaptureScreen as product creation,
    // with entityRole="component", hence "Create component" rather than
    // "Create product".
    await page.getByRole('textbox', { name: 'Name' }).fill(componentName);
    await page.getByRole('button', { name: 'Create component' }).click();
    await expect(page).toHaveURL(COMPONENT_DETAIL_URL_PATTERN, { timeout: 15_000 });

    // Back to the parent: the component must now show up in its Components
    // section. This is the assertion that proves the parent link persisted
    // server-side rather than just the child record being created.
    await page.getByRole('button', { name: BACK_CONTROL_NAME_PATTERN }).click();
    await expect(page).toHaveURL(SAVED_PRODUCT_URL_PATTERN, { timeout: 15_000 });
    // The row itself, not just the text: it is the pressable that navigates
    // back down into the child, so its presence proves the parent actually
    // holds the link rather than the name merely appearing somewhere.
    // exact: the row sits beside a "Show components of <name>" expander, whose
    // accessible name also contains the component's.
    await expect(page.getByRole('link', { name: componentName, exact: true })).toBeVisible({
      timeout: 15_000,
    });
  });
});

// ─── Image upload ──────────────────────────────────────────────────────────────
// The gallery spec mocks /products and the image URLs outright, so a broken
// upload, storage write, or thumbnail pipeline could not fail the suite. This
// drives the real multipart upload and then fetches the stored bytes back.

test.describe('Product detail: image upload', () => {
  test('uploads an image and serves it back from storage', async ({ page }) => {
    await loginAndReachProducts(page);
    const productName = `E2E Upload ${Date.now()}`;
    await createProduct(page, productName);

    // Seeded products already put /uploads/ thumbnails in the DOM, so record
    // them first; otherwise an assertion on "an uploaded image exists" passes
    // without this test having uploaded anything.
    const storedImages = page.locator('img[src*="/uploads/"]');
    const before = new Set(
      await storedImages.evaluateAll((els) => els.map((el) => (el as HTMLImageElement).src)),
    );

    // expo-image-picker builds its <input type="file"> on click rather than
    // rendering one, so intercept the chooser instead of locating an input.
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: 'Add photos from gallery' }).click(),
    ]);
    await chooser.setFiles('e2e/fixtures/test-image.png');
    // setFiles returns before the app has read the file into the form. Saving
    // first would persist a product with no images and never issue the upload.
    await expect(page.getByRole('button', { name: `View ${productName}` })).toBeVisible({
      timeout: 20_000,
    });

    // Picking only stages the file client-side; Save is what uploads it.
    const [upload] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === 'POST' && PRODUCT_IMAGE_UPLOAD_PATH_PATTERN.test(r.url()),
        { timeout: 30_000 },
      ),
      page.getByRole('button', { name: 'Save product' }).click(),
    ]);
    expect(upload.status()).toBeLessThan(300);

    // A URL that was not on the page before: proof this product's own image was
    // stored, rather than a seeded one being re-read.
    await expect
      .poll(
        async () => {
          const srcs = await storedImages.evaluateAll((els) =>
            els.map((el) => (el as HTMLImageElement).src),
          );
          return srcs.filter((src) => !before.has(src));
        },
        { timeout: 30_000 },
      )
      .not.toHaveLength(0);

    const srcs = await storedImages.evaluateAll((els) =>
      els.map((el) => (el as HTMLImageElement).src),
    );
    const uploadedSrc = srcs.find((src) => !before.has(src));

    // Fetch the bytes back out of storage. This is what separates "the client
    // rendered something" from "the pipeline actually stored it".
    const response = await page.request.get(uploadedSrc as string);
    expect(response.status()).toBe(200);
    expect((await response.body()).byteLength).toBeGreaterThan(0);

    await expect(page.getByRole('button', { name: `View ${productName}` })).toBeVisible({
      timeout: 15_000,
    });
  });
});
