import { describe, expect, it, jest } from '@jest/globals';
import { fireEvent, screen } from '@testing-library/react-native';
import ProductPhysicalProperties from '@/components/product/detail/ProductPhysicalProperties';
import {
  MeasurementDraftChangeContext,
  type WeightDraftFlush,
  WeightDraftFlushContext,
} from '@/features/products/amountDraftFlush';
import {
  baseProduct as _base,
  queryAllHostsByProps,
  renderWithProviders,
} from '@/test-utils/index';
import type { PhysicalProperties, Product } from '@/types/Product';

// Mock SVGCube to avoid react-native-svg in tests
jest.mock('@/components/product/SVGCube', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  return {
    __esModule: true,
    default: function SVGCubeMock({ compact }: { compact?: boolean }) {
      return React.createElement(View, { testID: compact ? 'svg-cube-compact' : 'svg-cube-full' });
    },
  };
});

const baseProduct: Product = {
  ..._base,
  physicalProperties: { width: 10, height: 5, depth: 3, weight: 500 },
};

describe('ProductPhysicalProperties', () => {
  it('renders all four property labels', async () => {
    await renderWithProviders(<ProductPhysicalProperties product={baseProduct} editMode={true} />);
    expect(screen.getByText('Measurements')).toBeOnTheScreen();
    expect(screen.getByText('Weight')).toBeOnTheScreen();
    expect(screen.getByText('Height')).toBeOnTheScreen();
    expect(screen.getByText('Width')).toBeOnTheScreen();
    expect(screen.getByText('Depth')).toBeOnTheScreen();
  });

  it('renders current weight value', async () => {
    await renderWithProviders(<ProductPhysicalProperties product={baseProduct} editMode={true} />);
    expect(screen.getByDisplayValue('500')).toBeOnTheScreen();
  });

  const unmeasured: Product = {
    ..._base,
    physicalProperties: {
      width: undefined,
      height: undefined,
      depth: undefined,
      weight: undefined,
    },
  };

  // Rows come from a fixed key list, so a product object missing a key still
  // renders four rows, and an empty field must not read "NaN".
  it('renders all four rows as empty for a fully unmeasured product', async () => {
    await renderWithProviders(<ProductPhysicalProperties product={unmeasured} editMode={true} />);

    for (const label of ['Weight', 'Height', 'Width', 'Depth']) {
      expect(screen.getByText(label)).toBeOnTheScreen();
    }
    expect(screen.queryByDisplayValue('NaN')).toBeNull();
    expect(screen.getAllByDisplayValue('')).toHaveLength(4);
  });

  it('reports accepted weight keystrokes while they are still local to the field', async () => {
    const changed = jest.fn();
    await renderWithProviders(
      <MeasurementDraftChangeContext.Provider value={changed}>
        <ProductPhysicalProperties product={baseProduct} editMode />
      </MeasurementDraftChangeContext.Provider>,
    );
    const weight = screen.getByLabelText('Weight');
    await fireEvent.changeText(weight, '3');
    await fireEvent.changeText(weight, '30');
    await fireEvent.changeText(weight, 'bad');
    await fireEvent(weight, 'blur');
    expect(changed.mock.calls).toEqual([
      ['weight', true],
      ['weight', true],
      ['weight', false],
    ]);
  });

  it.each([
    ['740.5', 740.5],
    ['', undefined],
  ] as const)(
    'consumes a focused weight draft "%s" exactly once before blur',
    async (raw, expected) => {
      const flush: { current: WeightDraftFlush | null } = { current: null };
      const changed = jest.fn();
      const committed = jest.fn();
      await renderWithProviders(
        <MeasurementDraftChangeContext.Provider value={changed}>
          <WeightDraftFlushContext.Provider value={flush}>
            <ProductPhysicalProperties
              product={baseProduct}
              editMode
              onChangePhysicalProperties={committed}
            />
          </WeightDraftFlushContext.Provider>
        </MeasurementDraftChangeContext.Provider>,
      );
      const weight = screen.getByLabelText('Weight');
      await fireEvent.changeText(weight, raw);
      expect(flush.current?.()).toEqual({ value: expected });
      expect(changed).toHaveBeenLastCalledWith('weight', false);
      expect(flush.current?.()).toBeUndefined();
      await fireEvent(weight, 'blur');
      expect(committed).not.toHaveBeenCalled();
    },
  );

  it('calls onChangePhysicalProperties when a value changes', async () => {
    const onChangePhysicalProperties = jest.fn();
    await renderWithProviders(
      <ProductPhysicalProperties
        product={baseProduct}
        editMode={true}
        onChangePhysicalProperties={onChangePhysicalProperties}
      />,
    );
    const weightInput = screen.getByDisplayValue('500');
    await fireEvent.changeText(weightInput, '750');
    await fireEvent(weightInput, 'blur');
    // Only the changed dimension: merging it into the rest is the form owner's
    // job, because only the owner has a value that is current mid-blur. Sending
    // the whole rendered object from here is what let a second blur revert the
    // first (see useProductForm's "two rapid property blurs" test).
    expect(onChangePhysicalProperties).toHaveBeenCalledWith({ weight: 750 });
  });

  // The row must send a patch, not a whole object built from the rendered
  // product: a second blur arriving before the parent re-renders would rebuild
  // from the pre-edit values and revert the first field.
  it('does not revert an earlier edit when a second field commits before a re-render', async () => {
    let merged: PhysicalProperties = { ...baseProduct.physicalProperties };
    const onChangePhysicalProperties = jest.fn((patch: Partial<PhysicalProperties>) => {
      merged = { ...merged, ...patch };
    });
    // `product` stays at its pre-edit value for both blurs, exactly as it does
    // between two blurs in the same tick.
    await renderWithProviders(
      <ProductPhysicalProperties
        product={baseProduct}
        editMode={true}
        onChangePhysicalProperties={onChangePhysicalProperties}
      />,
    );

    const widthInput = screen.getByDisplayValue('10');
    await fireEvent.changeText(widthInput, '11');
    await fireEvent(widthInput, 'blur');
    const heightInput = screen.getByDisplayValue('5');
    await fireEvent.changeText(heightInput, '6');
    await fireEvent(heightInput, 'blur');

    expect(merged).toEqual({ weight: 500, width: 11, height: 6, depth: 3 });
  });

  it('renders measurements as spec rows, not disabled inputs, when editMode is false', async () => {
    // View mode renders each value as text with its unit. A disabled TextInput
    // per measurement reads as a form control to assistive tech when there is
    // nothing to fill in, and misses the Spec Row treatment DESIGN.md calls the
    // app's signature.
    await renderWithProviders(<ProductPhysicalProperties product={baseProduct} editMode={false} />);
    expect(screen.queryByDisplayValue('500')).toBeNull();
    expect(screen.getByText('500 g')).toBeOnTheScreen();
  });

  it('renders editable inputs when editMode is true', async () => {
    await renderWithProviders(<ProductPhysicalProperties product={baseProduct} editMode={true} />);
    const weightInput = screen.getByDisplayValue('500');
    expect(weightInput.props.editable).toBe(true);
    expect(screen.getByTestId('svg-cube-compact')).toBeOnTheScreen();
  });

  it('keeps the full cube presentation in view mode', async () => {
    await renderWithProviders(<ProductPhysicalProperties product={baseProduct} editMode={false} />);

    expect(screen.getByTestId('svg-cube-full')).toBeOnTheScreen();
  });

  it('renders every measurement as an em dash and no cube when nothing is measured', async () => {
    await renderWithProviders(<ProductPhysicalProperties product={unmeasured} editMode={false} />);

    expect(screen.getAllByText('—')).toHaveLength(4);
    expect(screen.queryByTestId('svg-cube-full')).toBeNull();
    expect(screen.queryByTestId('svg-cube-compact')).toBeNull();
  });
});

