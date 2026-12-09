import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

export type Role = 'owner' | 'editor' | 'viewer';
export type LinkAccess = 'none' | 'view' | 'edit';

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface User {
  id: string;
  email: string;
  name: string | null;
}

export interface Session {
  sessionId: string;
  user: User;
}

export interface Member extends User {
  role: Role;
}

/** What a socket may do in a document, plus its title (for the "access" frame). */
export interface Access {
  role: Role;
  /** Owners and editors who are members may rename; link-only access may not. */
  canRename: boolean;
  title: string;
}

export interface DocumentSummary {
  id: string;
  title: string;
  role: Role;
  updatedAt: string;
  createdAt: string;
}

export const MAX_TITLE_LENGTH = 200;
export const MAX_INVITES_PER_DOC = 100;
const MAX_NAME_LENGTH = 60;

/** Name shown to collaborators: the account name, the email's local part, or "Anonymous". */
export function displayNameOf(user: { name: string | null; email: string } | null): string {
  if (!user) return 'Anonymous';
  return (user.name?.trim() || user.email.split('@')[0] || 'User').slice(0, MAX_NAME_LENGTH);
}

export interface SearchResult {
  id: string;
  title: string;
  role: Role;
  updatedAt: string;
  /** A short piece of the text around the first match, or null for a title-only match. */
  snippet: string | null;
}

export interface Invite {
  email: string;
  role: 'editor' | 'viewer';
}

export class InviteLimitError extends Error {
  constructor() {
    super(`a document can have at most ${MAX_INVITES_PER_DOC} pending invitations`);
    this.name = 'InviteLimitError';
  }
}

export interface IdentityClaims {
  issuer: string;
  subject: string;
  email: string;
  name: string | null;
}

export class EmailInUseError extends Error {
  constructor() {
    super('this email is already linked to another account');
    this.name = 'EmailInUseError';
  }
}

export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

const ROLE_RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

/** Effective access: an explicit membership wins, otherwise the document's link access. */
export function effectiveRole(memberRole: Role | null, linkAccess: LinkAccess): Role | null {
  if (memberRole) return memberRole;
  if (linkAccess === 'edit') return 'editor';
  if (linkAccess === 'view') return 'viewer';
  return null;
}

export function canEdit(role: Role | null): boolean {
  return role !== null && ROLE_RANK[role] >= ROLE_RANK.editor;
}

/** Users, sessions and document permissions. All SQL is parameterized. */
export class Accounts {
  constructor(private readonly pool: Pool) {}

  /** Creates or updates the user for a verified identity. */
  async upsertUser(claims: IdentityClaims): Promise<User> {
    try {
      const { rows } = await this.pool.query<User>(
        `INSERT INTO users (issuer, subject, email, name) VALUES ($1, $2, $3, $4)
         ON CONFLICT (issuer, subject) DO UPDATE SET email = EXCLUDED.email, name = EXCLUDED.name
         RETURNING id, email, name`,
        [claims.issuer, claims.subject, claims.email, claims.name],
      );
      return rows[0] as User;
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new EmailInUseError();
      throw err;
    }
  }

  /** Turns pending invitations for this (verified) email into memberships. */
  async claimInvites(userId: string, email: string): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const added = await client.query(
        `INSERT INTO document_members (doc_id, user_id, role)
         SELECT doc_id, $1, role FROM document_invites WHERE email = lower($2)
         ON CONFLICT (doc_id, user_id) DO NOTHING`,
        [userId, email],
      );
      await client.query('DELETE FROM document_invites WHERE email = lower($1)', [email]);
      await client.query('COMMIT');
      return added.rowCount ?? 0;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async invites(docId: string): Promise<Invite[]> {
    const { rows } = await this.pool.query<Invite>(
      'SELECT email, role FROM document_invites WHERE doc_id = $1 ORDER BY created_at, email',
      [docId],
    );
    return rows;
  }

  /** Creates, changes or (role null) removes a pending invitation. */
  async setInvite(docId: string, email: string, role: 'editor' | 'viewer' | null): Promise<void> {
    if (role === null) {
      await this.pool.query(
        'DELETE FROM document_invites WHERE doc_id = $1 AND email = lower($2)',
        [docId, email],
      );
      return;
    }
    const { rows } = await this.pool.query<{ n: number; exists: boolean }>(
      `SELECT count(*)::int AS n,
              bool_or(email = lower($2)) AS exists
         FROM document_invites WHERE doc_id = $1`,
      [docId, email],
    );
    const r = rows[0];
    if (r && !r.exists && r.n >= MAX_INVITES_PER_DOC) throw new InviteLimitError();
    await this.pool.query(
      `INSERT INTO document_invites (doc_id, email, role) VALUES ($1, lower($2), $3)
       ON CONFLICT (doc_id, email) DO UPDATE SET role = EXCLUDED.role`,
      [docId, email, role],
    );
  }

