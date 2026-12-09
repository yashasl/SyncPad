import { randomUUID } from 'node:crypto';
import { Rga, type Op } from '@syncpad/crdt';
import type { Pool } from 'pg';
import type { Snapshots } from './snapshots.js';

/** A pause longer than this between two edits starts a new version in the timeline. */
export const VERSION_GAP_SECONDS = 120;
const MAX_VERSIONS = 200;
const PAGE = 5000;

export interface Version {
  /** The document as it was after this op. */
  seq: number;
  /** When the last edit of this version was made. */
  at: string;
  /** Number of edits in this version. */
  ops: number;
}

/** Version history: every op is kept, so any past state can be rebuilt exactly. */
export class History {
  constructor(
    private readonly pool: Pool,
    private readonly snapshots: Snapshots,
  ) {}

  async lastSeq(docId: string): Promise<number | null> {
    const { rows } = await this.pool.query<{ last_seq: string }>(
      'SELECT last_seq FROM documents WHERE id = $1',
      [docId],
    );
    return rows[0] ? Number(rows[0].last_seq) : null;
  }

  /** Editing sessions, newest first: consecutive edits without a long pause are one version. */
  async timeline(docId: string): Promise<Version[]> {
    const { rows } = await this.pool.query<{ seq: string; at: Date; ops: number }>(
      `WITH o AS (
         SELECT seq, created_at,
                CASE WHEN lag(created_at) OVER (ORDER BY seq) IS NULL
                       OR created_at - lag(created_at) OVER (ORDER BY seq)
                          > make_interval(secs => $2)
                     THEN 1 ELSE 0 END AS starts
           FROM operations WHERE doc_id = $1
       ), g AS (
         SELECT seq, created_at, sum(starts) OVER (ORDER BY seq) AS grp FROM o
       )
       SELECT max(seq) AS seq, max(created_at) AS at, count(*)::int AS ops
         FROM g GROUP BY grp ORDER BY grp DESC LIMIT $3`,
      [docId, VERSION_GAP_SECONDS, MAX_VERSIONS],
    );
    return rows.map((r) => ({ seq: Number(r.seq), at: r.at.toISOString(), ops: r.ops }));
  }

  /**
   * The replica as of `seq` (every op with seq <= `seq`), starting from the stored snapshot
   * when it is not newer than `seq`. Local ops made on it use `clientId`.
   */
  async replicaAt(docId: string, seq: number, clientId: string = randomUUID()): Promise<Rga> {
    const snap = await this.snapshots.latest(docId);
    const useSnap = snap !== null && snap.seq <= seq;
    const replica = useSnap ? Rga.fromSnapshot(clientId, snap.state) : new Rga(clientId);
    let cursor = useSnap ? snap.seq : 0;
    while (cursor < seq) {
      const { rows } = await this.pool.query<{ seq: string; op: Op }>(
        `SELECT seq, op FROM operations
          WHERE doc_id = $1 AND seq > $2 AND seq <= $3 ORDER BY seq LIMIT $4`,
        [docId, cursor, seq, PAGE],
      );
      for (const r of rows) {
        replica.apply(r.op);
        cursor = Number(r.seq);
      }
      if (rows.length < PAGE) break;
    }
    return replica;
  }
}
