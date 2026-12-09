import { describe, expect, it, jest } from '@jest/globals';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  IsRestoringProvider,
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
import type React from 'react';
import { useEffect } from 'react';
import { Text } from 'react-native';
import ProductEditHistory from '@/components/product/detail/ProductEditHistory';
import { API_URL } from '@/config';
import { AuthProvider } from '@/context/AuthProvider';
import { useAuth } from '@/context/auth';
import { announceDiscardedQueuedItems } from '@/features/products/queries';
import { getToken } from '@/services/api/auth/authRefresh';
import { hasWebSessionFlag } from '@/services/api/auth/authSession';
import { checkViewer } from '@/services/api/auth/authUser';
import { baseProduct } from '@/test-utils/fixtures';
import { mockPlatform, restorePlatform } from '@/test-utils/platform';
import { server } from '@/test-utils/server';
import type { User } from '@/types/User';

jest.mock('@/services/api/auth/authRefresh', () => ({
  getToken: jest.fn(),
}));
jest.mock('@/services/api/auth/authSession', () => ({
  hasWebSessionFlag: jest.fn(),
  resetWebViewer: jest.fn(),
}));
jest.mock('@/services/api/auth/authUser', () => ({
  checkViewer: jest.fn(),
}));

jest.mock('@/features/products/queries', () => ({
  announceDiscardedQueuedItems: jest.fn(),
}));

const mockedGetToken = jest.mocked(getToken);
const mockedGetUser = jest.mocked(checkViewer);
const confirmed = (viewer: User) => ({ status: 'confirmed' as const, viewer });
const mockedHasWebSessionFlag = jest.mocked(hasWebSessionFlag);

const signedInUser: User = {
  id: 'u1',
  email: 'test@example.com',
  isActive: true,
  isSuperuser: false,
  isVerified: true,
  mfaEnabled: false,
  hasUsablePassword: true,
  role: 'contributor' as const,
  termsAcceptanceRequired: false,
  uploadQuota: { files: 1000, bytes: 1024 * 1024 * 1024, usedFiles: 0, usedBytes: 0 },
  imageLimits: { maxBytes: 10 * 1024 * 1024, maxPixels: 30_000_000 },
  username: 'tester',
  oauth_accounts: [],
  preferences: {},
};

