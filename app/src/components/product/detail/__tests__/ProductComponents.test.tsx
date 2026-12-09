import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { useRouter } from 'expo-router';
import { HttpResponse, http } from 'msw';
import ProductComponents from '@/components/product/detail/ProductComponents';
import { API_URL } from '@/config';
import { AuthContext } from '@/context/auth';
import { getBaseProduct } from '@/services/api/products';
import { saveProduct } from '@/services/api/saving';
import { baseProduct, mockUser, renderWithProviders, server } from '@/test-utils/index';
import type { Product } from '@/types/Product';

const SHOW_MORE_PATTERN = /Show \d+ more/;
const WEIGHT_PATTERN = /weigh|weight/;

jest.mock('@/services/api/saving', () => ({
  ...(jest.requireActual('@/services/api/saving') as object),
  saveProduct: jest.fn(async () => 42),
}));

const mockPush = jest.fn();

describe('ProductComponents', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (useRouter as jest.Mock).mockReturnValue({
      push: mockPush,
      replace: jest.fn(),
      back: jest.fn(),
      setParams: jest.fn(),
    });
  });

  // The "Components (n)" heading is now rendered by the wrapping Section
  // (title + titleSuffix, see content-sections.test.ts); this component no
  // longer owns a heading of its own.
  it("shows 'no subcomponents' message when empty", async () => {
    await renderWithProviders(
      <ProductComponents product={baseProduct} editMode={false} canEdit />,
      {
        withDialog: true,
      },
    );
    await waitFor(() => {
      expect(screen.getByText('This product has no subcomponents.')).toBeOnTheScreen();
    });
  });

  it('renders component rows when components are loaded', async () => {
    const componentProduct: Product = {
      ...baseProduct,
      id: 2,
      role: 'component',
      parentID: baseProduct.id,
      name: 'Sub Component',
    };
    await renderWithProviders(
      <ProductComponents
        product={{ ...baseProduct, components: [componentProduct] }}
        editMode={false}
        canEdit
      />,
      {
        withDialog: true,
      },
    );
    await waitFor(() => {
      expect(screen.getByText('Sub Component')).toBeOnTheScreen();
    });
  });

  // WCAG 1.3.1: the rows read as a list of components, so they are marked up as one.
  it('marks the component rows up as a list', async () => {
    const componentProduct: Product = {
      ...baseProduct,
      id: 2,
      role: 'component',
      parentID: baseProduct.id,
      name: 'Sub Component',
    };
    await renderWithProviders(
      <ProductComponents
        product={{ ...baseProduct, components: [componentProduct] }}
        editMode={false}
        canEdit
      />,
      { withDialog: true },
    );
    await waitFor(() => {
      expect(screen.getByText('Sub Component')).toBeOnTheScreen();
    });
    // Read from the rendered tree: the role queries only match accessible elements,
    // and react-native-web turns these props into role="list" and role="listitem".
    const tree = JSON.stringify(screen.toJSON());
    expect(tree.match(/"role":"list"/g)).toHaveLength(1);
    expect(tree.match(/"role":"listitem"/g)).toHaveLength(1);
  });

  it('lists up to eight components in full without a disclosure', async () => {
    const eight = Array.from({ length: 8 }, (_, index) => ({
      ...baseProduct,
      id: index + 2,
      role: 'component' as const,
      parentID: baseProduct.id,
      name: `Component ${index + 1}`,
    }));

    await renderWithProviders(
      <ProductComponents
        product={{ ...baseProduct, components: eight }}
        editMode={false}
        canEdit
      />,
      { withDialog: true },
    );

    await waitFor(() => {
      expect(screen.getByText('Component 8')).toBeOnTheScreen();
    });
    expect(screen.queryByText(SHOW_MORE_PATTERN)).toBeNull();
    expect(screen.queryByLabelText('Find direct components')).toBeNull();
  });

  it.each([
    { expanded: false, term: 'pArT 9' },
    { expanded: true, term: '  pArT 9  ' },
  ])(
    'restores the component list after searching for "$term" (expanded: $expanded)',
    async ({ expanded, term }) => {
      const components: Product[] = Array.from({ length: 9 }, (_, index) => ({
        ...baseProduct,
        id: index + 2,
        role: 'component',
        name: `Part ${index + 1}`,
        productTypeName: index === 8 ? 'Bearing' : undefined,
        components: index === 8 ? [{ ...baseProduct, id: 21, name: 'Steel ball' }] : undefined,
      }));
      const product = { ...baseProduct, components };
      const view = (editMode: boolean) => (
        <ProductComponents product={product} editMode={editMode} canEdit />
      );
      await renderWithProviders(view(false), { withDialog: true });

      if (expanded) await fireEvent.press(screen.getByText('Show 4 more components'));
      expect(screen.getByText('Find direct components')).toBeOnTheScreen();
      const finder = screen.getByLabelText('Find direct components');
      await fireEvent.changeText(finder, term);
      expect(screen.getByText('1 direct component matches')).toBeOnTheScreen();
      expect(screen.getByText('Part 9')).toBeOnTheScreen();
      expect(screen.queryByText('Part 1')).toBeNull();
      expect(screen.queryByText(SHOW_MORE_PATTERN)).toBeNull();
      expect(screen.queryByText('Show fewer components')).toBeNull();

      await fireEvent.press(screen.getByLabelText('Show components of Part 9'));
      expect(screen.getByText('Steel ball')).toBeOnTheScreen();
      await fireEvent.changeText(finder, 'Steel ball');
      expect(screen.getByText('No direct components match')).toBeOnTheScreen();
      await fireEvent.press(screen.getByRole('button', { name: 'Clear search' }));
      expect(screen.queryByText('No direct components match')).toBeNull();
      expect(screen.getByText('Part 1')).toBeOnTheScreen();
      if (expanded) expect(screen.getByText('Part 9')).toBeOnTheScreen();
      else expect(screen.queryByText('Part 9')).toBeNull();

      await fireEvent.changeText(finder, 'Part 9');
      expect(screen.getByLabelText('Hide components of Part 9')).toBeOnTheScreen();
      expect(screen.getByText('Steel ball')).toBeOnTheScreen();
      await screen.rerender(view(true));
      expect(screen.queryByLabelText('Find direct components')).toBeNull();
      expect(screen.getByLabelText('Duplicate Part 1')).toBeOnTheScreen();
    },
  );

  it('finds an unnamed component by its displayed name', async () => {
    const components = Array.from({ length: 9 }, (_, i) => ({
      ...baseProduct,
      id: i + 2,
      name: i === 8 ? '' : `Part ${i + 1}`,
    }));
    await renderWithProviders(
      <ProductComponents
        product={{ ...baseProduct, components }}
        editMode={false}
        canEdit={false}
      />,
      { withDialog: true },
    );
    await fireEvent.changeText(screen.getByLabelText('Find direct components'), 'unnamed');
    expect(screen.getByText('1 direct component matches')).toBeOnTheScreen();
    expect(screen.getByText('Unnamed component')).toBeOnTheScreen();
  });

  it('searches names regardless of cached types and restores the open branch without other requests', async () => {
    const components = Array.from({ length: 9 }, (_, i) => ({
      id: i + 2,
      parent_id: 1,
      amount_in_parent: 1,
      name: i === 0 ? 'Motor' : `Part ${i + 1}`,
    }));
    const reads: string[] = [];
    let finishRead = () => {};
    const gate = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    server.use(
      http.get(`${API_URL}/products/1`, () =>
        HttpResponse.json({ id: 1, name: 'Fan', components }),
      ),
      http.get(`${API_URL}/components/:id`, async ({ params }) => {
        reads.push(String(params.id));
        await gate;
        return HttpResponse.json({
          ...components[0],
          product_type: { id: 7, name: 'Drive unit' },
          components: [{ id: 21, parent_id: 2, amount_in_parent: 1, name: 'Rotor' }],
        });
      }),
    );
    const product = await getBaseProduct(1);
    await renderWithProviders(
      <ProductComponents product={product} editMode={false} canEdit={false} />,
      {
        withDialog: true,
      },
    );
    const finder = screen.getByPlaceholderText('Component name');
    await fireEvent.press(screen.getByLabelText('Show components of Motor'));
    finishRead();
    expect(await screen.findByText('Rotor')).toBeOnTheScreen();
    await fireEvent.changeText(finder, 'drive');
    expect(screen.getByText('No direct components match')).toBeOnTheScreen();
    expect(screen.queryByText('Motor')).toBeNull();
    await fireEvent.changeText(finder, 'Motor');
    expect(await screen.findByText('Rotor')).toBeOnTheScreen();
    await fireEvent.changeText(finder, 'Part 9');
    expect(screen.getByText('Part 9')).toBeOnTheScreen();
    expect(screen.queryByText('Motor')).toBeNull();
    expect(screen.queryByText('Rotor')).toBeNull();
    await fireEvent.press(screen.getByLabelText('Clear search'));
    expect(screen.getByLabelText('Hide components of Motor')).toBeOnTheScreen();
    expect(screen.getByText('Rotor')).toBeOnTheScreen();
    expect(reads).toEqual(['2']);
  });

  it('shows only the first five components by default past eight and can expand the rest', async () => {
    const manyComponents = Array.from({ length: 9 }, (_, index) => ({
      ...baseProduct,
      id: index + 2,
      role: 'component' as const,
      parentID: baseProduct.id,
      name: `Component ${index + 1}`,
    }));

    await renderWithProviders(
      <ProductComponents
        product={{ ...baseProduct, components: manyComponents }}
        editMode={false}
        canEdit
      />,
      {
        withDialog: true,
      },
    );

    await waitFor(() => {
      expect(screen.getByText('Component 5')).toBeOnTheScreen();
    });
    expect(screen.queryByText('Component 6')).toBeNull();
    const collapsed = screen.getByRole('button', { name: 'Show 4 more components' });
    expect(collapsed.props.accessibilityState).toMatchObject({ expanded: false });

    await fireEvent.press(collapsed);
    expect(screen.getByText('Component 6')).toBeOnTheScreen();
    expect(screen.getByText('Component 9')).toBeOnTheScreen();
    const expandedToggle = screen.getByRole('button', { name: 'Show fewer components' });
    expect(expandedToggle.props.accessibilityState).toMatchObject({ expanded: true });

    // Collapsing again must actually hide the extra rows; an assertion that
    // fails if the toggle stops toggling.
    await fireEvent.press(expandedToggle);
    expect(screen.queryByText('Component 6')).toBeNull();
  });

  it('keeps a row expanded when the list shrinks below the collapse threshold', async () => {
    const rows = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        ...baseProduct,
        id: index + 2,
        role: 'component' as const,
        parentID: baseProduct.id,
        name: `Component ${index + 1}`,
        components: index === 6 ? [{ ...baseProduct, id: 99, name: 'Screw' }] : [],
      }));
    const view = (count: number) => (
      <ProductComponents
        product={{ ...baseProduct, components: rows(count) }}
        editMode={false}
        canEdit
      />
    );

    await renderWithProviders(view(9), { withDialog: true });
    await fireEvent.press(screen.getByRole('button', { name: 'Show 4 more components' }));
    await fireEvent.press(screen.getByLabelText('Show components of Component 7'));
    expect(screen.getByText('Screw')).toBeOnTheScreen();

    // Down to eight rows the list stops collapsing; row 7 must not remount and fold up.
    await screen.rerender(view(8));
    expect(screen.getByText('Screw')).toBeOnTheScreen();
  });

  it('shows Add component button when owned by me and not in editMode', async () => {
    await renderWithProviders(
      <ProductComponents product={baseProduct} editMode={false} canEdit />,
      {
        withDialog: true,
      },
    );
    await waitFor(() => {
      expect(screen.getByText('Add component')).toBeOnTheScreen();
    });
  });

  // Was 'hides Add component button in editMode'. That asserted the defect:
  // creation routes to `?edit=1`, so hiding the button removed the teardown's
  // next step exactly when the user has the opened product in front of them.
  // The record is already persisted on that route, so the gate is `id`.
  it('shows Add component in editMode once the record has an id', async () => {
    await renderWithProviders(<ProductComponents product={baseProduct} editMode={true} canEdit />, {
      withDialog: true,
    });
    await waitFor(() => {
      expect(screen.getByText('Add component')).toBeOnTheScreen();
    });
  });

  it('hides Add component while the record has no id yet', async () => {
    const unsaved = { ...baseProduct, id: undefined };
    await renderWithProviders(<ProductComponents product={unsaved} editMode={true} canEdit />, {
      withDialog: true,
    });
    await waitFor(() => {
      expect(screen.queryByText('Add component')).toBeNull();
    });
  });

  it('hides Add component button when not owned by me', async () => {
    const notMine = { ...baseProduct, ownedBy: 'other' };
    await renderWithProviders(
      <ProductComponents product={notMine} editMode={false} canEdit={false} />,
      {
        withDialog: true,
      },
    );
    await waitFor(() => {
      expect(screen.queryByText('Add component')).toBeNull();
    });
  });

  it('navigates to the base-product scoped create route when Add component is pressed on a product', async () => {
    await renderWithProviders(
      <ProductComponents product={baseProduct} editMode={false} canEdit />,
      {
        withDialog: true,
      },
    );

    await fireEvent.press(await screen.findByText('Add component'));

    // The push is deferred one frame so it cannot race the
    // `setParams({ edit: undefined })` that leaving edit mode dispatches; see
    // ProductComponents.newComponent. waitFor is therefore part of the contract,
    // not test flakiness padding.
    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith({
        pathname: '/products/[id]/components/new',
        params: { id: String(baseProduct.id) },
      }),
    );
  });

  it('navigates to the component-scoped create route when Add component is pressed on a component', async () => {
    const componentProduct: Product = {
      ...baseProduct,
      id: 9,
      role: 'component',
      parentID: baseProduct.id,
      name: 'Existing component',
    };
    await renderWithProviders(
      <ProductComponents product={componentProduct} editMode={false} canEdit />,
      {
        withDialog: true,
      },
    );

    await fireEvent.press(await screen.findByText('Add component'));

    // The push is deferred one frame so it cannot race the
    // `setParams({ edit: undefined })` that leaving edit mode dispatches; see
    // ProductComponents.newComponent. waitFor is therefore part of the contract,
    // not test flakiness padding.
    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith({
        pathname: '/components/[id]/components/new',
        params: { id: '9' },
      }),
    );
  });

  it('duplicates a component row in edit mode, copying the spec fields only', async () => {
    const user = mockUser();
    const componentProduct: Product = {
      ...baseProduct,
      id: 7,
      role: 'component',
      parentID: baseProduct.id,
      name: 'Aluminium bracket',
      brand: 'Acme',
      model: 'B-12',
      description: 'Holds the frame',
      productTypeID: 3,
      amountInParent: 2,
      images: [{ id: 'img-1', url: 'https://example.test/a.jpg', description: '' }],
      videos: [{ id: 1, url: 'https://example.test/a.mp4', description: '', title: 'v' }],
      components: [{ ...baseProduct, id: 8, role: 'component', name: 'Screw' }],
    };

    await renderWithProviders(
      <AuthContext.Provider value={{ user, isLoading: false, refetch: async () => user }}>
        <ProductComponents
          product={{ ...baseProduct, components: [componentProduct] }}
          editMode={true}
          canEdit
        />
      </AuthContext.Provider>,
      { withDialog: true },
    );

    await fireEvent.press(await screen.findByLabelText('Duplicate Aluminium bracket'));

    await waitFor(() => expect(saveProduct).toHaveBeenCalled());
    const copy = (saveProduct as jest.Mock).mock.calls[0]?.[0] as Product;
    expect(copy).toMatchObject({
      id: undefined,
      role: 'component',
      parentID: baseProduct.id,
      parentRole: 'product',
      name: 'Aluminium bracket',
      brand: 'Acme',
      model: 'B-12',
      description: 'Holds the frame',
      productTypeID: 3,
      amountInParent: 2,
      physicalProperties: componentProduct.physicalProperties,
      circularityProperties: componentProduct.circularityProperties,
    });
    expect(copy.images).toEqual([]);
    expect(copy.videos).toEqual([]);
    expect(copy.components).toEqual([]);
    expect(copy.componentIDs).toEqual([]);
  });

  it('offers no duplicate action outside edit mode', async () => {
    const componentProduct: Product = {
      ...baseProduct,
      id: 7,
      role: 'component',
      parentID: baseProduct.id,
      name: 'Aluminium bracket',
    };
    await renderWithProviders(
      <ProductComponents
        product={{ ...baseProduct, components: [componentProduct] }}
        editMode={false}
        canEdit
      />,
      { withDialog: true },
    );

    await screen.findByText('Aluminium bracket');
    expect(screen.queryByLabelText('Duplicate Aluminium bracket')).toBeNull();
  });

  describe('weight total', () => {
    const withOneComponent: Product = {
      ...baseProduct,
      components: [{ ...baseProduct, id: 2, role: 'component', name: 'Frame' }],
    };
    // Tree route payload: the fields the total reads, nested as the API nests them.
    const node = (
      id: number,
      weight: number | null,
      amount: number,
      components: unknown[] = [],
    ) => ({
      id,
      name: `Part ${id}`,
      version: 1,
      parent_id: 1,
      weight_g: weight,
      amount_in_parent: amount,
      components,
    });
    const answerTree = (response: Response | ReturnType<typeof HttpResponse.json>) =>
      server.use(http.get(`${API_URL}/products/1/components/tree`, () => response));

    it('totals the weights from every level of the tree', async () => {
      answerTree(HttpResponse.json([node(2, 300, 2), node(3, null, 1, [node(4, 25, 4)])]));
      await renderWithProviders(
        <ProductComponents product={withOneComponent} editMode={false} canEdit />,
        { withDialog: true },
      );
      expect(await screen.findByText('Components weigh 700 g in total.')).toBeOnTheScreen();
    });

    it('asks for all ten levels and counts a weight recorded below the fifth', async () => {
      let depth: string | null = null;
      // Six unweighed levels over one weighed 40 g leaf, two of each.
      let tree = [node(8, 40, 2)];
      for (let id = 7; id >= 2; id -= 1) tree = [node(id, null, 1, tree)];
      server.use(
        http.get(`${API_URL}/products/1/components/tree`, ({ request }) => {
          depth = new URL(request.url).searchParams.get('recursion_depth');
          return HttpResponse.json(tree);
        }),
      );
      await renderWithProviders(
        <ProductComponents product={withOneComponent} editMode={false} canEdit />,
        { withDialog: true },
      );
      expect(await screen.findByText('Components weigh 80 g in total.')).toBeOnTheScreen();
      expect(depth).toBe('10');
    });

    it('shows no total for an empty tree', async () => {
      answerTree(HttpResponse.json([]));
      await renderWithProviders(
        <ProductComponents product={withOneComponent} editMode={false} canEdit />,
        { withDialog: true },
      );
      // Long enough for the tree to load and render; a "0 g" line would show by then.
      await expect(screen.findByText(WEIGHT_PATTERN, {}, { timeout: 500 })).rejects.toThrow();
    });

    it('says the total is partial when components have no weight', async () => {
      answerTree(HttpResponse.json([node(2, 300, 1), node(3, null, 1), node(4, null, 2)]));
      await renderWithProviders(
        <ProductComponents product={withOneComponent} editMode={false} canEdit />,
        { withDialog: true },
      );
      expect(
        await screen.findByText('Components weigh at least 300 g: 2 components have no weight.'),
      ).toBeOnTheScreen();
    });

    it('explains a missing total when the tree is too large to fetch', async () => {
      answerTree(new HttpResponse(null, { status: 400 }));
      await renderWithProviders(
        <ProductComponents product={withOneComponent} editMode={false} canEdit />,
        { withDialog: true },
      );
      expect(
        await screen.findByText('Too many components to total their weight.'),
      ).toBeOnTheScreen();
      expect(screen.getByText('Frame')).toBeOnTheScreen();
    });
  });
});
