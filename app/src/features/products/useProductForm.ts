import { zodResolver } from '@hookform/resolvers/zod';
import { onlineManager, useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import {
  type FieldErrors,
  type FieldPath,
  type FieldPathValue,
  type Resolver,
  useForm,
  useWatch,
} from 'react-hook-form';
import { useDialog } from '@/components/base/dialogContext';
import type { SectionKey } from '@/components/base/SectionNavContext';
import { baseProductQueryOptions, componentQueryOptions } from '@/features/product-entity/queries';
import { useSingleFlight } from '@/hooks/useSingleFlight';
import { newProduct } from '@/services/api/products';
import { createRequestId } from '@/services/api/request';
import { isEditConflict, MediaSyncError } from '@/services/api/saving';
import { type ProductFormValues, productSchema } from '@/services/api/validation/productSchema';
import type { Product } from '@/types/Product';
import { getErrorMessage } from '@/utils/errors';
import type {
  AmountDraftFlush,
  MeasurementDraftChange,
  WeightDraftFlush,
} from './amountDraftFlush';
import { blockingMassFinding, type InlineMassFinding, inlineMassFindings } from './massCheck';
import {
  componentTreeQueryOptions,
  type ProductRole,
  QUEUED_OFFLINE_LABEL,
  type SaveProductVariables,
  useDeleteProductMutation,
  useSaveProductMutation,
} from './queries';
import { useParentRecord } from './useAncestorTrail';

/** Recursively extract the first error message from possibly nested FieldErrors. */
function getFirstFormError(errors: FieldErrors): string | undefined {
  for (const value of Object.values(errors)) {
    if (!value) continue;
    if (typeof value.message === 'string' && value.message) return value.message;
    if (typeof value === 'object') {
      const nested = getFirstFormError(value as FieldErrors);
      if (nested) return nested;
    }
  }
  return;
}

// Field -> section that displays it, so an invalid field can be scrolled to.
// Declaration order is on-screen order; firstErrorSection walks it in order.
const FIELD_SECTION: Record<string, SectionKey> = {
  name: 'overview',
  description: 'overview',
  brand: 'overview',
  model: 'overview',
  amountInParent: 'overview',
  productTypeID: 'overview',
  physicalProperties: 'properties',
  circularityProperties: 'properties',
  videos: 'media',
  images: 'media',
};

type MassContext = {
  readParent?: ReturnType<typeof useParentRecord>['read'];
  parent?: Product;
  status?: 'pending' | 'unavailable';
  saved?: Product;
  tree?: Product[] | null;
  parentTree?: Product[] | null;
};

// The detail record supplies the current direct parts. The tree fills in their omitted children.
function withDescendants(record: Product, tree: Product[] | null | undefined): Product {
  if (!tree || !record.components) return record;
  const byId = new Map(tree.map((part) => [part.id, part.components]));
  return {
    ...record,
    components: record.components.map((part) =>
      part.components === undefined && part.physicalProperties.weight === undefined
        ? { ...part, components: byId.get(part.id) }
        : part,
    ),
  };
}

function formMassFindings(product: Product, context?: MassContext): InlineMassFinding[] {
  const { parent, status } = context?.readParent?.() ?? context ?? {};
  const { saved, tree, parentTree } = context ?? {};
  const weightChanged = product.physicalProperties?.weight !== saved?.physicalProperties.weight;
  const amountChanged = (product.amountInParent ?? 1) !== (saved?.amountInParent ?? 1);
  const field = amountChanged && !weightChanged ? 'amountInParent' : 'weight';
  const findings = inlineMassFindings(
    withDescendants(
      product,
      tree ?? parentTree?.find((part) => part.id === product.id)?.components,
    ),
    parent && withDescendants(parent, parentTree),
    weightChanged !== amountChanged ? field : undefined,
  );
  if (status === 'unavailable' || (status === 'pending' && (weightChanged || amountChanged))) {
    findings.push({
      rule: status === 'pending' ? 'parent_pending' : 'parent_unavailable',
      severity: 'info',
      field,
      message:
        status === 'pending'
          ? 'Loading the parent to check this edit. Wait for the check, then save.'
          : 'The parent is unavailable. Saving skips the comparison with the parent.',
    });
  }
  return findings;
}

/**
 * The schema's resolver plus the mass checks: an error finding on a weight or amount the
 * person changed and has not confirmed becomes a field error, so neither the blur-save nor
 * Save sends it (offline, nor queues it). See blockingMassFinding.
 */
// The schema checks editable fields. Keep record identity and role in the submitted snapshot.
const schemaResolver = zodResolver(productSchema, undefined, { raw: true }) as Resolver<
  ProductFormValues,
  MassContext
>;
export const massCheckedResolver: Resolver<ProductFormValues, MassContext> = async (
  values,
  context,
  options,
) => {
  const snapshot = { ...values };
  const result = await schemaResolver(snapshot, context, options);
  const product = snapshot as Product;
  const findings = formMassFindings(product, context);
  const block =
    findings.find((finding) => finding.rule === 'parent_pending') ??
    blockingMassFinding(product, findings, context?.saved);
  if (!block) return result;
  const error = { type: 'mass', message: block.message };
  const errors: FieldErrors<ProductFormValues> = { ...result.errors };
  if (block.field === 'amountInParent') errors.amountInParent ??= error;
  else if (!errors.physicalProperties?.weight) {
    errors.physicalProperties = { ...errors.physicalProperties, weight: error };
  }
  return { values: {}, errors };
};

/** The product form, validated by the schema and the mass checks against the parent record. */
function useMassCheckedForm(serverProduct: Product | undefined, editMode: boolean) {
  // Edit mode opens a saved record, so its parent is known before the form is.
  const { parent, status, read } = useParentRecord(
    editMode && serverProduct?.role === 'component' ? serverProduct.parentID : undefined,
  );
  // WeightTotal fetches these trees when the components section opens. Observe its cache
  // so descendants can improve the check without starting another tree request.
  const { data: tree } = useQuery({
    ...componentTreeQueryOptions(serverProduct?.id ?? 0),
    enabled: false,
  });
  const { data: parentTree } = useQuery({
    ...componentTreeQueryOptions(parent?.id ?? 0),
    enabled: false,
  });
  const context = { parent, status, readParent: read, saved: serverProduct, tree, parentTree };
  const form = useForm<ProductFormValues, MassContext>({
    resolver: massCheckedResolver,
    context,
    // Loading sentinel until hydration resets to server data; otherwise
    // `product` is a malformed `{}`.
    defaultValues: newProduct(),
    mode: 'onChange',
  });
  return { form, context };
}

function buildValidationResult(
  formState: ReturnType<typeof useForm<ProductFormValues>>['formState'],
) {
  const { errors } = formState;
  const firstErrorField = Object.keys(FIELD_SECTION).find((field) => field in errors);
  return {
    isValid: formState.isValid,
    error: getFirstFormError(errors),
    errorCount: Object.keys(errors).length,
    firstErrorSection: firstErrorField ? FIELD_SECTION[firstErrorField] : undefined,
  };
}

// Text and number fields save on blur in edit mode. Image uploads and videos
// stay on the explicit Save button (uploads are heavy and diffed there); the
// type picker rides along in the next blur-save or the explicit Save.
const BLUR_SAVE_FIELDS = new Set<FieldPath<ProductFormValues>>([
  'name',
  'description',
  'brand',
  'model',
  'amountInParent',
  'physicalProperties',
  'circularityProperties',
  'weightConfirmed',
]);

/** A confirmation vouches for one weight and amount. */
function withdrawWeightConfirmation({
  getValues,
  setValue,
}: ReturnType<typeof useForm<ProductFormValues>>) {
  if (getValues('weightConfirmed')) setValue('weightConfirmed', false, { shouldDirty: true });
}

// A blur and Save can submit the same edit before either sees the mutation state.
function useSaveSnapshot(mutate: ReturnType<typeof useSaveProductMutation>['mutateAsync']) {
  const active = useRef<{ variables: SaveProductVariables; promise: Promise<number> } | null>(null);
  return async (variables: SaveProductVariables) => {
    const current = active.current;
    if (current && JSON.stringify(current.variables) === JSON.stringify(variables))
      return current.promise;
    const promise = mutate(variables);
    active.current = { variables, promise };
    try {
      return await promise;
    } finally {
      if (active.current?.promise === promise) active.current = null;
    }
  };
}

function useProductEdits() {
  const edits = useRef({ revision: 0, drafts: new Set<InlineMassFinding['field']>() });
  const [hasMeasurementDraft, setHasMeasurementDraft] = useState(false);
  const onMeasurementDraftChange = useCallback<MeasurementDraftChange>((field, dirty) => {
    if (dirty) edits.current.drafts.add(field);
    else edits.current.drafts.delete(field);
    setHasMeasurementDraft(edits.current.drafts.size > 0);
  }, []);
  return { edits, hasMeasurementDraft, onMeasurementDraftChange };
}

function useProductFieldHandlers({
  form,
  editMode,
  edits,
  saveSnapshot,
  serverProduct,
  dialog,
  onEditConflict,
}: {
  form: ReturnType<typeof useForm<ProductFormValues>>;
  editMode: boolean;
  edits: ReturnType<typeof useProductEdits>['edits'];
  saveSnapshot: ReturnType<typeof useSaveSnapshot>;
  serverProduct: Product | undefined;
  dialog: ReturnType<typeof useDialog>;
  onEditConflict: () => void;
}) {
  const { setValue, getValues, handleSubmit, resetDefaultValues, formState } = form;

  /** Commit a field, then PATCH the record if the field changed and the form validates. */
  const commit = async <K extends FieldPath<ProductFormValues>>(
    field: K,
    value: FieldPathValue<ProductFormValues, K>,
  ) => {
    const previous = getValues(field);
    const changed = JSON.stringify(previous ?? null) !== JSON.stringify(value ?? null);
    if (changed) edits.current.revision++;
    setValue(field, value, { shouldValidate: true, shouldDirty: true });
    if (!changed || !editMode || !BLUR_SAVE_FIELDS.has(field) || !serverProduct) return;
    if (typeof getValues('id') !== 'number') return;
    // An invalid form is shown by the field, never sent; the explicit Save
    // button reports it as "N fields need attention".
    await handleSubmit(async (validated) => {
      // The resolver checked this snapshot. Other fields may already have changed during validation.
      const images = serverProduct.images ?? [];
      const videos = serverProduct.videos ?? [];
      const snapshot = { ...validated, images, videos } as Product;
      try {
        await saveSnapshot({ product: snapshot, originalImages: images, originalVideos: videos });
        // Keep edits made while the PATCH was in flight, including media awaiting explicit Save.
        const defaults = formState.defaultValues ?? {};
        resetDefaultValues({
          ...snapshot,
          images: defaults.images,
          videos: defaults.videos,
        } as ProductFormValues);
      } catch (err) {
        if (isEditConflict(err)) onEditConflict();
        else dialog.toast(getErrorMessage(err, "Couldn't save. Press Save to try again."));
      }
    })();
  };

  const updateField = <K extends FieldPath<ProductFormValues>>(field: K) => {
    return (value: FieldPathValue<ProductFormValues, K>) => void commit(field, value);
  };

  // The grouped fields take a patch, not a whole object: `getValues` is current
  // the instant a field blurs, while the rendered `product` a section closes
  // over is only as fresh as its last render. Two blurs before that render
  // would otherwise both build from the same pre-edit object and the second
  // would revert the first.
  return {
    onProductNameChange: (newName: string) => void commit('name', newName.trim()),
    onChangeDescription: updateField('description'),
    onChangePhysicalProperties: (patch: Partial<ProductFormValues['physicalProperties']>) => {
      if ('weight' in patch && patch.weight !== getValues('physicalProperties').weight) {
        withdrawWeightConfirmation(form);
      }
      void commit('physicalProperties', { ...getValues('physicalProperties'), ...patch });
    },
    onChangeCircularityProperties: (patch: Partial<ProductFormValues['circularityProperties']>) =>
      void commit('circularityProperties', { ...getValues('circularityProperties'), ...patch }),
    onBrandChange: updateField('brand'),
    onModelChange: updateField('model'),
    onTypeChange: updateField('productTypeID'),
    onImagesChange: updateField('images'),
    onAmountInParentChange: (amount: FieldPathValue<ProductFormValues, 'amountInParent'>) => {
      if (amount !== getValues('amountInParent')) withdrawWeightConfirmation(form);
      void commit('amountInParent', amount);
    },
    onConfirmWeight: updateField('weightConfirmed'),
    onVideoChange: updateField('videos'),
  };
}

function useProductFormHydration({
  editMode,
  reset,
  serverProduct,
}: {
  editMode: boolean;
  reset: ReturnType<typeof useForm<ProductFormValues>>['reset'];
  serverProduct: Product | undefined;
}) {
  const lastHydratedProductRef = useRef<Product | null>(null);

  useEffect(() => {
    if (!serverProduct || lastHydratedProductRef.current === serverProduct) return;

    // Always hydrate on first load (the /edit route mounts with editMode=true);
    // later refetches would clobber in-flight edits.
    const isFirstHydration = lastHydratedProductRef.current === null;
    if (editMode && !isFirstHydration) return;

    reset(serverProduct);
    lastHydratedProductRef.current = serverProduct;
  }, [serverProduct, editMode, reset]);
}

type ProductImage = NonNullable<Product['images']>[number];

// addImage fills in the persisted ID and URL on the submitted image. The live form can
// meanwhile contain a reordered list, new photos, and copies of those same staged images.
function applyUploadedImages(
  images: ProductImage[],
  uploads: { localUrl: string; image: ProductImage }[],
): ProductImage[] {
  return images.map((image) => {
    if (image.id !== undefined) return image;
    const match = uploads.findIndex(
      (upload) => upload.localUrl === image.url && upload.image.id !== undefined,
    );
    if (match < 0) return image;
    const [upload] = uploads.splice(match, 1);
    return upload ? { ...image, id: upload.image.id, url: upload.image.url } : image;
  });
}

function useProductFormActions({
  amountFlushRef,
  weightFlushRef,
  deleteMutation,
  dialog,
  edits,
  form,
  idempotencyKeyRef,
  onDeleteSuccess,
  onEditConflict,
  onSaveSuccess,
  product,
  replace,
  saveSnapshot,
  serverProduct,
}: {
  amountFlushRef: RefObject<AmountDraftFlush | null>;
  weightFlushRef: RefObject<WeightDraftFlush | null>;
  deleteMutation: ReturnType<typeof useDeleteProductMutation>;
  edits: ReturnType<typeof useProductEdits>['edits'];
  dialog: ReturnType<typeof useDialog>;
  form: ReturnType<typeof useForm<ProductFormValues>>;
  idempotencyKeyRef: RefObject<string | null>;
  onDeleteSuccess?: () => void;
  onEditConflict: () => void;
  onSaveSuccess?: (savedId: number) => void;
  product: Product;
  replace: ReturnType<typeof useRouter>['replace'];
  saveSnapshot: ReturnType<typeof useSaveSnapshot>;
  serverProduct: Product | undefined;
}) {
  const { getValues, handleSubmit, reset, resetDefaultValues, setValue } = form;
  const submit = async (validated: ProductFormValues, revision: number) => {
    const currentProduct = validated as Product;
    const uploads = (currentProduct.images ?? [])
      .filter((image) => image.id === undefined)
      .map((image) => ({ localUrl: image.url, image }));
    try {
      // One Idempotency-Key per draft, not per attempt: a second press of Save
      // after a lost response must replay, not create a second record.
      const isCreate = typeof currentProduct.id !== 'number';
      if (isCreate && idempotencyKeyRef.current === null) {
        idempotencyKeyRef.current = createRequestId();
      }
      const idempotencyKey = isCreate ? (idempotencyKeyRef.current ?? undefined) : undefined;
      const savedId = await saveSnapshot({
        product: currentProduct,
        originalImages:
          (form.formState.defaultValues?.images as Product['images']) ??
          serverProduct?.images ??
          [],
        originalVideos: serverProduct?.videos ?? [],
        idempotencyKey,
      });
      idempotencyKeyRef.current = null;
      const saved = { ...currentProduct, id: savedId };
      if (edits.current.revision === revision && edits.current.drafts.size === 0) {
        // Uploads replace local image URLs with persisted URLs and IDs.
        reset(saved);
        onSaveSuccess?.(savedId);
      } else {
        if (isCreate) setValue('id', savedId);
        if (uploads.length) setValue('images', applyUploadedImages(getValues('images'), uploads));
        resetDefaultValues(saved);
      }
    } catch (err) {
      if (isEditConflict(err)) {
        onEditConflict();
        return;
      }
      // A media-sync failure means the entity saved; stay put so the photos
      // can be retried.
      const partial = err instanceof MediaSyncError;
      // Thread the new id into the live form so a manual retry PATCHes
      // instead of POSTing again.
      if (err instanceof MediaSyncError) {
        setValue('id', err.productId, { shouldDirty: false });
        idempotencyKeyRef.current = null;
      }
      dialog.alert({
        title: partial ? 'Photos not uploaded' : 'Save failed',
        message: getErrorMessage(err, "Couldn't save. Try again."),
        buttons: [{ text: 'OK' }],
      });
    }
  };

  const saveAndExit = useSingleFlight(async () => {
    // Save can fire before a measurement input blurs. Both drafts belong in one validated snapshot.
    const flushedWeight = weightFlushRef.current?.();
    if (flushedWeight && flushedWeight.value !== getValues('physicalProperties.weight')) {
      withdrawWeightConfirmation(form);
      setValue(
        'physicalProperties',
        { ...getValues('physicalProperties'), weight: flushedWeight.value },
        { shouldDirty: true },
      );
    }
    const flushedAmount = amountFlushRef.current?.();
    const amountChanged =
      flushedAmount !== undefined && flushedAmount !== (getValues('amountInParent') ?? 1);
    if (amountChanged) {
      withdrawWeightConfirmation(form);
      setValue('amountInParent', flushedAmount, { shouldDirty: true });
    }

    // A blur may have changed the form in this tick, before isDirty renders.
    if (Object.keys(getValues(undefined, { dirtyFields: true })).length) {
      const revision = edits.current.revision;
      await handleSubmit((values) => submit(values, revision))();
    } else if (edits.current.drafts.size === 0) {
      const currentId = getValues('id');
      if (typeof currentId === 'number') onSaveSuccess?.(currentId);
    }
  });

  const onProductDelete = useSingleFlight(async () => {
    // The delete mutation never pauses (networkMode 'always'), so a dropped
    // connection rejects here. This guard only gives the clearer offline message.
    if (!onlineManager.isOnline()) {
      dialog.alert({
        title: 'Delete failed',
        message: "You're offline. Delete again once you're back online.",
        buttons: [{ text: 'OK' }],
      });
      return;
    }
    try {
      await deleteMutation.mutateAsync(product);
      // Reset so the unsaved-changes guard does not fire during the redirect.
      reset(product);
      // The screen owns where a delete lands (a component returns to its parent).
      if (onDeleteSuccess) {
        onDeleteSuccess();
      } else {
        replace('/products');
      }
    } catch (err) {
      // Otherwise react-query swallows the failure with no feedback.
      dialog.alert({
        title: 'Delete failed',
        message: getErrorMessage(err, "Couldn't delete. Try again."),
        buttons: [{ text: 'OK' }],
      });
    }
  });

  return { saveAndExit, onProductDelete };
}

/**
 * Someone else saved this record since it was loaded: offer the latest version.
 * Reloading replaces the form, so edits made here that did not save are dropped.
 */
function editConflictAlert(
  dialog: ReturnType<typeof useDialog>,
  refetch: () => Promise<{ data?: Product }>,
  reset: ReturnType<typeof useForm<ProductFormValues>>['reset'],
) {
  return () =>
    dialog.alert({
      title: 'Changed elsewhere',
      message:
        'This record was changed on another device or by a moderator since you opened it. ' +
        'Reload to see the latest version; your unsaved edits here will be lost.',
      buttons: [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Reload',
          onPress: () =>
            void refetch().then(({ data }) => {
              if (data) reset(data);
            }),
        },
      ],
    });
}

