import { expect, type Page, test } from '@playwright/test';

const ownerId = 'c0c2ae93-0b29-4aff-b964-dda73054d585';
const base = {
  id: 1,
  name: 'Power sander',
  description: 'Bench teardown',
  owner_id: ownerId,
  owner_username: 'reviewer',
  created_at: '2026-04-09T00:00:00Z',
  updated_at: '2026-04-09T00:00:00Z',
  parent_id: null,
  weight_g: 100,
  images: [],
  videos: [],
  components: [],
  bill_of_materials: [],
};

type MeasurementPatch = {
  weight_g: number;
  amount_in_parent: number;
  weight_confirmed: boolean;
  height_cm: number | null;
};

async function mockComponentEditor(
  page: Page,
  parentWeight: () => Promise<number>,
  patch: (update: MeasurementPatch) => Promise<boolean> | boolean,
) {
  let component = {
    ...base,
    id: 2,
    name: 'Rotor',
    parent_id: 1,
    amount_in_parent: 1,
    weight_g: 30,
    height_cm: null as number | null,
    weight_confirmed: false,
  };

  await page.addInitScript(() => sessionStorage.setItem('web_has_session', '1'));
  await page.route(/\/v1\//, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const origin = request.headers().origin ?? new URL(page.url()).origin;
    const headers = {
      'access-control-allow-origin': origin,
      'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'GET, PATCH, OPTIONS',
      'access-control-allow-headers': request.headers()['access-control-request-headers'] ?? '*',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (path === '/v1/users/me') {
      return route.fulfill({
        headers,
        json: {
          id: ownerId,
          email: 'reviewer@example.com',
          username: 'reviewer',
          is_active: true,
          is_verified: true,
        },
      });
    }
    if (path === '/v1/products/1') {
      const weight_g = await parentWeight();
      return route.fulfill({ headers, json: { ...base, weight_g, components: [component] } });
    }
    if (path === '/v1/components/1') return route.fulfill({ status: 404, headers });
    if (path === '/v1/components/2') {
      if (request.method() === 'PATCH') {
        const { weight_g, amount_in_parent, weight_confirmed, height_cm } = request.postDataJSON();
        const update = { weight_g, amount_in_parent, weight_confirmed, height_cm };
        if (!(await patch(update))) {
          return route.fulfill({ status: 422, headers, json: { detail: 'Try again.' } });
        }
        component = { ...component, weight_g, amount_in_parent, weight_confirmed, height_cm };
      }
      return route.fulfill({ headers, json: component });
    }
    return route.fulfill({ headers, json: [] });
  });
}

const weightEdit = {
  field: 'Weight',
  before: '30',
  after: '160',
  message: /160 g is more/,
  weight: 160,
  amount: 1,
};
const amountEdit = {
  field: 'Amount',
  before: '1',
  after: '4',
  message: /120 g, more/,
  weight: 30,
  amount: 4,
};
for (const edit of [
  { ...weightEdit, action: 'blur', warm: false },
  { ...weightEdit, action: 'shortcut', warm: false },
  { ...amountEdit, action: 'blur', warm: false },
  { ...weightEdit, action: 'blur', warm: true },
  { ...amountEdit, action: 'blur', warm: true },
]) {
  const parentState = edit.warm ? 'refreshing' : 'loading';
  test(`checks a ${parentState} parent before saving ${edit.field.toLowerCase()} via ${edit.action}`, async ({
    page,
  }) => {
    let releaseParent = () => {};
    const parentHeld = new Promise<void>((resolve) => {
      releaseParent = resolve;
    });
    const updates: MeasurementPatch[] = [];
    await mockComponentEditor(
      page,
      async () => {
        if (edit.warm && updates.length === 0) return 200;
        await parentHeld;
        return base.weight_g;
      },
      (update) => {
        updates.push(update);
        return true;
      },
    );

    try {
      const narrow = !edit.warm && edit.field === 'Weight' && edit.action === 'blur';
      if (narrow) await page.setViewportSize({ width: 320, height: 740 });
      await page.goto('/components/2?edit=1');
      if (edit.warm) {
        await expect(page.getByRole('link', { name: 'Go to Power sander' })).toBeVisible();
        const refreshing = page.waitForRequest(
          (request) => new URL(request.url()).pathname === '/v1/products/1',
        );
        const height = page.getByRole('textbox', { name: 'Height', exact: true });
        await height.fill('8');
        await height.blur();
        await refreshing;
        expect(updates).toMatchObject([{ weight_g: 30, amount_in_parent: 1, height_cm: 8 }]);
      }
      const writesBefore = updates.length;
      const input = page.getByRole('textbox', { name: edit.field, exact: true });
      await expect(input).toHaveValue(edit.before);
      await input.fill(edit.after);
      if (edit.action === 'shortcut') {
        await input.press('ControlOrMeta+s');
      } else {
        await input.blur();
      }
      const checkingParent = page
        .getByText(/loading the parent|checking.*parent|waiting.*parent/i)
        .first();
      await expect
        .poll(async () => updates.length > writesBefore || (await checkingParent.isVisible()))
        .toBe(true);
      expect(updates).toHaveLength(writesBefore);
      await expect(input).toHaveValue(edit.after);
      await page.getByRole('button', { name: 'Review field' }).click();
      expect(updates).toHaveLength(writesBefore);

      releaseParent();
      await expect(page.getByText(edit.message).first()).toBeVisible();
      expect(updates).toHaveLength(writesBefore);
      await expect(input).toHaveAttribute('aria-invalid', 'true');
      const descriptionId = await input.getAttribute('aria-describedby');
      expect(descriptionId).toBeTruthy();
      await expect(page.locator(`[id="${descriptionId}"]`)).toContainText(edit.message);

      const confirm = page.getByRole('switch', {
        name: /I checked the weight and amount/i,
      });
      await confirm.focus();
      if (narrow) {
        await expect
          .poll(() =>
            confirm.evaluate((control) => {
              const rect = control.getBoundingClientRect();
              const hit = document.elementFromPoint(
                rect.x + rect.width / 2,
                rect.y + rect.height / 2,
              );
              return control.contains(hit);
            }),
          )
          .toBe(true);
      }
      await page.keyboard.press('Space');
      await expect
        .poll(() => updates.slice(writesBefore))
        .toMatchObject([
          { weight_g: edit.weight, amount_in_parent: edit.amount, weight_confirmed: true },
        ]);
    } finally {
      releaseParent();
    }
  });
}

