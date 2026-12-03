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
  try {
    return await queryClient.ensureQueryData(componentQueryOptions(id));
  } catch (err) {
    if (isProductNotFoundError(err)) {
      return queryClient.ensureQueryData(baseProductQueryOptions(id));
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
  const { ancestors } = useAncestorTrail(parentID);
  const parent = ancestors.at(-1);
  const isComponent = parent?.role === 'component';
  const base = useQuery(baseProductQueryOptions(parent && !isComponent ? parent.id : undefined));
  const component = useQuery(componentQueryOptions(isComponent ? parent.id : undefined));
  if (!parent) return undefined;
  return isComponent ? component.data : base.data;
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
