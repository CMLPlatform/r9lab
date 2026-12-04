import { describe, expect, it, jest } from '@jest/globals';
import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react-native';
import { HttpResponse, http } from 'msw';
import ProductRepairReuse from '@/components/product/detail/ProductRepairReuse';
import { API_URL } from '@/config';
import { baseProduct, renderWithProviders, server } from '@/test-utils/index';
import type { ApiRepairResources } from '@/types/api';

// Fictional: shaped like GET /products/{id}/repair-resources, not taken from either source.
const RESOURCES: ApiRepairResources = {
  ifixit: {
    query: 'Example Kettle 3000',
    search_url: 'https://www.ifixit.com/Search?query=Example+Kettle+3000',
    available: true,
    guides: [
      {
        title: 'Example Kettle 3000 Switch Replacement',
        url: 'https://www.ifixit.com/Guide/Example/101',
        author: 'Ada Example',
        difficulty: 'Moderate',
        device: 'Example Kettle 3000',
      },
    ],
    source: {
      name: 'iFixit',
      publisher: 'iFixit and the guide authors',
      url: 'https://www.ifixit.com',
      licence: 'CC BY-NC-SA 3.0',
      licence_url: 'https://creativecommons.org/licenses/by-nc-sa/3.0/',
      version: null,
    },
  },
  open_repair: {
    category: 'Kettle',
    records: 200,
    fixed: 90,
    repairable: 30,
    end_of_life: 70,
    top_barriers: [{ label: 'Spare parts not available', count: 12 }],
    faults: null,
    source: {
      name: 'Open Repair Data',
      publisher: 'Open Repair Alliance',
      url: 'https://openrepair.org/open-data/downloads/',
      licence: 'CC BY-SA 4.0',
      licence_url: 'https://creativecommons.org/licenses/by-sa/4.0/',
      version: 'ORDS v0.3, example release',
    },
  },
};

// Patterns, not strings: these sit in text nodes beside links and hidden hints.
const GUIDE_TITLE = /Example Kettle 3000 Switch Replacement/;
const SEARCH_LINK = /Search iFixit for “Example Kettle 3000”/;
const IFIXIT_LICENCE = /CC BY-NC-SA 3.0/;
const CATEGORY_LINE = /Open Repair category “Kettle”/;
const ORDS_LICENCE = /CC BY-SA 4.0/;
const NOT_THIS_RECORD = /It is not part of this record/;
const IFIXIT_DOWN = /iFixit could not be reached just now/;
const ANY_SEARCH_LINK = /Search iFixit for/;
const NOTHING_MATCHED = /No repair information matched this record/;
const DERIVED_COUNTS = /Counts computed by R9lab from/;

function serve(body: ApiRepairResources | null, status = 200) {
  server.use(
    http.get(`${API_URL}/products/:id/repair-resources`, () =>
      body ? HttpResponse.json(body) : HttpResponse.json({ detail: 'down' }, { status }),
    ),
  );
}

