import { describe, expect, it, jest } from '@jest/globals';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react-native';
import { HttpResponse, http } from 'msw';
import ProductRepairReuse from '@/components/product/detail/ProductRepairReuse';
import { API_URL } from '@/config';
import { baseProduct, renderWithProviders, server } from '@/test-utils/index';
import type { ApiIfixitGuides, ApiOpenRepairOutcomes } from '@/types/api';

// Fictional examples shaped like the two repair endpoint responses.
const GUIDES: ApiIfixitGuides = {
  query: 'Example Kettle 3000',
  search_url: 'https://www.ifixit.com/Search?query=Example+Kettle+3000',
  status: 'available',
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
};

const OUTCOMES: ApiOpenRepairOutcomes = {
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
};

const UNAVAILABLE: ApiIfixitGuides = { ...GUIDES, status: 'unavailable', guides: [] };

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

function serveGuides(body: ApiIfixitGuides | null, status = 200) {
  server.use(
    http.get(`${API_URL}/products/:id/repair-guides`, () => HttpResponse.json(body, { status })),
  );
}

function serveOutcomes(body: ApiOpenRepairOutcomes | null, status = 200) {
  server.use(
    http.get(`${API_URL}/products/:id/repair-outcomes`, () => HttpResponse.json(body, { status })),
  );
}

function serveBoth() {
  serveGuides(GUIDES);
  serveOutcomes(OUTCOMES);
}

