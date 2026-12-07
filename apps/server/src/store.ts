import { isRoot, key, opKey, type Op } from '@syncpad/crdt';
import type { Pool, PoolClient } from 'pg';

export interface StoredOp {
  seq: number;
  op: Op;
}

export type AppendResult =
  | { status: 'stored'; seq: number; createdDoc: boolean }
  | { status: 'duplicate' }
  | { status: 'unknown-parent' }
  | { status: 'doc-full' }
  | { status: 'doc-quota' };

function toSeq(v: unknown): number {
  // bigint columns arrive as strings; seqs stay far below 2^53.
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error('seq out of safe integer range');
  return n;
}

/** The op_key that must already exist before `op` may be stored, or null for ROOT. */
export function dependencyKey(op: Op): string | null {
  if (op.t === 'del') return `ins:${key(op.id)}`;
  return isRoot(op.parent) ? null : `ins:${key(op.parent)}`;
}

export class Store {
  constructor(
    private readonly pool: Pool,
    private readonly maxOpsPerDoc: number,
  ) {}

  /** Ops with seq > since, in seq order, at most `limit` of them. */
  async historyPage(docId: string, since: number, limit: number): Promise<StoredOp[]> {
    const { rows } = await this.pool.query<{ seq: string; op: Op }>(
      'SELECT seq, op FROM operations WHERE doc_id = $1 AND seq > $2 ORDER BY seq LIMIT $3',
      [docId, since, limit],
    );
    return rows.map((r) => ({ seq: toSeq(r.seq), op: r.op }));
  }

  /**
   * Stores an op and assigns the next per-document seq. The documents row lock serializes
   * writers of one document, so seq order equals commit order. `mayCreateDoc` is asked only
   * when this op would create the document. A document created by a signed-in user
   * (`creatorUserId`) is private (link access 'none') and owned by that user.
   */
  async append(
    docId: string,
    op: Op,
    mayCreateDoc: () => boolean,
    creatorUserId: string | null = null,
  ): Promise<AppendResult> {
    const dep = dependencyKey(op);
    if (dep !== null) {
      // Ops are never removed individually, so an existing dependency stays existing.
      const found = await this.pool.query(
        'SELECT 1 FROM operations WHERE doc_id = $1 AND op_key = $2',
        [docId, dep],
      );
      if (found.rowCount === 0) return { status: 'unknown-parent' };
    }

    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await this.appendInTx(client, docId, op, mayCreateDoc, creatorUserId);
      await client.query(result.status === 'stored' ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (err) {
      broken = err as Error;
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release(broken);
    }
  }

  private async appendInTx(
    client: PoolClient,
    docId: string,
    op: Op,
    mayCreateDoc: () => boolean,
    creatorUserId: string | null,
  ): Promise<AppendResult> {
    let seq = await this.nextSeq(client, docId);
    let createdDoc = false;

    if (seq === null) {
      const exists = await client.query('SELECT 1 FROM documents WHERE id = $1', [docId]);
      if (exists.rowCount !== 0) return { status: 'doc-full' };
      if (!mayCreateDoc()) return { status: 'doc-quota' };
      const created = await client.query<{ last_seq: string }>(
        `INSERT INTO documents (id, last_seq, op_count, link_access) VALUES ($1, 1, 1, $2)
         ON CONFLICT (id) DO NOTHING RETURNING last_seq`,
        [docId, creatorUserId === null ? 'edit' : 'none'],
      );
      if (created.rowCount === 1) {
        seq = toSeq(created.rows[0]?.last_seq);
        createdDoc = true;
        if (creatorUserId !== null) {
          await client.query(
            `INSERT INTO document_members (doc_id, user_id, role) VALUES ($1, $2, 'owner')`,
            [docId, creatorUserId],
          );
        }
      } else {
        // Another connection created it concurrently; its row is committed now.
        seq = await this.nextSeq(client, docId);
        if (seq === null) return { status: 'doc-full' };
      }
    }

    const inserted = await client.query(
      `INSERT INTO operations (doc_id, seq, op_key, op) VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (doc_id, op_key) DO NOTHING RETURNING seq`,
      [docId, seq, opKey(op), JSON.stringify(op)],
    );
    if (inserted.rowCount === 0) return { status: 'duplicate' };
    return { status: 'stored', seq, createdDoc };
  }

  /** Bumps last_seq under the row lock; null if the doc is missing or at its op cap. */
  private async nextSeq(client: PoolClient, docId: string): Promise<number | null> {
    const { rows } = await client.query<{ last_seq: string }>(
      `UPDATE documents SET last_seq = last_seq + 1, op_count = op_count + 1, updated_at = now()
        WHERE id = $1 AND op_count < $2 RETURNING last_seq`,
      [docId, this.maxOpsPerDoc],
    );
    return rows[0] ? toSeq(rows[0].last_seq) : null;
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }
}
