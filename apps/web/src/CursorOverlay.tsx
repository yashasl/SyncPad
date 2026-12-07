import { Fragment, useLayoutEffect, useRef, type CSSProperties, type RefObject } from 'react';
import { overlayParts, type PeerCursor } from './presence.js';

interface Props {
  text: string;
  peers: PeerCursor[];
  textarea: RefObject<HTMLTextAreaElement | null>;
}

/**
 * Paints collaborators' selections and named carets over the textarea. It is a transparent
 * "mirror" with the textarea's font, padding and wrapping, kept the same size and scroll
 * position; the text itself is invisible, only highlights and carets show. All content is
 * rendered as text nodes, never HTML.
 */
export function CursorOverlay({ text, peers, textarea }: Props) {
  const overlay = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const ta = textarea.current;
    const ov = overlay.current;
    if (!ta || !ov) return;
    const sync = () => {
      const cs = getComputedStyle(ta);
      // Match the wrapping width: the textarea's scrollbar narrows its text area.
      const scrollbar =
        ta.offsetWidth -
        ta.clientWidth -
        parseFloat(cs.borderLeftWidth) -
        parseFloat(cs.borderRightWidth);
      ov.style.paddingRight = `${parseFloat(cs.paddingRight) + Math.max(0, scrollbar)}px`;
      ov.style.height = `${ta.offsetHeight}px`;
      ov.scrollTop = ta.scrollTop;
      ov.scrollLeft = ta.scrollLeft;
    };
    sync();
    ta.addEventListener('scroll', sync);
    const ro = new ResizeObserver(sync);
    ro.observe(ta);
    return () => {
      ta.removeEventListener('scroll', sync);
      ro.disconnect();
    };
  });

  const parts = overlayParts(text, peers);
  return (
    <div ref={overlay} className="cursor-overlay editor-text" aria-hidden="true">
      {parts.map((p, i) => (
        <Fragment key={i}>
          {p.carets.map((c, j) => (
            <span key={j} className="peer-caret" style={{ '--peer': c.color } as CSSProperties}>
              <span className="peer-label">{c.name}</span>
            </span>
          ))}
          <span
            style={
              p.highlights.length > 0
                ? { background: `color-mix(in srgb, ${p.highlights[0]} 22%, transparent)` }
                : undefined
            }
          >
            {p.text}
          </span>
        </Fragment>
      ))}
      {/* keeps a trailing newline's empty last line, like the textarea */}
      {'​'}
    </div>
  );
}

/** Small colored name chips: who else is in the document. */
export function PresenceList({ peers }: { peers: PeerCursor[] }) {
  if (peers.length === 0) return <span className="presence muted">only you</span>;
  return (
    <span className="presence" aria-label={`${peers.length} other people here`}>
      {peers.map((p) => (
        <span
          key={p.clientId}
          className="chip"
          title={p.name}
          style={{ '--peer': p.color } as CSSProperties}
        >
          {p.name}
        </span>
      ))}
    </span>
  );
}
