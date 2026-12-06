import { describe, expect, it } from 'vitest';
import { ApiError, createApi, signInUrl } from './api.js';

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(status: number, body: unknown) {
  const calls: Call[] = [];
  const impl: typeof fetch = (url, init) => {
    const href = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
    calls.push({ url: href, init: init ?? {} });
    const payload = status === 204 ? null : JSON.stringify(body);
    return Promise.resolve(new Response(payload, { status }));
  };
  return { calls, impl };
}

describe('api client', () => {
  it('sends JSON bodies for state-changing calls', async () => {
    const f = fakeFetch(200, { linkAccess: 'view', members: [] });
    const api = createApi(f.impl);
    await api.setLinkAccess('doc 1', 'view');
    expect(f.calls[0]?.url).toBe('/api/docs/doc%201/link-access');
    expect(f.calls[0]?.init.method).toBe('PUT');
    expect(f.calls[0]?.init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(f.calls[0]?.init.body).toBe('{"linkAccess":"view"}');
    expect(f.calls[0]?.init.credentials).toBe('same-origin');
  });

  it('turns error responses into ApiError with the server message', async () => {
    const api = createApi(fakeFetch(404, { error: 'no SyncPad user with that email' }).impl);
    await expect(api.setMember('d', 'x@example.test', 'editor')).rejects.toEqual(
      new ApiError(404, 'no SyncPad user with that email'),
    );
  });

  it('handles 204 No Content', async () => {
    await expect(createApi(fakeFetch(204, null).impl).logout()).resolves.toBeUndefined();
  });

  it('builds a sign-in URL that returns to the current page', () => {
    expect(signInUrl({ pathname: '/', search: '?doc=abc' })).toBe(
      '/api/auth/google/start?return=%2F%3Fdoc%3Dabc',
    );
  });
});
