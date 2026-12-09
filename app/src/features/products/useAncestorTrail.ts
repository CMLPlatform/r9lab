import { onlineManager, type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { baseProductQueryOptions, componentQueryOptions } from '@/features/product-entity/queries';
import { isProductNotFoundError } from '@/services/api/products';
import type { Product } from '@/types/Product';

export type AncestorCrumb = {
  id: number;
  name: string;
  role: 'product' | 'component';
};

const MAX_DEPTH = 12;

/** Fetch a node of unknown role: component endpoint first, base product on 404. Reads through the query cache. */
async function fetchNodeByEitherRole(queryClient: QueryClient, id: number): Promise<Product> {
  const component = componentQueryOptions(id);
  const base = baseProductQueryOptions(id);
  const cached =
    queryClient.getQueryData(component.queryKey) ?? queryClient.getQueryData(base.queryKey);
  if (cached) return cached;
  try {
    return await queryClient.ensureQueryData(component);
  } catch (err) {
    if (isProductNotFoundError(err)) {
      return queryClient.ensureQueryData(base);
    }
    throw err;
  }
}

async function walkAncestors(
  queryClient: QueryClient,
  startParentID: number,
): Promise<AncestorCrumb[]> {
  const trail: AncestorCrumb[] = [];
  const seen = new Set<number>();
  let cursor: number | undefined = startParentID;

  while (typeof cursor === 'number' && !seen.has(cursor)) {
    if (trail.length >= MAX_DEPTH) break;
    seen.add(cursor);
    // biome-ignore lint/performance/noAwaitInLoops: ancestor chain is inherently sequential; each step depends on the previous node's parent_id.
    const node: Product = await fetchNodeByEitherRole(queryClient, cursor);
    const parentID = node.parentID;
    const nodeId = typeof node.id === 'number' ? node.id : cursor;
    trail.unshift({
      id: nodeId,
      name: node.name,
      role: node.role,
    });
    cursor = node.role === 'component' ? parentID : undefined;
  }

  return trail;
}

/** The direct parent's record, with its first-level components, for the weight checks. */
export function useParentRecord(parentID: number | undefined) {
  useSyncExternalStore(
    (notify) => onlineManager.subscribe(notify),
    () => onlineManager.isOnline(),
    () => true,
  );
  const queryClient = useQueryClient();
  const baseOptions = baseProductQueryOptions(parentID);
  const componentOptions = componentQueryOptions(parentID);
  const roleKey = ['parentRecordRole', parentID ?? null] as const;
  const cached =
    queryClient.getQueryData(componentOptions.queryKey) ??
    queryClient.getQueryData(baseOptions.queryKey);
  const notifyOnChangeProps: Array<'data' | 'fetchStatus' | 'status'> = [
    'data',
    'fetchStatus',
    'status',
  ];
  const role = useQuery({
    queryKey: roleKey,
    queryFn: async () => (await fetchNodeByEitherRole(queryClient, parentID as number)).role,
    enabled: typeof parentID === 'number' && cached === undefined,
    staleTime: Infinity,
    notifyOnChangeProps,
  });
  const parentRole = cached?.role ?? role.data;
  useQuery({ ...baseOptions, enabled: parentRole === 'product', notifyOnChangeProps });
  useQuery({ ...componentOptions, enabled: parentRole === 'component', notifyOnChangeProps });

  // Saves can follow invalidation before the query observer's next render.
  const read = () => {
    const component = queryClient.getQueryState(componentOptions.queryKey);
    const base = queryClient.getQueryState(baseOptions.queryKey);
    const parent = component?.data ?? base?.data;
    const knownRole = parent?.role ?? queryClient.getQueryData<Product['role']>(roleKey);
    const lookup =
      knownRole === 'component'
        ? component
        : knownRole === 'product'
          ? base
          : queryClient.getQueryState(roleKey);
    const online = onlineManager.isOnline();
    if (parentID !== undefined) {
      if (online && lookup?.fetchStatus === 'fetching')
        return { parent, status: 'pending' } as const;
      if (!parent) {
        const unavailable =
          !online || lookup?.fetchStatus === 'paused' || lookup?.status === 'error';
        return { parent, status: unavailable ? 'unavailable' : 'pending' } as const;
      }
    }
    return { parent, status: undefined };
  };
  return { ...read(), read };
}

export function useAncestorTrail(parentID: number | undefined) {
  const enabled = typeof parentID === 'number';
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['ancestorTrail', parentID ?? null] as const,
    queryFn: () => walkAncestors(queryClient, parentID as number),
    enabled,
    staleTime: 30_000,
  });

  return {
    ancestors: query.data ?? [],
    isLoading: enabled && query.isLoading,
  };
}
