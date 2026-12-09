import { describe, expect, it, jest } from '@jest/globals';
import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, screen } from '@testing-library/react-native';
import { OfflineBanner } from '@/components/base/OfflineBanner';
import { renderWithProviders } from '@/test-utils/render';

const OFFLINE_TEXT = /offline/i;

describe('OfflineBanner', () => {
  afterEach(async () => {
    await act(() => onlineManager.setOnline(true));
  });

  it('keeps an empty polite live region mounted while online', async () => {
    await renderWithProviders(<OfflineBanner />);
    expect(screen.queryByText(OFFLINE_TEXT)).toBeNull();
    const region = screen.getByTestId('offline-live-region');
    expect(region.props.accessibilityLiveRegion).toBe('polite');
    expect(region.props.role).toBe('status');
  });

  it('shows a polite live-region message when offline', async () => {
    await renderWithProviders(<OfflineBanner />);
    await act(() => onlineManager.setOnline(false));
    const message = screen.getByText(OFFLINE_TEXT);
    expect(message).toBeOnTheScreen();
    expect(screen.getByTestId('offline-live-region')).toContainElement(message);
  });

  it('offers session recovery only once the connection is back', async () => {
    const retry = jest.fn();
    await renderWithProviders(<OfflineBanner hasQueuedSaves retrySession={retry} />);
    await act(() => onlineManager.setOnline(false));
    expect(screen.queryByRole('button', { name: 'Retry session' })).toBeNull();

    await act(() => onlineManager.setOnline(true));
    expect(screen.getByText('Your saves are queued', { exact: false })).toBeOnTheScreen();
    await fireEvent.press(screen.getByRole('button', { name: 'Retry session' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('offers session recovery even with no queued saves', async () => {
    await renderWithProviders(<OfflineBanner retrySession={jest.fn()} />);
    expect(screen.getByText('Could not confirm your session.')).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Retry session' })).toBeEnabled();
  });

  it('keeps the session retry control mounted while checking', async () => {
    const retry = jest.fn();
    const button = () => screen.getByRole('button', { name: 'Retry session' });
    await renderWithProviders(<OfflineBanner retrySession={retry} />);
    const initial = button();
    await screen.rerender(<OfflineBanner checkingSession />);
    expect(button()).toBe(initial);
    expect(button().props.accessibilityState).toMatchObject({ busy: true });
    await fireEvent.press(button());
    expect(retry).not.toHaveBeenCalled();
    expect(screen.getByText('Checking your session…')).toBeOnTheScreen();
    await screen.rerender(<OfflineBanner retrySession={retry} />);
    expect(button()).toBe(initial);
    expect(button().props.accessibilityState).toMatchObject({ busy: false });
  });

  it('hides again once back online', async () => {
    await renderWithProviders(<OfflineBanner />);
    await act(() => onlineManager.setOnline(false));
    expect(screen.getByText(OFFLINE_TEXT)).toBeOnTheScreen();
    await act(() => onlineManager.setOnline(true));
    expect(screen.queryByText(OFFLINE_TEXT)).toBeNull();
  });
});
