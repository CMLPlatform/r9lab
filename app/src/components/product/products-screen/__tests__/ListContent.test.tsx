import { act, fireEvent, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import {
  ProductsHeaderFade,
  ProductsListContent,
} from '@/components/product/products-screen/ListContent';
import { PRODUCTS_FAB_EDGE_GAP } from '@/components/product/products-screen/shared';
import { MIN_TAP_TARGET } from '@/constants';
import {
  baseProduct,
  getHostByType,
  mockPlatform,
  queryAllHostsByType,
  renderWithProviders,
  restorePlatform,
} from '@/test-utils/index';
import type { Product } from '@/types/Product';

function renderList({
  isFetchingNextPage = false,
  hasNextPage = false,
  onRefresh = jest.fn(),
  onFetchNextPage = jest.fn(),
  products = [baseProduct],
  total = 1,
  isLoading = false,
  numColumns = 1,
  isFiltered = false,
  searchQuery = '',
  hasError = false,
  creationState = 'verified',
}: {
  isFetchingNextPage?: boolean;
  hasNextPage?: boolean;
  onRefresh?: () => Promise<unknown>;
  onFetchNextPage?: () => void;
  products?: Product[];
  total?: number;
  isLoading?: boolean;
  numColumns?: number;
  isFiltered?: boolean;
  searchQuery?: string;
  hasError?: boolean;
  creationState?: 'verified' | 'unverified' | 'guest';
} = {}) {
  return renderWithProviders(
    <ProductsListContent
      numColumns={numColumns}
      products={products}
      filterMode="all"
      isLoading={isLoading}
      isFetchingNextPage={isFetchingNextPage}
      slowLoading={false}
      total={total}
      hasNextPage={hasNextPage}
      searchQuery={searchQuery}
      isFiltered={isFiltered}
      creationState={creationState}
      hasError={hasError}
      onScroll={undefined}
      onRefresh={onRefresh}
      onFetchNextPage={onFetchNextPage}
    />,
  );
}

describe('ProductsListContent skeleton handoff', () => {
  it('fades the product list in rather than hard-cutting from the skeletons', async () => {
    const { getByTestId } = await renderList();
    // The skeleton branch renders a different tree entirely, so without this the
    // swap is eight grey cards replaced by eight real ones in a single frame.
    // The fade lives on a flex-1 wrapper, not on Animated.FlatList; reanimated's
    // web layout-animation path crashes on FlatList hosts in the web export
    // (its own source warns "wrap your component with an animated view and
    // apply the layout animation on the wrapper" for exactly this reason).
    expect(getByTestId('products-list-fade').props.entering).toBeDefined();
    expect(getHostByType('RCTScrollView')).toBeTruthy();
  });

  // Guards against the crash above: `entering`/`layout` must never land
  // directly on the virtualized FlatList itself, only on the wrapper.
  it('never applies a layout animation to the FlatList itself', async () => {
    await renderList();

    const list = getHostByType('RCTScrollView');
    expect(list.props.entering).toBeUndefined();
    expect(list.props.layout).toBeUndefined();
  });
});

// RefreshControl's props stay on the element the list holds: the host it renders
// (RCTRefreshControl) carries only children, so there is no handler to fire on.
function refreshControl() {
  const list = getHostByType('RCTScrollView');
  const { refreshControl: control } = list.props as {
    refreshControl: { props: { refreshing: boolean; onRefresh: () => void } };
  };
  return control.props;
}

describe('ProductsListContent empty state with filters', () => {
  it('says the filters match nothing instead of inviting a first product', async () => {
    await renderList({ products: [], total: 0, isFiltered: true });
    expect(screen.getByText('No products match these filters.')).toBeOnTheScreen();
    expect(screen.queryByText('No products yet. Tap the ', { exact: false })).toBeNull();
  });

  it('distinguishes a combined empty result', async () => {
    await renderList({
      products: [],
      total: 0,
      searchQuery: 'VX430',
      isFiltered: true,
    });
    expect(screen.getByText('No products match this search and these filters.')).toBeOnTheScreen();
  });

  it('suggests a brand or model when search alone has no results', async () => {
    await renderList({ products: [], total: 0, searchQuery: 'VX430' });
    expect(screen.getByText('Try a brand or model number.')).toBeOnTheScreen();
  });
});

describe('ProductsListContent loading skeleton', () => {
  it('lays the skeleton cards out in the same column grid as the loaded list', async () => {
    await renderList({ numColumns: 3, products: [], total: 0, isLoading: true });
    // Each skeleton sits in a one-third-width cell, as each loaded card does.
    const cells = queryAllHostsByType('View').filter(
      (view) => StyleSheet.flatten(view.props.style)?.width === `${100 / 3}%`,
    );
    expect(cells).toHaveLength(8);
    // Named and busy for assistive tech, not eight silent grey cards.
    expect(screen.getByRole('progressbar', { name: 'Loading products' })).toBeOnTheScreen();
  });
});

describe('ProductsListContent first render', () => {
  afterEach(() => restorePlatform());

  const manyProducts = Array.from({ length: 24 }, (_, index) => ({
    ...baseProduct,
    id: index + 1,
    name: `Product ${index + 1}`,
  }));

  function renderedCells(numColumns: number) {
    return queryAllHostsByType('View').filter(
      (view) => StyleSheet.flatten(view.props.style)?.width === `${100 / numColumns}%`,
    );
  }

  // A full page is 24 cards; the first frame only needs the rows that fit on screen.
  it('renders only the first few rows of a full page up front', async () => {
    await renderList({ numColumns: 2, products: manyProducts, total: 24 });
    expect(renderedCells(2)).toHaveLength(2 * 4);
  });

  it('clips off-screen cards on native only', async () => {
    await renderList({ products: manyProducts, total: 24 });
    expect(getHostByType('RCTScrollView').props.removeClippedSubviews).toBe(true);
  });

  it('leaves off-screen cards in the DOM on web', async () => {
    mockPlatform('web');
    await renderList({ products: manyProducts, total: 24 });
    expect(getHostByType('RCTScrollView').props.removeClippedSubviews).toBeFalsy();
  });
});

describe('ProductsListContent pull-to-refresh', () => {
  it('does not spin the pull-to-refresh control for a background refetch', async () => {
    // isFetchingNextPage must never drive the pull-to-refresh spinner; only a
    // user-initiated pull (handled below) may.
    await renderList({ isFetchingNextPage: true });

    expect(refreshControl().refreshing).toBe(false);
  });

  it('spins the pull-to-refresh control only while a user-initiated refresh is in flight', async () => {
    let resolveRefresh: () => void = () => {};
    const onRefresh = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    await renderList({ onRefresh });

    expect(refreshControl().refreshing).toBe(false);

    await act(async () => {
      refreshControl().onRefresh();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(refreshControl().refreshing).toBe(true);

    await act(async () => {
      resolveRefresh();
    });
    expect(refreshControl().refreshing).toBe(false);
  });
});

describe('ProductsListContent infinite scroll', () => {
  it('wires onEndReached to fetch the next page when more results exist', async () => {
    const onFetchNextPage = jest.fn();
    await renderList({ hasNextPage: true, onFetchNextPage });

    const list = getHostByType('RCTScrollView');
    expect(list.props.onEndReachedThreshold).toBe(0.5);

    await act(async () => {
      list.props.onEndReached();
    });

    expect(onFetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('does not fetch past the end when there is no next page', async () => {
    const onFetchNextPage = jest.fn();
    await renderList({ hasNextPage: false, onFetchNextPage });

    const list = getHostByType('RCTScrollView');
    await act(async () => {
      list.props.onEndReached();
    });

    expect(onFetchNextPage).not.toHaveBeenCalled();
  });

  it('shows a footer spinner while fetching the next page, not the Load more button', async () => {
    const { getByLabelText, queryByLabelText } = await renderList({
      hasNextPage: true,
      isFetchingNextPage: true,
    });

    expect(getByLabelText('Loading more products')).toBeOnTheScreen();
    expect(queryByLabelText('Load more products')).toBeNull();
  });

  it('shows an explicit Load more button when more results exist and nothing is in flight', async () => {
    const onFetchNextPage = jest.fn();
    const { getByLabelText, queryByLabelText } = await renderList({
      hasNextPage: true,
      onFetchNextPage,
    });

    expect(queryByLabelText('Loading more products')).toBeNull();
    await fireEvent.press(getByLabelText('Load more products'));
    expect(onFetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('shows neither spinner nor Load more once every page is loaded', async () => {
    const { queryByLabelText, getByText } = await renderList({
      hasNextPage: false,
      isFetchingNextPage: false,
      products: [baseProduct],
      total: 1,
    });

    expect(queryByLabelText('Load more products')).toBeNull();
    expect(queryByLabelText('Loading more products')).toBeNull();
    expect(getByText('1 of 1 products')).toBeOnTheScreen();
  });

  it('shows the muted product-count caption', async () => {
    const { getByText } = await renderList({
      products: [baseProduct],
      total: 55,
      hasNextPage: true,
    });

    expect(getByText('1 of 55 products')).toBeOnTheScreen();
  });
});

describe('ProductsListContent chrome', () => {
  afterEach(() => restorePlatform());

  // Focus refetch (TanStack `refetchOnWindowFocus`) and browser reload cover
  // web; a Refresh button above the list was one more control before a record.
  it('renders no Refresh button on web', async () => {
    mockPlatform('web');
    await renderList();
    expect(screen.queryByLabelText('Refresh products')).toBeNull();
  });

  it('reserves enough footer space to scroll the terminal count clear of the FAB', async () => {
    await renderList();
    const list = getHostByType('RCTScrollView');

    expect(list.props.contentContainerStyle.paddingBottom).toBeGreaterThanOrEqual(
      MIN_TAP_TARGET + PRODUCTS_FAB_EDGE_GAP * 2,
    );
  });
});

describe('ProductsListContent empty state', () => {
  it('shows the R9lab wordmark over the teardown photo when the list is empty', async () => {
    await renderList({ products: [], total: 0 });

    expect(screen.getByTestId('products-empty-state')).toBeOnTheScreen();
    // The photo is decorative (aria-hidden), so opt into hidden elements.
    expect(screen.getByTestId('expo-image-bg', { includeHiddenElements: true })).toBeOnTheScreen();
    // Jest maps every image asset to `1`, so assert the wordmark footprint
    // (wide, not a square mark) rather than the source path.
    const wordmark = screen.getByTestId('expo-image', { includeHiddenElements: true });
    expect(wordmark.props.style.width).toBeGreaterThan(wordmark.props.style.height * 2);
  });

  it('shows no empty copy when the load failed, so it cannot contradict the error', async () => {
    await renderList({ products: [], total: 0, hasError: true });
    expect(screen.queryByTestId('products-empty-state')).toBeNull();
  });

  it('reads the call to action as one text node', async () => {
    await renderList({ products: [], total: 0 });
    expect(
      screen.getByText('No products yet. Tap the New product button to add the first one.'),
    ).toBeOnTheScreen();
  });

  it('directs an unverified contributor to verify their email before adding a product', async () => {
    await renderList({ products: [], total: 0, creationState: 'unverified' });

    expect(
      screen.getByText('No products yet. Verify your email to add a product.'),
    ).toBeOnTheScreen();
  });

  it('does not mount the teardown photo behind a populated list', async () => {
    await renderList();
    expect(screen.queryByTestId('expo-image-bg', { includeHiddenElements: true })).toBeNull();
  });
});

describe('ProductsHeaderFade', () => {
  it('renders nothing at the top of the list, so it cannot grey out the first row', async () => {
    await renderWithProviders(
      <ProductsHeaderFade headerBottom={120} overlayColor="#FAFBFE" scrolled={false} />,
    );
    expect(queryAllHostsByType('LinearGradient')).toHaveLength(0);
  });

  it('fades content scrolling under the header once the list has scrolled', async () => {
    await renderWithProviders(
      <ProductsHeaderFade headerBottom={120} overlayColor="#FAFBFE" scrolled />,
    );
    expect(queryAllHostsByType('LinearGradient')).toHaveLength(1);
  });
});
