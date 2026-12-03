import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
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
export function useParentRecord(parentID: number | undefined): Product | undefined {
  const queryClient = useQueryClient();
  const baseOptions = baseProductQueryOptions(parentID);
  const componentOptions = componentQueryOptions(parentID);
  const cached =
    queryClient.getQueryData(componentOptions.queryKey) ??
    queryClient.getQueryData(baseOptions.queryKey);
  const role = useQuery({
    queryKey: ['parentRecordRole', parentID ?? null] as const,
    queryFn: async () => (await fetchNodeByEitherRole(queryClient, parentID as number)).role,
    enabled: typeof parentID === 'number' && cached === undefined,
    staleTime: Infinity,
  });
  const parentRole = cached?.role ?? role.data;
  const base = useQuery({ ...baseOptions, enabled: parentRole === 'product' });
  const component = useQuery({ ...componentOptions, enabled: parentRole === 'component' });
  if (!parentRole) return undefined;
  return parentRole === 'component' ? component.data : base.data;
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
