import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
  type UseQueryResult,
  useInfiniteQuery,
  useQuery,
} from '@tanstack/react-query';
import { act, fireEvent, renderHook, screen, waitFor } from '@testing-library/react-native';
import type React from 'react';
import { DialogContext } from '@/components/base/dialogContext';
import { AuthContext } from '@/context/auth';
import { baseProductQueryOptions, componentQueryOptions } from '@/features/product-entity/queries';
import {
  brandsSearchQueryOptions,
  onResumedSaveError,
  productsInfiniteQueryOptions,
  productTypesSearchQueryOptions,
  ResumedSaveNotice,
  saveProductMutationFn,
  useDeleteProductMutation,
  userProductsInfiniteQueryOptions,
  useSaveProductMutation,
} from '@/features/products/queries';
import { ApiError } from '@/services/api/errors';
import {
  getBaseProduct,
  getComponent,
  ProductNotFoundError,
  products,
} from '@/services/api/products';
import { searchProductBrands, searchProductTypes } from '@/services/api/productTypes';
import { deleteProduct, MediaSyncError, saveProduct } from '@/services/api/saving';
import { baseProduct } from '@/test-utils/fixtures';
import { mockUser, renderWithProviders } from '@/test-utils/index';
import type { Product } from '@/types/Product';

type ProductsModule = typeof import('@/services/api/products');

jest.mock('@/services/api/products', () => {
  const actual = jest.requireActual('@/services/api/products') as ProductsModule;
  return {
    ...actual,
    getBaseProduct: jest.fn(),
    getComponent: jest.fn(),
    products: jest.fn(),
  };
});

jest.mock('@/services/api/productTypes', () => ({
  searchProductBrands: jest.fn(),
  searchProductTypes: jest.fn(),
}));

jest.mock('@/services/api/saving', () => ({
  ...jest.requireActual<typeof import('@/services/api/saving')>('@/services/api/saving'),
  saveProduct: jest.fn(),
  deleteProduct: jest.fn(),
}));

const queryClient = new QueryClient({
  // useSaveProductMutation sets its own retry predicate (retries network-level
  // failures only, up to the same count `retry: 3` would give) so it survives
  // transient blips offline-and-reconnect (Task 14); an explicit per-mutation
  // retry option always beats this client's retry: false default, so zero the
  // delay too or these failure-path tests wait out real backoff.
  defaultOptions: {
    queries: { retry: false },
    mutations: { retry: false, retryDelay: 0 },
  },
});

const viewer = mockUser();
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <AuthContext.Provider value={{ user: viewer, isLoading: false, refetch: async () => viewer }}>
      {children}
    </AuthContext.Provider>
  </QueryClientProvider>
);