for (const edit of [
  { field: 'Weight', value: '75', weight: 75, amount: 1 },
  { field: 'Amount', value: '2', weight: 30, amount: 2 },
]) {
  test(`keeps an unblurred ${edit.field.toLowerCase()} draft when an earlier Save completes`, async ({
    page,
  }) => {
    const updates: MeasurementPatch[] = [];
    let releaseSave = () => {};
    const saving = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    await mockComponentEditor(
      page,
      async () => base.weight_g,
      async (update) => {
        updates.push(update);
        // The first blur fails, leaving a dirty field for an explicit Save retry.
        if (updates.length === 1) return false;
        if (updates.length === 2) await saving;
        return true;
      },
    );

    try {
      await page.goto('/components/2?edit=1');
      await expect(page.getByRole('link', { name: 'Go to Power sander' })).toBeVisible();
      const height = page.getByRole('textbox', { name: 'Height', exact: true });
      await height.fill('8');
      await height.blur();
      await expect.poll(() => updates.length).toBe(1);
      await page.getByRole('button', { name: 'Save component' }).click();
      await expect.poll(() => updates.length).toBe(2);

      const input = page.getByRole('textbox', { name: edit.field, exact: true });
      await input.fill(edit.value);
      await expect(input).toBeFocused();
      const refreshedParent = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/v1/products/1' &&
          response.request().method() === 'GET',
      );
      releaseSave();
      await refreshedParent;
      // The enabled action shows that the held Save finished while the draft still had focus.
      await expect(page.getByRole('button', { name: /^(Done|Save component)$/ })).toBeEnabled();
      await expect(page).toHaveURL(/\/components\/2\?edit=1$/);
      await expect(input).toHaveValue(edit.value);
      await input.blur();
      await expect
        .poll(() => updates.slice(2))
        .toMatchObject([{ weight_g: edit.weight, amount_in_parent: edit.amount, height_cm: 8 }]);
    } finally {
      releaseSave();
    }
  });
}

test('a partial check keeps its uncertainty and links to the affected component', {
  tag: '@cross-browser',
}, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.route(/\/v1\//, async (route) => {
    const path = new URL(route.request().url()).pathname;
    const rotor = {
      ...base,
      id: 2,
      name: 'Rotor',
      parent_id: 1,
      amount_in_parent: 1,
      weight_g: null,
    };
    const fixtures: Record<string, unknown> = {
      '/v1/products/1': { ...base, components: [rotor] },
      '/v1/products/1/components/tree': [rotor],
      '/v1/components/2': rotor,
      '/v1/products/1/mass-check': {
        product_id: 1,
        recorded_g: 100,
        parts_g: 50,
        parts_missing: 1,
        gap_g: 50,
        findings: [
          {
            rule: 'leaf_without_weight',
            severity: 'info',
            category: 'record',
            node_id: 2,
            node_name: 'Rotor',
            message: 'Not weighed: totals above it are partial.',
            confirmed: false,
          },
        ],
      },
    };
    return route.fulfill({
      headers: {
        'access-control-allow-origin':
          route.request().headers().origin ?? new URL(page.url()).origin,
        'access-control-allow-credentials': 'true',
      },
      json: fixtures[path] ?? [],
    });
  });

  await page.goto('/products/1');
  const summary = page.getByTestId('mass-check-summary');
  await expect(summary).toContainText(/partial parts total 50 g/i);
  await expect(summary).not.toContainText('No issues found');
  const reveal = summary.getByRole('button', { name: 'Show 1 note' });
  await expect(reveal).toHaveAttribute('aria-expanded', 'false');
  await reveal.focus();
  await page.keyboard.press('Space');
  await expect(summary.getByRole('button', { name: 'Show fewer findings' })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  const component = summary.getByRole('link', { name: 'Rotor, component 2' });
  await expect(component).toHaveAttribute('href', '/components/2');
  await component.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/components\/2$/);
  await expect(page.getByRole('heading', { name: 'Rotor' })).toBeVisible();
});
