import { describe, expect, it, jest } from '@jest/globals';
import { fireEvent, screen } from '@testing-library/react-native';
import { MassCheckNotice } from '@/components/product/detail/MassCheckNotice';
import type { InlineMassFinding } from '@/features/products/massCheck';
import { renderWithProviders } from '@/test-utils/index';

const heavier: InlineMassFinding = {
  rule: 'component_heavier_than_parent',
  severity: 'error',
  field: 'weight',
  message: '1,200 g is more than Otter desk fan as a whole (900 g).',
  suggestedG: 120,
};

const ERROR_LEAD = /Check this weight\./;
const SLIP_HINT = /120 g would fit: a decimal slip\?/;

describe('MassCheckNotice', () => {
  it('renders nothing without findings', async () => {
    await renderWithProviders(<MassCheckNotice findings={[]} confirmed={false} />);
    expect(screen.queryByTestId('mass-check-notice')).toBeNull();
  });

  it('says the severity in words, offers the slip and records a confirmation', async () => {
    const onConfirm = jest.fn();
    await renderWithProviders(
      <MassCheckNotice findings={[heavier]} confirmed={false} onConfirm={onConfirm} />,
    );

    expect(screen.getByText(ERROR_LEAD)).toBeOnTheScreen();
    expect(screen.getByText(SLIP_HINT)).toBeOnTheScreen();
    await fireEvent.press(screen.getByLabelText('This weight is right'));
    expect(onConfirm).toHaveBeenCalledWith(true);
  });

  it('asks the contributor to confirm both values for an amount finding', async () => {
    const onConfirm = jest.fn();
    const amountFinding: InlineMassFinding = {
      rule: 'amount_exceeds_parent',
      field: 'amountInParent',
      severity: 'error',
      message: '4 × 30 g is 120 g, more than Otter desk fan (100 g).',
    };
    await renderWithProviders(
      <MassCheckNotice findings={[amountFinding]} confirmed={false} onConfirm={onConfirm} />,
    );

    expect(screen.getByText('Check the amount or weight.', { exact: false })).toBeOnTheScreen();
    await fireEvent.press(screen.getByLabelText('The weight and amount are right'));
    expect(onConfirm).toHaveBeenCalledWith(true);
  });

  it('shows no switch outside edit mode', async () => {
    await renderWithProviders(<MassCheckNotice findings={[heavier]} confirmed={false} />);
    expect(screen.queryByLabelText('This weight is right')).toBeNull();
  });
});
