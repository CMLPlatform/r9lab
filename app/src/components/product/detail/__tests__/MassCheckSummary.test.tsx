import { describe, expect, it } from '@jest/globals';
import { screen } from '@testing-library/react-native';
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
const IMPOSSIBLE_LINE = /^Impossible: 1,200 g is more than its parent/;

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
      await screen.findByText('Recorded 500 g; parts add up to 481 g, 19 g not accounted for.'),
    ).toBeOnTheScreen();
    expect(screen.getByText(IMPOSSIBLE_LINE)).toBeOnTheScreen();
    expect(screen.getByText('1 note on names, materials or missing weights.')).toBeOnTheScreen();
  });

  it('says so when nothing contradicts', async () => {
    respond({
      product_id: 10,
      recorded_g: 500,
      parts_g: 490,
      parts_missing: 0,
      gap_g: 10,
      findings: [],
    });
    await renderWithProviders(<MassCheckSummary productId={10} />);

    expect(
      await screen.findByText('No weight in this product contradicts another.'),
    ).toBeOnTheScreen();
  });
});
