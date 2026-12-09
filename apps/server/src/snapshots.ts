import { Rga, type Op, type RgaSnapshot } from '@syncpad/crdt';
import type { Pool } from 'pg';
import { errorFields, type Logger } from './logger.js';

/** Take a new snapshot once a document has this many ops beyond its latest snapshot. */
export const SNAPSHOT_EVERY = 1000;
const PAGE = 5000;

export interface StoredSnapshot {
  seq: number;
  state: RgaSnapshot;
}

/**
 * Keeps one snapshot per document (CRDT state + plain text). Refreshes run one at a time per
 * document and never replace a newer snapshot. Operations stay in the database; snapshots
 * only make loading faster and give search the current text.
 */
export class Snapshots {
  private readonly running = new Map<string, Promise<void>>();
  /** Last known snapshot seq per document (to decide cheaply when a refresh is due). */
  private readonly known = new Map<string, number>();

  constructor(
    private readonly pool: Pool,
    private readonly log: Logger,
    private readonly every = SNAPSHOT_EVERY,
  ) {}

  async latest(docId: string): Promise<StoredSnapshot | null> {
    const { rows } = await this.pool.query<{ seq: string; state: RgaSnapshot }>(
      'SELECT seq, state FROM document_snapshots WHERE doc_id = $1',
      [docId],
    );
    const r = rows[0];
    if (!r) return null;
    const seq = Number(r.seq);
    this.known.set(docId, seq);
    return { seq, state: r.state };
  }

  /** Called after an op is stored; starts a refresh in the background when one is due. */
  afterStore(docId: string, seq: number): void {
    const last = this.known.get(docId);
    if (last !== undefined && seq - last < this.every) return;
    void (async () => {
      const current = last ?? (await this.latest(docId))?.seq ?? 0;
      if (seq - current >= this.every) await this.refresh(docId);
    })().catch((err: unknown) => this.log.warn('snapshot check failed', errorFields(err)));
  }

  /** Brings the snapshot up to the latest op (no-op if already current). */
  refresh(docId: string): Promise<void> {
    const inFlight = this.running.get(docId);
    if (inFlight) return inFlight;
    const job = this.build(docId)
      .catch((err: unknown) => this.log.warn('snapshot refresh failed', errorFields(err)))
      .finally(() => this.running.delete(docId));
    this.running.set(docId, job);
    return job;
  }

  /** Resolves when no refresh is running (used on shutdown and in tests). */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running.values());
  }

  forget(docId: string): void {
    this.known.delete(docId);
  }

  private async build(docId: string): Promise<void> {
    const base = await this.latest(docId);
    const replica = base ? Rga.fromSnapshot('server', base.state) : new Rga('server');
    let seq = base?.seq ?? 0;
    const start = seq;
    for (;;) {
      const { rows } = await this.pool.query<{ seq: string; op: Op }>(
        'SELECT seq, op FROM operations WHERE doc_id = $1 AND seq > $2 ORDER BY seq LIMIT $3',
        [docId, seq, PAGE],
      );
      for (const r of rows) {
        replica.apply(r.op);
        seq = Number(r.seq);
      }
      if (rows.length < PAGE) break;
    }
    if (seq === start) return;
    await this.pool.query(
      `INSERT INTO document_snapshots (doc_id, seq, state, text) VALUES ($1, $2, $3::jsonb, $4)
       ON CONFLICT (doc_id) DO UPDATE
         SET seq = EXCLUDED.seq, state = EXCLUDED.state, text = EXCLUDED.text, created_at = now()
       WHERE document_snapshots.seq < EXCLUDED.seq`,
      [docId, seq, JSON.stringify(replica.toSnapshot()), replica.text()],
    );
    this.known.set(docId, seq);
  }
}
