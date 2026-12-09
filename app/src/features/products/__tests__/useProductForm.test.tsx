import { describe, expect, it, jest } from '@jest/globals';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type React from 'react';
import { type DialogOptions, useDialog } from '@/components/base/dialogContext';
import type { SaveProductVariables } from '@/features/products/queries';
import { useDeleteProductMutation, useSaveProductMutation } from '@/features/products/queries';
import { useProductForm } from '@/features/products/useProductForm';
import { ApiError } from '@/services/api/errors';
import { MediaSyncError } from '@/services/api/saving';
import { baseProduct } from '@/test-utils/index';
import type { Product } from '@/types/Product';

jest.mock('@/components/base/dialogContext', () => {
  const actual = jest.requireActual<typeof import('@/components/base/dialogContext')>(
    '@/components/base/dialogContext',
  );
  return {
    ...actual,
    useDialog: jest.fn(() => ({
      alert: jest.fn(),
      input: jest.fn(),
      toast: jest.fn(),
    })),
  };
});

const mockBaseProductQuery = jest.fn(
  (_id: unknown) => ({ data: undefined, isLoading: false }) as unknown,
);
const mockComponentQuery = jest.fn(
  (_id: unknown) => ({ data: undefined, isLoading: false }) as unknown,
);

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual<typeof import('@tanstack/react-query')>('@tanstack/react-query'),
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) =>
    queryKey[0] === 'baseProduct'
      ? mockBaseProductQuery(queryKey[1])
      : queryKey[0] === 'component'
        ? mockComponentQuery(queryKey[1])
        : { data: undefined, isLoading: false },
}));

jest.mock('@/features/products/queries', () => ({
  ...jest.requireActual<typeof import('@/features/products/queries')>(
    '@/features/products/queries',
  ),
  QUEUED_OFFLINE_LABEL: 'Queued. Sends when online',
  useSaveProductMutation: jest.fn(),
  useDeleteProductMutation: jest.fn(),
}));

jest.mock('@/services/api/products', () => ({
  ...jest.requireActual<typeof import('@/services/api/products')>('@/services/api/products'),
}));

const mockPush = jest.fn();
const mockReplace = jest.fn();

jest.mock('expo-router', () => ({
  useRouter: jest.fn(() => ({
    push: mockPush,
    replace: mockReplace,
  })),
}));

const mockProduct = {
  ...baseProduct,
  id: 123,
  brand: 'CircularTech',
  physicalProperties: { weight: 100, width: 10, height: 10, depth: 10 },
} satisfies Product;

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
});

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

