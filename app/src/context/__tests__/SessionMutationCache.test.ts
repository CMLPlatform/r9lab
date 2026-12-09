import { expect, it, jest } from '@jest/globals';
import { onlineManager, QueryClient } from '@tanstack/react-query';
import { waitFor } from '@testing-library/react-native';
import { SessionMutationCache } from '@/context/SessionMutationCache';

it('does not continue the next queued write in the same scope during an outage', async () => {
  const cache = new SessionMutationCache();
  const client = new QueryClient({ mutationCache: cache });
  const scope = { id: 'products' };
  const firstWrite = Promise.withResolvers<string>();
  const first = cache.build(client, { scope, mutationFn: () => firstWrite.promise });
  const writeNext = jest.fn(async () => 'second saved');
  const next = cache.build(client, { scope, mutationFn: writeNext });
  const confirm = jest.fn(async () => false);
  const unregister = cache.registerViewerCheck(confirm);
  const firstDone = first.execute(undefined);
  const nextDone = next.execute(undefined);
  expect(next.state.isPaused).toBe(true);

  firstWrite.resolve('first saved');
  await firstDone;
  expect(confirm).toHaveBeenCalledTimes(1);
  await client.resumePausedMutations();
  expect(next.state.isPaused).toBe(true);
  expect(writeNext).not.toHaveBeenCalled();

  unregister();
  cache.registerViewerCheck(async () => true);
  await client.resumePausedMutations();
  await expect(nextDone).resolves.toBe('second saved');
  expect(writeNext).toHaveBeenCalledTimes(1);
  client.clear();
});

it('does not reuse a session check from a previous registration', async () => {
  const cache = new SessionMutationCache();
  const client = new QueryClient({ mutationCache: cache });
  const earlier = Promise.withResolvers<boolean>();
  const laterCheck = jest.fn(async () => false);
  const write = jest.fn(async () => 'saved');
  const removeCheck = cache.registerViewerCheck(() => earlier.promise);
  try {
    const draft = cache.build(client, {});
    const mutation = cache.build(
      client,
      { mutationFn: write },
      {
        ...draft.state,
        isPaused: true,
        status: 'pending',
      },
    );
    cache.remove(draft);
    const stale = client.resumePausedMutations();
    removeCheck();
    cache.registerViewerCheck(laterCheck);
    const current = client.resumePausedMutations();
    earlier.resolve(true);
    await Promise.all([stale, current]);
    expect(laterCheck).toHaveBeenCalledTimes(1);
    expect(mutation.state.isPaused).toBe(true);
    expect(write).not.toHaveBeenCalled();

    cache.registerViewerCheck(async () => true);
    await client.resumePausedMutations();
    await waitFor(() => expect(mutation.state.status).toBe('success'));
    expect(write).toHaveBeenCalledTimes(1);
  } finally {
    client.clear();
    onlineManager.setOnline(true);
  }
});
