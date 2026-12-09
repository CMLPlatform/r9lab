import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, screen } from '@testing-library/react-native';
import { useRouter } from 'expo-router';
import ProductTags from '@/components/product/detail/ProductTags';
import {
  AmountDraftFlushContext,
  MeasurementDraftChangeContext,
} from '@/features/products/amountDraftFlush';
import {
  baseProduct as _base,
  queryAllHostsByProps,
  queryAllHostsByType,
  renderWithProviders,
} from '@/test-utils/index';
import type { Product } from '@/types/Product';

const BRAND_PATTERN = /CircularTech/;
const MODEL_PATTERN = /X100/;
const AMOUNT_RANGE_HINT_PATTERN = /1 to 1000\./;
const REQUIRED_LABEL_PATTERN = /required/i;

jest.mock('@/features/products/queries', () => {
  const brands = ['Apple', 'Samsung', 'Sony'];
  return {
    brandsSearchQueryOptions: (search: string) => ({
      queryKey: ['brands', 'search', search],
      queryFn: async () => brands,
      initialData: brands,
    }),
  };
});

const baseProduct: Product = { ..._base, brand: 'CircularTech', model: 'X100' };

describe('ProductTags', () => {
  beforeEach(() => {
    (useRouter as jest.Mock).mockReturnValue({
      push: jest.fn(),
      replace: jest.fn(),
      back: jest.fn(),
      setParams: jest.fn(),
    });
  });

  it('associates the amount comparison with the editable amount and offers the override beside it', async () => {
    const message = 'Four of these parts weigh more than the product.';
    await renderWithProviders(
      <ProductTags
        product={baseProduct}
        isComponent
        amountFeedback={{
          findings: [
            { rule: 'amount_exceeds_parent', field: 'amountInParent', severity: 'error', message },
          ],
          blocked: true,
          confirmed: false,
          confirmLabel: 'I checked the weight and amount',
          onConfirm: jest.fn(),
        }}
      />,
      { withDialog: true },
    );
    const input = screen.getByLabelText('Amount');
    expect(input.props['aria-invalid']).toBe(true);
    expect(
      queryAllHostsByProps({ nativeID: input.props.accessibilityDescribedBy })[0],
    ).toHaveTextContent(`Check the amount. ${message}`);
    expect(
      screen.getByRole('switch', { name: 'I checked the weight and amount' }),
    ).toBeOnTheScreen();
  });

  it('tracks a typed amount through correction and blur', async () => {
    const changed = jest.fn();
    await renderWithProviders(
      <MeasurementDraftChangeContext.Provider value={changed}>
        <ProductTags product={baseProduct} isComponent />
      </MeasurementDraftChangeContext.Provider>,
      { withDialog: true },
    );
    const amount = screen.getByLabelText('Amount');
    await fireEvent.changeText(amount, '2');
    await fireEvent.changeText(amount, '21');
    await fireEvent.changeText(amount, '1');
    await fireEvent(amount, 'blur');
    expect(changed.mock.calls).toEqual([
      ['amountInParent', true],
      ['amountInParent', true],
      ['amountInParent', false],
      ['amountInParent', false],
    ]);
  });

  it('renders brand and model chip values', async () => {
    await renderWithProviders(<ProductTags product={baseProduct} />, {
      withDialog: true,
    });
    expect(screen.getByText(BRAND_PATTERN)).toBeOnTheScreen();
    expect(screen.getByText(MODEL_PATTERN)).toBeOnTheScreen();
  });

  it('opens brand selection modal on brand chip press in editMode', async () => {
    await renderWithProviders(<ProductTags product={baseProduct} />, {
      withDialog: true,
    });
    await fireEvent.press(screen.getByText(BRAND_PATTERN));
    expect(screen.getByText('Select brand')).toBeOnTheScreen();
  });

  it('keeps brand and model as buttons in editMode', async () => {
    await renderWithProviders(<ProductTags product={baseProduct} />, {
      withDialog: true,
    });
    expect(screen.getByRole('button', { name: 'Brand: CircularTech' })).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Model: X100' })).toBeOnTheScreen();
  });

  it('calls onBrandChange when a brand chip is pressed in the modal', async () => {
    const onBrandChange = jest.fn();
    await renderWithProviders(<ProductTags product={baseProduct} onBrandChange={onBrandChange} />, {
      withDialog: true,
    });
    await fireEvent.press(screen.getByText(BRAND_PATTERN));
    await screen.findByText('Select brand');
    await fireEvent.press(screen.getByText('Samsung'));
    expect(onBrandChange).toHaveBeenCalledWith('Samsung');
  });

  it('shows a "+ new brand" chip when search text is not in the list', async () => {
    await renderWithProviders(<ProductTags product={baseProduct} />, {
      withDialog: true,
    });
    await fireEvent.press(screen.getByText(BRAND_PATTERN));
    await screen.findByText('Select brand');
    await fireEvent.changeText(
      screen.getByPlaceholderText('Search or type a brand…'),
      'MyNewBrand',
    );
    await screen.findByText('MyNewBrand');
  });

  it('calls onBrandChange with custom typed brand when new-brand chip is pressed', async () => {
    const onBrandChange = jest.fn();
    await renderWithProviders(<ProductTags product={baseProduct} onBrandChange={onBrandChange} />, {
      withDialog: true,
    });
    await fireEvent.press(screen.getByText(BRAND_PATTERN));
    await screen.findByText('Select brand');
    await fireEvent.changeText(
      screen.getByPlaceholderText('Search or type a brand…'),
      'MyNewBrand',
    );
    await screen.findByText('MyNewBrand');
    await fireEvent.press(screen.getByText('MyNewBrand'));
    expect(onBrandChange).toHaveBeenCalledWith('MyNewBrand');
  });

  it('opens model input dialog on model chip press in editMode', async () => {
    await renderWithProviders(<ProductTags product={baseProduct} />, {
      withDialog: true,
    });
    await fireEvent.press(screen.getByText(MODEL_PATTERN));
    expect(screen.getByText('Set model')).toBeOnTheScreen();
  });

  it('calls onModelChange with the new name when OK is pressed in the model dialog', async () => {
    const onModelChange = jest.fn();
    await renderWithProviders(<ProductTags product={baseProduct} onModelChange={onModelChange} />, {
      withDialog: true,
    });
    await fireEvent.press(screen.getByText(MODEL_PATTERN));
    await fireEvent.changeText(screen.getByPlaceholderText('Model name'), 'NewModel');
    await fireEvent.press(screen.getByText('OK'));
    expect(onModelChange).toHaveBeenCalledWith('NewModel');
  });

  it('renders an edit-pencil icon on both brand and model chips in editMode', async () => {
    await renderWithProviders(<ProductTags product={baseProduct} />, {
      withDialog: true,
    });
    expect(queryAllHostsByType('RNSVGSvgView')).toHaveLength(2);
  });

  it('renders Brand/Model/Amount chips when product is a component (isComponent=true)', async () => {
    const componentProduct = {
      ...baseProduct,
      brand: undefined,
      model: undefined,
    };
    await renderWithProviders(<ProductTags product={componentProduct} isComponent={true} />, {
      withDialog: true,
    });
    // isComponent relaxes brand/model from required (styling only; Chip has
    // no testable error signal) to optional; the fallback label still shows,
    // and the Amount chip (isComponent-only) renders alongside it.
    expect(screen.getAllByText('Not recorded').length).toBe(2);
    expect(screen.getByText('Amount')).toBeOnTheScreen();
  });
});

