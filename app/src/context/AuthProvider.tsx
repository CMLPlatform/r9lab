import { type QueryClient, useIsRestoring, useQueryClient } from '@tanstack/react-query';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { CenteredSpinner } from '@/components/base/CenteredSpinner';
import { announceDiscardedQueuedItems } from '@/features/products/queries';
import { getToken } from '@/services/api/auth/authRefresh';
import { hasWebSessionFlag, resetWebViewer } from '@/services/api/auth/authSession';
import { getUser } from '@/services/api/auth/authUser';
import { onWebSessionChange } from '@/services/api/auth/webSessionChanges';
import { forgetSavedVersions } from '@/services/api/saving';
import {
  getWebCatalogViewer,
  isViewerCatalogQuery,
  setWebCatalogViewer,
} from '@/services/persistedQueryCache';
import { clearPersistedUserData } from '@/services/storage';
import type { User } from '@/types/User';
import { logError } from '@/utils/logging';
import { AuthContext } from './auth';

function discardAccountData(queryClient: QueryClient) {
  const discarded = queryClient
    .getMutationCache()
    .getAll()
    .filter((mutation) => mutation.state.isPaused).length;
  if (discarded > 0) announceDiscardedQueuedItems(discarded);
  queryClient.clear();
  forgetSavedVersions();
  void clearPersistedUserData();
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | undefined>(undefined);
  const [initializing, setInitializing] = useState(true);
  const [viewerCheck, setViewerCheck] = useState<'pending' | 'failed'>();
  const [viewerScope, setViewerScope] = useState(0);
  const isRestoring = useIsRestoring();
  const isLoading = isRestoring || initializing || viewerCheck !== undefined;
  const queryClient = useQueryClient();
  const prevUserIdRef = useRef<string | undefined>(undefined);
  const lastAccountIdRef = useRef<string | undefined>(undefined);

  const viewerChange = useRef(0);

  const finishViewerCheck = useCallback(
    (viewer: User | undefined, initialCheck = false) => {
      if (!viewer && hasWebSessionFlag()) {
        // A timeout or 5xx leaves the session flag set. Keep drafts and queued saves for a retry.
        if (initialCheck) queryClient.removeQueries({ predicate: isViewerCatalogQuery });
        setViewerCheck('failed');
      } else {
        const previousId = prevUserIdRef.current;
        if (previousId !== viewer?.id) {
          if (previousId !== undefined) {
            // Drop old caches before the new viewer can render them.
            discardAccountData(queryClient);
          } else {
            // The ownedBy mapping in cached products can change at sign-in.
            void queryClient.invalidateQueries({ queryKey: ['products'] });
            void queryClient.invalidateQueries({ queryKey: ['baseProduct'] });
            void queryClient.invalidateQueries({ queryKey: ['component'] });
          }
          prevUserIdRef.current = viewer?.id;
        }
        if (viewer) {
          const lastAccountId = lastAccountIdRef.current;
          if (lastAccountId && lastAccountId !== viewer.id) {
            // Remount stale drafts for a new account, without interrupting sign-out navigation.
            setViewerScope((scope) => scope + 1);
          }
          lastAccountIdRef.current = viewer.id;
        }
        setWebCatalogViewer(viewer?.id);
        setUser(viewer);
        setViewerCheck(undefined);
      }
      setInitializing(false);
    },
    [queryClient],
  );

  useEffect(() => {
    if (isRestoring) return;
    prevUserIdRef.current = getWebCatalogViewer() ?? undefined;
    lastAccountIdRef.current = prevUserIdRef.current;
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
      if (mounted && current === viewerChange.current) {
        finishViewerCheck(viewer, changedSession === undefined);
      }
    };
    void initializeAuth();
    const unsubscribe = onWebSessionChange((signedIn) => void initializeAuth(signedIn));
    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, [queryClient, finishViewerCheck, isRestoring]);

  useEffect(() => {
    if (!isLoading && user?.id) void queryClient.resumePausedMutations();
  }, [isLoading, queryClient, user?.id]);

  const refetch = useCallback(
    async (forceRefresh = true) => {
      const current = ++viewerChange.current;
      const checking = viewerCheck !== undefined;
      if (checking) setViewerCheck('pending');
      const viewer = await getUser(checking || forceRefresh);
      if (current !== viewerChange.current) return;
      finishViewerCheck(viewer);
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

  return (
    <AuthContext.Provider value={contextValue}>
      <Fragment key={viewerScope}>{children}</Fragment>
    </AuthContext.Provider>
  );
}
