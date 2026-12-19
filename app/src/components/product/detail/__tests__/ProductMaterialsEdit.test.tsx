import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { HttpResponse, http } from 'msw';
import { View } from 'react-native';
import ProductMaterials from '@/components/product/detail/ProductMaterials';
import { API_URL } from '@/config';
import {
  baseProduct,
  mockPlatform,
  renderWithProviders,
  restorePlatform,
  server,
  setupUser,
} from '@/test-utils/index';
import type { Product, ProductMaterial } from '@/types/Product';

const MASS_GAP = /differ by more than 10%/;
const NO_TOTAL = /Total mass not available/;
const NEEDS_ANY = /Add materials or components/;

const aluminum: ProductMaterial = { materialID: 7, name: 'Aluminum', quantity: 800, unit: 'g' };
const copper = { id: 9, name: 'Copper', description: 'Conductive wiring metal' };

function link(material: ProductMaterial) {
  return {
    material_id: material.materialID,
    quantity: material.quantity,
    unit: material.unit,
    material: { id: material.materialID, name: material.name },
  };
}

function bill(materials: ProductMaterial[]): Product {
  return { ...baseProduct, components: [], materials };
}

function serveMaterials(options = [copper]) {
  server.use(
    http.get(`${API_URL}/materials`, () =>
      HttpResponse.json({ items: options, total: options.length, page: 1, size: 100, pages: 1 }),
    ),
  );
}

async function renderEdit(product: Product) {
  // Edit mode reads the list from the server, so it must agree with the product.
  server.use(
    http.get(`${API_URL}/:root/:id/materials`, () =>
      HttpResponse.json((product.materials ?? []).map(link)),
    ),
  );
  return renderWithProviders(<ProductMaterials product={product} editMode />, {
    withDialog: true,
  });
}

