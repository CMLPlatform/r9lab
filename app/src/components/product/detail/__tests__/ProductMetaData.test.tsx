import { describe, expect, it } from '@jest/globals';
import { screen } from '@testing-library/react-native';
import { HttpResponse, http } from 'msw';
import ProductMetaData from '@/components/product/detail/ProductMetaData';
import { API_URL } from '@/config';
import { AuthContext } from '@/context/auth';
import {
  baseProduct as _base,
  getHostByType,
  mockUser,
  renderWithProviders,
  setupUser,
} from '@/test-utils/index';
import { server } from '@/test-utils/server';
import type { Product } from '@/types/Product';
import type { User } from '@/types/User';

const baseProduct: Product = { ..._base, id: 42 };
const PRODUCT_ID_PATTERN = /Product ID:/;
const CREATED_PATTERN = /Created:/;
const LAST_UPDATED_PATTERN = /Last updated:/;
const OWNER_PATTERN = /Owner:/;
const ANONYMOUS_PATTERN = /Anonymous/;
const TESTUSER_PATTERN = /testuser/;
const COMPONENT_ID_PATTERN = /Component ID:/;
const MODERATOR_PATTERN = /A moderator/;
const NO_EDITS_PATTERN = /No edits recorded/;
const SHOW_HISTORY_PATTERN = /Show edit history$/;
const HIDE_HISTORY_PATTERN = /Hide edit history$/;
const WEIGHT_SAVED_PATTERN = /^Weight saved:/;

