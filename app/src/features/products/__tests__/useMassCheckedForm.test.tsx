import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import type React from 'react';
import { type SaveProductVariables, useSaveProductMutation } from '@/features/products/queries';
import { useProductForm } from '@/features/products/useProductForm';
import { getComponent } from '@/services/api/products';
import { baseProduct } from '@/test-utils/index';
import type { Product } from '@/types/Product';

jest.mock('@/services/api/products', () => ({
  ...jest.requireActual<typeof import('@/services/api/products')>('@/services/api/products'),
  getComponent: jest.fn(),
}));
jest.mock('@/features/products/queries', () => ({
  ...jest.requireActual<typeof import('@/features/products/queries')>(
    '@/features/products/queries',
  ),
  useSaveProductMutation: jest.fn(),
}));
jest.mock('@/components/base/dialogContext', () => ({
  useDialog: () => ({ toast: jest.fn(), alert: jest.fn() }),
}));

const parent = {
  ...baseProduct,
  id: 21,
  role: 'component',
  physicalProperties: { ...baseProduct.physicalProperties, weight: 100 },
} satisfies Product;
const child: Product = {
  ...parent,
  id: 22,
  parentID: 21,
  amountInParent: 1,
  physicalProperties: { ...parent.physicalProperties, weight: 30 },
};