describe('AmountChip (isComponent=true)', () => {
  const componentProduct: Product = { ...baseProduct, amountInParent: 3 };

  it('does not render when isComponent is false', async () => {
    await renderWithProviders(<ProductTags product={componentProduct} isComponent={false} />, {
      withDialog: true,
    });
    expect(screen.queryByText('Amount')).toBeNull();
  });

  it('shows a text input with the current amount in edit mode', async () => {
    await renderWithProviders(<ProductTags product={componentProduct} isComponent={true} />, {
      withDialog: true,
    });
    expect(screen.getByDisplayValue('3')).toBeOnTheScreen();
  });

  it('commits once on blur with the final typed value, not once per keystroke', async () => {
    const onAmountChange = jest.fn();
    await renderWithProviders(
      <ProductTags product={componentProduct} isComponent={true} onAmountChange={onAmountChange} />,
      { withDialog: true },
    );
    const input = screen.getByDisplayValue('3');
    await fireEvent.changeText(input, '2');
    await fireEvent.changeText(input, '25');
    expect(onAmountChange).not.toHaveBeenCalled();
    await fireEvent(input, 'blur');
    expect(onAmountChange).toHaveBeenCalledTimes(1);
    expect(onAmountChange).toHaveBeenCalledWith(25);
  });

  it('commits on submitEditing (keyboard return) as well as blur', async () => {
    const onAmountChange = jest.fn();
    await renderWithProviders(
      <ProductTags product={componentProduct} isComponent={true} onAmountChange={onAmountChange} />,
      { withDialog: true },
    );
    const input = screen.getByDisplayValue('3');
    await fireEvent.changeText(input, '9');
    await fireEvent(input, 'submitEditing');
    expect(onAmountChange).toHaveBeenCalledTimes(1);
    expect(onAmountChange).toHaveBeenCalledWith(9);
  });

  it('strips non-numeric characters from text input, committed on blur', async () => {
    const onAmountChange = jest.fn();
    await renderWithProviders(
      <ProductTags product={componentProduct} isComponent={true} onAmountChange={onAmountChange} />,
      { withDialog: true },
    );
    const input = screen.getByDisplayValue('3');
    await fireEvent.changeText(input, '5abc');
    await fireEvent(input, 'blur');
    expect(onAmountChange).toHaveBeenCalledWith(5);
  });

  it('clamps value to 1000 on blur and exposes the valid range via accessibilityHint', async () => {
    const onAmountChange = jest.fn();
    await renderWithProviders(
      <ProductTags product={componentProduct} isComponent={true} onAmountChange={onAmountChange} />,
      { withDialog: true },
    );
    const input = screen.getByDisplayValue('3');
    expect(input.props.accessibilityHint).toMatch(AMOUNT_RANGE_HINT_PATTERN);
    await fireEvent.changeText(input, '99999');
    await fireEvent(input, 'blur');
    expect(onAmountChange).toHaveBeenCalledWith(1000);
  });

  it('resets to 1 on blur when input is empty', async () => {
    const onAmountChange = jest.fn();
    await renderWithProviders(
      <ProductTags product={componentProduct} isComponent={true} onAmountChange={onAmountChange} />,
      { withDialog: true },
    );
    const input = screen.getByDisplayValue('3');
    await fireEvent.changeText(input, '');
    await fireEvent(input, 'blur');
    expect(onAmountChange).toHaveBeenCalledWith(1);
  });

  it('calls onAmountChange with amount + 1 when increment is pressed', async () => {
    const onAmountChange = jest.fn();
    await renderWithProviders(
      <ProductTags product={componentProduct} isComponent={true} onAmountChange={onAmountChange} />,
      { withDialog: true },
    );
    await fireEvent.press(screen.getByLabelText('Increase amount'));
    expect(onAmountChange).toHaveBeenCalledWith(4);
  });

  it('calls onAmountChange with amount - 1 when decrement is pressed', async () => {
    const onAmountChange = jest.fn();
    await renderWithProviders(
      <ProductTags product={componentProduct} isComponent={true} onAmountChange={onAmountChange} />,
      { withDialog: true },
    );
    await fireEvent.press(screen.getByLabelText('Decrease amount'));
    expect(onAmountChange).toHaveBeenCalledWith(2);
  });

  it('decrement button is disabled when amount is 1', async () => {
    const product = { ...baseProduct, amountInParent: 1 };
    await renderWithProviders(<ProductTags product={product} isComponent={true} />, {
      withDialog: true,
    });
    expect(screen.getByLabelText('Decrease amount')).toBeDisabled();
  });

  it('increment button is disabled when amount is 1000', async () => {
    const product = { ...baseProduct, amountInParent: 1000 };
    await renderWithProviders(<ProductTags product={product} isComponent={true} />, {
      withDialog: true,
    });
    expect(screen.getByLabelText('Increase amount')).toBeDisabled();
  });

  // Typing then tapping +/- must step off what's currently on screen, not the
  // last *committed* amount, or the typed digits are discarded.
  it('increments from the typed draft, not the last committed amount, when pressed before blur', async () => {
    const onAmountChange = jest.fn();
    await renderWithProviders(
      <ProductTags product={componentProduct} isComponent={true} onAmountChange={onAmountChange} />,
      { withDialog: true },
    );
    await fireEvent.changeText(screen.getByDisplayValue('3'), '50');
    await fireEvent.press(screen.getByLabelText('Increase amount'));
    expect(onAmountChange).toHaveBeenCalledWith(51);
  });

  it('decrements from the typed draft, not the last committed amount, when pressed before blur', async () => {
    const onAmountChange = jest.fn();
    await renderWithProviders(
      <ProductTags product={componentProduct} isComponent={true} onAmountChange={onAmountChange} />,
      { withDialog: true },
    );
    await fireEvent.changeText(screen.getByDisplayValue('3'), '50');
    await fireEvent.press(screen.getByLabelText('Decrease amount'));
    expect(onAmountChange).toHaveBeenCalledWith(49);
  });
});

