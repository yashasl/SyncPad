/** Thin client for the SyncPad JSON API (same origin; the session cookie is HttpOnly). */

export type Role = 'owner' | 'editor' | 'viewer';
export type LinkAccess = 'none' | 'view' | 'edit';

export interface Me {
  authEnabled: boolean;
  user: { email: string; name: string | null } | null;
}

export interface Sharing {
  linkAccess: LinkAccess;
  members: { email: string; name: string | null; role: Role }[];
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
    logout: () => call<void>('POST', '/api/logout', {}),
    createDoc: () => call<{ id: string }>('POST', '/api/docs', {}),
    sharing: (doc: string) => call<Sharing>('GET', `/api/docs/${encodeURIComponent(doc)}/members`),
    setMember: (doc: string, email: string, role: 'editor' | 'viewer' | null) =>
      call<Sharing>('PUT', `/api/docs/${encodeURIComponent(doc)}/members`, { email, role }),
    setLinkAccess: (doc: string, linkAccess: LinkAccess) =>
      call<Sharing>('PUT', `/api/docs/${encodeURIComponent(doc)}/link-access`, { linkAccess }),
  };
}

export type Api = ReturnType<typeof createApi>;

/** Where the sign-in button points; returns here afterwards. */
export function signInUrl(location: { pathname: string; search: string }): string {
  return `/api/auth/google/start?return=${encodeURIComponent(location.pathname + location.search)}`;
}