  /** Deletes a document with its operations, members and invitations (FK cascades). */
  async deleteDocument(docId: string): Promise<void> {
    await this.pool.query('DELETE FROM documents WHERE id = $1', [docId]);
  }

  /** Makes an existing member the owner; the previous owner becomes an editor. */
  async transferOwnership(docId: string, fromUserId: string, toUserId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE document_members SET role = 'owner' WHERE doc_id = $1 AND user_id = $2`,
        [docId, toUserId],
      );
      await client.query(
        `UPDATE document_members SET role = 'editor' WHERE doc_id = $1 AND user_id = $2`,
        [docId, fromUserId],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Creates a session and returns the raw token (only its hash is stored). */
  async createSession(userId: string): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.pool.query(
      `INSERT INTO sessions (user_id, token_hash, expires_at)
       VALUES ($1, $2, now() + make_interval(secs => $3))`,
      [userId, hashToken(token), SESSION_TTL_MS / 1000],
    );
    return token;
  }

  async sessionForToken(token: string): Promise<Session | null> {
    const { rows } = await this.pool.query<{
      session_id: string;
      id: string;
      email: string;
      name: string | null;
    }>(
      `SELECT s.id AS session_id, u.id, u.email, u.name
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [hashToken(token)],
    );
    const r = rows[0];
    return r ? { sessionId: r.session_id, user: { id: r.id, email: r.email, name: r.name } } : null;
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.pool.query('DELETE FROM sessions WHERE id = $1', [sessionId]);
  }

  async deleteExpiredSessions(): Promise<number> {
    const r = await this.pool.query('DELETE FROM sessions WHERE expires_at <= now()');
    return r.rowCount ?? 0;
  }

  /**
   * The role a socket has right now. A session only counts while it is unexpired, so an
   * expired or deleted session falls back to link access. A document that does not exist
   * yet is open ("anyone with the link"), as in v0.1.
   */
  async roleFor(docId: string, sessionId: string | null): Promise<Role | null> {
    const { rows } = await this.pool.query<{ link_access: LinkAccess; member_role: Role | null }>(
      `SELECT d.link_access,
              (SELECT m.role FROM document_members m JOIN sessions s ON s.user_id = m.user_id
                WHERE m.doc_id = d.id AND s.id = $2 AND s.expires_at > now()) AS member_role
         FROM documents d WHERE d.id = $1`,
      [docId, sessionId],
    );
    const r = rows[0];
    if (!r) return 'editor';
    return effectiveRole(r.member_role, r.link_access);
  }

  /** Role, rename permission and title in one query; null when there is no access. */
  async accessFor(docId: string, sessionId: string | null): Promise<Access | null> {
    const { rows } = await this.pool.query<{
      link_access: LinkAccess;
      title: string;
      member_role: Role | null;
    }>(
      `SELECT d.link_access, d.title,
              (SELECT m.role FROM document_members m JOIN sessions s ON s.user_id = m.user_id
                WHERE m.doc_id = d.id AND s.id = $2 AND s.expires_at > now()) AS member_role
         FROM documents d WHERE d.id = $1`,
      [docId, sessionId],
    );
    const r = rows[0];
    if (!r) return { role: 'editor', canRename: false, title: '' };
    const role = effectiveRole(r.member_role, r.link_access);
    if (!role) return null;
    const canRename = r.member_role === 'owner' || r.member_role === 'editor';
    return { role, canRename, title: r.title };
  }

  /** Documents the user is a member of, most recently edited first. */
  async listDocuments(userId: string): Promise<DocumentSummary[]> {
    const { rows } = await this.pool.query<{
      id: string;
      title: string;
      role: Role;
      updated_at: Date;
      created_at: Date;
    }>(
      `SELECT d.id, d.title, m.role, d.updated_at, d.created_at
         FROM document_members m JOIN documents d ON d.id = m.doc_id
        WHERE m.user_id = $1
        ORDER BY d.updated_at DESC, d.id
        LIMIT 200`,
      [userId],
    );
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      role: r.role,
      updatedAt: r.updated_at.toISOString(),
      createdAt: r.created_at.toISOString(),
    }));
  }

  /**
   * Documents the user is a member of whose title or snapshot text contains `q`
   * (case-insensitive). strpos() is used instead of LIKE so % and _ in the query are literal.
   */
  async searchDocuments(userId: string, q: string): Promise<SearchResult[]> {
    const { rows } = await this.pool.query<{
      id: string;
      title: string;
      role: Role;
      updated_at: Date;
      snippet: string | null;
    }>(
      `SELECT d.id, d.title, m.role, d.updated_at,
              CASE WHEN strpos(lower(s.text), lower($2)) > 0
                   THEN substring(s.text FROM greatest(strpos(lower(s.text), lower($2)) - 40, 1)
                                         FOR 120)
              END AS snippet
         FROM document_members m
         JOIN documents d ON d.id = m.doc_id
         LEFT JOIN document_snapshots s ON s.doc_id = d.id
        WHERE m.user_id = $1
          AND (strpos(lower(d.title), lower($2)) > 0 OR strpos(lower(s.text), lower($2)) > 0)
        ORDER BY d.updated_at DESC, d.id
        LIMIT 50`,
      [userId, q],
    );
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      role: r.role,
      updatedAt: r.updated_at.toISOString(),
      snippet: r.snippet,
    }));
  }

  async setTitle(docId: string, title: string): Promise<void> {
    await this.pool.query('UPDATE documents SET title = $2 WHERE id = $1', [docId, title]);
  }

  /**
   * Creates a private document owned by `userId` whose text is `chars` (one code point each),
   * stored as a chain of ordinary insert ops from a fresh client id, so clients load it like
   * any other document. Everything happens in one transaction.
   */
  async importDocument(docId: string, userId: string, title: string, chars: string[]) {
    const writer = randomUUID();
    const seqs: number[] = [];
    const keys: string[] = [];
    const ops: string[] = [];
    chars.forEach((ch, i) => {
      const op = {
        t: 'ins',
        id: { c: writer, n: i + 1 },
        parent: i === 0 ? { c: '', n: 0 } : { c: writer, n: i },
        ch,
      };
      seqs.push(i + 1);
      keys.push(`ins:${writer}:${i + 1}`);
      ops.push(JSON.stringify(op));
    });
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO documents (id, link_access, title, last_seq, op_count)
         VALUES ($1, 'none', $2, $3, $4)`,
        [docId, title, chars.length, chars.length],
      );
      await client.query(
        `INSERT INTO document_members (doc_id, user_id, role) VALUES ($1, $2, 'owner')`,
        [docId, userId],
      );
      if (chars.length > 0) {
        await client.query(
          `INSERT INTO operations (doc_id, seq, op_key, op)
           SELECT $1, s, k, o::jsonb FROM unnest($2::bigint[], $3::text[], $4::text[]) AS t(s, k, o)`,
          [docId, seqs, keys, ops],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Creates a private document owned by `userId`. */
  async createDocument(docId: string, userId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO documents (id, link_access) VALUES ($1, 'none')`, [docId]);
      await client.query(
        `INSERT INTO document_members (doc_id, user_id, role) VALUES ($1, $2, 'owner')`,
        [docId, userId],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async memberRole(docId: string, userId: string): Promise<Role | null> {
    const { rows } = await this.pool.query<{ role: Role }>(
      'SELECT role FROM document_members WHERE doc_id = $1 AND user_id = $2',
      [docId, userId],
    );
    return rows[0]?.role ?? null;
  }

  async linkAccess(docId: string): Promise<LinkAccess | null> {
    const { rows } = await this.pool.query<{ link_access: LinkAccess }>(
      'SELECT link_access FROM documents WHERE id = $1',
      [docId],
    );
    return rows[0]?.link_access ?? null;
  }

  async setLinkAccess(docId: string, access: LinkAccess): Promise<void> {
    await this.pool.query('UPDATE documents SET link_access = $2 WHERE id = $1', [docId, access]);
  }

  async members(docId: string): Promise<Member[]> {
    const { rows } = await this.pool.query<Member>(
      `SELECT u.id, u.email, u.name, m.role
         FROM document_members m JOIN users u ON u.id = m.user_id
        WHERE m.doc_id = $1
        ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, lower(u.email)`,
      [docId],
    );
    return rows;
  }

  async userByEmail(email: string): Promise<User | null> {
    const { rows } = await this.pool.query<User>(
      'SELECT id, email, name FROM users WHERE lower(email) = lower($1)',
      [email],
    );
    return rows[0] ?? null;
  }

  /** Sets (or with role null removes) a non-owner membership. */
  async setMember(docId: string, userId: string, role: 'editor' | 'viewer' | null): Promise<void> {
    if (role === null) {
      await this.pool.query(
        `DELETE FROM document_members WHERE doc_id = $1 AND user_id = $2 AND role <> 'owner'`,
        [docId, userId],
      );
      return;
    }
    await this.pool.query(
      `INSERT INTO document_members (doc_id, user_id, role) VALUES ($1, $2, $3)
       ON CONFLICT (doc_id, user_id) DO UPDATE SET role = EXCLUDED.role
       WHERE document_members.role <> 'owner'`,
      [docId, userId, role],
    );
  }
}
