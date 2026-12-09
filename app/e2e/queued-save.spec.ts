import { expect, test } from '@playwright/test';
import { loginAndReachProducts, openNewProductPage } from './helpers';

test('keeps an offline capture queued while session checks fail', async ({ context, page }) => {
  await loginAndReachProducts(page);
  await openNewProductPage(page);
  const name = `Queued capture ${Date.now()}`;
  const nameField = page.getByRole('textbox', { name: 'Name' });
  await nameField.fill(name);

  let sessionAvailable = false;
  const manualCheck = Promise.withResolvers<void>();
  let holdSessionCheck = false;
  let writes = 0;
  await page.route(
    (url) => url.pathname === '/v1/users/me',
    async (route) => {
      if (sessionAvailable) return route.continue();
      if (holdSessionCheck) await manualCheck.promise;
      return route.fulfill({ status: 503 });
    },
  );
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/v1/products' && request.method() === 'POST') {
      writes += 1;
    }
  });

  await context.setOffline(true);
  await expect(page.getByTestId('offline-live-region')).toContainText('Offline');
  await page.getByRole('button', { name: 'Create & add another' }).click();
  await expect(nameField).toHaveValue('');

  await context.setOffline(false);
  const retry = page.getByRole('button', { name: 'Retry session' });
  await expect(retry).toBeVisible();
  expect(writes).toBe(0);
  holdSessionCheck = true;
  await retry.press('Enter');
  try {
    await expect(retry).toHaveAttribute('aria-busy', 'true');
    await expect(retry).toBeFocused();
    expect(writes).toBe(0);
  } finally {
    manualCheck.resolve();
  }
  await expect(retry).toHaveAttribute('aria-busy', 'false');
  await expect(retry).toBeFocused();

  sessionAvailable = true;
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/v1/products' && response.request().method() === 'POST',
  );
  await retry.press('Enter');
  expect((await saved).ok()).toBe(true);
  await expect(retry).toHaveCount(0);
  expect(writes).toBe(1);
});