describe('AuthProvider — sign-out cache clearing', () => {
  it('clears the query cache and the persisted store when the user signs out', async () => {
    // Native branch: a token means auto-login is attempted on mount.
    mockedHasWebSessionFlag.mockReturnValue(false);
    mockedGetToken.mockResolvedValue('token');
    mockedGetUser.mockResolvedValueOnce(confirmed(signedInUser));

    const queryClient = new QueryClient();
    const clearSpy = jest.spyOn(queryClient, 'clear');
    const removeManySpy = jest.spyOn(AsyncStorage, 'removeMany');

    function wrapper({ children }: { children: React.ReactNode }) {
      return (
        <QueryClientProvider client={queryClient}>
          <AuthProvider>{children}</AuthProvider>
        </QueryClientProvider>
      );
    }

    const { result } = await renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(result.current.user?.id).toBe('u1'));
    expect(clearSpy).not.toHaveBeenCalled();

    // Sign-out: whatever the caller (logout, revokeAllSessions), it always
    // ends in refetch(false) resolving to no user; see profile/actions.ts.
    mockedGetUser.mockResolvedValueOnce({ status: 'signed-out' });
    await act(async () => {
      await result.current.refetch(false);
    });

    await waitFor(() => expect(result.current.user).toBeUndefined());
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(removeManySpy).toHaveBeenCalledWith(
      expect.arrayContaining(['relab-query-cache', 'relab-recent-categories']),
    );
  });

  // Covers both a confirmed sign-out and a lost session (expiry, revoked elsewhere).
  it('reports paused queued items the sign-out clear discards', async () => {
    mockedHasWebSessionFlag.mockReturnValue(false);
    mockedGetToken.mockResolvedValue('token');
    mockedGetUser.mockResolvedValueOnce(confirmed(signedInUser));
    const queryClient = new QueryClient();
    function wrapper({ children }: { children: React.ReactNode }) {
      return (
        <QueryClientProvider client={queryClient}>
          <AuthProvider>{children}</AuthProvider>
        </QueryClientProvider>
      );
    }
    const { result } = await renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(result.current.user?.id).toBe('u1'));

    onlineManager.setOnline(false);
    try {
      for (let i = 0; i < 2; i++) {
        void queryClient
          .getMutationCache()
          .build(queryClient, { mutationFn: () => new Promise<void>(() => {}) })
          .execute(undefined);
      }
      mockedGetUser.mockResolvedValueOnce({ status: 'signed-out' });
      await act(async () => {
        await result.current.refetch(false);
      });
      await waitFor(() => expect(result.current.user).toBeUndefined());
    } finally {
      onlineManager.setOnline(true);
    }

    expect(jest.mocked(announceDiscardedQueuedItems)).toHaveBeenCalledWith(2);
  });

  it('does not clear the cache on sign-in (only on sign-out)', async () => {
    mockedHasWebSessionFlag.mockReturnValue(false);
    mockedGetToken.mockResolvedValue(undefined); // guest on mount

    const queryClient = new QueryClient();
    const clearSpy = jest.spyOn(queryClient, 'clear');
    const removeManySpy = jest.spyOn(AsyncStorage, 'removeMany');
    removeManySpy.mockClear();

    function wrapper({ children }: { children: React.ReactNode }) {
      return (
        <QueryClientProvider client={queryClient}>
          <AuthProvider>{children}</AuthProvider>
        </QueryClientProvider>
      );
    }

    const { result } = await renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    mockedGetUser.mockResolvedValueOnce(confirmed(signedInUser));
    await act(async () => {
      await result.current.refetch(false);
    });

    await waitFor(() => expect(result.current.user?.id).toBe('u1'));
    expect(clearSpy).not.toHaveBeenCalled();
    expect(removeManySpy).not.toHaveBeenCalled();
  });

  it('clears the previous account data before exposing a different confirmed viewer', async () => {
    mockedGetToken.mockResolvedValue('token');
    mockedGetUser.mockResolvedValueOnce(confirmed(signedInUser));
    const client = new QueryClient();
    const removeManySpy = jest.spyOn(AsyncStorage, 'removeMany');
    function wrapper({ children }: { children: React.ReactNode }) {
      return (
        <QueryClientProvider client={client}>
          <AuthProvider>{children}</AuthProvider>
        </QueryClientProvider>
      );
    }

    const { result } = await renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(result.current.user?.id).toBe(signedInUser.id));
    client.setQueryData(['baseProduct', 9], baseProduct);
    try {
      onlineManager.setOnline(false);
      const mutate = jest.fn(async () => 'saved');
      const save = client.getMutationCache().build(client, { mutationFn: mutate });
      void save.execute(undefined);
      expect(save.state.isPaused).toBe(true);

      mockedGetUser.mockResolvedValueOnce(confirmed({ ...signedInUser, id: 'u2' }));
      await act(async () => {
        await result.current.refetch();
      });

      expect(result.current.user?.id).toBe('u2');
      expect(client.getQueryData(['baseProduct', 9])).toBeUndefined();
      expect(client.getMutationCache().getAll()).not.toContain(save);
      expect(removeManySpy).toHaveBeenCalledWith(
        expect.arrayContaining(['relab-query-cache', 'relab-recent-categories']),
      );
      await act(() => onlineManager.setOnline(true));
      expect(mutate).not.toHaveBeenCalled();
    } finally {
      onlineManager.setOnline(true);
      removeManySpy.mockRestore();
    }
  });
});

it.each([true, false])(
  'checks the hydrated catalog against the first confirmed viewer (same viewer: %s)',
  async (sameViewer) => {
    mockPlatform('web');
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    const session = new Map<string, string>([['r9lab-cache-viewer', signedInUser.id]]);
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => session.get(key),
        setItem: (key: string, value: string) => session.set(key, value),
        removeItem: (key: string) => session.delete(key),
      },
    });
    try {
      mockedGetUser.mockClear();
      mockedHasWebSessionFlag.mockReturnValue(true);
      mockedGetUser.mockResolvedValueOnce(
        confirmed(sameViewer ? signedInUser : { ...signedInUser, id: 'u2' }),
      );
      const client = new QueryClient();
      const notice = jest.mocked(announceDiscardedQueuedItems);
      notice.mockClear();
      let noticeMounted = false;
      notice.mockImplementationOnce(() => {
        expect(noticeMounted).toBe(true);
      });
      if (!sameViewer) {
        const cache = client.getMutationCache();
        const queued = cache.build(client, {});
        cache.build(client, {}, { ...queued.state, isPaused: true, status: 'pending' });
        cache.remove(queued);
      }
      const queryKey = ['baseProduct', 9];
      client.setQueryData(queryKey, baseProduct);
      function Viewer() {
        const { user } = useAuth();
        useEffect(() => {
          noticeMounted = true;
        }, []);
        return <Text>{user?.id}</Text>;
      }
      const app = (restoring: boolean) => (
        <QueryClientProvider client={client}>
          <IsRestoringProvider value={restoring}>
            <AuthProvider>
              <Viewer />
            </AuthProvider>
          </IsRestoringProvider>
        </QueryClientProvider>
      );
      await render(app(true));
      expect(mockedGetUser).not.toHaveBeenCalled();
      await screen.rerender(app(false));
      expect(await screen.findByText(sameViewer ? signedInUser.id : 'u2')).toBeOnTheScreen();
      expect(client.getQueryData(queryKey)).toEqual(sameViewer ? baseProduct : undefined);
      if (!sameViewer) {
        expect(client.getMutationCache().getAll()).toHaveLength(0);
        expect(notice).toHaveBeenCalledWith(1);
      }
    } finally {
      jest.mocked(announceDiscardedQueuedItems).mockReset();
      mockedHasWebSessionFlag.mockReturnValue(false);
      if (descriptor) Object.defineProperty(globalThis, 'sessionStorage', descriptor);
      else Reflect.deleteProperty(globalThis, 'sessionStorage');
      restorePlatform();
    }
  },
);

