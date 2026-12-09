import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { productsInfiniteQueryOptions, productsListQuery } from '@/features/products/queries';
import { useProductsScreen } from '@/features/products/useProductsScreen';
import { FILTER_CSV_SEPARATOR } from '@/services/api/products';

let mockSearchParams: Record<string, string> = {};
const mockSetParams: jest.Mock = jest.fn();
const mockPush: jest.Mock = jest.fn();
const mockAlert: jest.Mock = jest.fn();
const mockInput: jest.Mock = jest.fn();
const mockSetLocalItem: jest.Mock = jest.fn();
const mockGetLocalItem: jest.Mock = jest.fn();
const mockRefetchUser: jest.Mock = jest.fn();
const mockFetchNextPage: jest.Mock = jest.fn();
const mockRouter = {
  setParams: mockSetParams,
  push: mockPush,
};
const mockProductsQueryResult = {
  data: { pages: [{ items: [], page: 1, pages: 1, total: 0, size: 24 }], pageParams: [1] },
  isFetching: false,
  isLoading: false,
  isFetchingNextPage: false,
  hasNextPage: false,
  fetchNextPage: mockFetchNextPage,
  error: null,
  refetch: jest.fn(async () => undefined),
};
const mockAuthState = {
  user: null,
  refetch: mockRefetchUser,
};

jest.mock('@tanstack/react-query', () => ({
  useInfiniteQuery: () => mockProductsQueryResult,
  // Routed by the option factories' keys mocked below.
  useQuery: ({ queryKey: [key] }: { queryKey: [string] }) => ({
    data:
      key === 'typeSearch'
        ? mockTypeSearchResults
        : key === 'typeLabels'
          ? mockSelectedTypeResults
          : [],
    isLoading: false,
  }),
}));

jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockSearchParams,
}));

jest.mock('@/components/base/dialogContext', () => {
  const actual = jest.requireActual<typeof import('@/components/base/dialogContext')>(
    '@/components/base/dialogContext',
  );
  return {
    ...actual,
    useDialog: () => ({
      alert: mockAlert,
      input: mockInput,
    }),
  };
});

jest.mock('@/context/auth', () => ({
  useAuth: () => mockAuthState,
}));

// Realistic ProductType rows: the search yields objects, not names, and the
// hook is what turns them into the names the picker offers and the labels the
// chips read.
let mockTypeSearchResults: { id: number; name: string; description?: string | null }[] = [];
let mockSelectedTypeResults: { id: number; name: string; description?: string | null }[] = [];

jest.mock('@/features/products/queries', () => ({
  DEFAULT_PRODUCT_SORT: ['-recommended_rank'],
  NEWEST_FIRST_SORT: ['-created_at'],
  PRODUCT_SORT_OPTIONS: [
    { label: 'Relevance', value: [] },
    { label: 'Recommended', value: ['-recommended_rank'] },
    { label: 'Newest first', value: ['-created_at'] },
    { label: 'Oldest first', value: ['+created_at'] },
  ],
  productsInfiniteQueryOptions: jest.fn(() => ({})),
  productsListQuery: jest.fn(() => ({ search: 'from-list' })),
  brandsSearchQueryOptions: () => ({ queryKey: ['brands'] }),
  productTypesSearchQueryOptions: () => ({ queryKey: ['typeSearch'] }),
  productTypeLabelsQueryOptions: () => ({ queryKey: ['typeLabels'] }),
}));

jest.mock('@/services/api/auth/authentication', () => ({
  updateUser: jest.fn(),
}));

jest.mock('@/services/storage', () => ({
  getLocalItem: (...args: unknown[]) => mockGetLocalItem(...args),
  setLocalItem: (...args: unknown[]) => mockSetLocalItem(...args),
}));