describe('ProductMetaData', () => {
  it('shows the product ID', async () => {
    await renderWithProviders(<ProductMetaData product={baseProduct} />);
    expect(screen.getByText(PRODUCT_ID_PATTERN)).toBeOnTheScreen();
    expect(screen.getByText('42')).toHaveStyle({ fontSize: 14 });
  });

  it('shows the component ID for components', async () => {
    const component = { ...baseProduct, role: 'component' as const, parentID: 1 };
    await renderWithProviders(<ProductMetaData product={component} />);
    expect(screen.getByText(COMPONENT_ID_PATTERN)).toBeOnTheScreen();
  });

  it('shows creation date when createdAt is present', async () => {
    const product = { ...baseProduct, createdAt: '2024-01-15T00:00:00Z' };
    await renderWithProviders(<ProductMetaData product={product} />);
    expect(screen.getByText(CREATED_PATTERN)).toBeOnTheScreen();
  });

  it('shows updated date when updatedAt is present', async () => {
    const product = { ...baseProduct, updatedAt: '2024-06-01T00:00:00Z' };
    await renderWithProviders(<ProductMetaData product={product} />);
    expect(screen.getByText(LAST_UPDATED_PATTERN)).toBeOnTheScreen();
  });

  it('does not show creation date when createdAt is absent', async () => {
    await renderWithProviders(<ProductMetaData product={baseProduct} />);
    expect(screen.queryByText(CREATED_PATTERN)).toBeNull();
  });

  it('does not show updated date when updatedAt is absent', async () => {
    await renderWithProviders(<ProductMetaData product={baseProduct} />);
    expect(screen.queryByText(LAST_UPDATED_PATTERN)).toBeNull();
  });

  it('shows Anonymous when ownerUsername is null', async () => {
    const product = { ...baseProduct, ownerUsername: undefined };
    await renderWithProviders(<ProductMetaData product={product} />);
    expect(screen.getByText(OWNER_PATTERN)).toBeOnTheScreen();
    expect(screen.getByText(ANONYMOUS_PATTERN)).toBeOnTheScreen();
  });

  it('shows username and link when ownerUsername is present', async () => {
    const product = { ...baseProduct, ownerUsername: 'testuser' };
    await renderWithProviders(<ProductMetaData product={product} />);
    expect(screen.getByText(OWNER_PATTERN)).toBeOnTheScreen();
    expect(screen.getByText(TESTUSER_PATTERN)).toBeOnTheScreen();
    const link = screen.getByRole('link', { name: "View testuser's profile" });
    expect(link).toHaveStyle({ minHeight: 44, minWidth: 44 });
  });

  describe('edit history', () => {
    const user = setupUser();
    const revision = (over: Record<string, unknown>) => ({
      id: 1,
      version: 2,
      created_at: '2026-11-19T10:00:00Z',
      changed_fields: ['name'],
      snapshot: {},
      by_moderator: false,
      editor_username: null,
      ...over,
    });

    function asViewer(product: Product, viewer: User) {
      return (
        <AuthContext.Provider
          value={{
            user: viewer,
            isLoading: false,
            refetch: async () => undefined,
          }}
        >
          <ProductMetaData product={product} />
        </AuthContext.Provider>
      );
    }

    it('shows only saved and explicitly cleared weights for component weight edits', async () => {
      const items = [
        { weight_g: 17.25 },
        { weight_g: null },
        {},
        null,
        { weight_g: '12' },
        { weight_g: 0 },
        { weight_g: -4 },
      ].map((snapshot, id) => revision({ id, changed_fields: ['weight_g'], snapshot }));
      items.push(
        revision({ id: items.length, changed_fields: ['name'], snapshot: { weight_g: 94 } }),
      );
      server.use(
        http.get(`${API_URL}/components/42/revisions`, () =>
          HttpResponse.json({ items, total: items.length, page: 1, size: 50, pages: 1 }),
        ),
      );
      const component = { ...baseProduct, role: 'component' as const, updatedAt: '2026-11-19' };
      await renderWithProviders(asViewer(component, mockUser()));
      await user.press(screen.getByRole('button', { name: SHOW_HISTORY_PATTERN }));

      expect(await screen.findAllByText('Changed weight')).toHaveLength(7);
      expect(screen.getAllByText(WEIGHT_SAVED_PATTERN)).toHaveLength(1);
      expect(screen.getByText('Weight saved: 17.25 g')).toBeOnTheScreen();
      expect(screen.getAllByText('Weight cleared')).toHaveLength(1);
      expect(screen.getByText('Changed name')).toBeOnTheScreen();
    });

    it.each([
      ['another account takes over', mockUser({ id: 'owner' }), mockUser({ id: 'other' })],
      [
        'the viewer loses admin access',
        mockUser({ isSuperuser: true, mfaEnabled: true }),
        mockUser(),
      ],
    ] as const)('drops saved product weights when %s', async (_label, first, next) => {
      const product = { ...baseProduct, updatedAt: '2026-11-19' };
      const history = (snapshot: { weight_g: number } | null) =>
        HttpResponse.json({
          items: [revision({ changed_fields: ['weight_g'], snapshot })],
          total: 1,
          page: 1,
          size: 50,
          pages: 1,
        });
      server.use(http.get(`${API_URL}/products/42/revisions`, () => history({ weight_g: 43 })));
      const view = await renderWithProviders(asViewer(product, first));
      await user.press(screen.getByRole('button', { name: SHOW_HISTORY_PATTERN }));
      expect(await screen.findByText('Weight saved: 43 g')).toBeOnTheScreen();

      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      server.use(
        http.get(`${API_URL}/products/42/revisions`, async () => {
          await pending;
          return history(null);
        }),
      );
      await view.rerender(asViewer(product, next));
      expect(screen.queryByText('Weight saved: 43 g')).toBeNull();
      expect(screen.getByTestId('edit-history-loading')).toBeOnTheScreen();
      release();
      expect(await screen.findByText('Changed weight')).toBeOnTheScreen();
      expect(screen.queryByText(WEIGHT_SAVED_PATTERN)).toBeNull();
      expect(screen.queryByText('Weight cleared')).toBeNull();
    });

    it('lists edits with their editor and changed fields from the "Last updated" date', async () => {
      server.use(
        http.get(`${API_URL}/products/42/revisions`, () =>
          HttpResponse.json({
            items: [
              revision({
                id: 2,
                changed_fields: ['weight_g', 'brand'],
                editor_username: 'testuser',
              }),
              revision({ id: 1, by_moderator: true }),
            ],
            total: 2,
            page: 1,
            size: 50,
            pages: 1,
          }),
        ),
      );
      const product = { ...baseProduct, updatedAt: '2026-11-19T10:00:00Z' };
      // The history query is keyed by the signed-in viewer.
      await renderWithProviders(<ProductMetaData product={product} />, { withAuth: true });

      const date = new Date(product.updatedAt).toLocaleDateString();
      // The accessible name starts with the visible date, so voice control finds it (WCAG 2.5.3).
      expect(
        screen.getByRole('button', { name: `Last updated ${date}. Show edit history` }),
      ).toBeOnTheScreen();
      await user.press(screen.getByRole('button', { name: SHOW_HISTORY_PATTERN }));

      expect(await screen.findByText('Changed weight, brand')).toBeOnTheScreen();
      expect(screen.getByText(TESTUSER_PATTERN)).toBeOnTheScreen();
      expect(screen.getByText(MODERATOR_PATTERN)).toBeOnTheScreen();
      expect(screen.getByRole('button', { name: HIDE_HISTORY_PATTERN })).toBeOnTheScreen();
    });

    it('shows a chevron on the "Last updated" button so it reads as expandable', async () => {
      const product = { ...baseProduct, updatedAt: '2026-11-19T10:00:00Z' };
      await renderWithProviders(<ProductMetaData product={product} />, { withAuth: true });

      expect(getHostByType('RNSVGSvgView')).toBeOnTheScreen();
    });

    it('words an unknown editor, a missing field list and an unmapped field plainly', async () => {
      server.use(
        http.get(`${API_URL}/products/42/revisions`, () =>
          HttpResponse.json({
            items: [
              revision({ id: 2, changed_fields: ['physical_properties'] }),
              revision({ id: 1, changed_fields: [] }),
            ],
            total: 2,
            page: 1,
            size: 50,
            pages: 1,
          }),
        ),
      );
      const product = { ...baseProduct, updatedAt: '2026-11-19T10:00:00Z' };
      await renderWithProviders(<ProductMetaData product={product} />, { withAuth: true });

      await user.press(screen.getByRole('button', { name: SHOW_HISTORY_PATTERN }));

      expect(await screen.findByText('Changed physical properties')).toBeOnTheScreen();
      expect(screen.getByText('No field changes')).toBeOnTheScreen();
      const date = new Date('2026-11-19T10:00:00Z').toLocaleDateString();
      expect(screen.getAllByText(`${date} · Unknown editor`)).toHaveLength(2);
      expect(screen.queryByText('Hidden')).toBeNull();
    });

    it('announces the loading state as a status', async () => {
      server.use(
        http.get(`${API_URL}/products/42/revisions`, async () => {
          await new Promise(() => undefined);
        }),
      );
      const product = { ...baseProduct, updatedAt: '2026-11-19T10:00:00Z' };
      await renderWithProviders(<ProductMetaData product={product} />, { withAuth: true });

      await user.press(screen.getByRole('button', { name: SHOW_HISTORY_PATTERN }));

      const region = await screen.findByTestId('edit-history-loading');
      expect(region.props.role).toBe('status');
      expect(region).toHaveProp('accessibilityLiveRegion', 'polite');
      expect(region).toHaveTextContent('Loading edits…');
    });

    it("reads a component's history from the component route", async () => {
      server.use(
        http.get(`${API_URL}/components/42/revisions`, () =>
          HttpResponse.json({ items: [], total: 0, page: 1, size: 50, pages: 0 }),
        ),
      );
      const component = {
        ...baseProduct,
        role: 'component' as const,
        parentID: 1,
        updatedAt: '2026-11-19T10:00:00Z',
      };
      await renderWithProviders(<ProductMetaData product={component} />, { withAuth: true });

      await user.press(screen.getByRole('button', { name: SHOW_HISTORY_PATTERN }));

      expect(await screen.findByText(NO_EDITS_PATTERN)).toBeOnTheScreen();
    });
  });
});
