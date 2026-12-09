import { type QueryClient, useIsRestoring, useQueryClient } from '@tanstack/react-query';
import { Fragment, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { CenteredSpinner } from '@/components/base/CenteredSpinner';
import { announceDiscardedQueuedItems } from '@/features/products/queries';
import { getToken } from '@/services/api/auth/authRefresh';
import { authRuntime, type ViewerSession } from '@/services/api/auth/authRuntime';
import { hasWebSessionFlag, resetWebViewer } from '@/services/api/auth/authSession';
import { checkViewer } from '@/services/api/auth/authUser';
import { onWebSessionChange } from '@/services/api/auth/webSessionChanges';
import { forgetSavedVersions } from '@/services/api/saving';
import {
  getWebCatalogViewer,
  isViewerCatalogQuery,
  setWebCatalogViewer,
} from '@/services/persistedQueryCache';
import { clearPersistedUserData } from '@/services/storage';
import type { User } from '@/types/User';
import { AuthContext } from './auth';
import { SessionMutationCache } from './SessionMutationCache';

function rejectedStoredNativeSession(session: ViewerSession, initialCheck: boolean) {
  return (
    initialCheck && Platform.OS !== 'web' && session.status === 'signed-out' && session.rejected
  );
}

function discardAccountData(queryClient: QueryClient) {
  const discarded = queryClient
    .getMutationCache()
    .getAll()
    .filter((mutation) => mutation.state.isPaused).length;
  queryClient.clear();
  forgetSavedVersions();
  void clearPersistedUserData();
  return discarded;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | undefined>(undefined);
  const [initializing, setInitializing] = useState(true);
  const [viewerCheck, setViewerCheck] = useState<'pending' | 'failed' | 'retrying'>();
  const [viewerScope, setViewerScope] = useState(0);
  const isRestoring = useIsRestoring();
  const isLoading = isRestoring || initializing || viewerCheck !== undefined;
  const queryClient = useQueryClient();
  const prevUserIdRef = useRef<string | undefined>(undefined);
  const lastAccountIdRef = useRef<string | undefined>(undefined);

  const viewerChange = useRef(0);
  const recordDiscardedItems = useDiscardedItemsNotice();

  const finishViewerCheck = useCallback(
    (session: ViewerSession, initialCheck = false) => {
      if (session.status === 'unavailable') {
        // A timeout or 5xx leaves the session flag set. Keep drafts and queued saves for a retry.
        if (initialCheck) queryClient.removeQueries({ predicate: isViewerCatalogQuery });
        setViewerCheck('failed');
      } else {
        const viewer = session.status === 'confirmed' ? session.viewer : undefined;
        const previousId = prevUserIdRef.current;
        const rejected = rejectedStoredNativeSession(session, initialCheck);
        if (rejected || (previousId !== undefined && previousId !== viewer?.id)) {
          // Drop old caches before the new viewer can render them.
          recordDiscardedItems(discardAccountData(queryClient));
        } else if (previousId !== viewer?.id) {
          // The ownedBy mapping in cached products can change at sign-in.
          void queryClient.invalidateQueries({ queryKey: ['products'] });
          void queryClient.invalidateQueries({ queryKey: ['baseProduct'] });
          void queryClient.invalidateQueries({ queryKey: ['component'] });
        }
        prevUserIdRef.current = viewer?.id;
        const lastAccountId = lastAccountIdRef.current;
        if (viewer && lastAccountId && lastAccountId !== viewer.id) {
          // Remount stale drafts for a new account, without interrupting sign-out navigation.
          setViewerScope((scope) => scope + 1);
        }
        if (viewer) lastAccountIdRef.current = viewer.id;
        setWebCatalogViewer(viewer?.id);
        setUser(viewer);
        setViewerCheck(undefined);
      }
      setInitializing(false);
    },
    [queryClient, recordDiscardedItems],
  );

  useEffect(() => {
    if (isRestoring) return;
    prevUserIdRef.current = getWebCatalogViewer() ?? undefined;
    lastAccountIdRef.current = prevUserIdRef.current;
    let mounted = true;
    const initializeAuth = async (changedSession?: boolean) => {
      if (changedSession === true && !hasWebSessionFlag()) return;
      const current = ++viewerChange.current;
      if (changedSession !== undefined) {
        // A different tab changed the shared cookie. Drop responses keyed to the old viewer.
        setViewerCheck(changedSession ? 'pending' : undefined);
        resetWebViewer(changedSession);
        queryClient.removeQueries({ queryKey: ['revisions'] });
      }
      const hasSession =
        changedSession ?? (Platform.OS === 'web' ? hasWebSessionFlag() : await getToken());
      const session = hasSession ? await checkViewer() : { status: 'signed-out' as const };
      if (mounted && current === viewerChange.current) {
        finishViewerCheck(session, changedSession === undefined);
      }
    };
    void initializeAuth();
    const unsubscribe = onWebSessionChange((signedIn) => void initializeAuth(signedIn));
    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, [queryClient, finishViewerCheck, isRestoring]);

  useQueuedSaveReplay({
    queryClient,
    finishViewerCheck,
    viewerChange,
    ready: !isRestoring && !initializing && (!viewerCheck || viewerCheck === 'failed'),
    viewerId: isLoading ? undefined : user?.id,
  });

  const refetch = useCallback(
    async (forceRefresh = true) => {
      const current = ++viewerChange.current;
      const retrying = Boolean(viewerCheck) && !authRuntime.explicitlyLoggedOut;
      if (retrying) setViewerCheck('retrying');
      const session = await checkViewer(retrying || forceRefresh);
      if (current !== viewerChange.current) return;
      finishViewerCheck(session);
      return session.status === 'confirmed' ? session.viewer : undefined;
    },
    [viewerCheck, finishViewerCheck],
  );

  const contextValue = useMemo(
    () => ({
      user,
      isLoading,
      refetch,
      retrySession: viewerCheck === 'failed' ? refetch : undefined,
      checkingSession: viewerCheck === 'retrying',
    }),
    [user, isLoading, refetch, viewerCheck],
  );

  return initializing ? (
    <CenteredSpinner />
  ) : (
    <AuthContext.Provider value={contextValue}>
      <Fragment key={viewerScope}>{children}</Fragment>
    </AuthContext.Provider>
  );
}

function useQueuedSaveReplay({
  queryClient,
  finishViewerCheck,
  viewerChange,
  ready,
  viewerId,
}: {
  queryClient: QueryClient;
  finishViewerCheck: (session: ViewerSession) => void;
  viewerChange: RefObject<number>;
  ready: boolean;
  viewerId: string | undefined;
}) {
  useEffect(() => {
    const cache = queryClient.getMutationCache();
    if (!ready || !(cache instanceof SessionMutationCache)) return;
    return cache.registerViewerCheck(async () => {
      const web = Platform.OS === 'web';
      if (web && !hasWebSessionFlag()) return false;
      const current = ++viewerChange.current;
      const session = await checkViewer();
      if (current !== viewerChange.current) return false;
      finishViewerCheck(session);
      return session.status === 'confirmed';
    });
  }, [finishViewerCheck, queryClient, ready, viewerChange]);

  useEffect(() => {
    if (viewerId) void queryClient.resumePausedMutations();
  }, [queryClient, viewerId]);
}

function useDiscardedItemsNotice() {
  const [total, setTotal] = useState(0);
  const reported = useRef(0);
  useEffect(() => {
    // At startup and after an account switch the new dialog must mount first.
    if (total > reported.current) {
      const count = total - reported.current;
      reported.current = total;
      announceDiscardedQueuedItems(count);
    }
  }, [total]);
  return useCallback((count: number) => {
    if (count > 0) setTotal((total) => total + count);
  }, []);
}
