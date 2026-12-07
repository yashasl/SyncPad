/** Presence helpers: pure functions, kept separate from React so they can be unit-tested. */

/** A collaborator's resolved caret/selection (UTF-16 offsets into the current text). */
export interface PeerCursor {
  clientId: string;
  name: string;
  color: string;
  /** null until the peer has sent a cursor (or while its anchor is not known yet). */
  start: number | null;
  end: number | null;
}

/** A stable, readable color per collaborator (derived from the client id). */
export function colorFor(clientId: string): string {
  let h = 2166136261;
  for (let i = 0; i < clientId.length; i++) {
    h ^= clientId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `hsl(${(h >>> 0) % 360} 70% 42%)`;
}

/** One piece of the overlay: carets that sit before `text`, then `text` with highlights. */
export interface OverlayPart {
  carets: { name: string; color: string }[];
  text: string;
  /** Colors of the selections that cover this text. */
  highlights: string[];
}

/**
 * Splits `text` at every peer selection boundary, so the overlay can paint each selection's
 * background and draw a named caret at each peer's `end` (where its cursor is).
 */
export function overlayParts(text: string, peers: PeerCursor[]): OverlayPart[] {
  const placed = peers
    .filter((p) => p.start !== null && p.end !== null)
    .map((p) => {
      const clamp = (n: number) => Math.max(0, Math.min(text.length, n));
      const start = clamp(p.start as number);
      const end = clamp(p.end as number);
      return { ...p, from: Math.min(start, end), to: Math.max(start, end), caret: end };
    });
  const cuts = new Set<number>([0, text.length]);
  for (const p of placed) {
    cuts.add(p.from);
    cuts.add(p.to);
    cuts.add(p.caret);
  }
  const points = [...cuts].sort((a, b) => a - b);
  const parts: OverlayPart[] = [];
  points.forEach((at, i) => {
    const next = points[i + 1] ?? text.length;
    const carets = placed
      .filter((p) => p.caret === at)
      .map((p) => ({ name: p.name, color: p.color }));
    const highlights = placed.filter((p) => p.from <= at && at < p.to).map((p) => p.color);
    const piece = text.slice(at, next);
    if (carets.length > 0 || piece !== '') parts.push({ carets, text: piece, highlights });
  });
  return parts;
}
