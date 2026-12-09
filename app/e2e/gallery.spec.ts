import { expect, type Page, test } from '@playwright/test';
import {
  openGalleryLightbox,
  openProductByNameFromProductsPage,
  reachProductsPage,
} from './helpers';

const GALLERY_IMAGE_PATH = '/uploads/gallery-fixture.gif';
const GALLERY_IMAGE = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');

const galleryListProduct = {
  id: 1,
  name: 'iPhone 12',
  brand: 'Apple',
  model: 'A2403',
  description: 'Apple smartphone.',
  created_at: '2026-04-09T00:00:00Z',
  updated_at: '2026-04-09T00:00:00Z',
  product_type_id: 1,
  owner_id: 'seed-user-id',
  parent_id: null,
  amount_in_parent: null,
  physical_properties: {
    weight_g: 164,
    height_cm: 14.7,
    width_cm: 7.15,
    depth_cm: 0.74,
  },
  circularity_properties: {
    recyclability_comment: null,
    recyclability_observation: '',
    recyclability_reference: null,
    remanufacturability_comment: null,
    remanufacturability_observation: '',
    remanufacturability_reference: null,
    repairability_comment: null,
    repairability_observation: '',
    repairability_reference: null,
  },
  components: [],
  images: [
    {
      id: 10,
      image_url: GALLERY_IMAGE_PATH,
      thumbnail_url: GALLERY_IMAGE_PATH,
      description: 'Front view',
    },
    {
      id: 11,
      image_url: GALLERY_IMAGE_PATH,
      thumbnail_url: GALLERY_IMAGE_PATH,
      description: 'Back view',
    },
    {
      id: 12,
      image_url: GALLERY_IMAGE_PATH,
      thumbnail_url: GALLERY_IMAGE_PATH,
      description: '',
    },
  ],
  videos: [],
  product_type: {
    id: 1,
    name: 'Smartphone',
    description: 'A handheld personal computer.',
  },
  owner_username: 'alice',
  thumbnail_url: GALLERY_IMAGE_PATH,
};

async function mockGalleryProductApi(page: Page) {
  await page.route(
    (url) => url.pathname === '/v1/products',
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [galleryListProduct],
          total: 1,
          page: 1,
          size: 24,
          pages: 1,
        }),
      });
    },
  );

  await page.route(
    (url) => url.pathname === '/v1/products/1',
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(galleryListProduct),
      });
    },
  );
  await page.route(
    (url) => url.pathname === GALLERY_IMAGE_PATH,
    (route) => route.fulfill({ contentType: 'image/gif', body: GALLERY_IMAGE }),
  );
}

