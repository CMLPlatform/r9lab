import { expect, it, jest } from '@jest/globals';
import {
  dehydrate,
  focusManager,
  hydrate,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react-native';
import { HttpResponse, http } from 'msw';
import { Pressable, Text } from 'react-native';
import { API_URL } from '@/config';
import { AuthProvider } from '@/context/AuthProvider';
import { useAuth } from '@/context/auth';
import { SessionMutationCache } from '@/context/SessionMutationCache';
import { SAVE_PRODUCT_MUTATION_KEY, saveProductMutationFn } from '@/features/products/queries';
import { logout } from '@/services/api/auth/authLogin';
import { authRuntime, resetAuthRuntimeForTests } from '@/services/api/auth/authRuntime';
import { WEB_SESSION_FLAG } from '@/services/api/auth/authSession';
import { baseProduct } from '@/test-utils/fixtures';
import { mockPlatform, restorePlatform } from '@/test-utils/platform';
import { server } from '@/test-utils/server';

it.each([
  ['web', 'focus'],
  ['web', 'manual'],
  ['ios', 'manual'],
] as const)(
  'keeps a restored %s edit paused during a session outage and sends it once after %s retry',
  async (platform, recovery) => {
    mockPlatform(platform);
    if (platform === 'ios') authRuntime.token = 'test-token';
    const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    const viewerId = 'viewer-1';
    const storage = new Map([
      [WEB_SESSION_FLAG, '1'],
      ['r9lab-cache-viewer', viewerId],
    ]);
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key),
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
    let serviceRecovered = false;
    let validSession = false;
    const refresh = jest.fn(() => {
      if (!serviceRecovered) return new HttpResponse(null, { status: 503 });
      validSession = true;
      return HttpResponse.json({});
    });
    const write = jest.fn((request: Request) => {
      expect(request.headers.get('X-Expected-Viewer')).toBe(viewerId);
      return validSession || (platform === 'ios' && serviceRecovered)
        ? HttpResponse.json({ id: baseProduct.id, version: 2 })
        : new HttpResponse(null, { status: 401 });
    });
    const me = jest.fn(() =>
      validSession || (platform === 'ios' && serviceRecovered)
        ? HttpResponse.json({ id: viewerId, username: 'test-viewer', is_verified: true })
        : new HttpResponse(null, { status: platform === 'ios' ? 503 : 401 }),
    );
    server.use(
      http.get(`${API_URL}/users/me`, me),
      http.post(`${API_URL}/auth/session/refresh`, refresh),
      http.patch(`${API_URL}/products/${baseProduct.id}`, ({ request }) => write(request)),
    );
    const original = new QueryClient();
    const restored = new QueryClient({ mutationCache: new SessionMutationCache() });
    restored.setMutationDefaults(SAVE_PRODUCT_MUTATION_KEY, { mutationFn: saveProductMutationFn });

    function SessionStatus() {
      const { retrySession } = useAuth();
      return retrySession ? (
        <Pressable accessibilityRole="button" onPress={() => void retrySession()}>
          <Text>Retry session</Text>
        </Pressable>
      ) : null;
    }

    onlineManager.setOnline(false);
    focusManager.setFocused(false);
    try {
      const queued = original.getMutationCache().build(original, {
        mutationKey: SAVE_PRODUCT_MUTATION_KEY,
        mutationFn: saveProductMutationFn,
      });
      void queued.execute({
        product: baseProduct,
        originalImages: [],
        originalVideos: [],
        viewerId,
      });
      hydrate(restored, dehydrate(original));

      await render(
        <QueryClientProvider client={restored}>
          <AuthProvider>
            <SessionStatus />
          </AuthProvider>
        </QueryClientProvider>,
      );
      expect(await screen.findByText('Retry session')).toBeOnTheScreen();
      expect(me).toHaveBeenCalledTimes(1);

      await act(async () => {
        onlineManager.setOnline(true);
        await restored.resumePausedMutations();
      });
      expect(me).toHaveBeenCalledTimes(2);
      expect(refresh).toHaveBeenCalledTimes(platform === 'web' ? 2 : 0);
      expect(write).not.toHaveBeenCalled();
      expect(dehydrate(restored).mutations).toHaveLength(1);

      serviceRecovered = true;
      if (recovery === 'focus') {
        await act(() => focusManager.setFocused(true));
      } else {
        await fireEvent.press(screen.getByText('Retry session'));
      }
      await waitFor(() => expect(restored.isMutating()).toBe(0));
      expect(write).toHaveBeenCalledTimes(1);
      expect(restored.getMutationCache().getAll()[0]?.state.status).toBe('success');
    } finally {
      await cleanup();
      original.clear();
      restored.clear();
      focusManager.setFocused(undefined);
      onlineManager.setOnline(true);
      resetAuthRuntimeForTests();
      if (storageDescriptor) Object.defineProperty(globalThis, 'sessionStorage', storageDescriptor);
      else Reflect.deleteProperty(globalThis, 'sessionStorage');
      restorePlatform();
    }
  },
);

it.each(['explicit logout', 'rejected stored session'] as const)(
  'clears restored native saves on %s, even during viewer-service failure',
  async (scenario) => {
    mockPlatform('ios');
    authRuntime.token = 'test-token';
    let status = scenario === 'explicit logout' ? 200 : 401;
    const me = jest.fn(() =>
      status === 200
        ? HttpResponse.json({ id: 'viewer-1', username: 'test-viewer' })
        : new HttpResponse(null, { status }),
    );
    server.use(
      http.get(`${API_URL}/users/me`, me),
      http.post(`${API_URL}/auth/bearer/logout`, () => new HttpResponse(null, { status: 204 })),
    );
    const cache = new SessionMutationCache();
    const client = new QueryClient({ mutationCache: cache });
    const write = jest.fn(async () => baseProduct.id);
    const draft = cache.build(client, {});
    const paused = cache.build(
      client,
      { mutationKey: SAVE_PRODUCT_MUTATION_KEY, mutationFn: write },
      { ...draft.state, isPaused: true, status: 'pending', variables: { viewerId: 'viewer-1' } },
    );
    cache.remove(draft);
    function wrapper({ children }: { children: React.ReactNode }) {
      return (
        <QueryClientProvider client={client}>
          <AuthProvider>{children}</AuthProvider>
        </QueryClientProvider>
      );
    }
    onlineManager.setOnline(false);
    try {
      const { result } = await renderHook(useAuth, { wrapper });
      await waitFor(() => expect(result.current.isLoading).toBe(false));

      if (scenario === 'explicit logout') {
        expect(result.current.user?.id).toBe('viewer-1');
        status = 503;
        await act(async () => void (await result.current.refetch()));
        expect(result.current.retrySession).toBeDefined();
        expect(cache.getAll()).toContain(paused);
        await logout();
        me.mockClear();
        await act(async () => void (await result.current.refetch(false)));
        expect(me).not.toHaveBeenCalled();
      }

      expect(result.current.user).toBeUndefined();
      expect(result.current.retrySession).toBeUndefined();
      expect(cache.getAll()).not.toContain(paused);
      expect(write).not.toHaveBeenCalled();
    } finally {
      await cleanup();
      client.clear();
      onlineManager.setOnline(true);
      resetAuthRuntimeForTests();
      restorePlatform();
    }
  },
);
