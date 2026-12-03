/**
 * ProductImageGallery: RPi capture flow + gallery/AsyncStorage surface.
 *
 * Lightbox / zoom gestures are intentionally NOT covered here; see the
 * existing ProductImageGalleryLightbox-test.tsx which covers that surface.
 */

import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { useRouter } from 'expo-router';
import ProductImageGallery from '@/components/product/ProductImageGallery';
import type { CameraReadWithStatus } from '@/services/api/r9cam/shared';
import { baseProduct, mockPlatform, renderWithProviders } from '@/test-utils/index';
import type { Product } from '@/types/Product';

// Gallery images sit in an aria-hidden wrapper (decorative); opt hidden elements in.
const HIDDEN = { includeHiddenElements: true };

const RPI_CAMERA_BUTTON_PATTERN = /Pi camera/i;

// ─── Module mocks ─────────────────────────────────────────────────────────────

jest.mock('expo-image', () =>
  jest
    .requireActual<typeof import('@/test-utils/native-mocks')>('@/test-utils/native-mocks')
    .mockExpoImage({ prefetch: true, imageBackground: true }),
);

jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(),
  launchCameraAsync: jest.fn(),
  requestCameraPermissionsAsync: jest.fn(),
}));

jest.mock('@/services/imageProcessing', () => ({
  processImage: jest.fn(),
}));

jest.mock('@/components/product/ZoomableImage', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  const { Text } = jest.requireActual<typeof import('react-native')>('react-native');
  return function ZoomableImageStub({ uri }: { uri: string }) {
    return React.createElement(Text, null, `zoom:${uri}`);
  };
});

jest.mock('react-native-gesture-handler', () =>
  jest
    .requireActual<typeof import('@/test-utils/native-mocks')>('@/test-utils/native-mocks')
    .mockGestureHandler({ gestures: true }),
);

// LivePreview is a noop in this test suite
jest.mock('@/components/cameras/LivePreview', () => ({
  LivePreview: () => null,
}));

// ─── Hook mocks ───────────────────────────────────────────────────────────────

const mockUseRpiIntegration = jest.fn();
const mockUseCamerasQuery = jest.fn();
const mockCaptureMutate = jest.fn();
const mockUseCaptureImageMutation = jest.fn();

jest.mock('@/features/cameras/serverPreferenceToggle', () => ({
  useServerPreferenceToggle: () => mockUseRpiIntegration(),
}));

// Photo import reads the account's image caps; these tests do not exercise it.
jest.mock('@/context/auth', () => ({
  useAuth: () => ({ user: null }),
}));

jest.mock('@/features/cameras/r9cam/hooks', () => ({
  useCamerasQuery: (...args: unknown[]) => mockUseCamerasQuery(...args),
  useCaptureImageMutation: () => mockUseCaptureImageMutation(),
}));

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const mockPush = jest.fn();

function makeCamera(overrides: Partial<CameraReadWithStatus> = {}): CameraReadWithStatus {
  return {
    id: 'cam-1',
    name: 'Bench Cam',
    description: '',
    preview_thumbnail_url: null,
    status: { connection: 'online', last_seen_at: null, details: null },
    telemetry: undefined,
    ...overrides,
  } as unknown as CameraReadWithStatus;
}

const productWithImages = (count: number): Product => ({
  ...baseProduct,
  id: 42,
  images: Array.from({ length: count }, (_, i) => ({
    id: String(i + 1),
    url: `file://photo${i + 1}.jpg`,
    description: '',
  })),
});

// ─── Setup ────────────────────────────────────────────────────────────────────

