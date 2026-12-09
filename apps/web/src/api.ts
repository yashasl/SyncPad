/** Thin client for the SyncPad JSON API (same origin; the session cookie is HttpOnly). */

export type Role = 'owner' | 'editor' | 'viewer';
export type LinkAccess = 'none' | 'view' | 'edit';

/** Public Firebase web config served by the server (not secrets). */
export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
}

export interface Me {
  authEnabled: boolean;
  firebase: FirebaseWebConfig | null;
  user: { id: string; email: string; name: string | null } | null;
}

export interface Sharing {
  linkAccess: LinkAccess;
  members: { email: string; name: string | null; role: Role }[];
  /** Invitations for people who have not signed in yet. */
  invites: { email: string; role: 'editor' | 'viewer' }[];
}

export interface DocumentSummary {
  id: string;
  title: string;
  role: Role;
  updatedAt: string;
  createdAt: string;
}

export interface SearchResult {
  id: string;
  title: string;
  role: Role;
  updatedAt: string;
  snippet: string | null;
}

export interface Version {
  seq: number;
  at: string;
  ops: number;
}

export interface Anchor {
  c: string;
  n: number;
}

export interface CommentView {
  id: string;
  authorId: string | null;
  author: string;
  body: string;
  createdAt: string;
}

export interface Thread extends CommentView {
  start: Anchor;
  end: Anchor;
  quote: string;
  resolved: boolean;
  replies: CommentView[];
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

type Fetch = typeof fetch;

export function createApi(fetchImpl: Fetch = (...args) => fetch(...args)) {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    // State-changing requests send JSON; the browser adds the Origin header (CSRF check).
    const res = await fetchImpl(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (res.status === 204) return undefined as T;
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new ApiError(res.status, data.error ?? `request failed (${res.status})`);
    return data as T;
  }

  return {
    me: () => call<Me>('GET', '/api/me'),
    /** Exchanges a Firebase ID token for a SyncPad session cookie. */
    signIn: (idToken: string) =>
      call<{ user: { email: string; name: string | null } }>('POST', '/api/auth/firebase', {
        idToken,
      }),
    logout: () => call<void>('POST', '/api/logout', {}),
    createDoc: () => call<{ id: string }>('POST', '/api/docs', {}),
    importDoc: (title: string, text: string) =>
      call<{ id: string; characters: number }>('POST', '/api/import', { title, text }),
    search: (q: string) =>
      call<{ results: SearchResult[] }>('GET', `/api/search?q=${encodeURIComponent(q)}`),
    history: (doc: string) =>
      call<{ latestSeq: number; versions: Version[] }>(
        'GET',
        `/api/docs/${encodeURIComponent(doc)}/history`,
      ),
    version: (doc: string, seq: number) =>
      call<{ seq: number; text: string }>(
        'GET',
        `/api/docs/${encodeURIComponent(doc)}/history/${seq}`,
      ),
    restore: (doc: string, seq: number) =>
      call<{ ops: number }>('POST', `/api/docs/${encodeURIComponent(doc)}/restore`, { seq }),
    comments: (doc: string) =>
      call<{ threads: Thread[] }>('GET', `/api/docs/${encodeURIComponent(doc)}/comments`),
    addComment: (doc: string, c: { body: string; start: Anchor; end: Anchor; quote: string }) =>
      call<{ id: string }>('POST', `/api/docs/${encodeURIComponent(doc)}/comments`, c),
    reply: (doc: string, thread: string, body: string) =>
      call<{ id: string }>(
        'POST',
        `/api/docs/${encodeURIComponent(doc)}/comments/${encodeURIComponent(thread)}/replies`,
        { body },
      ),
    resolveThread: (doc: string, thread: string, resolved: boolean) =>
      call<{ resolved: boolean }>(
        'PUT',
        `/api/docs/${encodeURIComponent(doc)}/comments/${encodeURIComponent(thread)}`,
        { resolved },
      ),
    deleteComment: (doc: string, id: string) =>
      call<void>(
        'DELETE',
        `/api/docs/${encodeURIComponent(doc)}/comments/${encodeURIComponent(id)}`,
        {},
      ),
    listDocs: () => call<{ documents: DocumentSummary[] }>('GET', '/api/docs'),
    setTitle: (doc: string, title: string) =>
      call<{ title: string }>('PUT', `/api/docs/${encodeURIComponent(doc)}/title`, { title }),
    sharing: (doc: string) => call<Sharing>('GET', `/api/docs/${encodeURIComponent(doc)}/members`),
    setMember: (doc: string, email: string, role: 'editor' | 'viewer' | null) =>
      call<Sharing>('PUT', `/api/docs/${encodeURIComponent(doc)}/members`, { email, role }),
    setLinkAccess: (doc: string, linkAccess: LinkAccess) =>
      call<Sharing>('PUT', `/api/docs/${encodeURIComponent(doc)}/link-access`, { linkAccess }),
    transferOwner: (doc: string, email: string) =>
      call<Sharing>('PUT', `/api/docs/${encodeURIComponent(doc)}/owner`, { email }),
    deleteDoc: (doc: string) => call<void>('DELETE', `/api/docs/${encodeURIComponent(doc)}`, {}),
  };
}

export type Api = ReturnType<typeof createApi>;
