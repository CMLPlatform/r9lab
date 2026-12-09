import { isWeb, removeLocalItem, setLocalItem } from '@/services/storage';

const VIEWER_CHANGE = 'r9lab-viewer-change';

export function announceWebSessionChange(signedIn: boolean) {
  if (!isWeb()) return;
  // Storage events reach other tabs only. Remove the signal so repeated sign-ins also fire.
  void setLocalItem(VIEWER_CHANGE, signedIn ? 'signed-in' : 'signed-out');
  void removeLocalItem(VIEWER_CHANGE);
}

export function onWebSessionChange(listener: (signedIn: boolean) => void) {
  if (!isWeb() || typeof window.addEventListener !== 'function') return;
  const changed = (event: StorageEvent) => {
    if (event.key !== VIEWER_CHANGE) return;
    if (event.newValue === 'signed-in' || event.newValue === 'signed-out') {
      listener(event.newValue === 'signed-in');
    }
  };
  window.addEventListener('storage', changed);
  return () => window.removeEventListener('storage', changed);
}
