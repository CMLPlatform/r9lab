import { describe, expect, it, jest } from '@jest/globals';
import { fireEvent, screen } from '@testing-library/react-native';
import { MassCheckNotice } from '@/components/product/detail/MassCheckNotice';
import { feedbackForField } from '@/components/product/detail/massFieldFeedback';
import type { InlineMassFinding } from '@/features/products/massCheck';
import { baseProduct, renderWithProviders } from '@/test-utils/index';

const heavier: InlineMassFinding = {
  rule: 'component_heavier_than_parent',
  severity: 'error',
  field: 'weight',
  message: '1,200 g is more than Otter desk fan as a whole (900 g).',
  suggestedG: 120,
};
const amount: InlineMassFinding = {
  ...heavier,
  field: 'amountInParent',
  rule: 'amount_exceeds_parent',
};
const component = { ...baseProduct, role: 'component' } as const;

describe('MassCheckNotice', () => {
  it('keeps one confirmation with the blocking field when both fields have findings', async () => {
    const onConfirm = jest.fn();
    const findings = [heavier, amount];
    const weight = feedbackForField('weight', findings, 'weight', component, onConfirm);
    expect(weight).toBeDefined();
    expect(
      feedbackForField('amountInParent', findings, 'weight', component, onConfirm)?.onConfirm,
    ).toBeUndefined();
    if (!weight) throw new Error('Expected weight feedback');
    await renderWithProviders(<MassCheckNotice descriptionId="weight-notice" {...weight} />);
    expect(screen.getByText('Check this weight.', { exact: false })).toBeOnTheScreen();
    expect(
      screen.getByText('Could the scale reading be 120 g?', { exact: false }),
    ).toBeOnTheScreen();
    expect(
      screen.getByText('Saves these values. The finding stays in the mass check.'),
    ).toBeOnTheScreen();
    await fireEvent.press(screen.getByRole('switch', { name: 'I checked the weight and amount' }));
    expect(onConfirm).toHaveBeenCalledWith(true);
  });

  it('waits for the parent before allowing a contributor to confirm the full comparison', () => {
    const pending: InlineMassFinding = {
      rule: 'parent_pending',
      field: 'amountInParent',
      severity: 'info',
      message: 'Loading the parent.',
    };
    expect(
      feedbackForField('weight', [heavier, pending], 'weight', component, jest.fn())?.onConfirm,
    ).toBeUndefined();
  });

  it('keeps an informational finding descriptive and offers no override', () => {
    const note: InlineMassFinding = { ...heavier, severity: 'info' };
    const weight = feedbackForField('weight', [note], undefined, component, jest.fn());
    expect(weight).toMatchObject({ blocked: false, onConfirm: undefined });
    expect(feedbackForField('amountInParent', [note], undefined, component)).toBeUndefined();
  });
});
