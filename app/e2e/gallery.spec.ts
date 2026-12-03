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
