import { describe, expect, it } from 'vitest';
import { ApiError, createApi } from './api.js';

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

  it('lists documents and renames with a JSON PUT', async () => {
    const list = fakeFetch(200, { documents: [] });
    await createApi(list.impl).listDocs();
    expect(list.calls[0]?.url).toBe('/api/docs');
    expect(list.calls[0]?.init.method).toBe('GET');
    const put = fakeFetch(200, { title: 'Plan' });
    expect(await createApi(put.impl).setTitle('d 1', 'Plan')).toEqual({ title: 'Plan' });
    expect(put.calls[0]?.url).toBe('/api/docs/d%201/title');
    expect(put.calls[0]?.init.method).toBe('PUT');
    expect(put.calls[0]?.init.body).toBe('{"title":"Plan"}');
  });

  it('imports a file with one JSON POST', async () => {
    const f = fakeFetch(201, { id: 'd1', characters: 2 });
    expect(await createApi(f.impl).importDoc('notes', 'hi')).toEqual({ id: 'd1', characters: 2 });
    expect(f.calls[0]?.url).toBe('/api/import');
    expect(f.calls[0]?.init.method).toBe('POST');
    expect(f.calls[0]?.init.body).toBe('{"title":"notes","text":"hi"}');
  });

  it('transfers ownership and deletes with CSRF-safe JSON requests', async () => {
    const t = fakeFetch(200, { linkAccess: 'none', members: [], invites: [] });
    await createApi(t.impl).transferOwner('d1', 'bob@example.test');
    expect(t.calls[0]?.url).toBe('/api/docs/d1/owner');
    expect(t.calls[0]?.init.method).toBe('PUT');
    expect(t.calls[0]?.init.body).toBe('{"email":"bob@example.test"}');
    const d = fakeFetch(204, null);
    await expect(createApi(d.impl).deleteDoc('d1')).resolves.toBeUndefined();
    expect(d.calls[0]?.url).toBe('/api/docs/d1');
    expect(d.calls[0]?.init.method).toBe('DELETE');
    expect(d.calls[0]?.init.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('searches with an encoded query', async () => {
    const f = fakeFetch(200, { results: [] });
    await createApi(f.impl).search('50% & more');
    expect(f.calls[0]?.url).toBe('/api/search?q=50%25%20%26%20more');
    expect(f.calls[0]?.init.method).toBe('GET');
  });

  it('reads history and restores with a JSON POST', async () => {
    const h = fakeFetch(200, { latestSeq: 3, versions: [] });
    await createApi(h.impl).history('d1');
    expect(h.calls[0]?.url).toBe('/api/docs/d1/history');
    const v = fakeFetch(200, { seq: 2, text: 'ab' });
    expect(await createApi(v.impl).version('d1', 2)).toEqual({ seq: 2, text: 'ab' });
    expect(v.calls[0]?.url).toBe('/api/docs/d1/history/2');
    const r = fakeFetch(200, { ops: 4 });
    expect(await createApi(r.impl).restore('d1', 2)).toEqual({ ops: 4 });
    expect(r.calls[0]?.url).toBe('/api/docs/d1/restore');
    expect(r.calls[0]?.init.method).toBe('POST');
    expect(r.calls[0]?.init.body).toBe('{"seq":2}');
  });

  it('reads and writes comments with CSRF-safe JSON requests', async () => {
    const a = { c: 'x', n: 1 };
    const run = async (call: (api: ReturnType<typeof createApi>) => Promise<unknown>) => {
      const f = fakeFetch(200, { threads: [], id: 'c1', resolved: true });
      await call(createApi(f.impl));
      return f.calls[0];
    };
    expect((await run((x) => x.comments('d1')))?.url).toBe('/api/docs/d1/comments');
    const add = await run((x) => x.addComment('d1', { body: 'hi', start: a, end: a, quote: 'q' }));
    expect([add?.url, add?.init.method, add?.init.body]).toEqual([
      '/api/docs/d1/comments',
      'POST',
      '{"body":"hi","start":{"c":"x","n":1},"end":{"c":"x","n":1},"quote":"q"}',
    ]);
    const rep = await run((x) => x.reply('d1', 't1', 'yes'));
    expect([rep?.url, rep?.init.method]).toEqual(['/api/docs/d1/comments/t1/replies', 'POST']);
    const res = await run((x) => x.resolveThread('d1', 't1', true));
    expect([res?.url, res?.init.method, res?.init.body]).toEqual([
      '/api/docs/d1/comments/t1',
      'PUT',
      '{"resolved":true}',
    ]);
    const del = await run((x) => x.deleteComment('d1', 't1'));
    expect([del?.url, del?.init.method]).toEqual(['/api/docs/d1/comments/t1', 'DELETE']);
  });

  it('posts the Firebase ID token to the exchange endpoint', async () => {
    const f = fakeFetch(200, { user: { email: 'a@example.test', name: null } });
    await createApi(f.impl).signIn('header.payload.signature');
    expect(f.calls[0]?.url).toBe('/api/auth/firebase');
    expect(f.calls[0]?.init.method).toBe('POST');
    expect(f.calls[0]?.init.body).toBe('{"idToken":"header.payload.signature"}');
  });
});
