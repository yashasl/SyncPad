import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Accounts, EmailInUseError, SESSION_TTL_MS, type Session } from './accounts.js';
import { LOGIN_TTL_MS, LoginError, type OidcLogin } from './auth.js';
import type { Config } from './config.js';
import type { SlidingWindowCounter } from './limits.js';
import { errorFields, type Logger } from './logger.js';
import { isUuid } from './protocol.js';

export const SESSION_COOKIE = 'syncpad_session';
export const LOGIN_COOKIE = 'syncpad_login';
const MAX_BODY_BYTES = 16 * 1024;

export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (name && !out.has(name)) out.set(name, value);
  }
  return out;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ApiDeps {
  config: Config;
  accounts: Accounts;
  login: OidcLogin | null;
  newDocs: SlidingWindowCounter;
  logins: SlidingWindowCounter;
  log: Logger;
  clientIp(req: IncomingMessage): string;
  /** Re-checks every open socket of a document after its permissions changed. */
  reevaluate(docId: string): Promise<void>;
  /** Closes the sockets opened with a session (on logout). */
  closeSession(sessionId: string): void;
}

/** Small JSON API on plain node:http. Returns false if the path is not under /api/. */
export function createApi(deps: ApiDeps) {
  const { config, accounts, log } = deps;
  const secure = config.publicUrl.startsWith('https://');

  function cookie(name: string, value: string, path: string, maxAgeSec: number): string {
    return (
      `${name}=${value}; Path=${path}; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Lax` +
      (secure ? '; Secure' : '')
    );
  }

  function send(res: ServerResponse, status: number, body: unknown, headers = {}): void {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  }

  function redirect(res: ServerResponse, location: string, setCookies: string[]): void {
    res.writeHead(302, {
      Location: location,
      'Cache-Control': 'no-store',
      'Set-Cookie': setCookies,
    });
    res.end();
  }

  async function sessionOf(req: IncomingMessage): Promise<Session | null> {
    const token = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    if (!token || token.length > 128) return null;
    return accounts.sessionForToken(token);
  }

  async function requireSession(req: IncomingMessage): Promise<Session> {
    const s = await sessionOf(req);
    if (!s) throw new HttpError(401, 'sign in required');
    return s;
  }

  /** CSRF: state-changing requests must come from an allowed Origin and send JSON. */
  function checkCsrf(req: IncomingMessage): void {
    const origin = req.headers.origin;
    if (origin === undefined || !config.allowedOrigins.has(origin)) {
      throw new HttpError(403, 'cross-site request blocked');
    }
    const type = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
    if (type !== 'application/json')
      throw new HttpError(415, 'content-type must be application/json');
  }

  async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body too large');
      chunks.push(chunk);
    }
    let v: unknown;
    try {
      v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      throw new HttpError(400, 'invalid JSON');
    }
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      throw new HttpError(400, 'body must be a JSON object');
    }
    return v as Record<string, unknown>;
  }

  function exactKeys(body: Record<string, unknown>, keys: string[]): void {
    const actual = Object.keys(body);
    if (actual.length !== keys.length || !keys.every((k) => Object.hasOwn(body, k))) {
      throw new HttpError(400, `body must have exactly the keys ${keys.join(', ')}`);
    }
  }

  /** The caller must own the document; anything else looks like "not found" (no IDOR leak). */
  async function requireOwner(docId: string, userId: string): Promise<void> {
    if ((await accounts.memberRole(docId, userId)) !== 'owner') {
      throw new HttpError(404, 'document not found');
    }
  }

  async function membersBody(docId: string) {
    return {
      linkAccess: await accounts.linkAccess(docId),
      members: (await accounts.members(docId)).map((m) => ({
        email: m.email,
        name: m.name,
        role: m.role,
      })),
    };
  }

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { pathname } = url;
    const method = req.method ?? 'GET';

    if (pathname === '/api/me' && method === 'GET') {
      const s = await sessionOf(req);
      return send(res, 200, {
        authEnabled: deps.login !== null,
        user: s ? { email: s.user.email, name: s.user.name } : null,
      });
    }

    if (pathname === '/api/auth/google/start' && method === 'GET') {
      if (!deps.login) throw new HttpError(404, 'sign-in is not configured');
      const ip = deps.clientIp(req);
      if (!deps.logins.allowed(ip)) throw new HttpError(429, 'too many sign-in attempts');
      deps.logins.record(ip);
      const { location, loginId } = await deps.login.start(url.searchParams.get('return') ?? '/');
      return redirect(res, location, [
        cookie(LOGIN_COOKIE, loginId, '/api/auth', LOGIN_TTL_MS / 1000),
      ]);
    }

    if (pathname === '/api/auth/google/callback' && method === 'GET') {
      if (!deps.login) throw new HttpError(404, 'sign-in is not configured');
      const clear = cookie(LOGIN_COOKIE, '', '/api/auth', 0);
      const loginId = parseCookies(req.headers.cookie).get(LOGIN_COOKIE);
      try {
        // The redirect URI is derived from this URL, so build it from the public origin.
        const callbackUrl = new URL(`${pathname}${url.search}`, config.publicUrl);
        const { claims, returnTo } = await deps.login.finish(loginId, callbackUrl);
        const user = await accounts.upsertUser(claims);
        const token = await accounts.createSession(user.id);
        log.info('signed in');
        return redirect(res, returnTo, [
          clear,
          cookie(SESSION_COOKIE, token, '/', SESSION_TTL_MS / 1000),
        ]);
      } catch (err) {
        if (!(err instanceof LoginError) && !(err instanceof EmailInUseError)) throw err;
        log.warn('sign-in failed', { reason: err.message });
        const reason = err instanceof EmailInUseError ? 'email_in_use' : 'failed';
        return redirect(res, `/?login=${reason}`, [clear]);
      }
    }

    if (pathname === '/api/logout' && method === 'POST') {
      checkCsrf(req);
      await readJson(req);
      const s = await sessionOf(req);
      if (s) {
        await accounts.deleteSession(s.sessionId);
        deps.closeSession(s.sessionId);
      }
      return send(res, 204, undefined, { 'Set-Cookie': cookie(SESSION_COOKIE, '', '/', 0) });
    }

    if (pathname === '/api/docs' && method === 'POST') {
      checkCsrf(req);
      exactKeys(await readJson(req), []);
      const s = await requireSession(req);
      const ip = deps.clientIp(req);
      if (!deps.newDocs.allowed(ip)) throw new HttpError(429, 'too many new documents');
      const id = randomUUID();
      await accounts.createDocument(id, s.user.id);
      deps.newDocs.record(ip);
      return send(res, 201, { id });
    }

    const m = /^\/api\/docs\/([^/]+)\/(members|link-access)$/.exec(pathname);
    if (m) {
      const docId = (m[1] as string).toLowerCase();
      if (!isUuid(docId)) throw new HttpError(404, 'document not found');
      if (m[2] === 'members' && method === 'GET') {
        const s = await requireSession(req);
        await requireOwner(docId, s.user.id);
        return send(res, 200, await membersBody(docId));
      }
      if (m[2] === 'members' && method === 'PUT') {
        checkCsrf(req);
        const body = await readJson(req);
        exactKeys(body, ['email', 'role']);
        const s = await requireSession(req);
        await requireOwner(docId, s.user.id);
        const { email, role } = body;
        if (typeof email !== 'string' || email.length < 3 || email.length > 320) {
          throw new HttpError(400, 'email must be a string');
        }
        if (role !== 'editor' && role !== 'viewer' && role !== null) {
          throw new HttpError(400, 'role must be "editor", "viewer" or null');
        }
        const target = await accounts.userByEmail(email);
        if (!target) {
          throw new HttpError(404, 'no SyncPad user with that email (they must sign in once)');
        }
        if (target.id === s.user.id) throw new HttpError(400, 'you cannot change your own role');
        await accounts.setMember(docId, target.id, role);
        await deps.reevaluate(docId);
        return send(res, 200, await membersBody(docId));
      }
      if (m[2] === 'link-access' && method === 'PUT') {
        checkCsrf(req);
        const body = await readJson(req);
        exactKeys(body, ['linkAccess']);
        const s = await requireSession(req);
        await requireOwner(docId, s.user.id);
        const access = body.linkAccess;
        if (access !== 'none' && access !== 'view' && access !== 'edit') {
          throw new HttpError(400, 'linkAccess must be "none", "view" or "edit"');
        }
        await accounts.setLinkAccess(docId, access);
        await deps.reevaluate(docId);
        return send(res, 200, await membersBody(docId));
      }
    }

    throw new HttpError(404, 'not found');
  }

  return async function handleApi(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith('/api/')) return false;
    try {
      await route(req, res, url);
    } catch (err) {
      if (err instanceof HttpError) {
        if (!res.headersSent) send(res, err.status, { error: err.message });
      } else {
        log.error('api error', errorFields(err));
        if (!res.headersSent) send(res, 500, { error: 'internal error' });
      }
    }
    return true;
  };
}