describe('ProductPhysicalProperties validation messages', () => {
  // A zero is the one invalid value the input will actually hand to the form:
  // the field pattern rejects a minus sign, and blank is allowed. Without these
  // messages a zero looks identical to a valid entry and the only feedback is the
  // save FAB refusing to submit, with nothing naming the offending field.
  const zeroWeight: Product = {
    ..._base,
    physicalProperties: { width: 10, height: 5, depth: 3, weight: 0 },
  };

  it('links the weight error to its input for assistive technology', async () => {
    await renderWithProviders(<ProductPhysicalProperties product={zeroWeight} editMode={true} />);

    const message = screen.getByText('Weight must be a positive number');
    const input = screen.getByLabelText('Weight');

    expect(input.props.accessibilityDescribedBy).toBe(message.props.nativeID);
    expect(message.props.accessibilityRole).toBe('alert');
  });

  it.each([true, false])(
    'describes a weight finding and marks only blocked values invalid (%s)',
    async (blocked) => {
      const message = '160 g exceeds the 100 g product weight.';
      await renderWithProviders(
        <ProductPhysicalProperties
          product={baseProduct}
          editMode
          weightFeedback={{
            findings: [
              {
                rule: 'component_heavier_than_parent',
                field: 'weight',
                severity: 'error',
                message,
              },
            ],
            blocked,
            confirmed: false,
            confirmLabel: 'I checked the weight',
          }}
        />,
      );
      const input = screen.getByLabelText('Weight');
      const [description] = queryAllHostsByProps({
        nativeID: input.props.accessibilityDescribedBy,
      });
      expect(description).toHaveTextContent(`Check this weight. ${message}`);
      expect(input.props.accessibilityHint).toContain(message);
      expect(input.props['aria-invalid']).toBe(blocked || undefined);
    },
  );

  it('leaves the valid dimensions unflagged', async () => {
    await renderWithProviders(<ProductPhysicalProperties product={zeroWeight} editMode={true} />);

    expect(screen.queryByText('Height must be a positive number')).not.toBeOnTheScreen();
    expect(screen.getByLabelText('Height').props.accessibilityDescribedBy).toBeUndefined();
  });

  it('stays silent outside edit mode', async () => {
    // In read-only mode there is nothing for the user to correct, so an error
    // message would be noise on a product someone else has to fix.
    await renderWithProviders(<ProductPhysicalProperties product={zeroWeight} editMode={false} />);

    expect(screen.queryByText('Weight must be a positive number')).not.toBeOnTheScreen();
  });
});