test.describe('Product gallery (e2e)', { tag: '@cross-browser' }, () => {
  // Increase the per-test timeout for slower CI environments
  test.setTimeout(60_000);
  test('the visible description follows the selected photo', async ({ page }) => {
    await mockGalleryProductApi(page);
    await reachProductsPage(page);
    await openProductByNameFromProductsPage(page, 'iPhone 12');

    await expect(page.getByText('Front view', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Select Back view' }).click();
    await expect(page.getByText('Back view', { exact: true })).toBeVisible();
    await expect(page.getByText('Front view', { exact: true })).toHaveCount(0);

    await page.getByRole('button', { name: 'Select iPhone 12 3' }).click();
    await expect(page.getByText('Back view', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'View iPhone 12 3' })).toBeVisible();
  });

  test('shows the saved caption below the enlarged photo as the selection changes', async ({
    page,
  }) => {
    await mockGalleryProductApi(page);
    await reachProductsPage(page);
    await openProductByNameFromProductsPage(page, 'iPhone 12');
    await openGalleryLightbox(page);

    const dialog = page.getByRole('dialog', { name: 'Image gallery' });
    const firstCaption = dialog.getByText('Front view', { exact: true });
    await expect(firstCaption).toBeVisible();
    const photo = await dialog.getByTestId('lightbox-pager').boundingBox();
    const caption = await firstCaption.boundingBox();
    if (!(caption && photo)) throw new Error('Expected the caption and photo to be visible');
    expect(caption.y).toBeGreaterThanOrEqual(photo.y + photo.height - 1);

    await dialog.getByRole('button', { name: 'Next image' }).click();
    await expect(dialog.getByText('Back view', { exact: true })).toBeVisible();
    await expect(firstCaption).toHaveCount(0);
    await page.keyboard.press('ArrowRight');
    await expect(dialog.getByText('3 / 3')).toBeVisible();
    await expect(dialog.getByText('Back view', { exact: true })).toHaveCount(0);
    await expect(dialog.getByText('iPhone 12 3', { exact: true })).toHaveCount(0);
  });

  test('opens and closes lightbox from product page', async ({ page }) => {
    await mockGalleryProductApi(page);
    await reachProductsPage(page);
    await openProductByNameFromProductsPage(page, 'iPhone 12');

    await openGalleryLightbox(page);
    const close = page.getByLabel('Close lightbox');

    // Close via button
    await close.click();
    await expect(close).not.toBeVisible();
  });

  test('closes lightbox with Escape key', async ({ page }) => {
    await mockGalleryProductApi(page);
    await reachProductsPage(page);
    await openProductByNameFromProductsPage(page, 'iPhone 12');

    await openGalleryLightbox(page);

    await page.keyboard.press('Escape');
    await expect(page.getByLabel('Close lightbox')).not.toBeVisible();
  });
});

test('keeps the selected photo open when the section navigation changes layout', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 740 });
  await mockGalleryProductApi(page);
  await reachProductsPage(page);
  await openProductByNameFromProductsPage(page, 'iPhone 12');
  await openGalleryLightbox(page);

  const dialog = page.getByRole('dialog', { name: 'Image gallery' });
  await dialog.getByRole('button', { name: 'Next image' }).click();
  const caption = dialog.getByText('Back view', { exact: true });
  await expect(caption).toBeVisible();
  async function checkLayout(width: number, navigation: 'chips' | 'outline') {
    await page.setViewportSize({ width, height: 740 });
    await expect(page.getByTestId(`section-nav-${navigation}`)).toBeAttached();
    await expect(caption).toBeVisible();
    await expect
      .poll(() => dialog.getByTestId('lightbox-pager').evaluate((pager) => pager.scrollLeft))
      .toBe(width);
  }
  await checkLayout(900, 'chips');
  await checkLayout(1100, 'outline');
});

test('the description follows a horizontal scroll in the gallery', async ({ page }) => {
  await mockGalleryProductApi(page);
  await reachProductsPage(page);
  await openProductByNameFromProductsPage(page, 'iPhone 12');

  await expect(page.getByText('Front view', { exact: true })).toBeVisible();
  const firstPhoto = page.getByRole('button', { name: 'View Front view' });
  await firstPhoto.hover();
  const photoWidth = await firstPhoto.evaluate((photo) => photo.clientWidth);
  await page.mouse.wheel(photoWidth, 0);
  await expect(page.getByText('Back view', { exact: true })).toBeVisible();
  await expect(page.getByText('Front view', { exact: true })).toHaveCount(0);
});

test('the lightbox caption follows trackpad paging', async ({ page }) => {
  await mockGalleryProductApi(page);
  await reachProductsPage(page);
  await openProductByNameFromProductsPage(page, 'iPhone 12');
  await openGalleryLightbox(page);

  const dialog = page.getByRole('dialog', { name: 'Image gallery' });
  const pager = dialog.getByTestId('lightbox-pager');
  await pager.hover();
  await page.mouse.wheel(await pager.evaluate((list) => list.clientWidth), 0);
  await expect(dialog.getByText('2 / 3')).toBeVisible();
  await expect(dialog.getByText('Back view', { exact: true })).toBeVisible();
});
