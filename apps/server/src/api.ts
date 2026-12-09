import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  Accounts,
  EmailInUseError,
  InviteLimitError,
  canEdit,
  displayNameOf,
  MAX_TITLE_LENGTH,
  SESSION_TTL_MS,
  type Session,
} from './accounts.js';
import { TokenError, type FirebaseTokenVerifier } from './firebase.js';
import { Comments, MAX_COMMENT_LENGTH, MAX_QUOTE_LENGTH, ThreadLimitError } from './comments.js';
import type { History } from './history.js';
import type { Config } from './config.js';
import type { SlidingWindowCounter } from './limits.js';
import { errorFields, type Logger } from './logger.js';
import { ProtocolError, anchorId, isUuid } from './protocol.js';

export const SESSION_COOKIE = 'syncpad_session';
const MAX_BODY_BYTES = 16 * 1024;
/** Only POST /api/import accepts a larger body (nginx allows the same for that path). */
const MAX_IMPORT_BODY_BYTES = 256 * 1024;
export const MAX_IMPORT_CHARACTERS = 50_000;

const isControl = (ch: string) => {
  const c = ch.codePointAt(0) ?? 0;
  return c < 0x20 || c === 0x7f;
};

/** True if the string has a lone (unpaired) surrogate. */
const hasLoneSurrogate = (s: string) =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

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
  /** null when Firebase sign-in is not configured. */
  firebase: FirebaseTokenVerifier | null;
  newDocs: SlidingWindowCounter;
  logins: SlidingWindowCounter;
  log: Logger;
  clientIp(req: IncomingMessage): string;
  /** Re-checks every open socket of a document after its permissions changed. */
  reevaluate(docId: string): Promise<void>;
  /** Closes the sockets opened with a session (on logout). */
  closeSession(sessionId: string): void;
  /** Tells every open socket of a document its new title. */
  broadcastTitle(docId: string, title: string): void;
  /** Closes every socket of a deleted document (they must not reconnect). */
  closeDocument(docId: string): void;
  /** Brings a document's snapshot up to date (used after an import). */
  refreshSnapshot(docId: string): Promise<void>;
  history: History;
  /** Restores a past version as new edits (see server.ts). */
  restore(docId: string, seq: number): Promise<{ status: 'ok' | 'doc-full'; ops: number }>;
  comments: Comments;
  /** Per-user limit on comment writes. */
  commentWrites: SlidingWindowCounter;
  /** Tells open sockets that the document's comments changed (clients refetch). */
  commentsChanged(docId: string): void;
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

  /** Trimmed comment text, 1 to MAX_COMMENT_LENGTH characters; newlines and tabs allowed. */
  function parseCommentBody(value: unknown): string {
    if (typeof value !== 'string') throw new HttpError(400, 'body must be a string');
    const text = value.trim();
    const chars = [...text];
    if (chars.length < 1 || chars.length > MAX_COMMENT_LENGTH) {
      throw new HttpError(400, `body must be 1-${MAX_COMMENT_LENGTH} characters`);
    }
    if (chars.some((ch) => ch !== '\n' && ch !== '\t' && isControl(ch))) {
      throw new HttpError(400, 'body must not contain control characters');
    }
    if (hasLoneSurrogate(text)) throw new HttpError(400, 'body is not valid Unicode');
    return text;
  }

  /** Trimmed title; at most MAX_TITLE_LENGTH code points and no control characters. */
  function parseTitle(value: unknown): string {
    if (typeof value !== 'string') throw new HttpError(400, 'title must be a string');
    const title = value.trim();
    if ([...title].length > MAX_TITLE_LENGTH) {
      throw new HttpError(400, `title must be at most ${MAX_TITLE_LENGTH} characters`);
    }
    if ([...title].some(isControl)) {
      throw new HttpError(400, 'title must not contain control characters');
    }
    return title;
  }

  async function readJson(
    req: IncomingMessage,
    maxBytes = MAX_BODY_BYTES,
  ): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) throw new HttpError(413, 'request body too large');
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
      invites: await accounts.invites(docId),
    };
  }

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const { pathname } = url;
    const method = req.method ?? 'GET';

    if (pathname === '/api/me' && method === 'GET') {
      const s = await sessionOf(req);
      const fb = config.firebase;
      return send(res, 200, {
        authEnabled: fb !== null,
        // Public web config for the Firebase SDK in the browser (not secrets).
        firebase: fb
          ? { apiKey: fb.apiKey, authDomain: fb.authDomain, projectId: fb.projectId }
          : null,
        user: s ? { id: s.user.id, email: s.user.email, name: s.user.name } : null,
      });
    }

    // Exchanges a fresh Firebase ID token (from the browser's Google sign-in) for a SyncPad
    // session cookie. CSRF-checked like every state-changing request.
    if (pathname === '/api/auth/firebase' && method === 'POST') {
      if (!deps.firebase) throw new HttpError(404, 'sign-in is not configured');
      checkCsrf(req);
      const body = await readJson(req);
      exactKeys(body, ['idToken']);
      const { idToken } = body;
      if (typeof idToken !== 'string' || idToken.length < 20 || idToken.length > 8192) {
        throw new HttpError(400, 'idToken must be a string');
      }
      const ip = deps.clientIp(req);
      if (!deps.logins.allowed(ip)) throw new HttpError(429, 'too many sign-in attempts');
      deps.logins.record(ip);
      let claims;
      try {
        claims = await deps.firebase.verify(idToken);
      } catch (err) {
        if (!(err instanceof TokenError)) throw err;
        log.warn('sign-in failed', { reason: err.message });
        throw new HttpError(401, 'sign-in failed');
      }
      let user;
      try {
        user = await accounts.upsertUser(claims);
      } catch (err) {
        if (!(err instanceof EmailInUseError)) throw err;
        throw new HttpError(409, err.message);
      }
      await accounts.claimInvites(user.id, user.email);
      const token = await accounts.createSession(user.id);
      log.info('signed in');
      return send(
        res,
        200,
        { user: { email: user.email, name: user.name } },
        { 'Set-Cookie': cookie(SESSION_COOKIE, token, '/', SESSION_TTL_MS / 1000) },
      );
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

    // Search my documents by title and text (text as of the latest snapshot).
    if (pathname === '/api/search' && method === 'GET') {
      const s = await requireSession(req);
      const q = (url.searchParams.get('q') ?? '').trim();
      if ([...q].length < 1 || [...q].length > 100) {
        throw new HttpError(400, 'q must be 1-100 characters');
      }
      return send(res, 200, { results: await accounts.searchDocuments(s.user.id, q) });
    }

    if (pathname === '/api/docs' && method === 'GET') {
      const s = await requireSession(req);
      return send(res, 200, { documents: await accounts.listDocuments(s.user.id) });
    }

    // Creates a private document from a text file in one transaction (sending the text over
    // the WebSocket would run into the per-socket op rate limit).
    if (pathname === '/api/import' && method === 'POST') {
      checkCsrf(req);
      const body = await readJson(req, MAX_IMPORT_BODY_BYTES);
      exactKeys(body, ['title', 'text']);
      const s = await requireSession(req);
      const title = parseTitle(body.title);
      if (typeof body.text !== 'string') throw new HttpError(400, 'text must be a string');
      if (hasLoneSurrogate(body.text)) {
        throw new HttpError(400, 'text is not valid Unicode (broken emoji)');
      }
      const text = body.text.replace(/\r\n?/g, '\n');
      const chars = [...text];
      if (chars.length > MAX_IMPORT_CHARACTERS) {
        throw new HttpError(413, `files can have at most ${MAX_IMPORT_CHARACTERS} characters`);
      }
      const ip = deps.clientIp(req);
      if (!deps.newDocs.allowed(ip)) throw new HttpError(429, 'too many new documents');
      const id = randomUUID();
      await accounts.importDocument(id, s.user.id, title, chars);
      deps.newDocs.record(ip);
      await deps.refreshSnapshot(id);
      return send(res, 201, { id, characters: chars.length });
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

    const whole = /^\/api\/docs\/([^/]+)$/.exec(pathname);
    if (whole && method === 'DELETE') {
      checkCsrf(req);
      await readJson(req);
      const docId = (whole[1] as string).toLowerCase();
      if (!isUuid(docId)) throw new HttpError(404, 'document not found');
      const s = await requireSession(req);
      await requireOwner(docId, s.user.id);
      deps.closeDocument(docId);
      await accounts.deleteDocument(docId);
      return send(res, 204, undefined);
    }

    // Version history: anyone who can open the document may look; editors may restore.
    const hv = /^\/api\/docs\/([^/]+)\/history(?:\/(\d{1,15}))?$/.exec(pathname);
    if (hv && method === 'GET') {
      const docId = (hv[1] as string).toLowerCase();
      if (!isUuid(docId)) throw new HttpError(404, 'document not found');
      const s = await sessionOf(req);
      if (!(await accounts.accessFor(docId, s?.sessionId ?? null))) {
        throw new HttpError(404, 'document not found');
      }
      const last = (await deps.history.lastSeq(docId)) ?? 0;
      if (hv[2] === undefined) {
        return send(res, 200, { latestSeq: last, versions: await deps.history.timeline(docId) });
      }
      const seq = Number(hv[2]);
      if (seq > last) throw new HttpError(404, 'no such version');
      return send(res, 200, { seq, text: (await deps.history.replicaAt(docId, seq)).text() });
    }

    // Comments: anyone with access may read; signed-in users with access may write.
    const cm = /^\/api\/docs\/([^/]+)\/comments(?:\/([^/]+)(\/replies)?)?$/.exec(pathname);
    if (cm) {
      const docId = (cm[1] as string).toLowerCase();
      const commentId = cm[2];
      if (!isUuid(docId) || (commentId !== undefined && !isUuid(commentId))) {
        throw new HttpError(404, 'not found');
      }
      if (method !== 'GET') checkCsrf(req);
      const body = method === 'GET' ? {} : await readJson(req);
      const s = await sessionOf(req);
      if (method !== 'GET' && !s) throw new HttpError(401, 'sign in required');
      const access = await accounts.accessFor(docId, s?.sessionId ?? null);
      if (!access) throw new HttpError(404, 'document not found');

      if (method === 'GET' && commentId === undefined) {
        return send(res, 200, { threads: await deps.comments.threads(docId) });
      }
      const user = (s as Session).user;
      const author = { id: user.id, name: displayNameOf(user) };
      const writeLimit = () => {
        if (!deps.commentWrites.allowed(user.id)) throw new HttpError(429, 'too many comments');
        deps.commentWrites.record(user.id);
      };

      if (method === 'POST' && commentId === undefined) {
        exactKeys(body, ['body', 'start', 'end', 'quote']);
        const text = parseCommentBody(body.body);
        let start, end;
        try {
          start = anchorId(body.start, 'start');
          end = anchorId(body.end, 'end');
        } catch (err) {
          if (err instanceof ProtocolError) throw new HttpError(400, err.message);
          throw err;
        }
        if (typeof body.quote !== 'string' || [...body.quote].length > MAX_QUOTE_LENGTH) {
          throw new HttpError(
            400,
            `quote must be a string of at most ${MAX_QUOTE_LENGTH} characters`,
          );
        }
        if (
          !(await deps.comments.anchorExists(docId, start)) ||
          !(await deps.comments.anchorExists(docId, end))
        ) {
          throw new HttpError(400, 'the commented text does not exist in this document');
        }
        writeLimit();
        let id;
        try {
          id = await deps.comments.createThread(docId, author, text, start, end, body.quote);
        } catch (err) {
          if (err instanceof ThreadLimitError) throw new HttpError(409, err.message);
          throw err;
        }
        deps.commentsChanged(docId);
        return send(res, 201, { id });
      }

      if (commentId !== undefined && cm[3] !== undefined && method === 'POST') {
        exactKeys(body, ['body']);
        const text = parseCommentBody(body.body);
        if (!(await deps.comments.thread(docId, commentId)))
          throw new HttpError(404, 'thread not found');
        writeLimit();
        const id = await deps.comments.reply(docId, commentId, author, text);
        deps.commentsChanged(docId);
        return send(res, 201, { id });
      }

      if (commentId !== undefined && cm[3] === undefined && method === 'PUT') {
        exactKeys(body, ['resolved']);
        if (typeof body.resolved !== 'boolean')
          throw new HttpError(400, 'resolved must be a boolean');
        const thread = await deps.comments.thread(docId, commentId);
        if (!thread) throw new HttpError(404, 'thread not found');
        if (thread.authorId !== user.id && !canEdit(access.role)) {
          throw new HttpError(403, 'only the author or an editor can resolve this thread');
        }
        await deps.comments.setResolved(docId, commentId, body.resolved);
        deps.commentsChanged(docId);
        return send(res, 200, { resolved: body.resolved });
      }

      if (commentId !== undefined && cm[3] === undefined && method === 'DELETE') {
        const comment = await deps.comments.comment(docId, commentId);
        if (!comment) throw new HttpError(404, 'comment not found');
        if (comment.authorId !== user.id && access.role !== 'owner') {
          throw new HttpError(403, 'only the author or the owner can delete this comment');
        }
        await deps.comments.remove(docId, commentId);
        deps.commentsChanged(docId);
        return send(res, 204, undefined);
      }
      throw new HttpError(404, 'not found');
    }

    const rv = /^\/api\/docs\/([^/]+)\/restore$/.exec(pathname);
    if (rv && method === 'POST') {
      checkCsrf(req);
      const body = await readJson(req);
      exactKeys(body, ['seq']);
      const docId = (rv[1] as string).toLowerCase();
      if (!isUuid(docId)) throw new HttpError(404, 'document not found');
      const s = await sessionOf(req);
      const access = await accounts.accessFor(docId, s?.sessionId ?? null);
      if (!access) throw new HttpError(404, 'document not found');
      if (!canEdit(access.role)) throw new HttpError(403, 'only editors can restore a version');
      const seq = body.seq;
      const last = (await deps.history.lastSeq(docId)) ?? 0;
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 || seq > last) {
        throw new HttpError(400, `seq must be an integer between 0 and ${last}`);
      }
      const result = await deps.restore(docId, seq);
      if (result.status === 'doc-full') {
        throw new HttpError(409, 'the document reached its maximum size while restoring');
      }
      return send(res, 200, { ops: result.ops });
    }

    const m = /^\/api\/docs\/([^/]+)\/(members|link-access|title|owner)$/.exec(pathname);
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
          // Not signed up yet: keep an invitation; it becomes a membership on first sign-in.
          if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new HttpError(400, 'email is not valid');
          try {
            await accounts.setInvite(docId, email, role);
          } catch (err) {
            if (err instanceof InviteLimitError) throw new HttpError(409, err.message);
            throw err;
          }
          return send(res, 200, await membersBody(docId));
        }
        if (target.id === s.user.id) throw new HttpError(400, 'you cannot change your own role');
        await accounts.setMember(docId, target.id, role);
        await accounts.setInvite(docId, email, null);
        await deps.reevaluate(docId);
        return send(res, 200, await membersBody(docId));
      }
      if (m[2] === 'owner' && method === 'PUT') {
        checkCsrf(req);
        const body = await readJson(req);
        exactKeys(body, ['email']);
        const s = await requireSession(req);
        await requireOwner(docId, s.user.id);
        if (typeof body.email !== 'string') throw new HttpError(400, 'email must be a string');
        const target = await accounts.userByEmail(body.email);
        if (target?.id === s.user.id) throw new HttpError(400, 'you already own this document');
        if (!target || (await accounts.memberRole(docId, target.id)) === null) {
          throw new HttpError(404, 'the new owner must already be a member of this document');
        }
        await accounts.transferOwnership(docId, s.user.id, target.id);
        await deps.reevaluate(docId);
        return send(res, 200, await membersBody(docId));
      }
      if (m[2] === 'title' && method === 'PUT') {
        checkCsrf(req);
        const body = await readJson(req);
        exactKeys(body, ['title']);
        const s = await requireSession(req);
        // Owners and editors (members) may rename; anyone else sees "not found" (no IDOR leak).
        const role = await accounts.memberRole(docId, s.user.id);
        if (role !== 'owner' && role !== 'editor') throw new HttpError(404, 'document not found');
        const title = parseTitle(body.title);
        await accounts.setTitle(docId, title);
        deps.broadcastTitle(docId, title);
        return send(res, 200, { title });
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
