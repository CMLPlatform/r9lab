import { describe, expect, it } from '@jest/globals';
import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, screen } from '@testing-library/react-native';
import { HttpResponse, http } from 'msw';
import { MassCheckSummary } from '@/components/product/detail/MassCheckSummary';
import { API_URL } from '@/config';
import { renderWithProviders } from '@/test-utils/index';
import { server } from '@/test-utils/server';
import type { ApiMassCheck, ApiMassFinding } from '@/types/api';

const finding = (overrides: Partial<ApiMassFinding>): ApiMassFinding => ({
  rule: 'component_heavier_than_parent',
  severity: 'error',
  category: 'mass',
  node_id: 12,
  node_name: 'Base',
  message: '1,200 g is more than its parent, Otter desk fan (500 g).',
  recorded_g: 1200,
  reference_g: 500,
  suggested_g: 120,
  confirmed: false,
  ...overrides,
});

const respond = (check: ApiMassCheck) =>
  server.use(http.get(`${API_URL}/products/10/mass-check`, () => HttpResponse.json(check)));

// The severity leads the line, so the finding's message is matched as its tail.
const FINDING_LINES = /^(Impossible|Check|Note).*: Base #/;
const UNCHECKED_READING = /Unchecked reading/;
const IMPOSSIBLE_LINE = /^Impossible: Base #12. 1,200 g is more than its parent/;

