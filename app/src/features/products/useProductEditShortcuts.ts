import { useFocusEffect } from 'expo-router';
import { useCallback, useLayoutEffect, useRef } from 'react';
import { Platform } from 'react-native';
import { useShortcutsEnabled } from '@/hooks/useShortcutsEnabled';
import { isDialogOpen, isPlainShortcut, isTypingTarget } from '@/utils/keyboardShortcuts';

/** A field the keypress belongs to: Escape there clears/undoes the typing. */
function isTextFieldWithText(target: HTMLElement | null): boolean {
  if (!isTypingTarget(target)) return false;
  return (((target as HTMLInputElement).value ?? target?.textContent) || '') !== '';
}

/**
 * Web-only product-page shortcuts: "e" opens the editor, Escape exits through
 * the header back button's guarded path, Cmd/Ctrl+S saves through the FAB/bar
 * handler. Focus-scoped.
 */
export function useProductEditShortcuts({
  editMode,
  canModerate,
  canSave,
  onEdit,
  onSave,
  onExit,
}: {
  editMode: boolean;
  /** Mirrors the Edit FAB's own `visible={canModerate}`: no shortcut into an editor the user cannot open. */
  canModerate: boolean;
  /** Save is gated the same way the FAB gates it; invalid forms don't save. */
  canSave: boolean;
  onEdit: () => void;
  onSave: () => void;
  onExit: () => void;
}) {
  // Only "e" answers to the switch: Escape and Cmd/Ctrl+S are not character
  // key shortcuts, so SC 2.1.4 does not cover them and turning them off would
  // cost an editor its save and exit keys for nothing.
  const shortcutsEnabled = useShortcutsEnabled();
  // Holds the latest render's save, so a save scheduled below sees the text a
  // field committed after the keypress.
  const saveRef = useRef(() => {});
  useLayoutEffect(() => {
    saveRef.current = () => {
      if (canSave) onSave();
    };
  });
  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== 'web') return;
      function onSaveKey(event: KeyboardEvent) {
        if (!editMode || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 's')
          return;
        if (isDialogOpen() || event.isComposing) return;
        event.preventDefault();
        // The text fields commit on blur. Let React render that commit before saving.
        (document.activeElement as HTMLElement | null)?.blur?.();
        setTimeout(() => saveRef.current(), 0);
      }

      const onKey = (event: KeyboardEvent) => {
        // An open dialog owns the keyboard: Escape must close it, not also exit
        // the page behind it, and Cmd/Ctrl+S must not save-and-navigate from
        // under the scrim. isPlainShortcut checks this for "e"; Escape and
        // Cmd/Ctrl+S are not plain shortcuts, so they need it here.
        if (isDialogOpen()) return;
        if (!editMode) {
          if (shortcutsEnabled && canModerate && isPlainShortcut(event, 'e')) {
            event.preventDefault();
            onEdit();
          }
          return;
        }
        if (event.key !== 'Escape') return;
        if (isTextFieldWithText(event.target as HTMLElement | null)) return;
        onExit();
      };
      // TextInput stops keydown from bubbling on web; only the save shortcut needs capture.
      window.addEventListener('keydown', onSaveKey, true);
      window.addEventListener('keydown', onKey);
      return () => {
        window.removeEventListener('keydown', onSaveKey, true);
        window.removeEventListener('keydown', onKey);
      };
    }, [editMode, shortcutsEnabled, canModerate, onEdit, onExit]),
  );
}
