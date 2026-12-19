/** Aliases for commonly used API schemas from the generated OpenAPI types (`pnpm run codegen:api`). */
import type { components } from './api.generated';

type ApiSchemaName = keyof components['schemas'];

export type ApiCategoryTreeNode = components['schemas']['CategoryReadWithRecursiveSubCategories'];

// ─── Products ────────────────────────────────────────────────────────────────
// Detail payloads returned by the stable role-specific resource URLs.
export type ApiBaseProductDetail =
  components['schemas']['ProductReadWithRelationshipsAndFlatComponents'];
export type ApiComponentDetail =
  components['schemas']['ComponentReadWithRelationshipsAndFlatComponents'];

// Collection and nested-component payloads.
export type ApiBaseProductPageItem = components['schemas']['ProductRead'];
export type ApiComponentChildItem = components['schemas']['ComponentRead'];
export type ApiComponentTreeItem = components['schemas']['ComponentReadWithRecursiveComponents'];
export type ApiProductCreate = components['schemas']['ProductCreateWithComponents'];
export type ApiProductUpdate = components['schemas']['ProductUpdate'];
export type ApiProductRevision = components['schemas']['ProductRevisionRead'];
export type ApiIfixitGuides = components['schemas']['IfixitGuidesRead'];
export type ApiOpenRepairOutcomes = components['schemas']['OpenRepairOutcomesRead'];

// ─── Materials ───────────────────────────────────────────────────────────────
export type ApiMaterialLink = components['schemas']['MaterialProductLinkReadWithinProduct'];
export type ApiMaterialUnit = components['schemas']['Unit'];

// ─── Media ───────────────────────────────────────────────────────────────────
export type ApiImageRead = components['schemas']['ImageRead'];
export type ApiVideoRead = components['schemas']['VideoReadWithinProduct'];
export type ApiFileRead = components['schemas']['FileReadWithinParent'];

// ─── Users ───────────────────────────────────────────────────────────────────
export type ApiUserRead = components['schemas']['UserRead'];
export type ApiOAuthAccountRead = components['schemas']['OAuthAccountRead'];
export type ApiPublicProfileView = components['schemas']['PublicProfileView'];

// ─── Product Types ───────────────────────────────────────────────────────────
export type ApiProductTypeRead = components['schemas']['ProductTypeRead'];

// ─── Stats ───────────────────────────────────────────────────────────────────
export type ApiCategoryStat = components['schemas']['CategoryStat'];

// ─── Pagination ──────────────────────────────────────────────────────────────
type ProductPageSchemaName = Extract<ApiSchemaName, 'Page_TypeVar_Customized_ProductRead_'>;
type StringPageSchemaName = Extract<ApiSchemaName, 'Page_TypeVar_Customized_str_'>;
type RevisionPageSchemaName = Extract<
  ApiSchemaName,
  'Page_TypeVar_Customized_ProductRevisionRead_'
>;

export type ApiPaginatedProducts = components['schemas'][ProductPageSchemaName];
export type ApiPaginatedBrands = components['schemas'][StringPageSchemaName];
export type ApiPaginatedRevisions = components['schemas'][RevisionPageSchemaName];

// ─── RPi Cam ────────────────────────────────────────────────────────────────
export type ApiCameraConnectionStatus = components['schemas']['CameraConnectionStatus'];
export type ApiCameraCredentialStatus = components['schemas']['CameraCredentialStatus'];
export type ApiCameraStatus = components['schemas']['CameraStatus'];
export type ApiCameraRead = components['schemas']['CameraRead'];
export type ApiCameraTelemetry = components['schemas']['TelemetrySnapshot'];
export type ApiCameraReadWithStatus = components['schemas']['CameraReadWithStatus'];
export type ApiCameraUpdate = components['schemas']['CameraUpdate'];
export type ApiYouTubePrivacyStatus = components['schemas']['YouTubePrivacyStatus'];
export type ApiPairingClaimRequest = components['schemas']['PairingClaimRequest'];
export type ApiLocalAccessInfo = components['schemas']['LocalAccessInfo'];
export type ApiStreamView = components['schemas']['StreamView'];
export type ApiThermalState = components['schemas']['ThermalState'];