// Save must not drop AmountChip's uncommitted draft, so the save path flushes
// it: blur-before-press ordering is convention, not a contract, in RN. These
// exercise the flush contract directly (the channel saveAndExit uses; see
// useProductForm.test.tsx for the saveAndExit side of the contract) by
// invoking the registered flush WITHOUT ever firing a blur/submitEditing
// event on the input, simulating Save being pressed first.
describe('AmountChip draft flush (Save without blur)', () => {
  const componentProduct: Product = { ...baseProduct, amountInParent: 3 };

  it('flushes a typed-but-unblurred amount when Save invokes the registered flush, with no blur event', async () => {
    const onAmountChange = jest.fn();
    const flushRef: { current: (() => number | undefined) | null } = { current: null };
    await renderWithProviders(
      <AmountDraftFlushContext.Provider value={flushRef}>
        <ProductTags
          product={componentProduct}
          isComponent={true}
          onAmountChange={onAmountChange}
        />
      </AmountDraftFlushContext.Provider>,
      { withDialog: true },
    );
    await fireEvent.changeText(screen.getByDisplayValue('3'), '50');
    // No blur/submitEditing fired on the input; Save reaches the flush ref first.
    expect(onAmountChange).not.toHaveBeenCalled();

    let flushed: number | undefined;
    await act(() => {
      flushed = flushRef.current?.();
    });

    expect(flushed).toBe(50);
    expect(onAmountChange).not.toHaveBeenCalled();
  });

  // saveAndExit reads any number from the flush as "the form is dirty", so a
  // draft that resolves to the amount already stored would PATCH an untouched
  // entity.
  it('reports no change when the typed draft clamps back to the current amount', async () => {
    const onAmountChange = jest.fn();
    const flushRef: { current: (() => number | undefined) | null } = { current: null };
    await renderWithProviders(
      <AmountDraftFlushContext.Provider value={flushRef}>
        <ProductTags
          product={componentProduct}
          isComponent={true}
          onAmountChange={onAmountChange}
        />
      </AmountDraftFlushContext.Provider>,
      { withDialog: true },
    );
    await fireEvent.changeText(screen.getByDisplayValue('3'), '3');

    let flushed: number | undefined = 0;
    await act(() => {
      flushed = flushRef.current?.();
    });

    expect(flushed).toBeUndefined();
  });

  it('flush is a no-op when there is no pending draft (already blurred, or untouched)', async () => {
    const onAmountChange = jest.fn();
    const flushRef: { current: (() => number | undefined) | null } = { current: null };
    await renderWithProviders(
      <AmountDraftFlushContext.Provider value={flushRef}>
        <ProductTags
          product={componentProduct}
          isComponent={true}
          onAmountChange={onAmountChange}
        />
      </AmountDraftFlushContext.Provider>,
      { withDialog: true },
    );

    expect(flushRef.current?.()).toBeUndefined();
    expect(onAmountChange).not.toHaveBeenCalled();
  });
});

it('never marks a missing brand or model as required', async () => {
  // PRODUCT.md: an empty or unconfirmed field must never render as an error, a
  // warning, or a completeness penalty. Chip composes ", required" into its
  // accessible name when `error` is set, so the absence of that string is the
  // assertion: it checks the state a screen reader would announce rather than
  // the colour a sighted user would see.
  await renderWithProviders(
    <ProductTags product={{ ...baseProduct, brand: undefined, model: undefined }} />,
    { withDialog: true },
  );
  expect(screen.queryByLabelText(REQUIRED_LABEL_PATTERN)).toBeNull();
});