describe('useProductForm', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockComponentQuery.mockReset();
    mockComponentQuery.mockReturnValue({ data: undefined, isLoading: false });
    queryClient.clear();
    (useDeleteProductMutation as jest.Mock).mockReturnValue({
      mutateAsync: jest.fn(async () => undefined),
    });
  });

  it('initializes with existing product data', async () => {
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({
      mutateAsync: jest.fn(async (_vars: SaveProductVariables) => 123),
    });

    const { result } = await renderHook(() => useProductForm('123', { role: 'product' }), {
      wrapper,
    });

    await waitFor(() => {
      expect(result.current.product.id).toBe(123);
      expect(result.current.product.name).toBe('Recycled Aluminum Laptop Stand');
      expect(result.current.editMode).toBe(false);
    });
  });

  it('handles field changes', async () => {
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({
      mutateAsync: jest.fn(async (_vars: SaveProductVariables) => 123),
    });

    const { result } = await renderHook(() => useProductForm('123', { role: 'product' }), {
      wrapper,
    });

    await waitFor(() => {
      expect(result.current.product.name).toBe('Recycled Aluminum Laptop Stand');
    });

    await act(async () => {
      result.current.onProductNameChange('Updated Name');
    });

    expect(result.current.product.name).toBe('Updated Name');
  });

  it('triggers save mutation when saveAndExit is called with a dirty form', async () => {
    const mockMutate = jest.fn(async (_vars: SaveProductVariables) => 123);
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockMutate });

    const { result } = await renderHook(
      () => useProductForm('123', { role: 'product', initialEditMode: true }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.product.id).toBe(123));
    expect(result.current.editMode).toBe(true);

    await act(async () => {
      result.current.onTypeChange(21);
    });

    await act(async () => {
      result.current.saveAndExit();
    });

    expect(mockMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        product: expect.objectContaining({ productTypeID: 21 }),
        // Updates PATCH: naturally idempotent, no key needed.
        idempotencyKey: undefined,
      }),
    );
  });

  // The key must be generated where the user initiates the save (here), not
  // inside saveProductMutationFn; that function also drives resumed,
  // rehydrated mutations, where minting a fresh key would rotate it and defeat
  // dedup against the request the app already sent before it was interrupted.
  it('generates an idempotencyKey for a new (id-less) product create', async () => {
    const mockMutate = jest.fn(async (_vars: SaveProductVariables) => 55);
    mockBaseProductQuery.mockReturnValue({ data: undefined, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockMutate });

    const { result } = await renderHook(
      () => useProductForm(undefined, { role: 'product', initialEditMode: true }),
      { wrapper },
    );

    await act(async () => {
      result.current.onProductNameChange('Brand New');
    });

    await act(async () => {
      result.current.saveAndExit();
    });

    expect(mockMutate).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
  });

  // A create whose response never arrives (client timeout mid-commit) leaves
  // the user pressing Save a second time. The key must be the DRAFT's, not the
  // attempt's; a fresh one per press makes the server treat the retry as an
  // unrelated create and write a duplicate record.
  it('reuses the same idempotencyKey when a failed create is retried by hand', async () => {
    const mockMutate = jest
      .fn()
      .mockImplementationOnce(async () => {
        throw new Error('Network request failed');
      })
      .mockImplementationOnce(async () => 77);
    mockBaseProductQuery.mockReturnValue({ data: undefined, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockMutate });

    const { result } = await renderHook(
      () => useProductForm(undefined, { role: 'product', initialEditMode: true }),
      { wrapper },
    );

    await act(async () => {
      result.current.onProductNameChange('Brand New');
    });
    await act(async () => {
      result.current.saveAndExit();
    });
    await act(async () => {
      result.current.saveAndExit();
    });

    expect(mockMutate).toHaveBeenCalledTimes(2);
    const [first, second] = mockMutate.mock.calls as [
      [{ idempotencyKey?: string }],
      [{ idempotencyKey?: string }],
    ];
    expect(first[0].idempotencyKey).toEqual(expect.any(String));
    expect(second[0].idempotencyKey).toBe(first[0].idempotencyKey);
  });

  // Save must not drop AmountChip's typed-but-unblurred amount: blur-before-press
  // ordering is convention, not a contract, in RN, so the save path flushes it.
  // amountFlushRef is the channel: AmountChip registers a flush there (see
  // ProductTags.test.tsx's "AmountChip draft flush" tests for that side),
  // and saveAndExit must read it before serializing, even though isDirty is
  // still a stale react-hook-form snapshot from before the flush happened.
  it('flushes a pending amount draft before serializing, even though isDirty is still stale', async () => {
    const mockMutate = jest.fn(async (_vars: SaveProductVariables) => 123);
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockMutate });

    const { result } = await renderHook(() => useProductForm('123', { role: 'product' }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.product.id).toBe(123));

    // Simulate AmountChip having a pending, unblurred draft registered when
    // Save is pressed; no other field was touched, so isDirty is false.
    result.current.amountFlushRef.current = () => 7;
    expect(result.current.isDirty).toBe(false);

    await act(async () => {
      result.current.saveAndExit();
    });

    expect(mockMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        product: expect.objectContaining({ amountInParent: 7 }),
      }),
    );
  });

  it.each([false, true])(
    'validates the pending amount and withdraws a previous confirmation (%s)',
    async (weightConfirmed) => {
      const component: Product = {
        ...mockProduct,
        id: 124,
        role: 'component',
        name: 'Motor',
        parentID: 123,
        amountInParent: 1,
        weightConfirmed,
        physicalProperties: { ...mockProduct.physicalProperties, weight: 30 },
      };
      mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
      mockComponentQuery.mockReturnValue({ data: component, isLoading: false });
      queryClient.setQueryData(['baseProduct', 123], mockProduct);
      const mockMutate = jest.fn(async (_vars: SaveProductVariables) => 124);
      (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockMutate });
      const { result } = await renderHook(
        () => useProductForm('124', { role: 'component', initialEditMode: true }),
        { wrapper },
      );
      await waitFor(() => expect(result.current.product.id).toBe(124));

      result.current.amountFlushRef.current = () => 4;
      await act(async () => {
        await result.current.saveAndExit();
      });

      expect(mockMutate).not.toHaveBeenCalled();
      expect(result.current.product.amountInParent).toBe(4);
      expect(result.current.product.weightConfirmed).toBe(false);
      expect(result.current.validationResult.error).toContain('Check the amount or the weight');
      expect(result.current.validationResult.firstErrorSection).toBe('overview');

      result.current.amountFlushRef.current = () => 3;
      await act(async () => {
        await result.current.saveAndExit();
      });
      expect(mockMutate).toHaveBeenCalledTimes(1);
      expect(mockMutate).toHaveBeenCalledWith(
        expect.objectContaining({
          product: expect.objectContaining({ amountInParent: 3, weightConfirmed: false }),
        }),
      );
    },
  );

  it('does not treat a clean form as dirty when the flush ref has no pending draft', async () => {
    const mockMutate = jest.fn(async (_vars: SaveProductVariables) => 123);
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockMutate });

    const { result } = await renderHook(() => useProductForm('123', { role: 'product' }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.product.id).toBe(123));

    // amountFlushRef.current is null (nothing registered/pending), same as
    // every screen without a mounted AmountChip.
    await act(async () => {
      result.current.saveAndExit();
    });

    expect(mockMutate).not.toHaveBeenCalled();
  });

  // The button stays pressable while the save is in flight, so a double tap
  // must not issue a second PATCH and re-upload every pending photo.
  it('ignores a second saveAndExit while the first is still in flight', async () => {
    let release: (id: number) => void = () => {};
    const mockMutate = jest.fn(() => new Promise<number>((resolve) => (release = resolve)));
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockMutate });

    const { result } = await renderHook(
      () => useProductForm('123', { role: 'product', initialEditMode: true }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.product.id).toBe(123));

    // The type picker does not blur-save, so only the explicit Save writes.
    await act(async () => {
      result.current.onTypeChange(7);
    });

    await act(async () => {
      void result.current.saveAndExit();
      void result.current.saveAndExit();
    });

    expect(mockMutate).toHaveBeenCalledTimes(1);

    await act(async () => {
      release(123);
    });
  });

  it('calls onSaveSuccess with the current id when saveAndExit is called on a clean existing entity', async () => {
    const onSaveSuccess = jest.fn();
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({
      mutateAsync: jest.fn(async (_vars: SaveProductVariables) => 123),
    });

    const { result } = await renderHook(
      () => useProductForm('123', { role: 'product', initialEditMode: true, onSaveSuccess }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.saveAndExit();
    });

    expect(onSaveSuccess).toHaveBeenCalledWith(123);
  });

  it('shows a dialog when saving fails', async () => {
    const mockAlert = jest.fn();
    jest
      .mocked(useDialog)
      .mockReturnValue({ alert: mockAlert, input: jest.fn(), toast: jest.fn() });
    const mockMutate = jest.fn(async () => {
      throw new Error('Network failure');
    });
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockMutate });

    const { result } = await renderHook(
      () => useProductForm('123', { role: 'product', initialEditMode: true }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.onProductNameChange('Edited Name');
    });

    await act(async () => {
      result.current.saveAndExit();
    });

    expect(mockAlert).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Save failed', message: 'Network failure' }),
    );
  });

  it('offers a reload, not "Save failed", when Save hits an edit conflict', async () => {
    const mockAlert = jest.fn();
    jest
      .mocked(useDialog)
      .mockReturnValue({ alert: mockAlert, input: jest.fn(), toast: jest.fn() });
    const mockMutate = jest.fn(async () => {
      throw new ApiError('This product was changed since you loaded it.', 412);
    });
    const onSaveSuccess = jest.fn();
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockMutate });

    const { result } = await renderHook(
      () => useProductForm('123', { role: 'product', initialEditMode: true, onSaveSuccess }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.product.id).toBe(123));
    await act(async () => {
      result.current.onProductNameChange('Edited Name');
    });
    mockAlert.mockClear();

    await act(async () => {
      result.current.saveAndExit();
    });

    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert).toHaveBeenCalledWith(expect.objectContaining({ title: 'Changed elsewhere' }));
    expect(onSaveSuccess).not.toHaveBeenCalled();
  });

  // A media-sync failure means the entity itself saved: the caller must hear
  // "photos didn't upload", not "save failed", and must not be exited out of
  // the form while those photos are still only local.
  it('reports a partial save honestly and stays in the form', async () => {
    const mockAlert = jest.fn();
    jest
      .mocked(useDialog)
      .mockReturnValue({ alert: mockAlert, input: jest.fn(), toast: jest.fn() });
    const onSaveSuccess = jest.fn();
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({
      mutateAsync: jest.fn(async () => {
        throw new MediaSyncError(123, new Error('413'));
      }),
    });

    const { result } = await renderHook(
      () => useProductForm('123', { role: 'product', initialEditMode: true, onSaveSuccess }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.onProductNameChange('Edited Name');
    });
    await act(async () => {
      result.current.saveAndExit();
    });

    expect(mockAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Photos not uploaded',
        message: 'Saved, but some photos failed to upload.',
      }),
    );
    expect(onSaveSuccess).not.toHaveBeenCalled();
  });

  // saveNewProduct() mutates `product.id` in place after the create response,
  // so react-query's automatic retry safely re-enters as a PATCH; it reuses
  // that same mutated object. A manual second Save instead rebuilds its
  // payload from the live form snapshot, so if the created id never reaches
  // that snapshot the retry looks like a fresh create and duplicates the
  // record. One create call total, second call an update, proves the id made
  // it back into the form.
  it('threads the created id into the form after a MediaSyncError so a manual retry updates instead of duplicating', async () => {
    const mockMutate = jest
      .fn()
      .mockImplementationOnce(async () => {
        throw new MediaSyncError(55, new Error('413'));
      })
      .mockImplementationOnce(async () => 55);
    mockBaseProductQuery.mockReturnValue({ data: undefined, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockMutate });

    const { result } = await renderHook(
      () => useProductForm(undefined, { role: 'product', initialEditMode: true }),
      { wrapper },
    );

    await act(async () => {
      result.current.onProductNameChange('Brand New');
    });
    await act(async () => {
      result.current.saveAndExit();
    });

    expect(mockMutate).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );

    await act(async () => {
      result.current.saveAndExit();
    });

    expect(mockMutate).toHaveBeenCalledTimes(2);
    expect(mockMutate).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        idempotencyKey: undefined,
        product: expect.objectContaining({ id: 55 }),
      }),
    );
  });

  // A paused mutation must not
  // just spin forever; the screen surfaces it (a toast, fired once) and
  // exposes isPaused so the save button can swap its label.
  it('toasts once when the save mutation pauses (offline) and exposes isPaused', async () => {
    const mockToast = jest.fn();
    jest
      .mocked(useDialog)
      .mockReturnValue({ alert: jest.fn(), input: jest.fn(), toast: mockToast });
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({
      mutateAsync: jest.fn(async (_vars: SaveProductVariables) => 123),
      isPaused: true,
    });

    const { result } = await renderHook(() => useProductForm('123', { role: 'product' }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.product.id).toBe(123));

    expect(result.current.isPaused).toBe(true);
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledWith('Queued. Sends when online');
  });

  it('does not toast when the save mutation is not paused', async () => {
    const mockToast = jest.fn();
    jest
      .mocked(useDialog)
      .mockReturnValue({ alert: jest.fn(), input: jest.fn(), toast: mockToast });
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({
      mutateAsync: jest.fn(async (_vars: SaveProductVariables) => 123),
      isPaused: false,
    });

    const { result } = await renderHook(() => useProductForm('123', { role: 'product' }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.product.id).toBe(123));

    expect(result.current.isPaused).toBe(false);
    expect(mockToast).not.toHaveBeenCalled();
  });

  it('calls delete mutation and navigates to /products on success', async () => {
    const mockDeleteMutate = jest.fn(async (_vars: { id: number }) => undefined);
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({
      mutateAsync: jest.fn(async (_vars: SaveProductVariables) => 123),
    });
    (useDeleteProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockDeleteMutate });

    const { result } = await renderHook(() => useProductForm('123', { role: 'product' }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.onProductDelete();
    });

    expect(mockDeleteMutate).toHaveBeenCalledWith(expect.objectContaining({ id: 123 }));
    expect(mockReplace).toHaveBeenCalledWith('/products');
  });

  it('routes delete through onDeleteSuccess when provided instead of the root list', async () => {
    const mockDeleteMutate = jest.fn(async (_vars: { id: number }) => undefined);
    const onDeleteSuccess = jest.fn();
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({
      mutateAsync: jest.fn(async (_vars: SaveProductVariables) => 123),
    });
    (useDeleteProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockDeleteMutate });

    const { result } = await renderHook(
      () => useProductForm('123', { role: 'product', onDeleteSuccess }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.onProductDelete();
    });

    expect(onDeleteSuccess).toHaveBeenCalledTimes(1);
    expect(mockReplace).not.toHaveBeenCalledWith('/products');
  });

  // The sections send a patch, and the merge happens here against the live form
  // value. A whole properties object rebuilt from the last render would let two
  // blurs in one tick both build from the pre-edit values, so the second
  // reverts the first.
  it('merges a property patch into the value that is current, not the last rendered one', async () => {
    const validProduct = {
      ...mockProduct,
      physicalProperties: { weight: 850, width: 30, height: 12, depth: 25 },
    };
    const mockMutate = jest.fn(async (_vars: SaveProductVariables) => 123);
    mockBaseProductQuery.mockReturnValue({ data: validProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockMutate });

    const { result } = await renderHook(
      () => useProductForm('123', { role: 'product', initialEditMode: true }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.product.id).toBe(123));

    // Both patches leave in the same tick, so neither sees the other's render.
    await act(async () => {
      result.current.onChangePhysicalProperties({ width: 31 });
      result.current.onChangePhysicalProperties({ height: 13 });
    });

    const expected = { weight: 850, width: 31, height: 13, depth: 25 };
    await waitFor(() => expect(result.current.product.physicalProperties).toEqual(expected));
    // And the record that goes on the wire carries both, not just the later one.
    const lastCall = mockMutate.mock.calls.at(-1)?.[0] as SaveProductVariables;
    expect(lastCall.product.physicalProperties).toEqual(expected);
  });

  it('reports errorCount and firstErrorSection from the current validation errors', async () => {
    // Start from a fully valid product (unlike mockProduct, whose zeroed-out
    // physicalProperties already fail validation on mount) so the two fields
    // we invalidate below are the only (and orderly) error sources.
    const validProduct = {
      ...mockProduct,
      physicalProperties: { weight: 850, width: 30, height: 12, depth: 25 },
    };
    mockBaseProductQuery.mockReturnValue({ data: validProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({
      mutateAsync: jest.fn(async (_vars: SaveProductVariables) => 123),
    });

    const { result } = await renderHook(
      () => useProductForm('123', { role: 'product', initialEditMode: true }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.product.id).toBe(123));
    await waitFor(() => expect(result.current.validationResult.isValid).toBe(true));

    // Two genuinely failing fields per productSchema: name below the 2-char
    // minimum, then a negative weight (schema requires positive-or-NaN).
    await act(async () => {
      result.current.onProductNameChange('A');
    });
    await waitFor(() => expect(result.current.validationResult.errorCount).toBe(1));

    await act(async () => {
      result.current.onChangePhysicalProperties({
        ...result.current.product.physicalProperties,
        weight: -5,
      });
    });

    await waitFor(() => {
      expect(result.current.validationResult.errorCount).toBe(2);
      expect(result.current.validationResult.firstErrorSection).toBe('overview');
    });
  });

  // firstErrorSection must not read react-hook-form's first error key: its order
  // follows when each field failed, so invalidating a lower section first would
  // scroll past the invalid field above it.
  it('reports the visually first error section regardless of which field failed first', async () => {
    const validProduct = {
      ...mockProduct,
      physicalProperties: { weight: 850, width: 30, height: 12, depth: 25 },
    };
    mockBaseProductQuery.mockReturnValue({ data: validProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({
      mutateAsync: jest.fn(async (_vars: SaveProductVariables) => 123),
    });

    const { result } = await renderHook(
      () => useProductForm('123', { role: 'product', initialEditMode: true }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.product.id).toBe(123));
    await waitFor(() => expect(result.current.validationResult.isValid).toBe(true));

    // Invalidate the lower section (physical) first, then the higher one
    // (overview), the reverse of the test above.
    await act(async () => {
      result.current.onChangePhysicalProperties({
        ...result.current.product.physicalProperties,
        weight: -5,
      });
    });
    await waitFor(() => expect(result.current.validationResult.errorCount).toBe(1));

    await act(async () => {
      result.current.onProductNameChange('A');
    });

    await waitFor(() => {
      expect(result.current.validationResult.errorCount).toBe(2);
      expect(result.current.validationResult.firstErrorSection).toBe('overview');
    });
  });

  // Without an onError handler, react-query swallows a failed delete and the
  // entity stays on screen with no feedback.
  it('surfaces a dialog when the delete mutation fails', async () => {
    const mockAlert = jest.fn();
    jest
      .mocked(useDialog)
      .mockReturnValue({ alert: mockAlert, input: jest.fn(), toast: jest.fn() });
    const deleteMutate = jest.fn(async () => {
      throw new Error('server exploded');
    });
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({
      mutateAsync: jest.fn(async (_vars: SaveProductVariables) => 123),
    });
    (useDeleteProductMutation as jest.Mock).mockReturnValue({ mutateAsync: deleteMutate });

    const { result } = await renderHook(
      () => useProductForm('123', { role: 'product', initialEditMode: true }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.onProductDelete();
    });

    expect(mockAlert).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Delete failed', message: 'server exploded' }),
    );
  });
});

describe('useProductForm blur-save', () => {
  // mockProduct's zero measurements fail the schema; a blur-save needs a valid record.
  const validProduct = {
    ...mockProduct,
    physicalProperties: {
      weight: undefined,
      width: undefined,
      height: undefined,
      depth: undefined,
    },
  } satisfies Product;

  function renderEditForm(
    mutateAsync: (...args: never[]) => unknown,
    extra: Record<string, unknown> = {},
  ) {
    mockBaseProductQuery.mockReturnValue({ data: validProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({
      mutateAsync,
      isPending: false,
      isPaused: false,
      isSuccess: false,
      ...extra,
    });
    return renderHook(() => useProductForm('123', { role: 'product', initialEditMode: true }), {
      wrapper,
    });
  }

  it('saves once per changed field and clears the dirty state', async () => {
    const mockMutate = jest.fn(async (_vars: SaveProductVariables) => 123);
    const { result } = await renderEditForm(mockMutate);
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.onProductNameChange('Edited Name');
    });

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(mockMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        product: expect.objectContaining({ name: 'Edited Name' }),
      }),
    );
    // Saved fields are the new baseline: the guard and the Done label read clean.
    await waitFor(() => expect(result.current.isDirty).toBe(false));

    // Same value again: nothing to send.
    await act(async () => {
      result.current.onProductNameChange('Edited Name');
    });
    expect(mockMutate).toHaveBeenCalledTimes(1);
  });

  it('sends the same media on both sides so a blur-save never uploads', async () => {
    const mockMutate = jest.fn(async (_vars: SaveProductVariables) => 123);
    const { result } = await renderEditForm(mockMutate);
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.onImagesChange([{ url: '/media/new.png', description: '' }]);
    });
    expect(mockMutate).not.toHaveBeenCalled();

    await act(async () => {
      result.current.onBrandChange('Acme');
    });

    const vars = mockMutate.mock.calls[0][0] as SaveProductVariables;
    expect(vars.product.images).toEqual(validProduct.images);
    expect(vars.originalImages).toEqual(validProduct.images);
    // The pending photo is still unsaved, so the explicit Save stays armed.
    expect(result.current.isDirty).toBe(true);
  });

  it('skips the save while the form is invalid', async () => {
    const mockMutate = jest.fn(async (_vars: SaveProductVariables) => 123);
    const { result } = await renderEditForm(mockMutate);
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.onProductNameChange('x');
    });

    expect(mockMutate).not.toHaveBeenCalled();
    expect(result.current.validationResult.isValid).toBe(false);
    expect(result.current.isDirty).toBe(true);
  });

  it('treats an empty field as unset, not invalid', async () => {
    const mockMutate = jest.fn(async (_vars: SaveProductVariables) => 123);
    const { result } = await renderEditForm(mockMutate);
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.onBrandChange('');
    });

    expect(mockMutate).toHaveBeenCalledTimes(1);
  });

  it('stays dirty while the save is queued offline', async () => {
    let release: (id: number) => void = () => {};
    const mockMutate = jest.fn(() => new Promise<number>((resolve) => (release = resolve)));
    const { result } = await renderEditForm(mockMutate, { isPending: true, isPaused: true });
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.onProductNameChange('Edited Name');
    });

    expect(mockMutate).toHaveBeenCalledTimes(1);
    expect(result.current.isPaused).toBe(true);
    expect(result.current.isDirty).toBe(true);

    await act(async () => {
      release(123);
    });
    await waitFor(() => expect(result.current.isDirty).toBe(false));
  });

  it('toasts a failed blur-save and keeps the field dirty for the explicit Save', async () => {
    const mockToast = jest.fn();
    jest
      .mocked(useDialog)
      .mockReturnValue({ alert: jest.fn(), input: jest.fn(), toast: mockToast });
    const mockMutate = jest.fn(async () => {
      throw new Error('Network failure');
    });
    const { result } = await renderEditForm(mockMutate);
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.onProductNameChange('Edited Name');
    });

    expect(mockToast).toHaveBeenCalledWith('Network failure');
    expect(result.current.isDirty).toBe(true);
  });

  it('offers a reload instead of a toast when the record changed elsewhere', async () => {
    const mockAlert = jest.fn();
    const mockToast = jest.fn();
    jest
      .mocked(useDialog)
      .mockReturnValue({ alert: mockAlert, input: jest.fn(), toast: mockToast });
    const mockMutate = jest.fn(async () => {
      throw new ApiError('This product was changed since you loaded it.', 412);
    });
    const latest = { ...validProduct, name: 'Renamed elsewhere', version: 5 };
    const refetch = jest.fn(async () => ({ data: latest }));
    (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockMutate });
    mockBaseProductQuery.mockReturnValue({
      data: validProduct,
      isLoading: false,
      refetch,
    });
    const { result } = await renderHook(
      () => useProductForm('123', { role: 'product', initialEditMode: true }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.onProductNameChange('Edited Name');
    });

    expect(mockToast).not.toHaveBeenCalled();
    const [options] = mockAlert.mock.calls[0] as [DialogOptions];
    expect(options.title).toBe('Changed elsewhere');
    await act(async () => {
      options.buttons?.find((b) => b.text === 'Reload')?.onPress?.();
    });
    await waitFor(() => expect(result.current.product.name).toBe('Renamed elsewhere'));
    expect(result.current.isDirty).toBe(false);
  });

  it('does not save outside edit mode', async () => {
    const mockMutate = jest.fn(async (_vars: SaveProductVariables) => 123);
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync: mockMutate });
    const { result } = await renderHook(() => useProductForm('123', { role: 'product' }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => {
      result.current.onProductNameChange('Edited Name');
    });

    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('does not call the delete mutation while offline', async () => {
    const mockAlert = jest.fn();
    jest
      .mocked(useDialog)
      .mockReturnValue({ alert: mockAlert, input: jest.fn(), toast: jest.fn() });
    const deleteMutate = jest.fn(async () => undefined);
    mockBaseProductQuery.mockReturnValue({ data: mockProduct, isLoading: false });
    (useSaveProductMutation as jest.Mock).mockReturnValue({
      mutateAsync: jest.fn(async (_vars: SaveProductVariables) => 123),
    });
    (useDeleteProductMutation as jest.Mock).mockReturnValue({ mutateAsync: deleteMutate });

    const { result } = await renderHook(
      () => useProductForm('123', { role: 'product', initialEditMode: true }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.product.id).toBe(123));

    await act(async () => onlineManager.setOnline(false));
    try {
      await act(async () => {
        result.current.onProductDelete();
      });
    } finally {
      await act(async () => onlineManager.setOnline(true));
    }

    expect(deleteMutate).not.toHaveBeenCalled();
    expect(mockAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "You're offline. Delete again once you're back online.",
      }),
    );
  });
});