describe('useProductsScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSearchParams = {};
    mockTypeSearchResults = [];
    mockSelectedTypeResults = [];
    mockGetLocalItem.mockImplementation(async () => null);
    mockSetLocalItem.mockImplementation(async () => undefined);
  });

  async function renderUseProductsScreen() {
    const hook = await renderHook(() => useProductsScreen());

    await act(async () => {
      await Promise.resolve();
    });

    return hook;
  }

  it('offers product types by name and labels them from search and restored selections', async () => {
    mockSearchParams = { types: 'CPV: 302132' };
    mockSelectedTypeResults = [{ id: 1, name: 'CPV: 302132', description: 'Tablet computer' }];
    mockTypeSearchResults = [
      { id: 2, name: 'CPV: 302130', description: 'Laptop computer' },
      { id: 3, name: 'Drill', description: 'Cordless hand drill' },
    ];

    const { result } = await renderUseProductsScreen();

    // Names, not objects: selections and `product_type_name[in]` filter on `name`.
    expect(result.current.filters.typeResults).toEqual(['CPV: 302130', 'Drill']);
    // The link-restored selection is labelled even though it is not in the search
    // results; hand-authored names keep their name.
    expect(result.current.filters.typeLabels).toEqual({
      'CPV: 302132': 'Tablet computer',
      'CPV: 302130': 'Laptop computer',
      Drill: 'Drill',
    });
    expect(result.current.filters.summary).toBe('Tablet computer');
  });

  it('syncs debounced search text back to the URL', async () => {
    const { result } = await renderUseProductsScreen();

    await act(() => {
      result.current.search.setQuery('laptop');
      jest.advanceTimersByTime(500);
    });

    await waitFor(() => {
      expect(mockSetParams).toHaveBeenCalledWith({ q: 'laptop' });
    });
  });

  it('re-syncs the toolbar to an external URL query without clobbering it back', async () => {
    const { result, rerender } = await renderUseProductsScreen();

    // User types; it settles into the URL.
    await act(() => {
      result.current.search.setQuery('laptop');
      jest.advanceTimersByTime(500);
    });
    await waitFor(() => {
      expect(mockSetParams).toHaveBeenCalledWith({ q: 'laptop' });
    });
    mockSearchParams = { q: 'laptop' };
    await rerender({});
    mockSetParams.mockClear();

    // External navigation (browser back/forward) points ?q= somewhere else.
    mockSearchParams = { q: 'phone' };
    await rerender({});

    // The toolbar reflects the external query...
    expect(result.current.search.query).toBe('phone');

    // ...and the settling debounce must not write the stale 'laptop' back.
    await act(() => {
      jest.advanceTimersByTime(500);
    });
    await act(async () => {
      await Promise.resolve();
    });
    const clobbered = mockSetParams.mock.calls.some(
      ([params]) => (params as { q?: string }).q === 'laptop',
    );
    expect(clobbered).toBe(false);

    mockSearchParams = {};
  });

  it('stores the guest info-card dismissal locally', async () => {
    const { result } = await renderUseProductsScreen();

    await act(async () => {
      await result.current.actions.dismissWelcomeCard();
    });

    expect(mockSetLocalItem).toHaveBeenCalledWith('products_info_card_dismissed_guest', 'true');
  });

  it('prompts guests to sign in before creating a product', async () => {
    const { result } = await renderUseProductsScreen();

    await act(() => {
      result.current.actions.createProduct();
    });

    expect(mockAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Sign in required',
      }),
    );
    expect(mockInput).not.toHaveBeenCalled();
  });

  it('returns grouped screen, search, filters, list, and action domains', async () => {
    const { result } = await renderUseProductsScreen();

    expect(result.current.screen.filterMode).toBe('all');
    expect(result.current.search.query).toBe('');
    expect(result.current.filters.brandResults).toEqual([]);
    expect(result.current.list.products).toEqual([]);
    expect(typeof result.current.actions.createProduct).toBe('function');
  });

  it('exposes the flattened pages and infinite-query controls on list', async () => {
    const { result } = await renderUseProductsScreen();

    expect(result.current.list.total).toBe(0);
    expect(result.current.list.hasNextPage).toBe(false);
    expect(result.current.list.isFetchingNextPage).toBe(false);
    expect(typeof result.current.list.fetchNextPage).toBe('function');

    await act(() => {
      result.current.list.fetchNextPage();
    });
    expect(mockFetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('applies filter actions through named handlers', async () => {
    const { result } = await renderUseProductsScreen();

    await act(() => {
      result.current.filters.toggleMine();
      result.current.filters.applyBrandSelection(['Apple', 'Dell']);
    });

    expect(mockSetParams).toHaveBeenCalledWith({ filterMode: 'mine' });
    expect(mockSetParams).toHaveBeenCalledWith({
      brands: `Apple${FILTER_CSV_SEPARATOR}Dell`,
    });
  });

  it('toggles the components and complete-record filters through the URL', async () => {
    mockSearchParams = { complete: '1' };
    const { result } = await renderUseProductsScreen();

    await act(() => {
      result.current.filters.toggleHasComponents();
      result.current.filters.toggleComplete();
    });

    expect(mockSetParams).toHaveBeenCalledWith({ components: '1' });
    expect(mockSetParams).toHaveBeenCalledWith({ complete: undefined });
  });

  it('passes the components and complete-record filters to the list and export', async () => {
    mockSearchParams = { components: '1', complete: '1' };
    const { result } = await renderUseProductsScreen();

    const calls = jest.mocked(productsInfiniteQueryOptions).mock.calls;
    expect(calls[0][3]).toEqual(expect.objectContaining({ hasComponents: true, complete: true }));
    expect(jest.mocked(productsListQuery)).toHaveBeenCalledWith(
      'all',
      '',
      expect.anything(),
      expect.objectContaining({ hasComponents: true, complete: true }),
    );
    expect(result.current.filters.activeCount).toBe(2);
  });

  it('exposes the list filters for "Export results"', async () => {
    mockSearchParams = { brands: 'acme' };
    const { result } = await renderUseProductsScreen();

    expect(jest.mocked(productsListQuery)).toHaveBeenCalledWith(
      'all',
      '',
      ['-recommended_rank'],
      expect.objectContaining({ brands: ['acme'] }),
    );
    expect(result.current.list.exportQuery).toEqual({ search: 'from-list' });
  });

  describe('date preset filter', () => {
    beforeEach(() => {
      jest.setSystemTime(new Date('2026-04-23T14:30:45.123Z'));
    });

    it('passes createdAfter truncated to UTC midnight for the given day count', async () => {
      mockSearchParams = { days: '30' };
      await renderUseProductsScreen();

      const calls = jest.mocked(productsInfiniteQueryOptions).mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      const { createdAfter } = calls[0][3] as { createdAfter: Date };
      expect(createdAfter).toBeInstanceOf(Date);
      expect(createdAfter.toISOString()).toBe('2026-03-24T00:00:00.000Z');
    });

    it('omits createdAfter when no days preset is active', async () => {
      await renderUseProductsScreen();

      const calls = jest.mocked(productsInfiniteQueryOptions).mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      expect((calls[0][3] as { createdAfter?: Date }).createdAfter).toBeUndefined();
    });

    it.each(['invalid', '-2', '0', '1.5', 'Infinity', '10000000'])(
      'ignores an unusable date range from a shared link (%s)',
      async (days) => {
        mockSearchParams = { days };
        const { result } = await renderUseProductsScreen();
        expect(result.current.filters.activeCount).toBe(0);
        expect(result.current.filters.summary).toBe('');
        expect(result.current.screen.activeDatePreset).toBeNull();
      },
    );

    it('passes the same createdAfter ISO string on re-renders without a preset change', async () => {
      mockSearchParams = { days: '7' };
      const { rerender } = await renderUseProductsScreen();

      const mockedFn = jest.mocked(productsInfiniteQueryOptions);
      const firstIso = (
        mockedFn.mock.calls[0][3] as { createdAfter: Date }
      ).createdAfter.toISOString();

      jest.advanceTimersByTime(500);
      await rerender({});

      const lastIso = (
        mockedFn.mock.calls[mockedFn.mock.calls.length - 1][3] as { createdAfter: Date }
      ).createdAfter.toISOString();
      expect(lastIso).toBe(firstIso);
    });
  });
});

describe('useProductsScreen filters disclosure', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSearchParams = {};
    mockAuthState.user = null;
    mockGetLocalItem.mockImplementation(async () => null);
  });

  async function renderUseProductsScreen() {
    const hook = await renderHook(() => useProductsScreen());
    await act(async () => {
      await Promise.resolve();
    });
    return hook;
  }

  it('starts collapsed with no active filters and toggles open', async () => {
    const { result } = await renderUseProductsScreen();

    expect(result.current.filters.expanded).toBe(false);
    expect(result.current.filters.activeCount).toBe(0);

    await act(() => result.current.filters.toggleExpanded());
    expect(result.current.filters.expanded).toBe(true);
  });

  it.each([
    [{ sort: '+created_at' }, 0],
    [{ sort: '-recommended_rank' }, 0],
    [{ days: '7', brands: 'Bosch', sort: '+created_at' }, 2],
    [{ days: '7' }, 1],
  ] as const)('opens the controls for %j and counts only facets', async (params, count) => {
    mockSearchParams = params;
    const { result } = await renderUseProductsScreen();

    expect(result.current.filters.expanded).toBe(true);
    expect(result.current.filters.activeCount).toBe(count);
  });

  it('hides the welcome card from verified users', async () => {
    mockAuthState.user = { isVerified: true, preferences: {} } as never;

    const { result } = await renderUseProductsScreen();

    expect(result.current.screen.showWelcomeCard).toBe(false);
  });

  it('shows the welcome card to unverified users until dismissed', async () => {
    mockAuthState.user = { isVerified: false, preferences: {} } as never;

    const { result } = await renderUseProductsScreen();

    expect(result.current.screen.showWelcomeCard).toBe(true);
  });
});
