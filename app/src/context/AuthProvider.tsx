import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { CenteredSpinner } from '@/components/base/CenteredSpinner';
import { announceDiscardedQueuedItems } from '@/features/products/queries';
import { getToken } from '@/services/api/auth/authRefresh';
import { hasWebSessionFlag, resetWebViewer } from '@/services/api/auth/authSession';
import { getUser } from '@/services/api/auth/authUser';
import { onWebSessionChange } from '@/services/api/auth/webSessionChanges';
import { forgetSavedVersions } from '@/services/api/saving';
import { clearPersistedUserData } from '@/services/storage';
import type { User } from '@/types/User';
import { logError } from '@/utils/logging';
import { AuthContext } from './auth';

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | undefined>(undefined);
  const [initializing, setInitializing] = useState(true);
  const [viewerCheck, setViewerCheck] = useState<'pending' | 'failed'>();
  const isLoading = initializing || viewerCheck !== undefined;
  const queryClient = useQueryClient();
  const prevUserIdRef = useRef<string | undefined>(undefined);

  const viewerChange = useRef(0);

  // The `ownedBy: 'me'` mapping baked into cached products is stale when the user changes.
  useEffect(() => {
    if (isLoading) return;
    const wasSignedIn = prevUserIdRef.current !== undefined;
    if (prevUserIdRef.current === user?.id) return;
    prevUserIdRef.current = user?.id;

    if (wasSignedIn && user === undefined) {
      // The clear below drops saves still queued offline; report them, whether
      // the user signed out or the session was lost.
      const discarded = queryClient
        .getMutationCache()
        .getAll()
        .filter((mutation) => mutation.state.isPaused).length;
      if (discarded > 0) announceDiscardedQueuedItems(discarded);
      // Shared device: wipe the in-memory cache and both persisted copies, or
      // the next user sees this one's data (query cache lives 24h, recents forever).
      queryClient.clear();
      forgetSavedVersions();
      void clearPersistedUserData();
      return;
    }

    queryClient.invalidateQueries({ queryKey: ['products'] });
    queryClient.invalidateQueries({ queryKey: ['baseProduct'] });
    queryClient.invalidateQueries({ queryKey: ['component'] });
  }, [user, isLoading, queryClient]);

  const finishViewerCheck = useCallback((viewer: User | undefined, checking: boolean) => {
    if (checking && !viewer && hasWebSessionFlag()) {
      // A timeout or 5xx leaves the session flag set. Keep drafts and queued saves for a retry.
      setViewerCheck('failed');
    } else {
      setUser(viewer);
      setViewerCheck(undefined);
    }
    setInitializing(false);
  }, []);

  useEffect(() => {
    let mounted = true;
    const initializeAuth = async (changedSession?: boolean) => {
      if (changedSession === true && !hasWebSessionFlag()) return;
      const current = ++viewerChange.current;
      let viewer: User | undefined;
      try {
        if (changedSession !== undefined) {
          // A different tab changed the shared cookie. Drop responses keyed to the old viewer.
          setViewerCheck(changedSession ? 'pending' : undefined);
          resetWebViewer(changedSession);
          queryClient.removeQueries({ queryKey: ['revisions'] });
        }
        const hasSession =
          changedSession ?? (Platform.OS === 'web' ? hasWebSessionFlag() : await getToken());
        if (hasSession) viewer = await getUser(true);
      } catch (error) {
        logError('[AuthProvider] Initialization error:', error);
      }
      if (mounted && current === viewerChange.current)
        finishViewerCheck(viewer, changedSession === true);
    };
    void initializeAuth();
    const unsubscribe = onWebSessionChange((signedIn) => void initializeAuth(signedIn));
    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, [queryClient, finishViewerCheck]);

  const refetch = useCallback(
    async (forceRefresh = true) => {
      const current = ++viewerChange.current;
      const checking = viewerCheck !== undefined;
      if (checking) setViewerCheck('pending');
      const viewer = await getUser(checking || forceRefresh);
      if (current !== viewerChange.current) return;
      finishViewerCheck(viewer, checking);
      return viewer;
    },
    [viewerCheck, finishViewerCheck],
  );

  const contextValue = useMemo(
    () => ({
      user,
      isLoading,
      refetch,
      retrySession: viewerCheck === 'failed' ? refetch : undefined,
    }),
    [user, isLoading, refetch, viewerCheck],
  );

  if (initializing) {
    return <CenteredSpinner />;
  }

  return <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>;
}
