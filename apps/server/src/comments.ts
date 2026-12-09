import { isRoot, key, type Id } from '@syncpad/crdt';
import type { Pool } from 'pg';

export const MAX_COMMENT_LENGTH = 2000;
export const MAX_QUOTE_LENGTH = 200;
export const MAX_THREADS_PER_DOC = 500;

export interface CommentView {
  id: string;
  authorId: string | null;
  author: string;
  body: string;
  createdAt: string;
}

export interface ThreadView extends CommentView {
  start: Id;
  end: Id;
  quote: string;
  resolved: boolean;
  replies: CommentView[];
}

export class ThreadLimitError extends Error {
  constructor() {
    super(`a document can have at most ${MAX_THREADS_PER_DOC} comment threads`);
    this.name = 'ThreadLimitError';
  }
}

interface Row {
  id: string;
  parent_id: string | null;
  author_id: string | null;
  author_name: string;
  body: string;
  anchor_start: Id | null;
  anchor_end: Id | null;
  quote: string | null;
  resolved: boolean;
  created_at: Date;
}

/** Comment threads and replies. All SQL is parameterized. */
export class Comments {
  constructor(private readonly pool: Pool) {}

  /** True if `id` is ROOT or a character that was inserted into this document. */
  async anchorExists(docId: string, id: Id): Promise<boolean> {
    if (isRoot(id)) return true;
    const r = await this.pool.query('SELECT 1 FROM operations WHERE doc_id = $1 AND op_key = $2', [
      docId,
      `ins:${key(id)}`,
    ]);
    return (r.rowCount ?? 0) > 0;
  }

  async threads(docId: string): Promise<ThreadView[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT id, parent_id, author_id, author_name, body, anchor_start, anchor_end, quote,
              resolved, created_at
         FROM comments WHERE doc_id = $1 ORDER BY created_at, id`,
      [docId],
    );
    const view = (r: Row): CommentView => ({
      id: r.id,
      authorId: r.author_id,
      author: r.author_name,
      body: r.body,
      createdAt: r.created_at.toISOString(),
    });
    const threads = new Map<string, ThreadView>();
    for (const r of rows) {
      if (r.parent_id === null) {
        threads.set(r.id, {
          ...view(r),
          start: r.anchor_start as Id,
          end: r.anchor_end as Id,
          quote: r.quote ?? '',
          resolved: r.resolved,
          replies: [],
        });
      }
    }
    for (const r of rows) if (r.parent_id !== null) threads.get(r.parent_id)?.replies.push(view(r));
    return [...threads.values()];
  }

  async createThread(
    docId: string,
    author: { id: string; name: string },
    body: string,
    start: Id,
    end: Id,
    quote: string,
  ): Promise<string> {
    const count = await this.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM comments WHERE doc_id = $1 AND parent_id IS NULL',
      [docId],
    );
    if ((count.rows[0]?.n ?? 0) >= MAX_THREADS_PER_DOC) throw new ThreadLimitError();
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO comments (doc_id, author_id, author_name, body, anchor_start, anchor_end, quote)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7) RETURNING id`,
      [docId, author.id, author.name, body, JSON.stringify(start), JSON.stringify(end), quote],
    );
    return (rows[0] as { id: string }).id;
  }

  /** The thread (root comment) with this id in this document, or null. */
  async thread(docId: string, id: string): Promise<{ authorId: string | null } | null> {
    const { rows } = await this.pool.query<{ author_id: string | null }>(
      'SELECT author_id FROM comments WHERE id = $1 AND doc_id = $2 AND parent_id IS NULL',
      [id, docId],
    );
    return rows[0] ? { authorId: rows[0].author_id } : null;
  }

  /** Any comment (thread or reply) with this id in this document, or null. */
  async comment(docId: string, id: string): Promise<{ authorId: string | null } | null> {
    const { rows } = await this.pool.query<{ author_id: string | null }>(
      'SELECT author_id FROM comments WHERE id = $1 AND doc_id = $2',
      [id, docId],
    );
    return rows[0] ? { authorId: rows[0].author_id } : null;
  }

  async reply(
    docId: string,
    threadId: string,
    author: { id: string; name: string },
    body: string,
  ): Promise<string> {
    const { rows } = await this.pool.query<{ id: string }>(
      `INSERT INTO comments (doc_id, parent_id, author_id, author_name, body)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [docId, threadId, author.id, author.name, body],
    );
    return (rows[0] as { id: string }).id;
  }

  async setResolved(docId: string, threadId: string, resolved: boolean): Promise<void> {
    await this.pool.query(
      'UPDATE comments SET resolved = $3 WHERE id = $1 AND doc_id = $2 AND parent_id IS NULL',
      [threadId, docId, resolved],
    );
  }

  /** Deletes a comment; deleting a thread root deletes its replies (FK cascade). */
  async remove(docId: string, id: string): Promise<void> {
    await this.pool.query('DELETE FROM comments WHERE id = $1 AND doc_id = $2', [id, docId]);
  }
}
