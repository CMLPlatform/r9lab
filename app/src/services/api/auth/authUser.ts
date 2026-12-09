import { API_URL } from '@/config';
import { isWeb } from '@/services/storage';
import type { ApiUserRead } from '@/types/api';
import type { User } from '@/types/User';
import { logError } from '@/utils/logging';
import { mapApiUserToUser, shouldSkipUserFetch } from './authHelpers';
import { fetchWithAuth } from './authRefresh';
import { authRuntime, type ViewerSession } from './authRuntime';
import { hasWebSessionFlag, setWebSessionFlag } from './authSession';

const SIGNED_OUT = { status: 'signed-out' } as const;
const REJECTED = { status: 'signed-out', rejected: true } as const;
const UNAVAILABLE = { status: 'unavailable' } as const;

function cachedViewer(): ViewerSession {
  if (authRuntime.user) return { status: 'confirmed', viewer: authRuntime.user };
  return authRuntime.explicitlyLoggedOut ? SIGNED_OUT : UNAVAILABLE;
}

export async function checkViewer(forceRefresh = true): Promise<ViewerSession> {
  try {
    if (authRuntime.user && !forceRefresh) return cachedViewer();

    if (
      shouldSkipUserFetch({
        forceRefresh,
        explicitlyLoggedOut: authRuntime.explicitlyLoggedOut,
        web: isWeb(),
        hasWebSession: hasWebSessionFlag(),
      })
    ) {
      return SIGNED_OUT;
    }

    if (authRuntime.getUserPromise && !forceRefresh) {
      return await authRuntime.getUserPromise;
    }

    const sequence = ++authRuntime.getUserSequence;
    const promise = (async (): Promise<ViewerSession> => {
      const capturedGeneration = authRuntime.authGeneration;
      const url = new URL(`${API_URL}/users/me`);
      const response = await fetchWithAuth(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        rejectUnavailableRefresh: true,
      });

      if (authRuntime.authGeneration !== capturedGeneration) {
        return authRuntime.explicitlyLoggedOut ? REJECTED : UNAVAILABLE;
      }
      if (authRuntime.getUserSequence !== sequence) return cachedViewer();
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          authRuntime.user = undefined;
          setWebSessionFlag(false);
          return REJECTED;
        }
        logError('[GetUser] HTTP', response.status);
        return UNAVAILABLE;
      }

      const data = (await response.json().catch((err: unknown) => {
        logError('[GetUser] Failed to parse response:', err);
        return;
      })) as ApiUserRead | undefined;
      if (!data) return UNAVAILABLE;

      // Re-check after the parse await: a logout may have landed meanwhile.
      if (authRuntime.authGeneration !== capturedGeneration) {
        return authRuntime.explicitlyLoggedOut ? REJECTED : UNAVAILABLE;
      }

      // A newer getUser started meanwhile; do not overwrite fresher data.
      if (authRuntime.getUserSequence !== sequence) return cachedViewer();

      authRuntime.user = mapApiUserToUser(data);
      // A session demonstrably exists: re-enable the transparent 401 refresh.
      authRuntime.explicitlyLoggedOut = false;
      setWebSessionFlag(true);
      return cachedViewer();
    })();

    authRuntime.getUserPromise = promise;
    try {
      return await promise;
    } finally {
      // Only clear the slot if a newer request has not replaced it.
      if (authRuntime.getUserSequence === sequence) authRuntime.getUserPromise = null;
    }
  } catch (error) {
    logError('[GetUser Fetch Error]:', error);
    return UNAVAILABLE;
  }
}

export async function getUser(forceRefresh = false): Promise<User | undefined> {
  const session = await checkViewer(forceRefresh);
  return session.status === 'confirmed' ? session.viewer : undefined;
}
