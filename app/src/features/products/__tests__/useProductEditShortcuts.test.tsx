import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, renderHook } from '@testing-library/react-native';
import { useFocusEffect } from 'expo-router';
import { type EffectCallback, useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { useProductEditShortcuts } from '@/features/products/useProductEditShortcuts';
import { setShortcutsEnabled } from '@/hooks/useShortcutsEnabled';

describe('useProductEditShortcuts', () => {
  const originalPlatform = Platform.OS;
  const listeners = new Map<boolean, (event: KeyboardEvent) => void>();
  const addEventListener = jest.fn(
    (_: string, handler: (event: KeyboardEvent) => void, capture: boolean = false) => {
      listeners.set(capture, handler);
    },
  );
  const removeEventListener = jest.fn();
  const onEdit = jest.fn();
  const onSave = jest.fn();
  const onExit = jest.fn();

  function press(event: Partial<KeyboardEvent> & { key: string }, capturesOnly = false) {
    const preventDefault = jest.fn();
    const pressed = { target: { tagName: 'DIV' }, preventDefault, ...event } as KeyboardEvent;
    listeners.get(true)?.(pressed);
    if (!capturesOnly) listeners.get(false)?.(pressed);
    return preventDefault;
  }

  function render(
    overrides: { canSave?: boolean; canModerate?: boolean; editMode?: boolean } = {},
  ) {
    return renderHook(() =>
      useProductEditShortcuts({
        editMode: overrides.editMode ?? true,
        canModerate: overrides.canModerate ?? true,
        canSave: overrides.canSave ?? true,
        onEdit,
        onSave,
        onExit,
      }),
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    listeners.clear();
    setShortcutsEnabled(true);
    // Mirrors useProductsListShortcuts' test: the unit-lane expo-router mock
    // leaves useFocusEffect a no-op, so run the callback via a real effect.
    (useFocusEffect as jest.Mock).mockImplementation((cb: unknown) => {
      useEffect(cb as EffectCallback, [cb]);
    });
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { addEventListener, removeEventListener },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { querySelector: () => null },
    });
  });

  describe('view mode', () => {
    it('opens the editor on "e"', async () => {
      await render({ editMode: false });

      press({ key: 'e' });

      expect(onEdit).toHaveBeenCalled();
    });

    it('ignores "e" when the user does not own the product', async () => {
      await render({ editMode: false, canModerate: false });

      press({ key: 'e' });

      expect(onEdit).not.toHaveBeenCalled();
    });

    it('ignores "e" while typing in a field', async () => {
      await render({ editMode: false });

      press({ key: 'e', target: { tagName: 'INPUT' } as unknown as EventTarget });

      expect(onEdit).not.toHaveBeenCalled();
    });

    it('ignores "e" once single-key shortcuts are switched off', async () => {
      setShortcutsEnabled(false);
      await render({ editMode: false });

      press({ key: 'e' });

      expect(onEdit).not.toHaveBeenCalled();
    });

    it('leaves Escape and Cmd+S to the browser outside edit mode', async () => {
      await render({ editMode: false });

      press({ key: 'Escape' });
      press({ key: 's', metaKey: true });

      expect(onExit).not.toHaveBeenCalled();
      expect(onSave).not.toHaveBeenCalled();
    });
  });

  afterAll(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform });
  });

  it('exits edit mode on Escape', async () => {
    await render();

    await act(() => {
      press({ key: 'Escape' });
    });

    expect(onExit).toHaveBeenCalled();
  });

  // Every shortcut branch must consult isDialogOpen, not only "e": otherwise
  // Escape behind an open dialog closes it AND exits the page, and Cmd/Ctrl+S
  // saves and navigates from under the scrim.
  it('leaves Escape and Cmd/Ctrl+S to an open dialog', async () => {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { querySelector: () => ({}) },
    });
    await render();

    await act(() => {
      press({ key: 'Escape' });
      press({ key: 's', metaKey: true });
    });

    expect(onExit).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('leaves Escape to a text field the user has typed into', async () => {
    await render();

    await act(() => {
      press({ key: 'Escape', target: { tagName: 'INPUT', value: 'half a name' } as never });
    });

    expect(onExit).not.toHaveBeenCalled();
  });

  it('saves on Cmd/Ctrl+S and stops the browser save dialog', async () => {
    await render();

    let preventDefault = jest.fn();
    await act(() => {
      preventDefault = press({ key: 's', metaKey: true });
      jest.runOnlyPendingTimers();
    });

    expect(onSave).toHaveBeenCalled();
    expect(preventDefault).toHaveBeenCalled();
  });

  // Text fields commit on blur, and Cmd+S can fire while the caret is still in
  // one. The focused field must commit first, or the save goes out without the
  // text just typed there.
  it('commits the focused field before saving on Cmd/Ctrl+S', async () => {
    const saved: string[] = [];
    let commit: (text: string) => void = () => {};
    await renderHook(() => {
      const [description, setDescription] = useState('old');
      commit = setDescription;
      useProductEditShortcuts({
        editMode: true,
        canModerate: true,
        canSave: true,
        onEdit,
        onSave: () => saved.push(description),
        onExit,
      });
    });
    // The field holds "typed" as a draft and commits it on blur, like ProductDescription.
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { querySelector: () => null, activeElement: { blur: () => commit('typed') } },
    });

    await act(() => {
      press({ key: 's', metaKey: true });
    });
    await act(() => {
      jest.runOnlyPendingTimers();
    });

    expect(saved).toEqual(['typed']);
  });

  it('receives the save key even when a text input stops bubbling', async () => {
    await render();

    await act(() => {
      press({ key: 's', ctrlKey: true }, true);
      jest.runOnlyPendingTimers();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('swallows Cmd+S but does not save an invalid form', async () => {
    await render({ canSave: false });

    let preventDefault = jest.fn();
    await act(() => {
      preventDefault = press({ key: 's', ctrlKey: true });
      jest.runOnlyPendingTimers();
    });

    expect(onSave).not.toHaveBeenCalled();
    expect(preventDefault).toHaveBeenCalled();
  });

  it('keeps Escape and Cmd+S bound when single-key shortcuts are off', async () => {
    // Neither is a character key shortcut, so SC 2.1.4 does not reach them.
    setShortcutsEnabled(false);
    await render();

    press({ key: 's', metaKey: true });
    press({ key: 'Escape' });
    jest.runOnlyPendingTimers();

    expect(onSave).toHaveBeenCalled();
    expect(onExit).toHaveBeenCalled();
  });

  it('does not listen off web', async () => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });

    await render();
    await render({ editMode: false });

    expect(addEventListener).not.toHaveBeenCalled();
  });
});
