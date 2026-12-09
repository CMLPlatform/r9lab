import { File, Paths } from 'expo-file-system';
import { shareAsync } from 'expo-sharing';
import { Platform } from 'react-native';
import { API_URL } from '@/config';
import { getCachedUser } from '@/services/api/auth/authentication';
import { fetchWithAuth } from '@/services/api/auth/authRefresh';
import { getUser } from '@/services/api/auth/authUser';
import type {
  ApiBaseProductDetail,
  ApiBaseProductPageItem,
  ApiComponentChildItem,
  ApiComponentDetail,
  ApiComponentTreeItem,
  ApiIfixitGuides,
  ApiImageRead,
  ApiMaterialLink,
  ApiOpenRepairOutcomes,
  ApiPaginatedProducts,
  ApiPaginatedRevisions,
  ApiVideoRead,
} from '@/types/api';
import type { Product, ProductMaterial } from '@/types/Product';
import { apiFetch } from './client';
import { throwFromResponse } from './errors';
import { resolveApiMediaUrl, resolveApiMediaUrlMap } from './media';
import { productTypeLabel } from './productTypes';

const baseUrl = API_URL;

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  page: number;
  size: number;
  pages: number;
}

export class ProductNotFoundError extends Error {
  readonly productId: number;
  readonly status = 404;

  constructor(productId: number) {
    super(`Product ${productId} was not found.`);
    this.name = 'ProductNotFoundError';
    this.productId = productId;
  }
}

export function isProductNotFoundError(error: unknown): error is ProductNotFoundError {
  return error instanceof ProductNotFoundError;
}

type ProductMapperPayload =
  | ApiBaseProductDetail
  | ApiBaseProductPageItem
  | ApiComponentChildItem
  | ApiComponentDetail
  | ApiComponentTreeItem;

