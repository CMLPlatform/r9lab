import { API_URL } from '@/config';
import { isWeb } from '@/services/storage';
import type { ApiUserRead } from '@/types/api';
import type { User } from '@/types/User';
import { logError } from '@/utils/logging';
import { mapApiUserToUser, shouldSkipUserFetch } from './authHelpers';
import { fetchWithAuth } from './authRefresh';
import { authRuntime } from './authRuntime';
import { hasWebSessionFlag, setWebSessionFlag } from './authSession';

export async function getUser(forceRefresh = false): Promise<User | undefined> {
  try {
    if (authRuntime.user && !forceRefresh) return authRuntime.user;

    if (
      shouldSkipUserFetch({
        forceRefresh,
        explicitlyLoggedOut: authRuntime.explicitlyLoggedOut,
        web: isWeb(),
        hasWebSession: hasWebSessionFlag(),
      })
    ) {
      return;
    }

    if (authRuntime.getUserPromise && !forceRefresh) {
      return await authRuntime.getUserPromise;
    }

    const sequence = ++authRuntime.getUserSequence;
    const promise = (async (): Promise<User | undefined> => {
      const capturedGeneration = authRuntime.authGeneration;
      const url = new URL(`${API_URL}/users/me`);
      const response = await fetchWithAuth(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        rejectUnavailableRefresh: true,
      });

      if (authRuntime.authGeneration !== capturedGeneration) return;
      if (authRuntime.getUserSequence !== sequence) return authRuntime.user;
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          // Definitive rejection: the session is gone.
          setWebSessionFlag(false);
        } else {
          // Transient server error; keep the session flag so later
          // fetches retry instead of treating the user as signed out.
          logError('[GetUser] HTTP', response.status);
        }
        return;
      }

      const data = (await response.json().catch((err: unknown) => {
        logError('[GetUser] Failed to parse response:', err);
        return;
      })) as ApiUserRead | undefined;
      if (!data) return;

      // Re-check after the parse await: a logout may have landed meanwhile.
      if (authRuntime.authGeneration !== capturedGeneration) return;

      // A newer getUser started meanwhile; do not overwrite fresher data.
      if (authRuntime.getUserSequence !== sequence) return authRuntime.user;

      authRuntime.user = mapApiUserToUser(data);
      // A session demonstrably exists: re-enable the transparent 401 refresh.
      authRuntime.explicitlyLoggedOut = false;
      setWebSessionFlag(true);
      return authRuntime.user;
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
    return;
  }
}