describe('ProductImageGallery — RPi capture + gallery / AsyncStorage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPlatform('ios');
    // ``alert`` is a browser global; the node test env doesn't ship it, so seed
    // a stub before each test so spyOn can replace it.
    if (typeof (globalThis as { alert?: unknown }).alert !== 'function') {
      Object.defineProperty(globalThis, 'alert', {
        value: () => undefined,
        writable: true,
        configurable: true,
      });
    }

    (useRouter as jest.Mock).mockReturnValue({
      push: mockPush,
      replace: jest.fn(),
      back: jest.fn(),
      setParams: jest.fn(),
      dismissTo: jest.fn(),
    });

    mockUseRpiIntegration.mockReturnValue({
      enabled: false,
      loading: false,
      setEnabled: jest.fn(),
    });
    mockUseCamerasQuery.mockReturnValue({ data: [], isLoading: false });
    mockUseCaptureImageMutation.mockReturnValue({ mutate: mockCaptureMutate, isPending: false });
  });

  // ── Gallery display ────────────────────────────────────────────────────────

  it('renders placeholder when images === []', async () => {
    await renderWithProviders(
      <ProductImageGallery product={{ ...baseProduct, images: [] }} editMode={false} />,
      { withDialog: true },
    );

    expect(screen.getByTestId('image-placeholder')).toBeOnTheScreen();
  });

  it('renders the carousel when images.length > 1', async () => {
    await renderWithProviders(
      <ProductImageGallery product={productWithImages(2)} editMode={false} />,
      {
        withDialog: true,
      },
    );

    // Images appear in both the main carousel and the thumbnail strip
    expect(screen.getAllByText('img:file://photo1.jpg', HIDDEN).length).toBeGreaterThan(0);
    expect(screen.getAllByText('img:file://photo2.jpg', HIDDEN).length).toBeGreaterThan(0);
  });

  it('renders the thumbnail strip when images.length > 1', async () => {
    await renderWithProviders(
      <ProductImageGallery product={productWithImages(2)} editMode={false} />,
      {
        withDialog: true,
      },
    );

    // Two thumbnail strip items; undescribed images fall back to the product
    // name plus a 1-based position so they stay distinguishable.
    expect(screen.getByLabelText('Select Recycled Aluminum Laptop Stand 1')).toBeOnTheScreen();
    expect(screen.getByLabelText('Select Recycled Aluminum Laptop Stand 2')).toBeOnTheScreen();
  });

  it('shows only the selected image’s saved description in view mode', async () => {
    const product: Product = {
      ...baseProduct,
      images: [
        { url: 'file://front.jpg', description: 'Front of the stand' },
        { url: 'file://side.jpg', description: '   ' },
        { url: 'file://hinge.jpg', description: 'Hinge with cover removed' },
      ],
    };
    const gallery = (editMode: boolean) => (
      <ProductImageGallery product={product} editMode={editMode} />
    );
    await renderWithProviders(gallery(false), { withDialog: true });

    expect(screen.getByText('Front of the stand')).toBeOnTheScreen();
    expect(screen.queryByText('Hinge with cover removed')).toBeNull();
    await fireEvent.press(screen.getByLabelText('Next image'));
    expect(screen.queryByText('Front of the stand')).toBeNull();
    expect(screen.queryByText('Hinge with cover removed')).toBeNull();
    const fallbackLabel = `${product.name} 2`;
    expect(screen.getByLabelText(`View ${fallbackLabel}`)).toBeOnTheScreen();
    expect(screen.queryByText(fallbackLabel)).toBeNull();

    await fireEvent.press(screen.getByLabelText('Select Hinge with cover removed'));
    expect(screen.getByText('Hinge with cover removed')).toBeOnTheScreen();
    await screen.rerender(gallery(true));
    expect(screen.queryByText('Hinge with cover removed')).toBeNull();
    expect(screen.getByLabelText('Delete photo')).toBeOnTheScreen();
  });

  // ── Delete ─────────────────────────────────────────────────────────────────

  it('delete button removes the image at the selected index', async () => {
    const onImagesChange = jest.fn();

    await renderWithProviders(
      <ProductImageGallery
        product={productWithImages(2)}
        editMode={true}
        onImagesChange={onImagesChange}
      />,
      { withDialog: true },
    );

    await fireEvent.press(screen.getByLabelText('Delete photo'));

    await waitFor(() => {
      expect(onImagesChange).toHaveBeenCalledWith([
        expect.objectContaining({ url: 'file://photo2.jpg' }),
      ]);
    });
    // Removal is unconfirmed, so the recovery path has to actually reach the
    // provider: the toast is the only thing standing between a mis-tap and a
    // photo that only leaves the device on the next save.
    expect(await screen.findByText('Undo')).toBeOnTheScreen();
  });

  it('delete clamps new index to the last image when the last item is removed', async () => {
    const onImagesChange = jest.fn();

    await renderWithProviders(
      <ProductImageGallery
        product={productWithImages(1)}
        editMode={true}
        onImagesChange={onImagesChange}
      />,
      { withDialog: true },
    );

    await fireEvent.press(screen.getByLabelText('Delete photo'));

    await waitFor(() => {
      expect(onImagesChange).toHaveBeenCalledWith([]);
    });
  });

  // ── AsyncStorage persistence ───────────────────────────────────────────────

  it('persists selected index via AsyncStorage.setItem when the gallery scrolls', async () => {
    // We trigger a scroll event on the FlatList to change the selected index.
    // The FlatList mock renders all items, and the mock captures onMomentumScrollEnd props.

    await renderWithProviders(
      <ProductImageGallery product={productWithImages(2)} editMode={false} />,
      {
        withDialog: true,
      },
    );

    // Press the "Next image" chevron to move to index 1
    await fireEvent.press(screen.getByLabelText('Next image'));

    await waitFor(() => {
      expect(AsyncStorage.setItem).toHaveBeenCalledWith('product_gallery_index_42', '1');
    });
  });

  it('restores selected index from AsyncStorage on mount', async () => {
    jest.mocked(AsyncStorage.getItem).mockResolvedValueOnce('1');

    await renderWithProviders(
      <ProductImageGallery product={productWithImages(2)} editMode={false} />,
      {
        withDialog: true,
      },
    );

    await waitFor(() => {
      expect(AsyncStorage.getItem).toHaveBeenCalledWith('product_gallery_index_42');
    });
  });

  // ── RPi button visibility ──────────────────────────────────────────────────

  it('hides the RPi button when rpiEnabled === false', async () => {
    mockUseRpiIntegration.mockReturnValue({
      enabled: false,
      loading: false,
      setEnabled: jest.fn(),
    });

    await renderWithProviders(
      <ProductImageGallery product={productWithImages(1)} editMode={true} />,
      {
        withDialog: true,
      },
    );

    expect(screen.queryByLabelText(RPI_CAMERA_BUTTON_PATTERN)).toBeNull();
  });

  it('shows the RPi button when rpiEnabled === true', async () => {
    mockUseRpiIntegration.mockReturnValue({ enabled: true, loading: false, setEnabled: jest.fn() });

    await renderWithProviders(
      <ProductImageGallery product={productWithImages(1)} editMode={true} />,
      {
        withDialog: true,
      },
    );

    // Either "Capture from Raspberry Pi camera" (has cameras) or "Set up Raspberry Pi camera" (no cameras)
    expect(
      screen.queryByLabelText('Capture from Raspberry Pi camera') ??
        screen.queryByLabelText('Set up Raspberry Pi camera'),
    ).not.toBeNull();
  });

  // ── RPi button: saved product, ≥1 online camera ──────────────────────────

  it('opens the camera picker dialog when ≥1 camera is available', async () => {
    mockUseRpiIntegration.mockReturnValue({ enabled: true, loading: false, setEnabled: jest.fn() });
    mockUseCamerasQuery.mockReturnValue({
      data: [makeCamera({ id: 'cam-1', name: 'Bench Cam' })],
      isLoading: false,
    });

    await renderWithProviders(
      <ProductImageGallery product={{ ...baseProduct, id: 42 }} editMode={true} />,
      { withDialog: true },
    );

    await fireEvent.press(screen.getByLabelText('Capture from Raspberry Pi camera'));

    await waitFor(() => {
      expect(screen.getByText('Select camera')).toBeOnTheScreen();
    });
  });

  // ── Preview dialog ─────────────────────────────────────────────────────────

  it('opens the preview dialog after selecting a camera from the picker', async () => {
    mockUseRpiIntegration.mockReturnValue({ enabled: true, loading: false, setEnabled: jest.fn() });
    mockUseCamerasQuery.mockReturnValue({
      data: [makeCamera({ id: 'cam-1', name: 'Bench Cam' })],
      isLoading: false,
    });

    await renderWithProviders(
      <ProductImageGallery product={{ ...baseProduct, id: 42 }} editMode={true} />,
      { withDialog: true },
    );

    await fireEvent.press(screen.getByLabelText('Capture from Raspberry Pi camera'));
    await waitFor(() => expect(screen.getByText('Select camera')).toBeOnTheScreen());

    await fireEvent.press(screen.getByText('Bench Cam'));

    await waitFor(() => {
      // The preview dialog title is the camera name
      expect(screen.getByText('Bench Cam')).toBeOnTheScreen();
      // Capture button in the preview dialog
      expect(screen.getByText('Capture')).toBeOnTheScreen();
    });
  });

  it('shows alert when capture fails', async () => {
    mockUseRpiIntegration.mockReturnValue({ enabled: true, loading: false, setEnabled: jest.fn() });
    mockUseCamerasQuery.mockReturnValue({
      data: [makeCamera({ id: 'cam-1', name: 'Bench Cam' })],
      isLoading: false,
    });

    mockCaptureMutate.mockImplementation(((
      _payload: unknown,
      opts: { onError: (err: Error) => void; onSettled: () => void },
    ) => {
      opts.onError(new Error('camera timeout'));
      opts.onSettled();
    }) as unknown as (...args: unknown[]) => unknown);

    await renderWithProviders(
      <ProductImageGallery product={{ ...baseProduct, id: 42, images: [] }} editMode={true} />,
      { withDialog: true },
    );

    await fireEvent.press(screen.getByLabelText('Capture from Raspberry Pi camera'));
    await waitFor(() => expect(screen.getByText('Select camera')).toBeOnTheScreen());
    await fireEvent.press(screen.getByText('Bench Cam'));
    await waitFor(() => expect(screen.getByText('Capture')).toBeOnTheScreen());

    await fireEvent.press(screen.getByText('Capture'));

    await waitFor(() => {
      expect(screen.getByText('Capture failed')).toBeOnTheScreen();
    });
  });
});