export type UseProductFormOptions = {
  /** Which backend endpoint to fetch from. Required for view/edit flows. */
  role: ProductRole;
  /** Start with editMode=true (used by the dedicated /edit route). */
  initialEditMode?: boolean;
  /** Called after a successful save. The /edit route uses this to navigate out. */
  onSaveSuccess?: (savedId: number) => void;
  /** Called after a successful delete. The detail screen uses this to navigate back to the parent. */
  onDeleteSuccess?: () => void;
};

export function useProductForm(id: string | undefined, options: UseProductFormOptions) {
  const { replace } = useRouter();
  const dialog = useDialog();

  const parsedId = parseInt(id ?? '', 10);
  const numericId = Number.isFinite(parsedId) ? parsedId : undefined;

  // Only the role's endpoint is enabled; with no id, neither is.
  const isBaseRole = options.role === 'product';
  const baseQuery = useQuery(baseProductQueryOptions(isBaseRole ? numericId : undefined));
  const componentQuery = useQuery(componentQueryOptions(!isBaseRole ? numericId : undefined));
  const activeQuery = isBaseRole ? baseQuery : componentQuery;
  const { data: serverProduct, isLoading, isError, error, refetch } = activeQuery;

  const { form, context } = useMassCheckedForm(serverProduct, options.initialEditMode === true);
  const { reset, formState, trigger } = form;
  const { isDirty } = formState;

  const product = useWatch({
    control: form.control,
    defaultValue: form.getValues(),
  }) as Product;

  // Per-screen constant (?edit=1); nothing flips it at runtime.
  const editMode = options.initialEditMode === true;

  const massFindings = editMode ? formMassFindings(product, context) : [];
  const massBlockingField = blockingMassFinding(product, massFindings, serverProduct)?.field;

  useProductFormHydration({ editMode, reset, serverProduct });

  // Validate eagerly so the save-FAB tooltip can say what is missing before
  // the user touches a field.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a newly loaded parent changes the resolver context, not trigger.
  useEffect(() => {
    if (editMode) trigger().catch(() => {});
  }, [editMode, context.parent, context.status, context.tree, context.parentTree, trigger]);

  const saveMutation = useSaveProductMutation();
  const saveSnapshot = useSaveSnapshot(saveMutation.mutateAsync);
  const deleteMutation = useDeleteProductMutation();

  // Announce the queued-offline state once per pause.
  useEffect(() => {
    if (saveMutation.isPaused) dialog.toast(QUEUED_OFFLINE_LABEL);
  }, [saveMutation.isPaused, dialog]);

  // AmountChip registers its pending-draft flush here (see amountDraftFlush.ts).
  const amountFlushRef = useRef<AmountDraftFlush | null>(null);
  const weightFlushRef = useRef<WeightDraftFlush | null>(null);

  // Lives for the draft's lifetime; minted in saveAndExit.
  const idempotencyKeyRef = useRef<string | null>(null);

  const onEditConflict = editConflictAlert(dialog, refetch, reset);

  const { edits, hasMeasurementDraft, onMeasurementDraftChange } = useProductEdits();
  const fieldHandlers = useProductFieldHandlers({
    form,
    editMode,
    edits,
    saveSnapshot,
    serverProduct,
    dialog,
    onEditConflict,
  });
  const { saveAndExit, onProductDelete } = useProductFormActions({
    amountFlushRef,
    weightFlushRef,
    deleteMutation,
    dialog,
    edits,
    form,
    idempotencyKeyRef,
    onDeleteSuccess: options.onDeleteSuccess,
    onEditConflict,
    onSaveSuccess: options.onSaveSuccess,
    product,
    replace,
    saveSnapshot,
    serverProduct,
  });

  return {
    product,
    editMode,
    isDirty: isDirty || hasMeasurementDraft,
    onMeasurementDraftChange,
    serverProduct,
    isProductComponent: product.role === 'component',
    validationResult: buildValidationResult(formState),
    massFindings,
    massBlockingField,
    isLoading,
    isError,
    error,
    refetch,
    isSaving: saveMutation.isPending,
    isPaused: saveMutation.isPaused,
    justSaved: saveMutation.isSuccess,
    ...fieldHandlers,
    saveAndExit,
    onProductDelete,
    amountFlushRef,
    weightFlushRef,
  };
}
