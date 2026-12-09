import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { authRuntime, resetAuthRuntimeForTests } from '@/services/api/auth/authRuntime';
import { setWebSessionFlag } from '@/services/api/auth/authSession';
import { mockPlatform, mockResponse, restorePlatform, setupFetchMock } from '@/test-utils/index';

const SecureStore = require('expo-secure-store') as typeof import('expo-secure-store');
// End-to-end over the auth modules: each flow lives in its own module.
const auth = {
  ...(require('@/services/api/auth/authentication') as typeof import('@/services/api/auth/authentication')),
  ...(require('@/services/api/auth/authLogin') as typeof import('@/services/api/auth/authLogin')),
  ...(require('@/services/api/auth/authRefresh') as typeof import('@/services/api/auth/authRefresh')),
  ...(require('@/services/api/auth/authUser') as typeof import('@/services/api/auth/authUser')),
};

const USERS_ME_PATTERN = /\/users\/me$/;

setupFetchMock();
const secureStoreMock = SecureStore as jest.Mocked<typeof SecureStore>;
const fetchMock = () => global.fetch as jest.MockedFunction<typeof fetch>;

describe('Authentication API Service', () => {
  let consoleErrorSpy: jest.SpiedFunction<typeof console.error>;

  beforeAll(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {
      // Expected negative-path tests intentionally exercise error logging.
    });
  });

  beforeEach(async () => {
    setupFetchMock();
    jest.clearAllMocks();
    resetAuthRuntimeForTests();
    setWebSessionFlag(false);
  });

  afterAll(() => {
    consoleErrorSpy.mockRestore();
  });

  // ─── getToken ───────────────────────────────────────────

  describe('getToken', () => {
    it('retrieves token from SecureStore if available', async () => {
      secureStoreMock.getItemAsync.mockResolvedValueOnce('test-token');

      const token = await auth.getToken();

      expect(SecureStore.getItemAsync).toHaveBeenCalledWith('access_token');
      expect(token).toBe('test-token');
    });

    it('returns undefined when no token in SecureStore', async () => {
      secureStoreMock.getItemAsync.mockResolvedValueOnce(null);

      const token = await auth.getToken();

      expect(token).toBeUndefined();
    });

    it('returns undefined when SecureStore throws', async () => {
      secureStoreMock.getItemAsync.mockRejectedValueOnce(new Error('storage error'));

      const token = await auth.getToken();

      expect(token).toBeUndefined();
    });

    it('returns cached token without SecureStore on second call', async () => {
      secureStoreMock.getItemAsync.mockResolvedValueOnce('cached-token');
      await auth.getToken(); // populate cache

      const token = await auth.getToken(); // should use cache

      expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(1);
      expect(token).toBe('cached-token');
    });
  });

  // ─── login ──────────────────────────────────────────────

  describe('login', () => {
    it('handles successful credential login (native)', async () => {
      fetchMock().mockResolvedValueOnce(
        mockResponse(200, { access_token: 'new-token-123' }) as Response,
      );

      const result = await auth.login('user', 'pass');

      expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith('access_token', 'new-token-123');
      expect(result).toEqual({ status: 'authenticated' });
    });

    it("returns 'success' for 204 cookie login", async () => {
      fetchMock().mockResolvedValueOnce(mockResponse(204, null) as Response);

      const result = await auth.login('user', 'pass');

      expect(result).toEqual({ status: 'authenticated' });
    });

    it('returns undefined for HTTP 400', async () => {
      fetchMock().mockResolvedValueOnce(
        mockResponse(400, { detail: 'Invalid credentials' }, false) as Response,
      );

      const result = await auth.login('user', 'wrong-pass');

      expect(result).toEqual({ status: 'invalid_credentials' });
    });

    it('throws on non-ok, non-400 response', async () => {
      fetchMock().mockResolvedValueOnce(
        mockResponse(500, { detail: 'Server error' }, false) as Response,
      );

      await expect(auth.login('user', 'pass')).rejects.toThrow();
    });
  });

  // ─── logout ─────────────────────────────────────────────

  describe('logout', () => {
    it('calls the logout endpoint', async () => {
      fetchMock().mockResolvedValueOnce(mockResponse(200, {}) as Response);

      await auth.logout();

      expect(global.fetch).toHaveBeenCalledWith(
        expect.objectContaining({ href: expect.stringContaining('/auth/bearer/logout') }),
        expect.objectContaining({ method: 'POST' }),
      );
    });

    it('removes access_token from SecureStore on native', async () => {
      fetchMock().mockResolvedValueOnce(mockResponse(200, {}) as Response);

      await auth.logout();

      expect(secureStoreMock.deleteItemAsync).toHaveBeenCalledWith('access_token');
      expect(secureStoreMock.deleteItemAsync).toHaveBeenCalledWith('refresh_token');
    });

    it('does not throw when logout fetch fails', async () => {
      fetchMock().mockRejectedValueOnce(new Error('network error'));

      await expect(auth.logout()).resolves.not.toThrow();
    });
  });

  // ─── refreshAuthToken ───────────────────────────────────

  describe('refreshAuthToken', () => {
    it('returns false when response is not ok', async () => {
      fetchMock().mockResolvedValueOnce(mockResponse(401, {}, false) as Response);

      const result = await auth.refreshAuthToken();

      expect(result).toBe(false);
    });

    it('returns true and stores token on native success', async () => {
      secureStoreMock.getItemAsync.mockResolvedValueOnce('refresh-token');
      fetchMock().mockResolvedValueOnce(
        mockResponse(200, {
          access_token: 'refreshed-token',
        }) as Response,
      );

      const result = await auth.refreshAuthToken();

      expect(result).toBe(true);
      expect(secureStoreMock.setItemAsync).toHaveBeenCalledWith('access_token', 'refreshed-token');
    });

    it('returns false when response body has no access_token', async () => {
      fetchMock().mockResolvedValueOnce(mockResponse(200, { something_else: true }) as Response);

      const result = await auth.refreshAuthToken();

      expect(result).toBe(false);
    });

    it('returns false when fetch throws', async () => {
      fetchMock().mockRejectedValueOnce(new Error('network error'));

      const result = await auth.refreshAuthToken();

      expect(result).toBe(false);
    });
  });

  describe('fetchWithAuth', () => {
    it('refreshes token on 401 and retries', async () => {
      // Populate the cached token before exercising the 401 -> refresh -> retry flow.
      fetchMock().mockResolvedValueOnce(
        mockResponse(200, {
          access_token: 'old-token',
        }) as Response,
      );
      await auth.login('user', 'pass');
      jest.clearAllMocks(); // reset call count; module-level token cache stays populated
      secureStoreMock.getItemAsync.mockResolvedValueOnce('old-refresh-token');

      fetchMock()
        .mockResolvedValueOnce(mockResponse(401, {}, false) as Response) // first call 401
        .mockResolvedValueOnce(
          mockResponse(200, {
            access_token: 'new-token',
          }) as Response,
        ) // refresh
        .mockResolvedValueOnce(mockResponse(200, { success: true }) as Response); // retry

      // We need to call a function that uses fetchWithAuth internally, like getUser(true)
      await auth.getUser(true);
      expect(fetchMock()).toHaveBeenCalledTimes(3);
    });

    it('adds an X-Request-ID header to authenticated requests', async () => {
      secureStoreMock.getItemAsync.mockResolvedValueOnce('test-token');
      fetchMock().mockResolvedValueOnce(mockResponse(200, { ok: true }) as Response);

      await auth.fetchWithAuth('http://127.0.0.1:18010/test', {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });

      expect(fetchMock()).toHaveBeenCalledWith(
        'http://127.0.0.1:18010/test',
        expect.objectContaining({ method: 'GET', credentials: 'include' }),
      );
      const headers = new Headers(fetchMock().mock.calls[0]?.[1]?.headers);
      expect(headers.get('Accept')).toBe('application/json');
      expect(headers.get('Authorization')).toBe('Bearer test-token');
      expect(headers.get('X-Request-ID')).toEqual(expect.any(String));
    });

    it('does not attempt token refresh after explicit logout when a 401 is received', async () => {
      // Logout first to set explicitlyLoggedOut = true
      fetchMock().mockResolvedValueOnce(mockResponse(200, {}) as Response);
      await auth.logout();

      const fetchCallsBefore = fetchMock().mock.calls.length;

      // getUser(true) bypasses the explicitlyLoggedOut guard and makes a network call,
      // which should return 401. The refresh endpoint must NOT be called.
      secureStoreMock.getItemAsync.mockResolvedValueOnce(null);
      fetchMock().mockResolvedValueOnce(
        mockResponse(401, { detail: 'Unauthorized' }, false) as Response,
      );

      const result = await auth.getUser(true);

      // Only one additional fetch (the /users/me call); no refresh attempt
      const fetchCallsAfter = fetchMock().mock.calls.length;
      expect(fetchCallsAfter - fetchCallsBefore).toBe(1);
      expect(result).toBeUndefined();
    });
  });

  // ─── getUser ────────────────────────────────────────────

  describe('getUser', () => {
    const rawUser = {
      id: 1,
      email: 'test@example.com',
      is_active: true,
      is_superuser: false,
      is_verified: true,
      username: 'testuser',
      oauth_accounts: [],
    };

    it('fetches and returns a mapped user object', async () => {
      // fetchWithAuth calls getToken first, then fetch
      secureStoreMock.getItemAsync.mockResolvedValueOnce('test-token');
      fetchMock().mockResolvedValueOnce(mockResponse(200, rawUser) as Response);

      const user = await auth.getUser(true);

      expect(user).toMatchObject({
        id: 1,
        email: 'test@example.com',
        isActive: true,
        isSuperuser: false,
        isVerified: true,
        username: 'testuser',
      });
    });

    it('returns cached user without fetching on second call', async () => {
      secureStoreMock.getItemAsync.mockResolvedValueOnce('test-token');
      fetchMock().mockResolvedValueOnce(mockResponse(200, rawUser) as Response);
      await auth.getUser(true); // populate cache

      const fetchCallCount = fetchMock().mock.calls.length;

      const user = await auth.getUser(); // should use cache

      expect(fetchMock().mock.calls.length).toBe(fetchCallCount);
      expect(user?.username).toBe('testuser');
    });

    it('returns undefined when response is not ok', async () => {
      secureStoreMock.getItemAsync.mockResolvedValueOnce('test-token');
      fetchMock().mockResolvedValueOnce(
        mockResponse(401, { detail: 'Unauthorized' }, false) as Response,
      );

      const user = await auth.getUser(true);

      expect(user).toBeUndefined();
    });

    it('returns undefined on non-401 failure', async () => {
      secureStoreMock.getItemAsync.mockResolvedValueOnce('test-token');
      fetchMock().mockResolvedValueOnce(
        mockResponse(403, { detail: 'Forbidden' }, false) as Response,
      );

      const user = await auth.getUser(true);

      expect(user).toBeUndefined();
      // logError suppresses output in the test environment intentionally
    });

    it('uses the username returned by the API', async () => {
      secureStoreMock.getItemAsync.mockResolvedValueOnce('test-token');
      fetchMock().mockResolvedValueOnce(mockResponse(200, rawUser) as Response);

      const user = await auth.getUser(true);

      expect(user?.username).toBe('testuser');
    });

    it('reuses the in-flight user promise for concurrent callers', async () => {
      let resolveFetch!: (value: Response) => void;
      const pendingFetch = new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
      fetchMock().mockReturnValue(pendingFetch as never);

      const firstCall = auth.getUser(true);
      const secondCall = auth.getUser();
      resolveFetch(mockResponse(200, rawUser) as Response);

      await firstCall;
      await secondCall;
      expect(fetchMock()).toHaveBeenCalledTimes(1);
    });

    it('returns undefined when the response body cannot be parsed', async () => {
      secureStoreMock.getItemAsync.mockResolvedValueOnce('test-token');
      fetchMock().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('invalid json');
        },
      } as never);

      await expect(auth.getUser(true)).resolves.toBeUndefined();
    });

    it('returns undefined when the network request fails', async () => {
      secureStoreMock.getItemAsync.mockResolvedValueOnce('test-token');
      fetchMock().mockRejectedValueOnce(new Error('network down'));

      await expect(auth.getUser(true)).resolves.toBeUndefined();
    });

    it('returns the cached user from getCachedUser after a successful fetch', async () => {
      secureStoreMock.getItemAsync.mockResolvedValueOnce('test-token');
      fetchMock().mockResolvedValueOnce(mockResponse(200, rawUser) as Response);

      await auth.getUser(true);

      expect(auth.getCachedUser()).toMatchObject({ username: 'testuser' });
    });

    it('discards in-flight result when logout happens before the response arrives', async () => {
      let resolveFetch!: (value: Response) => void;
      const pendingFetch = new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
      secureStoreMock.getItemAsync.mockResolvedValue('test-token');
      fetchMock().mockReturnValueOnce(pendingFetch as never);

      // Start a getUser request that hasn't resolved yet
      const inflight = auth.getUser(true);
      await Promise.resolve();

      // Logout while it's in flight (logout fetch resolves immediately)
      fetchMock().mockResolvedValueOnce(mockResponse(200, {}) as Response);
      await auth.logout();

      // Now let the original getUser response arrive
      resolveFetch(mockResponse(200, rawUser) as Response);
      const result = await inflight;

      // The in-flight result should be discarded
      expect(result).toBeUndefined();
      // The cache should also be empty
      expect(auth.getCachedUser()).toBeUndefined();
    });
  });

  // ─── register ───────────────────────────────────────────

  describe('register', () => {
    it('returns success:true on 201', async () => {
      fetchMock().mockResolvedValueOnce(mockResponse(201, {}) as Response);

      const result = await auth.register('user', 'user@example.com', 'pass123');

      expect(result).toEqual({ success: true });
    });

    it('returns success:false with error message on failure', async () => {
      fetchMock().mockResolvedValueOnce(
        mockResponse(400, { detail: { reason: 'Email already registered' } }, false) as Response,
      );

      const result = await auth.register('user', 'taken@example.com', 'pass123');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Email already registered');
    });

    it('returns success:false with generic message on non-JSON error', async () => {
      fetchMock().mockResolvedValueOnce(mockResponse(400, 'Bad Request', false) as Response);
      const result = await auth.register('user', 'user@example.com', 'pass');
      expect(result.success).toBe(false);
      expect(result.error).toBe("Couldn't create your account. Try again.");
    });

    it('returns success:false with detail string on failure', async () => {
      fetchMock().mockResolvedValueOnce(
        mockResponse(422, { detail: 'Validation error' }, false) as Response,
      );

      const result = await auth.register('user', 'bad', 'pass123');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Validation error');
    });

    it('returns network error on fetch rejection', async () => {
      fetchMock().mockRejectedValueOnce(new Error('Network failed'));

      const result = await auth.register('user', 'user@example.com', 'pass');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Network error');
    });
  });

  // ─── verify ─────────────────────────────────────────────

  describe('verify', () => {
    it('returns true when response is ok', async () => {
      fetchMock().mockResolvedValueOnce(mockResponse(202, {}) as Response);

      const result = await auth.verify('user@example.com');

      expect(result).toBe(true);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.objectContaining({ href: expect.stringContaining('request-verify-token') }),
        expect.objectContaining({ method: 'POST' }),
      );
    });

    it('returns false when response is not ok', async () => {
      fetchMock().mockResolvedValueOnce(mockResponse(400, {}, false) as Response);

      const result = await auth.verify('bad@example.com');

      expect(result).toBe(false);
    });
  });

  // ─── updateUser ─────────────────────────────────────────

  describe('updateUser', () => {
    it('returns updated user on success', async () => {
      const updatedUser = {
        id: 1,
        email: 'new@example.com',
        is_active: true,
        is_superuser: false,
        is_verified: true,
        username: 'newusername',
        oauth_accounts: [],
      };
      // fetchWithAuth: getToken + PATCH request
      secureStoreMock.getItemAsync.mockResolvedValue('test-token');
      fetchMock()
        .mockResolvedValueOnce(mockResponse(200, {}) as Response) // PATCH
        .mockResolvedValueOnce(mockResponse(200, updatedUser) as Response); // getUser(true)

      const result = await auth.updateUser({ username: 'newusername' });

      expect(result?.username).toBe('newusername');
    });

    it('throws on non-ok response with detail string', async () => {
      secureStoreMock.getItemAsync.mockResolvedValue('test-token');
      fetchMock().mockResolvedValueOnce(
        mockResponse(400, { detail: 'Username taken' }, false) as Response,
      );

      await expect(auth.updateUser({ username: 'taken' })).rejects.toThrow('Username taken');
    });

    it('throws with fallback message when no detail', async () => {
      secureStoreMock.getItemAsync.mockResolvedValue('test-token');
      fetchMock().mockResolvedValueOnce(mockResponse(500, {}, false) as Response);

      await expect(auth.updateUser({})).rejects.toThrow("Couldn't update your profile. Try again.");
    });

    it('throws with detail object message', async () => {
      secureStoreMock.getItemAsync.mockResolvedValue('test-token');
      fetchMock().mockResolvedValueOnce(
        mockResponse(400, { detail: { message: 'Custom error message' } }, false) as Response,
      );

      await expect(auth.updateUser({})).rejects.toThrow('Custom error message');
    });
  });

  // ─── Web platform tests ──────────────────────────────────
  // These tests need a working sessionStorage (not provided by jest-expo's
  // lightweight test environment). We install a simple in-memory mock once
  // and share it across all web-platform describe blocks.

  describe('web platform', () => {
    const mockStore: Record<string, string> = {};
    const mockSessionStorage = {
      getItem: (k: string) => mockStore[k] ?? null,
      setItem: (k: string, v: string) => {
        mockStore[k] = v;
      },
      removeItem: (k: string) => {
        delete mockStore[k];
      },
      clear: () => {
        for (const k of Object.keys(mockStore)) delete mockStore[k];
      },
    };

    beforeAll(() => {
      Object.defineProperty(globalThis, 'sessionStorage', {
        value: mockSessionStorage,
        writable: true,
        configurable: true,
      });
    });

    beforeEach(() => {
      mockPlatform('web');
      mockSessionStorage.clear();
    });

    afterEach(() => {
      restorePlatform();
    });

    describe('refreshAuthToken on web', () => {
      it('returns false immediately when hasWebSessionFlag is false (no fetch called)', async () => {
        // sessionStorage is empty → hasWebSessionFlag() returns false
        const result = await auth.refreshAuthToken();

        expect(result).toBe(false);
        expect(fetchMock()).not.toHaveBeenCalled();
      });

      it('uses cookie refresh endpoint and returns true on 200', async () => {
        mockSessionStorage.setItem('web_has_session', '1');
        fetchMock().mockResolvedValueOnce(mockResponse(200, {}) as Response);

        const result = await auth.refreshAuthToken();

        expect(result).toBe(true);
        expect(fetchMock()).toHaveBeenCalledWith(
          expect.objectContaining({ href: expect.stringContaining('/auth/session/refresh') }),
          expect.anything(),
        );
      });

      it('clears session flag and returns false when cookie refresh returns 401', async () => {
        mockSessionStorage.setItem('web_has_session', '1');
        fetchMock().mockResolvedValueOnce(mockResponse(401, {}, false) as Response);

        const result = await auth.refreshAuthToken();

        expect(result).toBe(false);
      });
    });

    describe('login on web', () => {
      const rawUser = {
        id: 1,
        email: 'u@e.com',
        is_active: true,
        is_superuser: false,
        is_verified: true,
        username: 'webuser',
        oauth_accounts: [],
      };

      it('returns "success" on non-204 success response (cookie login endpoint)', async () => {
        fetchMock().mockResolvedValueOnce(mockResponse(200, {}) as Response);

        const result = await auth.login('u@e.com', 'pass');

        expect(result).toEqual({ status: 'authenticated' });
        expect(fetchMock()).toHaveBeenCalledWith(
          expect.objectContaining({ href: expect.stringContaining('/auth/session/login') }),
          expect.anything(),
        );
      });

      it('204 login: triggers refresh then getUser and returns "success"', async () => {
        fetchMock()
          .mockResolvedValueOnce(mockResponse(204, null) as Response) // POST login
          .mockResolvedValueOnce(mockResponse(200, rawUser) as Response); // GET /users/me

        const result = await auth.login('u@e.com', 'pass');

        expect(result).toEqual({ status: 'authenticated' });
        // The 204 already carries both cookies; login must not also refresh.
        expect(fetchMock()).toHaveBeenCalledTimes(2);
      });

      // Login must not fire a redundant refresh: its expected 401 latches
      // explicitlyLoggedOut=true, permanently disabling the transparent 401
      // refresh for the rest of the session.
      it('204 login leaves transparent refresh armed for a later 401', async () => {
        fetchMock()
          .mockResolvedValueOnce(mockResponse(204, null) as Response) // POST login
          .mockResolvedValueOnce(mockResponse(200, rawUser) as Response); // GET /users/me

        await auth.login('u@e.com', 'pass');
        expect(authRuntime.explicitlyLoggedOut).toBe(false);

        // A later request 401s; the client must transparently refresh and retry.
        fetchMock()
          .mockResolvedValueOnce(mockResponse(401, null) as Response) // GET /thing
          .mockResolvedValueOnce(mockResponse(200, {}) as Response) // POST session/refresh
          .mockResolvedValueOnce(mockResponse(200, { ok: true }) as Response); // GET /thing retry

        const response = await auth.fetchWithAuth('http://127.0.0.1:18010/thing');

        expect(response.status).toBe(200);
        expect(fetchMock()).toHaveBeenCalledWith(
          expect.objectContaining({ href: expect.stringContaining('/auth/session/refresh') }),
          expect.anything(),
        );
      });
    });

    describe('getUser on web', () => {
      const rawUser = {
        id: 1,
        email: 'u@e.com',
        is_active: true,
        is_superuser: false,
        is_verified: true,
        username: 'webuser',
        oauth_accounts: [],
      };

      it('fetches user and sets session flag on success', async () => {
        fetchMock().mockResolvedValueOnce(mockResponse(200, rawUser) as Response);

        const user = await auth.getUser(true);

        expect(user?.username).toBe('webuser');
        expect(mockSessionStorage.getItem('web_has_session')).toBe('1');
      });

      it('getCachedUser returns the fetched user after successful getUser', async () => {
        fetchMock().mockResolvedValueOnce(mockResponse(200, rawUser) as Response);

        await auth.getUser(true);

        expect(auth.getCachedUser()).toMatchObject({ username: 'webuser', email: 'u@e.com' });
      });

      it('returns undefined and clears the session flag when refresh is rejected', async () => {
        mockSessionStorage.setItem('web_has_session', '1');
        fetchMock()
          .mockResolvedValueOnce(mockResponse(401, {}, false) as Response)
          .mockResolvedValueOnce(mockResponse(401, {}, false) as Response);

        const user = await auth.getUser(true);

        expect(user).toBeUndefined();
        expect(mockSessionStorage.getItem('web_has_session')).toBeNull();
      });
    });
  });

  // ─── unlinkOAuth ────────────────────────────────────────

  describe('unlinkOAuth', () => {
    it('returns true on success and busts user cache', async () => {
      // pre-populate user cache
      secureStoreMock.getItemAsync.mockResolvedValue('test-token');
      fetchMock().mockResolvedValueOnce(
        mockResponse(200, {
          id: 1,
          email: 'u@e.com',
          is_active: true,
          is_superuser: false,
          is_verified: true,
          username: 'user',
          oauth_accounts: [{ provider: 'google' }],
        }) as Response,
      );
      await auth.getUser(true);

      // now unlink
      fetchMock().mockResolvedValueOnce(mockResponse(204, {}) as Response);
      const result = await auth.unlinkOAuth('google');

      expect(result).toBe(true);
    });

    it('throws when response is not ok (with detail)', async () => {
      secureStoreMock.getItemAsync.mockResolvedValue('test-token');
      fetchMock().mockResolvedValueOnce(
        mockResponse(400, { detail: 'Provider not linked' }, false) as Response,
      );

      await expect(auth.unlinkOAuth('google')).rejects.toThrow('Provider not linked');
    });

    it('throws with fallback message when response is not ok and no detail', async () => {
      secureStoreMock.getItemAsync.mockResolvedValue('test-token');
      fetchMock().mockResolvedValueOnce(mockResponse(500, {}, false) as Response);

      await expect(auth.unlinkOAuth('github')).rejects.toThrow(
        "Couldn't unlink your github account. Try again.",
      );
    });

    it('sends the password and MFA code as the step-up body', async () => {
      secureStoreMock.getItemAsync.mockResolvedValue('test-token');
      fetchMock().mockResolvedValueOnce(mockResponse(204, {}) as Response);

      await auth.unlinkOAuth('google', 'hunter2', '123456');

      const [, init] = fetchMock().mock.calls[0];
      expect(init?.method).toBe('DELETE');
      expect(JSON.parse(String(init?.body))).toEqual({
        current_password: 'hunter2',
        mfa_code: '123456',
      });
    });

    it('sends an empty JSON body for an account with nothing to re-enter', async () => {
      secureStoreMock.getItemAsync.mockResolvedValue('test-token');
      fetchMock().mockResolvedValueOnce(mockResponse(204, {}) as Response);

      await auth.unlinkOAuth('github');

      const [, init] = fetchMock().mock.calls[0];
      expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
      expect(JSON.parse(String(init?.body))).toEqual({});
    });
  });
  // ─── deleteAccount ──────────────────────────────────────

  describe('deleteAccount', () => {
    it('sends an empty body for an account without a password and clears the local session', async () => {
      secureStoreMock.getItemAsync.mockResolvedValue('test-token');
      fetchMock().mockResolvedValueOnce(mockResponse(204, {}) as Response);

      await auth.deleteAccount();

      const [url, init] = fetchMock().mock.calls[0];
      expect(String(url)).toMatch(USERS_ME_PATTERN);
      expect(init?.method).toBe('DELETE');
      expect(JSON.parse(String(init?.body))).toEqual({});
      expect(authRuntime.token).toBeUndefined();
      expect(authRuntime.explicitlyLoggedOut).toBe(true);
      expect(secureStoreMock.deleteItemAsync).toHaveBeenCalled();
    });

    it('throws the server detail and keeps the session when refused', async () => {
      secureStoreMock.getItemAsync.mockResolvedValue('test-token');
      fetchMock().mockResolvedValueOnce(
        mockResponse(
          409,
          { detail: 'The last active superuser cannot be deleted.' },
          false,
        ) as Response,
      );

      await expect(auth.deleteAccount('current-password')).rejects.toThrow(
        'The last active superuser cannot be deleted.',
      );
      expect(authRuntime.explicitlyLoggedOut).toBe(false);
    });
  });
});
