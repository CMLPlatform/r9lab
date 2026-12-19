import { describe, expect, it } from '@jest/globals';
import { dehydrate, hydrate, onlineManager, type Query, QueryClient } from '@tanstack/react-query';
import { act, waitFor } from '@testing-library/react-native';
import { baseProductQueryOptions, componentQueryOptions } from '@/features/product-entity/queries';
import {
  brandsSearchQueryOptions,
  cpvChildrenQueryOptions,
  massCheckQueryOptions,
  onSavedProduct,
  productsInfiniteQueryOptions,
  productTypeLabelsQueryOptions,
  productTypesSearchQueryOptions,
  SAVE_PRODUCT_MUTATION_KEY,
} from '@/features/products/queries';
import { serializePersistedClient, shouldDehydrateQuery } from '@/services/persistedQueryCache';
import { baseProduct } from '@/test-utils/fixtures';

// A minimal stand-in for a successful query; shouldDehydrateQuery only reads
// `queryKey` and (via defaultShouldDehydrateQuery) `state.status`.
function successfulQuery(queryKey: unknown[]): Query {
  return { queryKey, state: { status: 'success' } } as unknown as Query;
}

describe('shouldDehydrateQuery (persisted-cache allowlist)', () => {
  it('dehydrates an allowlisted products query', () => {
    expect(shouldDehydrateQuery(successfulQuery(['products', 'infinite', 'all', '']))).toBe(true);
  });

  it('dehydrates allowlisted product-detail and reference-data queries', () => {
    expect(shouldDehydrateQuery(successfulQuery(['baseProduct', 1]))).toBe(true);
    expect(shouldDehydrateQuery(successfulQuery(['component', 1]))).toBe(true);
    expect(shouldDehydrateQuery(successfulQuery(['brands', 'search', '']))).toBe(true);
    expect(shouldDehydrateQuery(successfulQuery(['productTypes', 'search', '']))).toBe(true);
  });

  it('does not dehydrate a camera/telemetry query', () => {
    expect(shouldDehydrateQuery(successfulQuery(['r9cams', true, true]))).toBe(false);
  });

  it('does not dehydrate a profile query', () => {
    expect(shouldDehydrateQuery(successfulQuery(['publicProfile', 'someone', null]))).toBe(false);
  });

  // The allowlist repeats prefixes the feature query-key factories own, because
  // services/ importing features/ would invert the dependency direction. This
  // is what keeps the copy honest: rename a factory's first key segment and the
  // query silently stops persisting; here it fails instead.
  it('allowlist prefixes still match the factories they were copied from', () => {
    const queryKeys = [
      productsInfiniteQueryOptions('all', '').queryKey,
      baseProductQueryOptions(1).queryKey,
      componentQueryOptions(1).queryKey,
      brandsSearchQueryOptions('').queryKey,
      productTypesSearchQueryOptions('').queryKey,
      productTypeLabelsQueryOptions(['CPV: 03']).queryKey,
      cpvChildrenQueryOptions(undefined).queryKey,
      cpvChildrenQueryOptions(5).queryKey,
    ];

    for (const queryKey of queryKeys) {
      expect(shouldDehydrateQuery(successfulQuery([...queryKey]))).toBe(true);
    }
  });

  // Default-closed: a brand-new, not-yet-allowlisted query key must not persist.
  it('does not dehydrate an unknown query key', () => {
    expect(shouldDehydrateQuery(successfulQuery(['somethingNew', 1]))).toBe(false);
  });

  it('still defers to the default status check for an allowlisted key', () => {
    const pendingProductsQuery = {
      queryKey: ['products', 'infinite', 'all', ''],
      state: { status: 'pending' },
    } as unknown as Query;
    expect(shouldDehydrateQuery(pendingProductsQuery)).toBe(false);
  });
});

describe('paused mutations survive the query allowlist', () => {
  it('invalidates a cached mass check when a restored edit succeeds', async () => {
    const original = new QueryClient();
    const restored = new QueryClient();
    const key = massCheckQueryOptions(1).queryKey;
    await act(() => onlineManager.setOnline(false));

    try {
      void original
        .getMutationCache()
        .build(original, {
          mutationKey: SAVE_PRODUCT_MUTATION_KEY,
          mutationFn: async () => 2,
        })
        .execute({
          product: { ...baseProduct, id: 2, role: 'component' as const, parentID: 1 },
          originalImages: [],
          originalVideos: [],
        });

      await waitFor(() => {
        expect(dehydrate(original).mutations).toHaveLength(1);
      });

      restored.setQueryData(key, {
        product_id: 1,
        recorded_g: 100,
        parts_g: null,
        parts_missing: 0,
        gap_g: null,
        findings: [],
      });
      restored.setMutationDefaults(SAVE_PRODUCT_MUTATION_KEY, {
        mutationFn: async () => 2,
        onSuccess: onSavedProduct(restored),
      });
      hydrate(restored, dehydrate(original));

      await act(() => onlineManager.setOnline(true));
      await restored.resumePausedMutations();
      expect(restored.getQueryState(key)?.isInvalidated).toBe(true);
    } finally {
      await act(() => onlineManager.setOnline(true));
      await original.resumePausedMutations();
    }
  });

  it('dehydrates a paused mutation even though shouldDehydrateQuery only allowlists queries', async () => {
    const queryClient = new QueryClient();
    await act(() => onlineManager.setOnline(false));

    queryClient
      .getMutationCache()
      .build(
        queryClient,
        { mutationKey: ['saveProduct'], mutationFn: () => new Promise(() => {}) },
        undefined,
      )
      .execute({ idempotencyKey: 'test-idempotency-key' });

    await waitFor(() => {
      expect(queryClient.getMutationCache().getAll()[0]?.state.isPaused).toBe(true);
    });

    const dehydrated = dehydrate(queryClient, { shouldDehydrateQuery });

    expect(dehydrated.mutations).toHaveLength(1);
    expect(dehydrated.mutations[0]?.mutationKey).toEqual(['saveProduct']);
    // The key must survive dehydration in the variables themselves; a
    // rehydrated mutation re-attaches its mutationFn by mutationKey (functions
    // aren't serializable) but replays these same variables, so a key minted
    // inside the mutationFn instead of carried here would rotate on rehydrate.
    expect(dehydrated.mutations[0]?.state.variables).toMatchObject({
      idempotencyKey: 'test-idempotency-key',
    });

    await act(() => onlineManager.setOnline(true));
  });
});

describe('serializePersistedClient', () => {
  it('keeps only the first page of an infinite list, so a reload refetches one page', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(['products', 'infinite', 'all', ''], {
      pages: [{ items: [1] }, { items: [2] }, { items: [3] }],
      pageParams: [1, 2, 3],
    });
    queryClient.setQueryData(['baseProduct', 1], { id: 1 });

    const stored = JSON.parse(
      serializePersistedClient({
        timestamp: 0,
        buster: '',
        clientState: dehydrate(queryClient, { shouldDehydrateQuery }),
      }),
    );
    const byKey = (key: string) =>
      stored.clientState.queries.find((q: { queryKey: unknown[] }) => q.queryKey[0] === key);

    expect(byKey('products').state.data).toEqual({ pages: [{ items: [1] }], pageParams: [1] });
    expect(byKey('baseProduct').state.data).toEqual({ id: 1 });
  });
});