describe('MassCheckSummary', () => {
  it('gives the recorded mass, the parts sum and the gap, then the failing checks', async () => {
    respond({
      product_id: 10,
      recorded_g: 500,
      parts_g: 481,
      parts_missing: 0,
      gap_g: 19,
      findings: [
        finding({}),
        finding({ rule: 'leaf_without_material', severity: 'info', category: 'record' }),
      ],
    });
    await renderWithProviders(<MassCheckSummary productId={10} />);

    expect(
      await screen.findByText('Recorded 500 g. Parts total 481 g, 19 g not accounted for.'),
    ).toBeOnTheScreen();
    expect(screen.getByText(IMPOSSIBLE_LINE)).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Show 1 note' })).toBeOnTheScreen();
  });

  it('puts unchecked errors first and lets readers reveal and collapse the full list', async () => {
    respond({
      product_id: 10,
      recorded_g: 500,
      parts_g: 520,
      parts_missing: 0,
      gap_g: -20,
      findings: [
        finding({ node_id: 1, severity: 'error', confirmed: true, message: 'Checked reading' }),
        ...Array.from({ length: 6 }, (_, index) =>
          finding({ node_id: index + 2, severity: 'warning', message: `Warning ${index + 1}` }),
        ),
        finding({ node_id: 8, message: 'Unchecked reading' }),
        finding({ node_id: 9, severity: 'info', message: 'Recorded note' }),
      ],
    });
    await renderWithProviders(<MassCheckSummary productId={10} />);

    const show = await screen.findByRole('button', { name: 'Show 3 more findings' });
    expect(screen.getAllByText(FINDING_LINES)[0]).toHaveTextContent(UNCHECKED_READING);
    expect(screen.getAllByText(FINDING_LINES)).toHaveLength(6);
    expect(screen.queryByText('Recorded note', { exact: false })).toBeNull();

    await fireEvent.press(show);
    expect(screen.getAllByText(FINDING_LINES)).toHaveLength(9);
    expect(screen.getByText('Recorded note', { exact: false })).toBeOnTheScreen();

    await fireEvent.press(screen.getByRole('button', { name: 'Show fewer findings' }));
    expect(screen.getAllByText(FINDING_LINES)).toHaveLength(6);
  });

  it('does not imply a comparison when no component weights were recorded', async () => {
    respond({
      product_id: 10,
      recorded_g: 500,
      parts_g: 0,
      parts_missing: 2,
      gap_g: 500,
      findings: [],
    });
    await renderWithProviders(<MassCheckSummary productId={10} />);

    expect(
      await screen.findByText('Recorded 500 g. Partial parts total 0 g. 2 parts have no weight.'),
    ).toBeOnTheScreen();
    expect(screen.queryByText('No issues found in the weights checked.')).toBeNull();
  });

  it('reports the weighed subtotal without treating the difference as missing mass', async () => {
    respond({
      product_id: 10,
      recorded_g: 500,
      parts_g: 120,
      parts_missing: 1,
      gap_g: 380,
      findings: [],
    });
    await renderWithProviders(<MassCheckSummary productId={10} />);

    expect(
      await screen.findByText('Recorded 500 g. Partial parts total 120 g. 1 part has no weight.'),
    ).toBeOnTheScreen();
    expect(screen.queryByText('No issues found in the weights checked.')).toBeNull();
  });

  it('reports an excess that is already measurable from only part of the tree', async () => {
    respond({
      product_id: 10,
      recorded_g: 50,
      parts_g: 60,
      parts_missing: 2,
      gap_g: -10,
      findings: [],
    });
    await renderWithProviders(<MassCheckSummary productId={10} />);
    expect(
      await screen.findByText(
        'Recorded 50 g. Partial parts total 60 g, already 10 g more than recorded. 2 parts have no weight.',
      ),
    ).toBeOnTheScreen();
  });

  it.each([0, 45])(
    'shows the %i g partial subtotal when the product has no weight for comparison',
    async (subtotal) => {
      respond({
        product_id: 10,
        recorded_g: null,
        parts_g: subtotal,
        parts_missing: 2,
        gap_g: null,
        findings: [],
      });
      await renderWithProviders(<MassCheckSummary productId={10} />);
      expect(
        await screen.findByText(
          `No product weight recorded. Partial parts total ${subtotal} g. 2 parts have no weight.`,
        ),
      ).toBeOnTheScreen();
      expect(screen.queryByText('No issues found in the weights checked.')).toBeNull();
    },
  );

  it('identifies namesake components by their record numbers and leaves the current record in place', async () => {
    respond({
      product_id: 10,
      recorded_g: 50,
      parts_g: 60,
      parts_missing: 0,
      gap_g: -10,
      findings: [
        finding({ node_id: 10, node_name: 'Desk fan', message: 'Check the total.' }),
        finding({ node_id: 12, node_name: 'Base' }),
        finding({ node_id: 13, node_name: 'Base' }),
      ],
    });
    await renderWithProviders(<MassCheckSummary productId={10} />);
    expect(await screen.findByLabelText('Base, component 12')).toHaveTextContent('Base #12');
    expect(screen.getByLabelText('Base, component 13')).toHaveTextContent('Base #13');
    expect(screen.queryByLabelText('Desk fan, component 10')).toBeNull();
  });

  it('reports an offline pause and checks the weights after reconnecting', async () => {
    onlineManager.setOnline(false);
    try {
      respond({
        product_id: 10,
        recorded_g: 500,
        parts_g: 500,
        parts_missing: 0,
        gap_g: 0,
        findings: [],
      });
      await renderWithProviders(<MassCheckSummary productId={10} />);

      expect(screen.getByText('Mass check will run when you’re back online.')).toBeOnTheScreen();
      await act(async () => onlineManager.setOnline(true));
      expect(await screen.findByText('No issues found in the weights checked.')).toBeOnTheScreen();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('offers a retry when the report cannot load', async () => {
    server.use(
      http.get(`${API_URL}/products/10/mass-check`, () => new HttpResponse(null, { status: 503 })),
    );
    await renderWithProviders(<MassCheckSummary productId={10} />);

    const retry = await screen.findByRole('button', { name: 'Retry mass check' });
    respond({
      product_id: 10,
      recorded_g: 500,
      parts_g: 500,
      parts_missing: 0,
      gap_g: 0,
      findings: [],
    });
    await fireEvent.press(retry);
    expect(await screen.findByText('No issues found in the weights checked.')).toBeOnTheScreen();
  });

  it('says so when measured parts and a recorded weight were checked', async () => {
    respond({
      product_id: 10,
      recorded_g: 500,
      parts_g: 490,
      parts_missing: 0,
      gap_g: 10,
      findings: [],
    });
    await renderWithProviders(<MassCheckSummary productId={10} />);

    expect(await screen.findByText('No issues found in the weights checked.')).toBeOnTheScreen();
  });
});