describe('ProductRepairReuse', () => {
  it('links each guide and names both sources and licences', async () => {
    serveBoth();
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

    const ifixit = await screen.findByTestId('repair-ifixit');
    expect(await within(ifixit).findByText(GUIDE_TITLE)).toBeTruthy();
    expect(within(ifixit).getByText('By Ada Example · Moderate')).toBeTruthy();
    expect(within(ifixit).getByText(SEARCH_LINK)).toBeTruthy();
    expect(within(ifixit).getByText(IFIXIT_LICENCE)).toBeTruthy();

    const outcomes = await screen.findByTestId('repair-open-repair');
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
    serveBoth();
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
    await screen.findByText(GUIDE_TITLE);
    const tree = JSON.stringify(screen.toJSON());
    expect(tree.match(/"role":"list"/g)).toHaveLength(2);
    expect(tree.match(/"role":"listitem"/g)).toHaveLength(2);
  });

  it('keeps the search link when iFixit could not be reached', async () => {
    serveGuides(UNAVAILABLE);
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

    expect(await screen.findByText(IFIXIT_DOWN)).toBeTruthy();
    expect(screen.getByText(ANY_SEARCH_LINK)).toBeTruthy();
    expect(screen.queryByTestId('repair-open-repair')).toBeNull();
  });

  it('keeps the search link when no guides match the recorded device', async () => {
    serveGuides({ ...GUIDES, guides: [] });
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

    expect(
      await screen.findByText('No matching iFixit guides for “Example Kettle 3000”.'),
    ).toBeTruthy();
    expect(screen.getByText(SEARCH_LINK)).toBeTruthy();
  });

  it('loads repair information on reconnect instead of showing an indefinite loading state', async () => {
    onlineManager.setOnline(false);
    try {
      serveBoth();
      await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

      expect(screen.getByText('iFixit guides will load when you’re back online.')).toBeTruthy();
      await act(async () => onlineManager.setOnline(true));
      expect(await screen.findByText(GUIDE_TITLE)).toBeTruthy();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it('lets readers retry iFixit without hiding the repair outcomes', async () => {
    serveGuides(UNAVAILABLE);
    serveOutcomes(OUTCOMES);
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);
    expect(await screen.findByText(IFIXIT_DOWN)).toBeTruthy();

    serveGuides(null, 503);
    await fireEvent.press(screen.getByRole('button', { name: 'Retry iFixit' }));
    expect(screen.getByTestId('repair-open-repair')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId('repair-guides-status')).toHaveTextContent(
        'Could not reload iFixit guides. Try again.',
      ),
    );

    serveGuides(GUIDES);
    await fireEvent.press(screen.getByRole('button', { name: 'Retry iFixit' }));
    expect(await screen.findByText(GUIDE_TITLE)).toBeTruthy();
    expect(screen.getByTestId('repair-guides-status')).toHaveTextContent(
      'Found 1 matching iFixit guide.',
    );
    expect(screen.getByTestId('repair-open-repair')).toBeTruthy();
  });

  it('loads the repair outcomes without waiting for the guides request', async () => {
    serveOutcomes(OUTCOMES);
    const { promise, resolve } = Promise.withResolvers<Response>();
    server.use(http.get(`${API_URL}/products/:id/repair-guides`, () => promise));
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

    try {
      expect(await screen.findByTestId('repair-open-repair')).toBeTruthy();
      expect(screen.getByText('Loading iFixit guides…')).toBeTruthy();
    } finally {
      resolve(HttpResponse.json(GUIDES));
    }
    expect(await screen.findByText(GUIDE_TITLE)).toBeTruthy();
  });

  it('shows only the direct search link when the live lookup is not configured', async () => {
    jest.useFakeTimers();
    try {
      const lookup = jest.fn(() =>
        HttpResponse.json({ ...GUIDES, status: 'link_only', guides: [] }),
      );
      server.use(http.get(`${API_URL}/products/:id/repair-guides`, lookup));
      await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

      expect(await screen.findByText(SEARCH_LINK)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Retry iFixit' })).toBeNull();
      await act(async () => jest.advanceTimersByTimeAsync(61_000));
      expect(lookup).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the guides visible and offers a separate retry if loading repair outcomes fails', async () => {
    serveGuides(GUIDES);
    serveOutcomes(null, 503);
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

    expect(await screen.findByText(GUIDE_TITLE)).toBeTruthy();
    expect(await screen.findByText('Could not load repair outcomes.')).toBeTruthy();
    serveOutcomes(OUTCOMES);
    await fireEvent.press(screen.getByRole('button', { name: 'Retry repair outcomes' }));
    expect(await screen.findByTestId('repair-open-repair')).toBeTruthy();
    expect(screen.getByText(GUIDE_TITLE)).toBeTruthy();
  });

  it('refetches partial results when the provider backoff ends', async () => {
    jest.useFakeTimers();
    try {
      serveGuides(UNAVAILABLE);
      serveOutcomes(OUTCOMES);
      await renderWithProviders(<ProductRepairReuse product={baseProduct} />);
      expect(await screen.findByText(IFIXIT_DOWN)).toBeTruthy();

      serveBoth();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(61_000);
      });
      expect(await screen.findByText(GUIDE_TITLE)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Retry iFixit' })).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('discards the previous guide list at expiry even if the refresh fails', async () => {
    jest.useFakeTimers();
    try {
      serveBoth();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });
      await renderWithProviders(
        <QueryClientProvider client={queryClient}>
          <ProductRepairReuse product={baseProduct} />
        </QueryClientProvider>,
      );
      expect(await screen.findByText(GUIDE_TITLE)).toBeTruthy();
      const refresh = jest.fn(() => HttpResponse.json(null, { status: 503 }));
      server.use(http.get(`${API_URL}/products/:id/repair-guides`, refresh));

      await act(async () => jest.advanceTimersByTimeAsync(59 * 60_000));
      expect(screen.getByText(GUIDE_TITLE)).toBeTruthy();
      expect(refresh).not.toHaveBeenCalled();
      await act(async () => jest.advanceTimersByTimeAsync(60_000));

      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
      expect(screen.queryByText(GUIDE_TITLE)).toBeNull();
      expect(
        queryClient.getQueryData(['repairGuides', baseProduct.id, baseProduct.version]),
      ).toEqual(UNAVAILABLE);
      expect(screen.getByText(SEARCH_LINK)).toBeTruthy();
      expect(screen.getByTestId('repair-open-repair')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Retry iFixit' })).toBeEnabled();
      await act(async () => jest.advanceTimersByTimeAsync(61_000));
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('says nothing matched without assuming fields are missing', async () => {
    serveGuides(null);
    serveOutcomes(null);
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

    expect(await screen.findByText(NOTHING_MATCHED)).toBeTruthy();
  });

  it('shows a retryable error when the request fails', async () => {
    serveGuides(null, 503);
    await renderWithProviders(<ProductRepairReuse product={baseProduct} />);

    expect(await screen.findByText('Could not load iFixit guides.')).toBeTruthy();
  });
});