describe('useProductQueries', () => {
  afterEach(async () => {
    await act(() => onlineManager.setOnline(true));
  });

  const mockedProducts = jest.mocked(products);
  const mockedSearchBrands = jest.mocked(searchProductBrands);
  const mockedSearchProductTypes = jest.mocked(searchProductTypes);
  const mockedGetBaseProduct = jest.mocked(getBaseProduct);
  const mockedGetComponent = jest.mocked(getComponent);
  const mockedSaveProduct = jest.mocked(saveProduct);
  const mockedDeleteProduct = jest.mocked(deleteProduct);
  const existingProduct: Product = {
    id: 123,
    role: 'product',
    name: 'Test',
    componentIDs: [],
    components: [],
    physicalProperties: { weight: 0, width: 0, height: 0, depth: 0 },
    circularityProperties: {
      recyclability: null,
      disassemblability: null,
      remanufacturability: null,
    },
    images: [],
    videos: [],
    ownedBy: 'me',
  };
  const newProductDraft: Product = {
    id: undefined,
    role: 'product',
    name: 'Draft',
    componentIDs: [],
    components: [],
    physicalProperties: { weight: 0, width: 0, height: 0, depth: 0 },
    circularityProperties: {
      recyclability: null,
      disassemblability: null,
      remanufacturability: null,
    },
    images: [],
    videos: [],
    ownedBy: 'me',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    queryClient.clear();
  });

  describe('productsInfiniteQueryOptions', () => {
    it('calls products without owner scope by default, starting at page 1', async () => {
      const mockData = { items: [], total: 0, page: 1, pages: 1, size: 24 };
      mockedProducts.mockResolvedValue(mockData);

      const { result } = await renderHook(
        () => useInfiniteQuery(productsInfiniteQueryOptions('all', '')),
        { wrapper },
      );

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(products).toHaveBeenCalledWith(expect.objectContaining({ page: 1, size: 24 }));
      expect(mockedProducts.mock.calls[0][0]).not.toHaveProperty('owner');
    });

    it('scopes to owner: <username> for a public profile, newest first', async () => {
      mockedProducts.mockResolvedValue({ items: [], total: 0, page: 1, pages: 1, size: 24 });

      const { result } = await renderHook(
        () => useInfiniteQuery(userProductsInfiniteQueryOptions('alice')),
        { wrapper },
      );

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(products).toHaveBeenCalledWith(
        expect.objectContaining({ owner: 'alice', orderBy: ['-created_at'], page: 1, size: 24 }),
      );
    });

    it('scopes to owner: "me" for the "mine" filter', async () => {
      const mockData = { items: [], total: 0, page: 1, pages: 1, size: 24 };
      mockedProducts.mockResolvedValue(mockData);

      const { result } = await renderHook(
        () => useInfiniteQuery(productsInfiniteQueryOptions('mine', '')),
        { wrapper },
      );

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(products).toHaveBeenCalledWith(expect.objectContaining({ owner: 'me' }));
    });

    it('forwards extra filters and search params', async () => {
      const mockData = { items: [], total: 0, page: 1, pages: 1, size: 24 };
      const createdAfter = new Date('2026-01-02T03:04:05.000Z');
      mockedProducts.mockResolvedValue(mockData);

      await renderHook(
        () =>
          useInfiniteQuery(
            productsInfiniteQueryOptions('all', 'lamp', ['+name'], {
              brands: ['ikea', 'philips'],
              createdAfter,
              productTypeNames: ['Furniture'],
              hasComponents: true,
              complete: true,
            }),
          ),
        { wrapper },
      );

      await waitFor(() => expect(products).toHaveBeenCalled());
      expect(products).toHaveBeenCalledWith(
        expect.objectContaining({
          page: 1,
          size: 24,
          search: 'lamp',
          orderBy: ['+name'],
          brands: ['ikea', 'philips'],
          createdAfter,
          productTypeNames: ['Furniture'],
          hasComponents: true,
          complete: true,
        }),
      );
    });

    it('fetches page 1 first and flags a next page when more results remain', async () => {
      mockedProducts.mockResolvedValue({
        items: [{ ...baseProduct, id: 1, name: 'Product A' }],
        total: 30,
        page: 1,
        pages: 2,
        size: 24,
      });

      const { result } = await renderHook(
        () => useInfiniteQuery(productsInfiniteQueryOptions('all', '')),
        {
          wrapper,
        },
      );

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(products).toHaveBeenCalledWith(expect.objectContaining({ page: 1, size: 24 }));
      expect(result.current.hasNextPage).toBe(true);
    });

    it('flags no next page once the loaded pages cover the total', async () => {
      mockedProducts.mockResolvedValue({
        items: [{ ...baseProduct, id: 1, name: 'Product A' }],
        total: 1,
        page: 1,
        pages: 1,
        size: 24,
      });

      const { result } = await renderHook(
        () => useInfiniteQuery(productsInfiniteQueryOptions('all', '')),
        {
          wrapper,
        },
      );

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.hasNextPage).toBe(false);
    });

    // Infinite scroll must APPEND the next page's items below the
    // ones already on screen, never replace them; this is the load-bearing
    // behaviour the products catalogue's onEndReached/"Load more" wiring relies on.
    it('appends the next page below the first instead of replacing it', async () => {
      // total (30) must exceed the hardcoded page size (24) or getNextPageParam
      // never reports a next page and fetchNextPage below would no-op.
      mockedProducts
        .mockResolvedValueOnce({
          items: [
            { ...baseProduct, id: 1, name: 'Product A' },
            { ...baseProduct, id: 2, name: 'Product B' },
          ],
          total: 30,
          page: 1,
          pages: 2,
          size: 24,
        })
        .mockResolvedValueOnce({
          items: [
            { ...baseProduct, id: 3, name: 'Product C' },
            { ...baseProduct, id: 4, name: 'Product D' },
          ],
          total: 30,
          page: 2,
          pages: 2,
          size: 24,
        });

      const { result } = await renderHook(
        () => useInfiniteQuery(productsInfiniteQueryOptions('all', '')),
        {
          wrapper,
        },
      );

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(
        result.current.data?.pages.flatMap((page) => page.items.map((item) => item.name)),
      ).toEqual(['Product A', 'Product B']);

      result.current.fetchNextPage();

      await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));
      expect(
        result.current.data?.pages.flatMap((page) => page.items.map((item) => item.name)),
      ).toEqual(['Product A', 'Product B', 'Product C', 'Product D']);
      expect(products).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2, size: 24 }));
    });
  });

  it('search queries pass undefined for empty searches', async () => {
    mockedSearchBrands.mockResolvedValue([]);
    mockedSearchProductTypes.mockResolvedValue([]);

    await renderHook(() => useQuery(brandsSearchQueryOptions('')), { wrapper });
    await renderHook(() => useQuery(productTypesSearchQueryOptions('')), { wrapper });

    await waitFor(() => expect(searchProductBrands).toHaveBeenCalled());
    expect(searchProductBrands).toHaveBeenCalledWith(undefined, 1, 50);
    expect(searchProductTypes).toHaveBeenCalledWith(undefined, 1, 50);
  });

  it('baseProductQueryOptions calls getBaseProduct and respects enabled state', async () => {
    mockedGetBaseProduct.mockResolvedValue(existingProduct);

    const { result, rerender } = await renderHook<
      UseQueryResult<Product, unknown>,
      { id: number | undefined }
    >(({ id }: { id: number | undefined }) => useQuery(baseProductQueryOptions(id)), {
      wrapper,
      initialProps: { id: undefined },
    });

    expect(result.current.isLoading).toBe(false);
    expect(getBaseProduct).not.toHaveBeenCalled();

    await rerender({ id: 123 });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getBaseProduct).toHaveBeenCalledWith(123);
  });

  it('componentQueryOptions calls getComponent and respects enabled state', async () => {
    mockedGetComponent.mockResolvedValue(existingProduct);

    const { result, rerender } = await renderHook<
      UseQueryResult<Product, unknown>,
      { id: number | undefined }
    >(({ id }: { id: number | undefined }) => useQuery(componentQueryOptions(id)), {
      wrapper,
      initialProps: { id: undefined },
    });

    expect(result.current.isLoading).toBe(false);
    expect(getComponent).not.toHaveBeenCalled();

    await rerender({ id: 77 });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(getComponent).toHaveBeenCalledWith(77);
  });

  it('baseProductQueryOptions does not retry when the product is missing', async () => {
    mockedGetBaseProduct.mockRejectedValue(new ProductNotFoundError(123));

    const { result } = await renderHook(() => useQuery(baseProductQueryOptions(123)), { wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(getBaseProduct).toHaveBeenCalledTimes(1);
  });

  it('useSaveProductMutation invalidates the base-product cache for a saved product', async () => {
    const mockSavedId = 456;
    mockedSaveProduct.mockResolvedValue(mockSavedId);
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    const { result } = await renderHook(() => useSaveProductMutation(), { wrapper });

    result.current.mutate({
      product: { ...newProductDraft, name: 'New' },
      originalImages: [],
      originalVideos: [],
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(saveProduct).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'New' }),
      [],
      [],
      undefined,
      viewer.id,
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['baseProduct', mockSavedId] }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ['products'] }));
    // The owner's photo and product counts change with the record.
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['publicProfile'] }),
    );
  });

  it('does not send a restored save that was queued without an account', async () => {
    mockedSaveProduct.mockClear();
    await expect(
      Promise.resolve().then(() =>
        saveProductMutationFn({ product: newProductDraft, originalImages: [], originalVideos: [] }),
      ),
    ).rejects.toMatchObject({ status: 403, code: 'ViewerChangedError' });
    expect(saveProduct).not.toHaveBeenCalled();
  });

  it('useSaveProductMutation invalidates the component cache and the parent when saving a component', async () => {
    mockedSaveProduct.mockResolvedValue(789);
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    const { result } = await renderHook(() => useSaveProductMutation(), { wrapper });

    result.current.mutate({
      product: { ...newProductDraft, role: 'component', name: 'Child', parentID: 321 },
      originalImages: [],
      originalVideos: [],
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['component', 789] }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['baseProduct', 321] }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['component', 321] }),
    );
  });

  // Every save PATCHes the whole record, and blur-saves fire one per field, so
  // with two in flight at once the slower one can land last and overwrite the
  // newer one's values. Only a mutation scope serializes them; a shared
  // mutationKey does not.
  it('useSaveProductMutation runs overlapping saves one at a time, in send order', async () => {
    const started: string[] = [];
    const finished: string[] = [];
    const release: Array<() => void> = [];
    mockedSaveProduct.mockImplementation((product: Product) => {
      started.push(product.name);
      return new Promise<number>((resolve) => {
        release.push(() => {
          finished.push(product.name);
          resolve(123);
        });
      });
    });

    const { result } = await renderHook(() => useSaveProductMutation(), { wrapper });

    let first: Promise<number> | undefined;
    let second: Promise<number> | undefined;
    await act(async () => {
      const variables = { originalImages: [], originalVideos: [] };
      first = result.current.mutateAsync({
        ...variables,
        product: { ...existingProduct, name: 'first' },
      });
      second = result.current.mutateAsync({
        ...variables,
        product: { ...existingProduct, name: 'second' },
      });
    });

    // The second save waits its turn instead of racing the first.
    expect(started).toEqual(['first']);

    await act(async () => {
      release[0]();
      await first;
    });
    await waitFor(() => expect(started).toEqual(['first', 'second']));

    await act(async () => {
      release[1]();
      await second;
    });
    // Send order is apply order, so the later (most complete) record wins.
    expect(finished).toEqual(['first', 'second']);
  });

  // An upload answers as soon as its narrow thumbnail exists, so a refetch fired
  // on success alone brings back that width only, and the full-screen viewer
  // stretches a 200px derivative until something else refetches.
  it('useSaveProductMutation re-asks for a product whose save uploaded an image', async () => {
    mockedSaveProduct.mockResolvedValue(123);
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    // Capture the delayed re-ask rather than waiting it out.
    const timers: Array<{ run: () => void; delay: number }> = [];
    const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: () => void,
      delay?: number,
    ) => {
      timers.push({ run: callback, delay: delay ?? 0 });
      return 0;
    }) as unknown as typeof setTimeout);
    // react-query keeps its own timers here; retry backoff below a second and
    // garbage collection minutes out. The re-ask is the one in between.
    const lateRefetches = () => timers.filter(({ delay }) => delay >= 1_000 && delay <= 60_000);

    try {
      const { result } = await renderHook(() => useSaveProductMutation(), { wrapper });

      await act(async () => {
        await result.current.mutateAsync({
          product: { ...existingProduct, images: [{ id: 'new', url: 'u', description: '' }] },
          originalImages: [],
          originalVideos: [],
        });
      });

      expect(lateRefetches()).toHaveLength(1);
      invalidateSpy.mockClear();
      await act(async () => {
        lateRefetches()[0].run();
      });
      expect(invalidateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: ['baseProduct', 123] }),
      );

      // A save that uploaded nothing must not pay for a second round trip.
      timers.length = 0;
      await act(async () => {
        await result.current.mutateAsync({
          product: existingProduct,
          originalImages: [],
          originalVideos: [],
        });
      });
      expect(lateRefetches()).toHaveLength(0);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it('useSaveProductMutation does not touch the cache when saving fails', async () => {
    // Every mutation here was happy-path only. A save that fails must leave the
    // cache alone, or the UI reports a change the server never accepted.
    mockedSaveProduct.mockRejectedValue(new Error('save failed'));
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    invalidateSpy.mockClear();

    const { result } = await renderHook(() => useSaveProductMutation(), { wrapper });

    result.current.mutate({
      product: { ...newProductDraft, name: 'New' },
      originalImages: [],
      originalVideos: [],
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('useSaveProductMutation refreshes the cache when only the media sync failed', async () => {
    // The entity write landed, so leaving the cache alone would keep showing
    // pre-save data the server no longer has.
    mockedSaveProduct.mockRejectedValue(new MediaSyncError(7, new Error('413')));
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    invalidateSpy.mockClear();

    const { result } = await renderHook(() => useSaveProductMutation(), { wrapper });

    result.current.mutate({
      product: { ...newProductDraft, name: 'New' },
      originalImages: [],
      originalVideos: [],
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['baseProduct', 7] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['products'] });
  });

  it('useSaveProductMutation does not retry a real server response, to avoid re-POSTing a create the server already accepted or rejected', async () => {
    mockedSaveProduct.mockRejectedValue(new ApiError('Validation failed', 422));

    const { result } = await renderHook(() => useSaveProductMutation(), { wrapper });

    result.current.mutate({
      product: { ...newProductDraft, name: 'New' },
      originalImages: [],
      originalVideos: [],
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(mockedSaveProduct).toHaveBeenCalledTimes(1);
  });

  it('useSaveProductMutation retries a network-level failure that never reached the server', async () => {
    mockedSaveProduct.mockRejectedValue(new TypeError('Network request failed'));

    const { result } = await renderHook(() => useSaveProductMutation(), { wrapper });

    result.current.mutate({
      product: { ...newProductDraft, name: 'New' },
      originalImages: [],
      originalVideos: [],
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    // 1 initial attempt + 3 retries, same total as the plain `retry: 3` option.
    expect(mockedSaveProduct).toHaveBeenCalledTimes(4);
  });

  // 409 is the idempotency store's in-flight marker: an earlier attempt under
  // this key is still committing. Giving up there strands the user on a Save
  // that has to be pressed again, and a second press with the same key is
  // exactly what the retry does for free.
  it('retries a 409 in-flight conflict and succeeds on the replayed response', async () => {
    mockedSaveProduct
      .mockRejectedValueOnce(new ApiError('Request already in progress', 409))
      .mockResolvedValueOnce(321);

    const { result } = await renderHook(() => useSaveProductMutation(), { wrapper });

    result.current.mutate({
      product: { ...newProductDraft, name: 'New' },
      originalImages: [],
      originalVideos: [],
      idempotencyKey: 'fixed-key-409',
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockedSaveProduct).toHaveBeenCalledTimes(2);
  });

  it('retries a network-fail-then-succeed save with the same idempotencyKey on every attempt', async () => {
    // The key must come from the mutation variables, not be minted fresh
    // inside the mutationFn on each retry; otherwise a retried create would
    // carry a different key per attempt and the server would see them as
    // unrelated requests instead of a replay.
    mockedSaveProduct
      .mockRejectedValueOnce(new TypeError('Network request failed'))
      .mockResolvedValueOnce(321);

    const { result } = await renderHook(() => useSaveProductMutation(), { wrapper });

    result.current.mutate({
      product: { ...newProductDraft, name: 'New' },
      originalImages: [],
      originalVideos: [],
      idempotencyKey: 'fixed-key-123',
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(mockedSaveProduct).toHaveBeenCalledTimes(2);
    const keysUsed = mockedSaveProduct.mock.calls.map((call) => call[3]);
    expect(keysUsed).toEqual(['fixed-key-123', 'fixed-key-123']);
  });

  it('keeps an offline draft tied to its account while the session is being checked', async () => {
    await act(() => onlineManager.setOnline(false));
    mockedSaveProduct.mockResolvedValue(999);
    const checking = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider
          value={{ user: viewer, isLoading: true, refetch: async () => viewer }}
        >
          {children}
        </AuthContext.Provider>
      </QueryClientProvider>
    );
    const { result } = await renderHook(() => useSaveProductMutation(), { wrapper: checking });
    const product = { ...newProductDraft, name: 'Offline capture' };
    result.current.mutate({ product, originalImages: [], originalVideos: [] });
    await waitFor(() => expect(result.current.isPaused).toBe(true));
    await act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockedSaveProduct).toHaveBeenCalledWith(product, [], [], undefined, viewer.id);
  });

  it('pauses offline instead of failing or firing, then sends the POST on reconnect', async () => {
    await act(() => onlineManager.setOnline(false));
    mockedSaveProduct.mockResolvedValue(999);

    const { result } = await renderHook(() => useSaveProductMutation(), { wrapper });

    result.current.mutate({
      product: { ...newProductDraft, name: 'Offline capture' },
      originalImages: [],
      originalVideos: [],
    });

    await waitFor(() => expect(result.current.isPaused).toBe(true));
    expect(result.current.isSuccess).toBe(false);
    expect(mockedSaveProduct).not.toHaveBeenCalled();

    await act(() => onlineManager.setOnline(true));

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockedSaveProduct).toHaveBeenCalledTimes(1);
  });

  it('useDeleteProductMutation does not evict the cache when deletion fails', async () => {
    // A failed delete must not remove the entity locally: the record still
    // exists on the server, and evicting it hides that from the user.
    mockedDeleteProduct.mockRejectedValue(new Error('delete failed'));
    const removeSpy = jest.spyOn(queryClient, 'removeQueries');
    removeSpy.mockClear();

    const { result } = await renderHook(() => useDeleteProductMutation(), { wrapper });

    result.current.mutate(existingProduct);

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(removeSpy).not.toHaveBeenCalled();
  });

  // A delete applied long after the person moved on is worse than one that
  // fails: it must not pause in the queue across a dropped connection.
  it('useDeleteProductMutation fails fast offline instead of pausing', async () => {
    await act(() => onlineManager.setOnline(false));
    mockedDeleteProduct.mockRejectedValue(new TypeError('Network request failed'));

    const { result } = await renderHook(() => useDeleteProductMutation(), { wrapper });
    result.current.mutate({ ...existingProduct, id: 123, name: 'Old' });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.isPaused).toBe(false);
    expect(mockedDeleteProduct).toHaveBeenCalledTimes(1);
  });

  it('useDeleteProductMutation removes both role caches for an existing entity', async () => {
    mockedDeleteProduct.mockResolvedValue(undefined);
    const removeSpy = jest.spyOn(queryClient, 'removeQueries');
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    const { result } = await renderHook(() => useDeleteProductMutation(), { wrapper });

    result.current.mutate({ ...existingProduct, id: 123, name: 'Old' });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(removeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['baseProduct', 123] }),
    );
    expect(removeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['component', 123] }),
    );
    expect(invalidateSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ['products'] }));
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['publicProfile'] }),
    );
  });

  // After a restart a queued create has no screen awaiting it, and its form
  // is long cleared: a failure must reach the person, not vanish.
  it('alerts when a restored create fails, naming the item', async () => {
    const alert = jest.fn();
    const dialog = { alert, input: jest.fn(), toast: jest.fn() };
    const noticeWrapper = ({ children }: { children: React.ReactNode }) => (
      <DialogContext.Provider value={dialog}>{wrapper({ children })}</DialogContext.Provider>
    );
    await renderHook(() => ResumedSaveNotice(), { wrapper: noticeWrapper });
    const onError = onResumedSaveError(queryClient);
    const product = { ...baseProduct, id: undefined, name: 'Kettle' };

    onError(new ApiError('Quota exceeded', 403), {
      product,
      originalImages: [],
      originalVideos: [],
      idempotencyKey: 'k',
    });

    expect(alert).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Create failed',
        message: expect.stringContaining('"Kettle" was not created.'),
      }),
    );
  });

  it('shows every restored create failure, one after another', async () => {
    await renderWithProviders(<ResumedSaveNotice />, { withDialog: true });
    const onError = onResumedSaveError(queryClient);
    const variables = (name: string) => ({
      product: { ...baseProduct, id: undefined, name },
      originalImages: [],
      originalVideos: [],
    });

    await act(async () => {
      onError(new ApiError('Unauthorized', 401), variables('Kettle'));
      onError(new ApiError('Unauthorized', 401), variables('Toaster'));
    });

    expect(screen.getByText('"Kettle" was not created', { exact: false })).toBeOnTheScreen();
    await act(async () => {
      fireEvent.press(screen.getByText('OK'));
    });
    expect(
      await screen.findByText('"Toaster" was not created', { exact: false }),
    ).toBeOnTheScreen();
  });

  it('does not disclose the name of a restored save belonging to a different account', async () => {
    const alert = jest.fn();
    const dialog = { alert, input: jest.fn(), toast: jest.fn() };
    const noticeWrapper = ({ children }: { children: React.ReactNode }) => (
      <DialogContext.Provider value={dialog}>{wrapper({ children })}</DialogContext.Provider>
    );
    await renderHook(() => ResumedSaveNotice(), { wrapper: noticeWrapper });

    onResumedSaveError(queryClient)(
      new ApiError('This save belongs to a different account.', 403, 'ViewerChangedError'),
      {
        product: { ...baseProduct, id: undefined, name: 'Kettle' },
        originalImages: [],
        originalVideos: [],
      },
    );

    expect(alert).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Queued items discarded',
        message: expect.not.stringContaining('Kettle'),
      }),
    );
  });

  it('alerts when a restored save landed but its photos failed', async () => {
    const alert = jest.fn();
    const dialog = { alert, input: jest.fn(), toast: jest.fn() };
    const noticeWrapper = ({ children }: { children: React.ReactNode }) => (
      <DialogContext.Provider value={dialog}>{wrapper({ children })}</DialogContext.Provider>
    );
    await renderHook(() => ResumedSaveNotice(), { wrapper: noticeWrapper });
    const onError = onResumedSaveError(queryClient);
    const product = { ...baseProduct, id: 9, name: 'Kettle' };

    onError(new MediaSyncError(9, new Error('upload')), {
      product,
      originalImages: [],
      originalVideos: [],
    });

    expect(alert).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Upload failed',
        message: expect.stringContaining('"Kettle" was saved, but some photos failed to upload'),
      }),
    );
  });

  it('announces a restored save refused as a conflict, and refreshes the record', async () => {
    const toast = jest.fn();
    const dialog = { alert: jest.fn(), input: jest.fn(), toast };
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    const noticeWrapper = ({ children }: { children: React.ReactNode }) => (
      <DialogContext.Provider value={dialog}>{wrapper({ children })}</DialogContext.Provider>
    );
    await renderHook(() => ResumedSaveNotice(), { wrapper: noticeWrapper });
    const onError = onResumedSaveError(queryClient);
    const product = { ...baseProduct, id: 7, name: 'Kettle' };

    onError(new ApiError('changed', 412), { product, originalImages: [], originalVideos: [] });
    onError(new ApiError('down', 503), { product, originalImages: [], originalVideos: [] });

    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('"Kettle" changed elsewhere'));
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['baseProduct', 7] }),
    );
  });
});