async function edit(record: Product, tree?: Product[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(
    [record.role === 'component' ? 'component' : 'baseProduct', record.id],
    record,
  );
  if (tree) client.setQueryData(['componentTree', record.id], tree);
  const mutateAsync = jest.fn(async (_variables: SaveProductVariables) => record.id);
  (useSaveProductMutation as jest.Mock).mockReturnValue({ mutateAsync });
  const onSaveSuccess = jest.fn();
  const view = await renderHook(
    () =>
      useProductForm(String(record.id), {
        role: record.role,
        initialEditMode: true,
        onSaveSuccess,
      }),
    {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  await waitFor(() => expect(view.result.current.product.id).toBe(record.id));
  return { ...view, client, mutateAsync, onSaveSuccess };
}

afterEach(() => {
  jest.clearAllMocks();
  onlineManager.setOnline(true);
});

describe('mass checks during a save', () => {
  it.each(['weight', 'amount'] as const)(
    'holds a changed %s on a cold lookup until the weight is checked',
    async (field) => {
      let finish!: (value: Product) => void;
      jest.mocked(getComponent).mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const { result, mutateAsync, onSaveSuccess } = await edit(child);
      expect(getComponent).toHaveBeenCalledWith(parent.id);
      await act(async () => {
        if (field === 'amount') result.current.onAmountInParentChange(4);
        else result.current.onChangePhysicalProperties({ weight: 160 });
        await result.current.saveAndExit();
      });
      expect(mutateAsync).not.toHaveBeenCalled();
      expect(onSaveSuccess).not.toHaveBeenCalled();
      expect(result.current.isDirty).toBe(true);
      await act(async () => {
        finish(parent);
      });
      await waitFor(() =>
        expect(result.current.massFindings).toContainEqual(
          expect.objectContaining({ severity: 'error' }),
        ),
      );
      await act(async () => {
        await result.current.saveAndExit();
      });
      expect(mutateAsync).not.toHaveBeenCalled();
      await act(async () => {
        result.current.onConfirmWeight(true);
      });
      expect(mutateAsync).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['weight', 'amount'] as const)(
    'holds a changed %s while the cached parent refreshes',
    async (field) => {
      const cached = {
        ...parent,
        physicalProperties: { ...parent.physicalProperties, weight: 200 },
      };
      let finish!: (value: Product) => void;
      jest
        .mocked(getComponent)
        .mockResolvedValueOnce(cached)
        .mockReturnValue(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
      const { result, client, mutateAsync, onSaveSuccess } = await edit(child);
      await waitFor(() => expect(client.getQueryData(['component', parent.id])).toEqual(cached));
      // A previous blur-save invalidated this parent. A same-tick Save must see that active fetch.
      await act(async () => {
        void client.invalidateQueries({ queryKey: ['component', parent.id] });
        if (field === 'weight') result.current.onChangePhysicalProperties({ weight: 160 });
        else result.current.onAmountInParentChange(5);
        await result.current.saveAndExit();
      });
      expect(getComponent).toHaveBeenCalledTimes(2);
      expect(mutateAsync).not.toHaveBeenCalled();
      expect(onSaveSuccess).not.toHaveBeenCalled();
      await act(async () => {
        finish(parent);
      });
      await waitFor(() =>
        expect(result.current.massBlockingField).toBe(
          field === 'weight' ? 'weight' : 'amountInParent',
        ),
      );
      await act(async () => {
        await result.current.saveAndExit();
      });
      expect(mutateAsync).not.toHaveBeenCalled();
    },
  );

  it('uses the validated snapshot when an unrelated blur precedes a blocked edit in the same tick', async () => {
    jest.mocked(getComponent).mockReturnValue(new Promise(() => {}));
    const { result, mutateAsync } = await edit(child);
    await act(async () => {
      result.current.onBrandChange('Brass');
      result.current.onChangePhysicalProperties({ weight: 160 });
    });
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        product: expect.objectContaining({
          physicalProperties: expect.objectContaining({ weight: 30 }),
        }),
      }),
    );
    expect(result.current.product.physicalProperties.weight).toBe(160);
    expect(result.current.isDirty).toBe(true);
  });

  it('keeps a later weight edit when an explicit save finishes', async () => {
    jest.mocked(getComponent).mockReturnValue(new Promise(() => {}));
    const { result, mutateAsync, onSaveSuccess } = await edit(child);
    let finish!: (id: number) => void;
    mutateAsync.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await act(async () => {
      result.current.onTypeChange(3);
    });
    await act(async () => {
      void result.current.saveAndExit();
    });
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    await act(async () => {
      result.current.onChangePhysicalProperties({ weight: 160 });
    });
    await act(async () => {
      finish(22);
    });
    expect(result.current.product.physicalProperties.weight).toBe(160);
    expect(result.current.isDirty).toBe(true);
    expect(onSaveSuccess).not.toHaveBeenCalled();
  });

  it.each(['weight', 'amountInParent'] as const)(
    'keeps an unblurred %s draft typed during Save',
    async (field) => {
      const { result, mutateAsync, onSaveSuccess } = await edit({ ...child, role: 'product' });
      let finish!: (id: number) => void;
      mutateAsync.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      await act(async () => {
        result.current.onTypeChange(3);
      });
      await act(async () => {
        void result.current.saveAndExit();
      });
      await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
      await act(async () => {
        result.current.onMeasurementDraftChange(field, true);
      });
      await act(async () => {
        finish(22);
      });
      expect(onSaveSuccess).not.toHaveBeenCalled();
      expect(result.current.isDirty).toBe(true);
      await act(async () => {
        result.current.onMeasurementDraftChange(field, false);
        if (field === 'weight') result.current.onChangePhysicalProperties({ weight: 75 });
        else result.current.onAmountInParentChange(2);
        await result.current.saveAndExit();
      });
      expect(onSaveSuccess).toHaveBeenCalledWith(22);
      expect(mutateAsync).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    { weight: 75, otherEdit: false },
    { weight: undefined, otherEdit: true },
  ])('saves the focused weight draft ($weight) once before blur', async ({ weight, otherEdit }) => {
    const { result, mutateAsync, onSaveSuccess } = await edit({
      ...child,
      role: 'product',
      weightConfirmed: true,
    });
    const dimensions = child.physicalProperties;
    await act(async () => {
      if (otherEdit) result.current.onTypeChange(3);
      result.current.onMeasurementDraftChange('weight', true);
    });
    result.current.weightFlushRef.current = () => {
      result.current.onMeasurementDraftChange('weight', false);
      return { value: weight };
    };
    await act(async () => {
      await result.current.saveAndExit();
    });
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync.mock.calls[0]?.[0].product).toMatchObject({
      weightConfirmed: false,
      physicalProperties: { ...dimensions, weight },
      ...(otherEdit ? { productTypeID: 3 } : {}),
    });
    expect(onSaveSuccess).toHaveBeenCalledWith(22);
    await act(async () => {
      result.current.onChangePhysicalProperties({ weight });
    });
    expect(mutateAsync).toHaveBeenCalledTimes(1);
  });

  it('checks a focused weight against the parent before saving other changed fields', async () => {
    jest.mocked(getComponent).mockResolvedValue(parent);
    const { result, mutateAsync } = await edit({ ...child, weightConfirmed: true });
    await act(async () => {
      result.current.onTypeChange(3);
    });
    result.current.weightFlushRef.current = () => ({ value: 160 });
    await act(async () => {
      await result.current.saveAndExit();
    });
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(result.current.massBlockingField).toBe('weight');
    expect(result.current.product.weightConfirmed).toBe(false);
  });

  it.each([true, false])(
    'keeps new photo B when the upload of A finishes (A still staged %s)',
    async (keepA) => {
      const { result, mutateAsync, onSaveSuccess } = await edit({ ...child, role: 'product' });
      const photoA = { url: '/local/a.png', description: 'First side' };
      const photoB = { url: '/local/b.png', description: 'Second side' };
      const persistedA = { ...photoA, id: '32', url: '/uploads/32.png' };
      let finish!: () => void;
      mutateAsync.mockImplementationOnce(
        ({ product }) =>
          new Promise((resolve) => {
            finish = () => {
              Object.assign(product.images?.[0] ?? {}, persistedA);
              resolve(22);
            };
          }),
      );
      await act(async () => {
        result.current.onImagesChange([photoA]);
      });
      await act(async () => {
        void result.current.saveAndExit();
      });
      await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
      await act(async () => {
        result.current.onImagesChange(
          keepA ? [photoB, { ...photoA, description: 'Outside' }] : [photoB],
        );
      });
      await act(async () => {
        finish();
      });
      expect(onSaveSuccess).not.toHaveBeenCalled();
      await act(async () => {
        await result.current.saveAndExit();
      });
      const second = mutateAsync.mock.calls[1]?.[0];
      expect(second?.originalImages).toEqual([persistedA]);
      expect(second?.product.images).toEqual(
        keepA ? [photoB, { ...persistedA, description: 'Outside' }] : [photoB],
      );
      expect(onSaveSuccess).toHaveBeenCalledWith(22);
    },
  );

  it('exits after a photo upload assigns its saved ID and URL', async () => {
    const { result, mutateAsync, onSaveSuccess } = await edit({ ...child, role: 'product' });
    mutateAsync.mockImplementationOnce(async ({ product }) => {
      const photo = product.images?.[0];
      if (photo) Object.assign(photo, { id: '32', url: '/uploads/32.png' });
      return 22;
    });
    await act(async () => {
      result.current.onImagesChange([{ url: '/local/image.png', description: '' }]);
    });
    await act(async () => {
      await result.current.saveAndExit();
    });
    expect(onSaveSuccess).toHaveBeenCalledWith(22);
    expect(result.current.product.images?.[0]).toMatchObject({ id: '32', url: '/uploads/32.png' });
  });

  it('joins a blur and Save for the same valid edit', async () => {
    jest.mocked(getComponent).mockReturnValue(new Promise(() => {}));
    const { result, mutateAsync, onSaveSuccess } = await edit(child);
    await act(async () => {
      result.current.onBrandChange('Brass');
      await result.current.saveAndExit();
    });
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(onSaveSuccess).toHaveBeenCalledWith(22);
  });

  it('saves an unrelated change during a cold parent lookup', async () => {
    jest.mocked(getComponent).mockReturnValue(new Promise(() => {}));
    const { result, mutateAsync } = await edit(child);
    await act(async () => {
      result.current.onBrandChange('Brass');
    });
    expect(mutateAsync).toHaveBeenCalledTimes(1);
  });

  it('submits the entry to the offline queue when the parent is unavailable and discloses the missing check', async () => {
    onlineManager.setOnline(false);
    const { result, mutateAsync } = await edit(child);
    await act(async () => {
      result.current.onChangePhysicalProperties({ weight: 160 });
    });
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(result.current.massFindings).toContainEqual(
      expect.objectContaining({
        severity: 'info',
        message: expect.stringContaining('parent is unavailable'),
      }),
    );
  });

  it.each([false, true])(
    'uses the available descendants for an unweighed assembly (cached tree %s)',
    async (cached) => {
      const assembly = {
        ...child,
        physicalProperties: { ...child.physicalProperties, weight: undefined },
        components: undefined,
      };
      const root: Product = {
        ...parent,
        role: 'product',
        components: [assembly],
        physicalProperties: { ...parent.physicalProperties, weight: 200 },
      };
      const tree = [
        {
          ...assembly,
          components: [
            {
              ...child,
              id: 23,
              parentID: assembly.id,
              physicalProperties: { ...child.physicalProperties, weight: 160 },
            },
          ],
        },
      ];
      const { result, mutateAsync } = await edit(root, cached ? tree : undefined);
      await act(async () => {
        result.current.onChangePhysicalProperties({ weight: 100 });
      });
      expect(result.current.massFindings).toContainEqual(
        expect.objectContaining({ severity: cached ? 'error' : 'info' }),
      );
      expect(mutateAsync).toHaveBeenCalledTimes(cached ? 0 : 1);
      expect(getComponent).not.toHaveBeenCalled();
    },
  );
});