describe('ProductRepairReuse', () => {
  it('links each guide and names both sources and licences', async () => {
    serve(RESOURCES);
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

    const ifixit = await screen.findByTestId('repair-ifixit');
    expect(within(ifixit).getByText(GUIDE_TITLE)).toBeTruthy();
    expect(within(ifixit).getByText('By Ada Example · Moderate')).toBeTruthy();
    expect(within(ifixit).getByText(SEARCH_LINK)).toBeTruthy();
    expect(within(ifixit).getByText(IFIXIT_LICENCE)).toBeTruthy();

    const outcomes = screen.getByTestId('repair-open-repair');
    expect(within(outcomes).getByText(CATEGORY_LINE)).toBeTruthy();
    expect(within(outcomes).getByText('45%')).toBeTruthy();
    expect(within(outcomes).getByText('35%')).toBeTruthy();
    expect(within(outcomes).getByText('Unknown outcome')).toBeTruthy();
    expect(within(outcomes).getByText('5%')).toBeTruthy();
    expect(within(outcomes).getByText('Spare parts not available')).toBeTruthy();
    expect(within(outcomes).getByText(ORDS_LICENCE)).toBeTruthy();
    expect(within(outcomes).getByText(DERIVED_COUNTS)).toBeTruthy();
    expect(screen.getByText(NOT_THIS_RECORD)).toBeTruthy();
  });

  it('nests the list titles under their block headings and exposes the rows as lists', async () => {
    serve(RESOURCES);
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

    const outcomes = await screen.findByTestId('repair-open-repair');
    expect(
      within(outcomes).getByRole('header', { name: 'Repairs of this type at repair events' }).props[
        'aria-level'
      ],
    ).toBe(3);
    expect(
      within(outcomes).getByRole('header', { name: 'Reasons given most often for end of life' })
        .props['aria-level'],
    ).toBe(4);
    // Read from the rendered tree: the role queries only match accessible elements.
    const tree = JSON.stringify(screen.toJSON());
    expect(tree.match(/"role":"list"/g)).toHaveLength(2);
    expect(tree.match(/"role":"listitem"/g)).toHaveLength(2);
  });

  it('keeps the search link when iFixit could not be reached', async () => {
    serve({
      ...RESOURCES,
      ifixit: {
        ...(RESOURCES.ifixit as NonNullable<ApiRepairResources['ifixit']>),
        available: false,
        guides: [],
      },
      open_repair: null,
    });
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

    expect(await screen.findByText(IFIXIT_DOWN)).toBeTruthy();
    expect(screen.getByText(ANY_SEARCH_LINK)).toBeTruthy();
    expect(screen.queryByTestId('repair-open-repair')).toBeNull();
  });

  it('keeps the search link when no guides match the recorded device', async () => {
    serve({
      ...RESOURCES,
      ifixit: {
        ...(RESOURCES.ifixit as NonNullable<ApiRepairResources['ifixit']>),
        guides: [],
      },
    });
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

    expect(
      await screen.findByText('No matching iFixit guides for “Example Kettle 3000”.'),
    ).toBeTruthy();
    expect(screen.getByText(SEARCH_LINK)).toBeTruthy();
  });

  it('loads repair information on reconnect instead of showing an indefinite loading state', async () => {
    onlineManager.setOnline(false);
    try {
      serve(RESOURCES);
      await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

      expect(
        screen.getByText('Repair information will load when you’re back online.'),
      ).toBeTruthy();
      await act(async () => onlineManager.setOnline(true));
      expect(await screen.findByText(GUIDE_TITLE)).toBeTruthy();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('lets readers retry iFixit without hiding the repair outcomes', async () => {
    serve({
      ...RESOURCES,
      ifixit: {
        ...(RESOURCES.ifixit as NonNullable<ApiRepairResources['ifixit']>),
        available: false,
        guides: [],
      },
    });
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);
    expect(await screen.findByText(IFIXIT_DOWN)).toBeTruthy();

    serve(null, 503);
    await fireEvent.press(screen.getByRole('button', { name: 'Retry iFixit' }));
    expect(screen.getByTestId('repair-open-repair')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry iFixit' })).toBeEnabled());

    serve(RESOURCES);
    await fireEvent.press(screen.getByRole('button', { name: 'Retry iFixit' }));
    expect(await screen.findByText(GUIDE_TITLE)).toBeTruthy();
    expect(screen.getByTestId('repair-open-repair')).toBeTruthy();
  });

  it('refetches partial results when the provider backoff ends', async () => {
    jest.useFakeTimers();
    try {
      serve({
        ...RESOURCES,
        ifixit: {
          ...(RESOURCES.ifixit as NonNullable<ApiRepairResources['ifixit']>),
          available: false,
          guides: [],
        },
      });
      await renderWithProviders(<ProductRepairReuse product={baseProduct} />);
      expect(await screen.findByText(IFIXIT_DOWN)).toBeTruthy();

      serve(RESOURCES);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(61_000);
      });
      expect(await screen.findByText(GUIDE_TITLE)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Retry iFixit' })).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('says nothing matched without assuming fields are missing', async () => {
    serve({ ifixit: null, open_repair: null });
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

    expect(await screen.findByText(NOTHING_MATCHED)).toBeTruthy();
  });

  it('shows a retryable error when the request fails', async () => {
    serve(null, 503);
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

    expect(await screen.findByText("Couldn't load repair information")).toBeTruthy();
  });
});