describe('ProductMaterials edit mode', () => {
  const user = setupUser();

  // The quantity field commits on blur, as it does on the spec rows.
  const typeAndBlur = async (input: ReturnType<typeof screen.getByLabelText>, text: string) => {
    await user.clear(input);
    await user.type(input, text);
    fireEvent(input, 'blur');
  };

  it('adds a material picked from the list with a quantity and the default unit', async () => {
    serveMaterials();
    let body: unknown;
    let path = '';
    server.use(
      http.post(`${API_URL}/products/:id/materials/:materialId`, async ({ request }) => {
        body = await request.json();
        path = new URL(request.url).pathname;
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    await renderEdit(bill([aluminum]));

    await user.press(screen.getByText('Add material'));
    await user.type(await screen.findByLabelText('Search materials'), 'wiring');
    await user.press(await screen.findByText('Copper'));
    await typeAndBlur(await screen.findByLabelText('Quantity'), '12');
    await user.press(screen.getByText('Add'));

    await waitFor(() => expect(body).toEqual({ quantity: 12, unit: 'g' }));
    expect(path.endsWith('/products/1/materials/9')).toBe(true);
  });

  // On native the Add tap can leave the field focused, so no blur commits the quantity first.
  it('adds the typed quantity when Add is pressed before the field blurs', async () => {
    serveMaterials();
    let body: unknown;
    server.use(
      http.post(`${API_URL}/products/:id/materials/:materialId`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    await renderEdit(bill([aluminum]));

    await user.press(screen.getByText('Add material'));
    await user.press(await screen.findByText('Copper'));
    await user.type(await screen.findByLabelText('Quantity'), '12', { skipBlur: true });
    await user.press(screen.getByText('Add'));

    await waitFor(() => expect(body).toEqual({ quantity: 12, unit: 'g' }));
    expect(screen.queryByText('Enter a quantity above 0.')).toBeNull();
  });

  it('does not offer a material that is already recorded', async () => {
    serveMaterials([copper, { id: 7, name: 'Aluminum', description: '' }]);
    await renderEdit(bill([aluminum]));

    await user.press(screen.getByText('Add material'));

    expect(await screen.findByText('Copper')).toBeOnTheScreen();
    // Once as the recorded row; a second match would be the picker offering it again.
    expect(screen.getAllByText('Aluminum')).toHaveLength(1);
  });

  it('updates the quantity of a row on blur', async () => {
    let body: unknown;
    server.use(
      http.patch(`${API_URL}/products/:id/materials/:materialId`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({});
      }),
    );
    await renderEdit(bill([aluminum]));

    const input = screen.getByLabelText('Aluminum');
    await typeAndBlur(input, '750');

    await waitFor(() => expect(body).toEqual({ quantity: 750 }));
  });

  it('updates the unit of a row', async () => {
    let body: unknown;
    server.use(
      http.patch(`${API_URL}/products/:id/materials/:materialId`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({});
      }),
    );
    await renderEdit(bill([aluminum]));

    await user.press(screen.getByRole('radio', { name: 'Unit: kg' }));

    await waitFor(() => expect(body).toEqual({ unit: 'kg' }));
  });

  describe('on web', () => {
    beforeEach(() => mockPlatform('web'));
    afterEach(restorePlatform);

    it('makes the unit chips one Tab stop that arrow keys move and select', async () => {
      let body: unknown;
      server.use(
        http.patch(`${API_URL}/products/:id/materials/:materialId`, async ({ request }) => {
          body = await request.json();
          return HttpResponse.json({});
        }),
      );
      const focus = jest.spyOn(View.prototype as unknown as { focus: () => void }, 'focus');
      try {
        await renderEdit(bill([aluminum]));

        const stops = screen.getAllByRole('radio').map((radio) => radio.props.tabIndex);
        expect(stops).toEqual([0, -1, -1, -1]);

        await fireEvent(screen.getByRole('radio', { name: 'Unit: g' }), 'keyDown', {
          key: 'ArrowRight',
          preventDefault: jest.fn(),
        });

        await waitFor(() => expect(body).toEqual({ unit: 'kg' }));
        // The mocked View shares one focus mock across instances; its call context is the chip.
        const focused = focus.mock.contexts.at(-1) as { props: { onClick?: unknown } } | undefined;
        const { onClick } = screen.getByRole('radio', { name: 'Unit: kg' }).props;
        expect(onClick).toEqual(expect.any(Function));
        expect(focused?.props.onClick).toBe(onClick);
      } finally {
        focus.mockRestore();
      }
    });

    it('steps on from the unit last asked for while a save is in flight', async () => {
      const bodies: unknown[] = [];
      server.use(
        http.patch(`${API_URL}/products/:id/materials/:materialId`, async ({ request }) => {
          bodies.push(await request.json());
          return HttpResponse.json({});
        }),
      );
      await renderEdit(bill([aluminum]));

      const pressRight = () =>
        fireEvent(screen.getByRole('radio', { name: 'Unit: g' }), 'keyDown', {
          key: 'ArrowRight',
          preventDefault: jest.fn(),
        });
      await pressRight();
      await pressRight();

      await waitFor(() => expect(bodies).toEqual([{ unit: 'kg' }, { unit: 'm' }]));
    });

    it('leaves modified arrow keys to the browser', async () => {
      let sent = false;
      server.use(
        http.patch(`${API_URL}/products/:id/materials/:materialId`, () => {
          sent = true;
          return HttpResponse.json({});
        }),
      );
      await renderEdit(bill([aluminum]));
      const preventDefault = jest.fn();

      await fireEvent(screen.getByRole('radio', { name: 'Unit: g' }), 'keyDown', {
        key: 'ArrowLeft',
        altKey: true,
        preventDefault,
      });

      expect(preventDefault).not.toHaveBeenCalled();
      expect(sent).toBe(false);
    });
  });

  it('leaves the unit chips as separate stops on native', async () => {
    await renderEdit(bill([aluminum]));

    for (const radio of screen.getAllByRole('radio')) expect(radio.props.tabIndex).toBeUndefined();
  });

  it('names each unit in context and marks the recorded one as checked', async () => {
    await renderEdit(bill([aluminum]));

    expect(screen.getByRole('radio', { name: 'Unit: g', checked: true })).toBeOnTheScreen();
    expect(screen.getByRole('radio', { name: 'Unit: kg', checked: false })).toBeOnTheScreen();
  });

  it('rejects a zero quantity without sending it', async () => {
    let sent = false;
    server.use(
      http.patch(`${API_URL}/products/:id/materials/:materialId`, () => {
        sent = true;
        return HttpResponse.json({});
      }),
    );
    await renderEdit(bill([aluminum]));

    const input = screen.getByLabelText('Aluminum');
    await typeAndBlur(input, '0');

    expect(await screen.findByText('Enter a quantity above 0.')).toBeOnTheScreen();
    expect(sent).toBe(false);
  });

  it('removes a row, on a component through the component route', async () => {
    let path = '';
    server.use(
      http.delete(`${API_URL}/components/:id/materials/:materialId`, ({ request }) => {
        path = new URL(request.url).pathname;
        return new HttpResponse(null, { status: 204 });
      }),
    );
    await renderEdit({ ...bill([aluminum]), id: 5, role: 'component' });

    await user.press(screen.getByRole('button', { name: 'Remove Aluminum' }));
    // Nothing is sent until the dialog is confirmed.
    expect(path).toBe('');
    await user.press(await screen.findByText('Remove'));

    await waitFor(() => expect(path.endsWith('/components/5/materials/7')).toBe(true));
  });

  it('shows the list the server returns, not the draft copy', async () => {
    server.use(
      http.get(`${API_URL}/:root/:id/materials`, () => HttpResponse.json([link(aluminum)])),
    );
    await renderWithProviders(<ProductMaterials product={bill([])} editMode />, {
      withDialog: true,
    });

    expect(await screen.findByText('Aluminum')).toBeOnTheScreen();
  });

  it('reports a duplicate the server refuses', async () => {
    serveMaterials();
    server.use(
      http.post(`${API_URL}/products/:id/materials/:materialId`, () =>
        HttpResponse.json({ detail: 'Materials with id 9 are already assigned' }, { status: 409 }),
      ),
    );
    await renderEdit(bill([aluminum]));

    await user.press(screen.getByText('Add material'));
    await user.press(await screen.findByText('Copper'));
    await typeAndBlur(await screen.findByLabelText('Quantity'), '3');
    await user.press(screen.getByText('Add'));

    expect(
      await screen.findByText('This material is already in the bill of materials.'),
    ).toBeOnTheScreen();
    // The failed add keeps what was typed.
    expect(screen.getByLabelText('Quantity').props.value).toBe('3');
  });

  it('offers no editing on a record the user cannot edit', async () => {
    await renderWithProviders(
      <ProductMaterials product={bill([aluminum])} editMode canEdit={false} />,
      { withDialog: true },
    );

    expect(screen.queryByText('Add material')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove Aluminum' })).toBeNull();
  });

  it('offers no editing on an unsaved draft', async () => {
    await renderEdit({ ...bill([]), id: 'new' as unknown as number });

    expect(screen.queryByText('Add material')).toBeNull();
  });
});

describe('ProductMaterials picker and cache', () => {
  const user = setupUser();

  it('tells apart two materials with the same name and adds the one picked', async () => {
    serveMaterials([
      { id: 11, name: 'Steel', description: '', source: 'Handbook A' } as typeof copper,
      { id: 12, name: 'Steel', description: '', source: 'Handbook B' } as typeof copper,
    ]);
    let path = '';
    server.use(
      http.post(`${API_URL}/products/:id/materials/:materialId`, ({ request }) => {
        path = new URL(request.url).pathname;
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    await renderEdit(bill([]));

    await user.press(screen.getByText('Add material'));
    expect(await screen.findByText('Steel (Handbook A)')).toBeOnTheScreen();
    await user.press(screen.getByText('Steel (Handbook B)'));
    await user.type(await screen.findByLabelText('Quantity'), '2');
    fireEvent(screen.getByLabelText('Quantity'), 'blur');
    await user.press(screen.getByText('Add'));

    await waitFor(() => expect(path.endsWith('/products/1/materials/12')).toBe(true));
  });

  it('shows the product materials again once edit mode ends', async () => {
    server.use(
      http.get(`${API_URL}/:root/:id/materials`, () => HttpResponse.json([link(aluminum)])),
    );
    const { rerender } = await renderWithProviders(
      <ProductMaterials product={bill([aluminum])} editMode />,
      { withDialog: true },
    );
    await screen.findByText('Aluminum');

    const newer = { ...aluminum, materialID: 8, name: 'Zinc' };
    await act(async () => rerender(<ProductMaterials product={bill([newer])} />));

    expect(await screen.findByText('Zinc')).toBeOnTheScreen();
    expect(screen.queryByText('Aluminum')).toBeNull();
  });
});

describe('ProductMaterials warnings and total', () => {
  it('shows the total mass and warns when it is far from the weight', async () => {
    await renderWithProviders(
      <ProductMaterials product={bill([{ ...aluminum, quantity: 100 }])} />,
      {
        withDialog: true,
      },
    );

    expect(screen.getByText('Total mass: 100 g')).toBeOnTheScreen();
    expect(screen.getByText(MASS_GAP)).toBeOnTheScreen();
  });

  it('says the total is not available when a row is not a mass', async () => {
    await renderWithProviders(
      <ProductMaterials
        product={bill([aluminum, { ...aluminum, materialID: 8, name: 'Wire', unit: 'm' }])}
      />,
      { withDialog: true },
    );

    expect(screen.getByText(NO_TOTAL)).toBeOnTheScreen();
    expect(screen.queryByText(MASS_GAP)).toBeNull();
  });

  it('warns, without blocking, that a saved record has neither materials nor components', async () => {
    await renderWithProviders(<ProductMaterials product={bill([])} />, { withDialog: true });

    expect(screen.getByText(NEEDS_ANY)).toBeOnTheScreen();
  });

  it('says nothing when the mass matches the weight', async () => {
    await renderWithProviders(
      <ProductMaterials product={bill([{ ...aluminum, quantity: 850 }])} />,
      {
        withDialog: true,
      },
    );

    expect(screen.queryByText(MASS_GAP)).toBeNull();
  });
});