it('hides the old viewer during a cross-tab sign-in and ignores a late response after sign-out', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const events = new EventTarget();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: events });
  mockPlatform('web');
  const signal = (newValue: string) => {
    events.dispatchEvent(
      Object.assign(new Event('storage'), { key: 'r9lab-viewer-change', newValue }),
    );
  };
  try {
    mockedHasWebSessionFlag.mockReturnValue(true);
    mockedGetUser.mockResolvedValueOnce(confirmed(signedInUser));
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    });
    const product = { ...baseProduct, version: 2 };
    server.use(
      http.get(`${API_URL}/products/${product.id}/revisions`, () =>
        HttpResponse.json({ items: [], total: 0, page: 1, size: 50, pages: 0 }),
      ),
    );
    const historyKey = [
      'revisions',
      product.role,
      product.id,
      product.version,
      signedInUser.id,
      false,
    ];
    client.setQueryData(historyKey, {
      items: [
        {
          id: 1,
          created_at: '2026-11-19',
          changed_fields: ['weight_g'],
          snapshot: { weight_g: 13 },
        },
      ],
      total: 1,
    });
    function Viewer() {
      const { user, isLoading } = useAuth();
      return <Text>{isLoading ? 'Checking viewer' : (user?.username ?? 'Guest')}</Text>;
    }
    await render(
      <QueryClientProvider client={client}>
        <AuthProvider>
          <Viewer />
          <ProductEditHistory product={product} />
        </AuthProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Weight saved: 13 g')).toBeOnTheScreen();
    onlineManager.setOnline(false);
    const save = client.getMutationCache().build(client, { mutationFn: async () => 'saved' });
    void save.execute(undefined);
    mockedGetUser.mockResolvedValueOnce({ status: 'unavailable' });
    await act(() => signal('signed-in'));
    expect(await screen.findByText("Couldn't confirm your session")).toBeOnTheScreen();
    expect(screen.queryByText('Weight saved: 13 g')).toBeNull();
    expect(client.getQueryData(historyKey)).toBeUndefined();
    expect(client.getMutationCache().getAll()).toContain(save);
    expect(save.state.isPaused).toBe(true);
    mockedGetUser.mockResolvedValueOnce(confirmed(signedInUser));
    await fireEvent.press(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('tester')).toBeOnTheScreen();
    onlineManager.setOnline(true);

    let resolveViewer!: (value: ReturnType<typeof confirmed>) => void;
    mockedGetUser.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveViewer = resolve;
      }),
    );

    await act(() => signal('signed-in'));
    expect(client.getQueryData(historyKey)).toBeUndefined();
    expect(screen.queryByText('tester')).toBeNull();
    expect(screen.getByText('Checking viewer')).toBeOnTheScreen();

    mockedHasWebSessionFlag.mockReturnValue(false);
    await act(() => signal('signed-out'));
    expect(await screen.findByText('Guest')).toBeOnTheScreen();
    await act(() => resolveViewer(confirmed(signedInUser)));
    expect(screen.getByText('Guest')).toBeOnTheScreen();
    mockedHasWebSessionFlag.mockReturnValue(false);
    const priorCalls = mockedGetUser.mock.calls.length;
    await act(() => signal('signed-in'));
    expect(mockedGetUser).toHaveBeenCalledTimes(priorCalls);
    expect(screen.getByText('Guest')).toBeOnTheScreen();
  } finally {
    onlineManager.setOnline(true);
    await cleanup();
    restorePlatform();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
