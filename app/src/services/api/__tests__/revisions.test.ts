import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { HttpResponse, http } from 'msw';
import { API_URL } from '@/config';
import { authRuntime } from '@/services/api/auth/authRuntime';
import { getRevisions } from '@/services/api/products';
import { mockPlatform, restorePlatform, server } from '@/test-utils/index';

function captureAuthorization(): { header: string | null | undefined } {
  const seen: { header: string | null | undefined } = { header: undefined };
  server.use(
    http.get(`${API_URL}/products/:id/revisions`, ({ request }) => {
      seen.header = request.headers.get('Authorization');
      return HttpResponse.json({ items: [], total: 0, page: 1, size: 20, pages: 0 });
    }),
  );
  return seen;
}

describe('getRevisions', () => {
  afterEach(() => {
    authRuntime.token = undefined;
    restorePlatform();
    jest.restoreAllMocks();
  });

  // Native has no session cookie: without the token the owner gets the redacted view.
  it('sends the access token when signed in', async () => {
    authRuntime.token = 'tok-123';
    const seen = captureAuthorization();

    await getRevisions(42, 'product', true);

    expect(seen.header).toBe('Bearer tok-123');
  });

  it('omits cookies and the access token on a guest history request', async () => {
    mockPlatform('web');
    authRuntime.token = 'tok-123';
    const seen = captureAuthorization();
    const fetch = jest.spyOn(globalThis, 'fetch');

    await getRevisions(42, 'product', false);

    expect(seen.header).toBeNull();
    expect(fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ credentials: 'omit' }),
    );
  });
});