/** Sorted by name here because the API relationship has no order_by. */
export function toProductMaterials(links: ApiMaterialLink[]): ProductMaterial[] {
  return links
    .map((link) => ({
      materialID: link.material_id,
      name: link.material.name,
      quantity: link.quantity,
      unit: link.unit,
      ...(link.material.source ? { source: link.material.source } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Fields mapped identically for base products and components.
function commonProductFields(data: ProductMapperPayload, meId?: string) {
  // undefined = child list not in this payload (nested ComponentRead items omit
  // the key), [] = loaded and empty. Consumers use the distinction to lazy-fetch.
  const components =
    'components' in data
      ? (data.components?.map((component) => toComponent(component, meId)) ?? [])
      : undefined;
  // Display label, not the stored name: CPV-imported types keep their code in
  // `name`, which is still what product_type_name[in] filters on.
  const productTypeName = 'product_type' in data ? productTypeLabel(data.product_type) : undefined;
  const productType =
    'product_type' in data && data.product_type
      ? {
          id: data.product_type.id,
          name: data.product_type.name,
          description: data.product_type.description,
        }
      : undefined;
  return {
    id: Number(data.id),
    name: data.name,
    brand: data.brand ?? undefined,
    model: data.model ?? undefined,
    description: data.description ?? undefined,
    createdAt: data.created_at ?? undefined,
    updatedAt: data.updated_at ?? undefined,
    version: data.version,
    productTypeID: data.product_type_id ?? undefined,
    physicalProperties: {
      weight: data.weight_g ?? undefined,
      height: data.height_cm ?? undefined,
      width: data.width_cm ?? undefined,
      depth: data.depth_cm ?? undefined,
    },
    circularityProperties: {
      recyclability: data.circularity_properties?.recyclability ?? null,
      disassemblability: data.circularity_properties?.disassemblability ?? null,
      remanufacturability: data.circularity_properties?.remanufacturability ?? null,
    },
    ownerUsername: data.owner_username ?? undefined,
    componentIDs: (components ?? [])
      .map(({ id }) => Number(id))
      .filter((id) => Number.isFinite(id)),
    components,
    images:
      ('images' in data ? data.images : undefined)?.map((img: ApiImageRead) => ({
        id: String(img.id),
        url: resolveApiMediaUrl(img.image_url) ?? '',
        thumbnailUrl: resolveApiMediaUrl(img.thumbnail_url),
        thumbnailUrls: resolveApiMediaUrlMap(img.thumbnail_urls),
        width: img.width_px ?? undefined,
        height: img.height_px ?? undefined,
        description: img.description ?? '',
      })) ?? [],
    // undefined = the payload has no bill of materials (list rows, nested
    // children); [] = loaded and empty. ProductMaterials renders nothing for
    // the former, so a list row never claims a record has no materials.
    materials:
      'bill_of_materials' in data && data.bill_of_materials
        ? toProductMaterials(data.bill_of_materials)
        : undefined,
    thumbnailUrl: resolveApiMediaUrl(data.thumbnail_url),
    thumbnailUrls: resolveApiMediaUrlMap(data.thumbnail_urls),
    ...(productTypeName ? { productTypeName } : {}),
    ...(productType ? { productType } : {}),
  };
}

function toBaseProduct(
  data: ApiBaseProductDetail | ApiBaseProductPageItem,
  meId?: string,
): Product {
  const ownerId = data.owner_id;
  return {
    ...commonProductFields(data, meId),
    role: 'product',
    ownedBy: ownerId && ownerId === meId ? 'me' : (ownerId ?? ''),
    amountInParent: undefined,
    videos:
      ('videos' in data ? data.videos : undefined)?.map((vid: ApiVideoRead) => ({
        id: Number(vid.id),
        url: vid.url,
        description: vid.description ?? '',
        title: vid.title ?? '',
      })) ?? [],
  };
}

function toComponent(
  data: ApiComponentChildItem | ApiComponentDetail | ApiComponentTreeItem,
  meId?: string,
): Product {
  const ownerId = data.owner_id;
  return {
    ...commonProductFields(data, meId),
    role: 'component',
    parentID: data.parent_id,
    ownedBy: ownerId && ownerId === meId ? 'me' : (ownerId ?? ''),
    amountInParent: data.amount_in_parent,
    videos: [],
  };
}

async function fetchOne<T extends ProductMapperPayload>(url: URL): Promise<T | null> {
  const response = await apiFetch(url, { method: 'GET' });
  if (response.status === 404) return null;
  if (!response.ok) await throwFromResponse(response, "Couldn't load the product. Try again.");
  return (await response.json()) as T;
}

async function resolveMeId(): Promise<string | undefined> {
  // Cached user on web (no auth request for visitors); network fetch on
  // native. A failed lookup degrades to "not the owner".
  if (Platform.OS === 'web') return getCachedUser()?.id;
  try {
    return (await getUser())?.id;
  } catch {
    return undefined;
  }
}

/** Fetch a base product by id. 404s on component ids. */
export async function getBaseProduct(id: number) {
  const [data, meId] = await Promise.all([
    fetchOne<ApiBaseProductDetail>(new URL(`${baseUrl}/products/${id}`)),
    resolveMeId(),
  ]);
  if (!data) throw new ProductNotFoundError(id);
  return toBaseProduct(data, meId);
}

/** Fetch a component by id. 404s on base-product ids. */
export async function getComponent(id: number) {
  const [data, meId] = await Promise.all([
    fetchOne<ApiComponentDetail>(new URL(`${baseUrl}/components/${id}`)),
    resolveMeId(),
  ]);
  if (!data) throw new ProductNotFoundError(id);
  return toComponent(data, meId);
}

// How deep components may nest below a base product; the tree route accepts this as its depth.
const MAX_COMPONENT_DEPTH = 10;

/**
 * Every component under a product or component, with their children nested.
 * Null when the tree has more components than the API serves at once (it
 * answers 400 above 1,000).
 */
export async function getComponentTree(id: number): Promise<Product[] | null> {
  const url = new URL(`${baseUrl}/products/${id}/components/tree`);
  url.searchParams.append('recursion_depth', String(MAX_COMPONENT_DEPTH));
  const response = await apiFetch(url, { method: 'GET' });
  if (response.status === 400) return null;
  if (!response.ok) await throwFromResponse(response, "Couldn't load the components. Try again.");
  const data = (await response.json()) as ApiComponentTreeItem[];
  // NOTE: no viewer lookup, so `ownedBy` is never 'me'; callers read the measurements only.
  return data.map((component) => toComponent(component));
}

// The history list shows one page; older edits are rare enough not to page through.
export const REVISIONS_PAGE_SIZE = 50;

/** The newest recorded edits of a product or component, with the API's editor redaction. */
/** The edit history; `signedIn` sends the session, so an owner or admin gets the values too. */
export async function getRevisions(
  id: number,
  role: Product['role'],
  signedIn: boolean,
): Promise<ApiPaginatedRevisions> {
  const url = new URL(
    `${baseUrl}/${role === 'component' ? 'components' : 'products'}/${id}/revisions`,
  );
  url.searchParams.set('size', String(REVISIONS_PAGE_SIZE));
  const response = await (signedIn ? fetchWithAuth : apiFetch)(url, { method: 'GET' });
  if (!response.ok) await throwFromResponse(response, "Couldn't load the edit history. Try again.");
  return (await response.json()) as ApiPaginatedRevisions;
}

async function getRepairData<T>(
  id: number,
  resource: 'repair-guides' | 'repair-outcomes',
  errorMessage: string,
  signal?: AbortSignal,
): Promise<T | null> {
  const response = await apiFetch(new URL(`${baseUrl}/products/${id}/${resource}`), {
    method: 'GET',
    signal,
  });
  if (!response.ok) await throwFromResponse(response, errorMessage);
  return (await response.json()) as T | null;
}

export function getRepairGuides(id: number, signal?: AbortSignal): Promise<ApiIfixitGuides | null> {
  return getRepairData(id, 'repair-guides', "Couldn't load iFixit guides.", signal);
}

export function getRepairOutcomes(
  id: number,
  signal?: AbortSignal,
): Promise<ApiOpenRepairOutcomes | null> {
  return getRepairData(id, 'repair-outcomes', "Couldn't load repair outcomes.", signal);
}

export function newProduct(
  seed: {
    name?: string;
    parentID?: number;
    parentRole?: 'product' | 'component';
    brand?: string;
    model?: string;
  } = {},
): Product {
  return {
    id: undefined,
    role: typeof seed.parentID === 'number' ? 'component' : 'product',
    parentID: seed.parentID,
    parentRole: seed.parentRole,
    name: seed.name ?? '',
    brand: seed.brand,
    model: seed.model,
    physicalProperties: {
      weight: undefined,
      height: undefined,
      width: undefined,
      depth: undefined,
    },
    circularityProperties: {
      recyclability: null,
      disassemblability: null,
      remanufacturability: null,
    },
    componentIDs: [],
    components: [],
    images: [],
    videos: [],
    ownedBy: 'me',
  };
}

export type ProductsQuery = {
  page?: number;
  size?: number;
  search?: string;
  orderBy?: string[];
  brands?: string[];
  createdAfter?: Date;
  productTypeNames?: string[];
  /** Only products with at least one component. */
  hasComponents?: boolean;
  /** Only records with every missing-data checklist field filled (completeness 1). */
  complete?: boolean;
  /** 'me' scopes to the signed-in user's own products (authenticated); a username to that user's public ones. */
  owner?: string;
};

// Multi-valued query param separator, matching the backend's
// FILTER_CSV_SEPARATOR. ASCII Unit Separator: a comma collides with user text.
export const FILTER_CSV_SEPARATOR = '\x1f';

function appendProductFilters(url: URL, query: ProductsQuery): URL {
  if (query.search) url.searchParams.append('search', query.search);
  if (query.brands?.length)
    url.searchParams.append('brand[in]', query.brands.join(FILTER_CSV_SEPARATOR));
  if (query.createdAfter)
    url.searchParams.append('created_at[ge]', query.createdAfter.toISOString());
  if (query.productTypeNames?.length)
    url.searchParams.append(
      'product_type_name[in]',
      query.productTypeNames.join(FILTER_CSV_SEPARATOR),
    );
  if (query.hasComponents) url.searchParams.append('has_components', 'true');
  if (query.complete) url.searchParams.append('completeness[ge]', '1');
  if (query.orderBy?.length)
    url.searchParams.append('order_by', query.orderBy.join(FILTER_CSV_SEPARATOR));
  if (query.owner) url.searchParams.append('owner', query.owner);
  return url;
}

function buildProductsUrl(query: ProductsQuery): URL {
  const url = new URL(`${baseUrl}/products`);
  url.searchParams.append('page', String(query.page ?? 1));
  url.searchParams.append('size', String(query.size ?? 50));
  return appendProductFilters(url, query);
}

export type ExportFormat = 'csv' | 'json';
const CONTENT_DISPOSITION_FILENAME = /filename="([^"]+)"/;

/** Export of every base product the list query matches (the server caps the count). */
export function productsExportUrl(query: ProductsQuery, format: ExportFormat): URL {
  const url = new URL(`${baseUrl}/products/export`);
  url.searchParams.append('format', format);
  return appendProductFilters(url, query);
}

/** Export of one base product and its components. */
export function productExportUrl(productId: number, format: ExportFormat): URL {
  const url = new URL(`${baseUrl}/products/${productId}/export`);
  url.searchParams.append('format', format);
  return url;
}

/**
 * Download an export. The request runs in-app so a refusal (too many matches,
 * rate limit) surfaces as an ApiError with the server's message. Web saves the
 * body through a download link; native writes it to the cache directory and
 * opens the share sheet.
 */
export async function downloadExport(url: URL): Promise<void> {
  // owner=me needs the session; every other export is public.
  const fetchExport = url.searchParams.get('owner') === 'me' ? fetchWithAuth : apiFetch;
  const response = await fetchExport(url, { method: 'GET' });
  if (!response.ok) await throwFromResponse(response, 'Export failed');
  const filename =
    CONTENT_DISPOSITION_FILENAME.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ??
    `relab-export.${url.searchParams.get('format') ?? 'csv'}`;
  if (Platform.OS !== 'web') {
    // Earlier exports would otherwise sit in the cache until the OS clears it.
    for (const entry of Paths.cache.list()) {
      if (entry instanceof File && entry.name.startsWith('relab-')) entry.delete();
    }
    const file = new File(Paths.cache, filename);
    // Bytes, not text: re-encoding could drop the CSV's BOM, which Excel needs to read UTF-8.
    await file.write(new Uint8Array(await response.arrayBuffer()));
    await shareAsync(file.uri, {
      mimeType: response.headers.get('Content-Type') ?? undefined,
      dialogTitle: filename,
    });
    return;
  }
  const href = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  link.click();
  // Revoked on the next task: some browsers start the download after click() returns.
  setTimeout(() => URL.revokeObjectURL(href), 0);
}

function parseProductsResponse(
  data: ApiPaginatedProducts,
  meId: string | undefined,
): PaginatedResponse<Product> {
  const items = data.items.map((item) => toBaseProduct(item, meId));
  return { items, total: data.total, page: data.page, size: data.size, pages: data.pages };
}

export async function products(query: ProductsQuery = {}): Promise<PaginatedResponse<Product>> {
  const authenticated = query.owner === 'me';
  const emptyPage: PaginatedResponse<Product> = {
    items: [],
    total: 0,
    page: 1,
    size: 50,
    pages: 0,
  };

  const fetchProducts = authenticated ? fetchWithAuth : apiFetch;
  // resolveMeId never rejects, so abandoning it on early returns is safe.
  const meIdPromise = resolveMeId();
  const response = await fetchProducts(buildProductsUrl(query), {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });

  // No session: the signed-out view of "my products" is an empty page.
  if (authenticated && response.status === 401) return emptyPage;
  if (!response.ok) await throwFromResponse(response, "Couldn't load products. Try again.");

  return parseProductsResponse(await response.json(), await meIdPromise);
}

export async function addProductVideo(
  productId: number,
  video: { url: string; title: string; description: string },
): Promise<void> {
  const resp = await fetchWithAuth(new URL(`${baseUrl}/products/${productId}/videos`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(video),
  });
  if (!resp.ok) await throwFromResponse(resp, "Couldn't add the video. Try again.");
}
