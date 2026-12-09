import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { ComponentRow } from '@/components/product/detail/ComponentRow';
import { getComponent } from '@/services/api/products';
import { baseProduct, renderWithProviders } from '@/test-utils/index';
import type { Product } from '@/types/Product';

jest.mock('@/services/api/products', () => {
  const actual =
    jest.requireActual<typeof import('@/services/api/products')>('@/services/api/products');
  return { ...actual, getComponent: jest.fn() };
});

const mockGetComponent = jest.mocked(getComponent);

function makeComponent(overrides: Partial<Product> = {}): Product {
  return {
    ...baseProduct,
    id: 10,
    role: 'component',
    parentID: 1,
    name: 'Motor Assembly',
    productTypeName: 'Motor',
    components: [],
    ...overrides,
  };
}

const loadedChild = makeComponent({ id: 11, name: 'Rotor', productTypeName: undefined });

describe('ComponentRow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders name and type', async () => {
    await renderWithProviders(<ComponentRow component={makeComponent()} enabled={true} />);
    expect(screen.getByText('Motor Assembly')).toBeOnTheScreen();
    expect(screen.getByText('Motor')).toBeOnTheScreen();
  });

  it('exposes a saved component as a link', async () => {
    await renderWithProviders(<ComponentRow component={makeComponent()} enabled />);
    expect(screen.getByRole('link')).toBeOnTheScreen();
  });

  it.each([
    { enabled: false, id: 10 },
    { enabled: true, id: undefined },
  ])('shows plain details with enabled=$enabled and id=$id', async ({ enabled, id }) => {
    await renderWithProviders(<ComponentRow component={makeComponent({ id })} enabled={enabled} />);
    expect(screen.getByText('Motor Assembly')).toBeOnTheScreen();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows neither badge nor chevron when children are loaded and empty', async () => {
    await renderWithProviders(
      <ComponentRow component={makeComponent({ components: [] })} enabled={true} />,
    );
    expect(screen.queryByLabelText('Show components of Motor Assembly')).toBeNull();
    expect(screen.queryByText('0')).toBeNull();
  });

  it('expands and collapses already-loaded children without fetching', async () => {
    await renderWithProviders(
      <ComponentRow component={makeComponent({ components: [loadedChild] })} enabled={true} />,
    );

    expect(screen.getByText('1')).toBeOnTheScreen(); // child-count badge

    const toggle = screen.getByLabelText('Show components of Motor Assembly');
    // Passed as aria-expanded (the only spelling react-native-web reads); RN folds it
    // back into accessibilityState, which is what this assertion reads.
    expect(toggle.props.accessibilityState).toEqual({ expanded: false });

    await fireEvent.press(toggle);
    expect(screen.getByText('Rotor')).toBeOnTheScreen();
    expect(mockGetComponent).not.toHaveBeenCalled();
    expect(
      screen.getByLabelText('Hide components of Motor Assembly').props.accessibilityState,
    ).toEqual({ expanded: true });

    await fireEvent.press(screen.getByLabelText('Hide components of Motor Assembly'));
    expect(screen.queryByText('Rotor')).toBeNull();
  });

  it('lazily fetches children on expand when not loaded', async () => {
    mockGetComponent.mockResolvedValue(makeComponent({ components: [loadedChild] }));
    await renderWithProviders(
      <ComponentRow component={makeComponent({ components: undefined })} enabled={true} />,
    );

    await fireEvent.press(screen.getByLabelText('Show components of Motor Assembly'));
    expect(screen.getByText('Loading components…')).toBeOnTheScreen();

    await waitFor(() => {
      expect(screen.getByText('Rotor')).toBeOnTheScreen();
    });
    expect(mockGetComponent).toHaveBeenCalledWith(10);
  });

  it('keeps the row expanded with a "No subcomponents" line when a fetch resolves empty', async () => {
    mockGetComponent.mockResolvedValue(makeComponent({ components: [] }));
    await renderWithProviders(
      <ComponentRow component={makeComponent({ components: undefined })} enabled={true} />,
    );

    await fireEvent.press(screen.getByLabelText('Show components of Motor Assembly'));
    expect(screen.getByText('Loading components…')).toBeOnTheScreen();

    await waitFor(() => {
      expect(screen.getByText('No subcomponents')).toBeOnTheScreen();
    });
    // The chevron stays put (as "Hide…") instead of vanishing mid-interaction.
    expect(screen.getByLabelText('Hide components of Motor Assembly')).toBeOnTheScreen();

    await fireEvent.press(screen.getByLabelText('Hide components of Motor Assembly'));
    expect(screen.queryByText('No subcomponents')).toBeNull();
  });

  it('falls back to "Unnamed component" for the a11y label when the name is blank', async () => {
    await renderWithProviders(
      <ComponentRow
        component={makeComponent({ name: '', components: [loadedChild] })}
        enabled={true}
      />,
    );
    expect(screen.getByText('Unnamed component')).toBeOnTheScreen();
    expect(screen.getByLabelText('Show components of Unnamed component')).toBeOnTheScreen();
  });

  it('shows a retryable error row when the fetch fails', async () => {
    // componentQueryOptions retries once internally, so fail both attempts.
    mockGetComponent
      .mockRejectedValueOnce(new Error('boom'))
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(makeComponent({ components: [loadedChild] }));
    await renderWithProviders(
      <ComponentRow component={makeComponent({ components: undefined })} enabled={true} />,
    );

    await fireEvent.press(screen.getByLabelText('Show components of Motor Assembly'));
    await waitFor(
      () => {
        expect(screen.getByText("Couldn't load components")).toBeOnTheScreen();
      },
      { timeout: 5000 },
    );

    // The title names the problem; the mapped error message sits under it.
    expect(screen.getByText('boom')).toBeOnTheScreen();
    await fireEvent.press(screen.getByLabelText('Retry loading components'));
    await waitFor(() => {
      expect(screen.getByText('Rotor')).toBeOnTheScreen();
    });
  });

  it('expands nested rows to any depth, fetching children a payload left out', async () => {
    const grandchild = makeComponent({ id: 12, name: 'Magnet', components: undefined });
    const child = makeComponent({ id: 11, name: 'Rotor', components: [grandchild] });
    mockGetComponent.mockResolvedValue(
      makeComponent({
        id: 12,
        name: 'Magnet',
        components: [makeComponent({ id: 13, name: 'Coating' })],
      }),
    );
    await renderWithProviders(
      <ComponentRow component={makeComponent({ components: [child] })} enabled={true} />,
    );

    await fireEvent.press(screen.getByLabelText('Show components of Motor Assembly'));
    await fireEvent.press(screen.getByLabelText('Show components of Rotor'));
    expect(screen.getByText('Magnet')).toBeOnTheScreen();

    const magnetToggle = screen.getByLabelText('Show components of Magnet');
    expect(magnetToggle.props.accessibilityState).toEqual({ expanded: false });
    await fireEvent.press(magnetToggle);
    await waitFor(() => {
      expect(screen.getByText('Coating')).toBeOnTheScreen();
    });
    expect(mockGetComponent).toHaveBeenCalledWith(12);
    expect(screen.getByLabelText('Hide components of Magnet').props.accessibilityState).toEqual({
      expanded: true,
    });

    // Each level folds on its own: hiding the middle row hides everything under it.
    await fireEvent.press(screen.getByLabelText('Hide components of Rotor'));
    expect(screen.queryByText('Magnet')).toBeNull();
    expect(screen.queryByText('Coating')).toBeNull();
    expect(screen.getByText('Rotor')).toBeOnTheScreen();
  });

  it('hides the decorative thumbnail from assistive tech', async () => {
    await renderWithProviders(
      <ComponentRow
        component={makeComponent({ thumbnailUrl: 'https://cdn.test/motor.jpg' })}
        enabled={true}
      />,
    );
    // RNTL's default queries mirror the a11y tree, so the wrapped image is
    // only reachable when hidden elements are opted in.
    expect(screen.queryByTestId('component-thumbnail')).toBeNull();
    expect(
      screen.getByTestId('component-thumbnail', { includeHiddenElements: true }),
    ).toBeOnTheScreen();
  });
});
