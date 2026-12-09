import {
  defaultShouldDehydrateQuery,
  type InfiniteData,
  type Query,
  type QueryKey,
} from '@tanstack/react-query';
import type { PersistedClient } from '@tanstack/react-query-persist-client';
import { getSessionItem, isWeb, removeSessionItem, setSessionItem } from './storage';

const WEB_CATALOG_VIEWER = 'r9lab-cache-viewer';

export function getWebCatalogViewer(): string | null {
  return getSessionItem(WEB_CATALOG_VIEWER);
}

export function setWebCatalogViewer(viewerId?: string): void {
  if (viewerId) setSessionItem(WEB_CATALOG_VIEWER, viewerId);
  else removeSessionItem(WEB_CATALOG_VIEWER);
}

// Ownership and visible owner names in these reads depend on the viewer.
const VIEWER_CATALOG_PREFIXES = ['products', 'baseProduct', 'component'];

export function isViewerCatalogQuery({ queryKey }: { queryKey: QueryKey }): boolean {
  return typeof queryKey[0] === 'string' && VIEWER_CATALOG_PREFIXES.includes(queryKey[0]);
}

// NOTE: default-closed persisted-cache allowlist: only these first queryKey
// segments survive a reload. The prefixes repeat the feature factories
// (services/ must not import features/); persistedQueryCache.test.ts asserts
// they agree.
const PERSISTED_QUERY_KEY_PREFIXES = new Set<unknown>([
  ...VIEWER_CATALOG_PREFIXES, // product lists, product detail, and component detail
  'brands', // reference data
  'productTypes', // reference data
]);

/** `dehydrateOptions.shouldDehydrateQuery` for `_layout.tsx`. Mutations keep the paused-only default. */
export function shouldDehydrateQuery(query: Query) {
  return defaultShouldDehydrateQuery(query) && PERSISTED_QUERY_KEY_PREFIXES.has(query.queryKey[0]);
}

function isInfiniteData(data: unknown): data is InfiniteData<unknown> {
  return (
    typeof data === 'object' &&
    data !== null &&
    Array.isArray((data as InfiniteData<unknown>).pages) &&
    Array.isArray((data as InfiniteData<unknown>).pageParams)
  );
}

/**
 * The persister's `serialize`: an infinite list keeps its first page only. A
 * restored infinite query refetches every page it holds, one request each, so a
 * list scrolled ten pages deep would cost ten requests on the next cold start.
 */
export function serializePersistedClient(client: PersistedClient): string {
  const queries = client.clientState.queries.map((query) => {
    const { data } = query.state;
    if (!isInfiniteData(data) || data.pages.length <= 1) return query;
    return {
      ...query,
      state: {
        ...query.state,
        data: { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) },
      },
    };
  });
  return JSON.stringify({
    ...client,
    clientState: { ...client.clientState, queries },
    ...(isWeb() ? { viewerId: getWebCatalogViewer() } : {}),
  });
}

export function deserializePersistedClient(snapshot: string): PersistedClient {
  const { viewerId, ...client } = JSON.parse(snapshot) as PersistedClient & {
    viewerId?: string | null;
  };
  if (!isWeb() || viewerId === getWebCatalogViewer()) return client;
  // The cache store is shared between browser tabs. Older snapshots also lack a viewer.
  return {
    ...client,
    clientState: {
      ...client.clientState,
      queries: client.clientState.queries.filter((query) => !isViewerCatalogQuery(query)),
    },
  };
}
