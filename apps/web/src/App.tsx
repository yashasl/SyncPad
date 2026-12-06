import { useEffect, useRef, useState } from 'react';
import { SyncClient, type Status } from './sync.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reads ?doc=<uuid>, or creates one and puts it in the URL without reloading. */
function documentId(): string {
  const url = new URL(window.location.href);
  const doc = url.searchParams.get('doc');
  if (doc && UUID_RE.test(doc)) return doc;
  const fresh = crypto.randomUUID();
  url.searchParams.set('doc', fresh);
  window.history.replaceState(null, '', url);
  return fresh;
}

function socketUrl(doc: string): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${window.location.host}/ws?doc=${encodeURIComponent(doc)}`;
}

const STATUS_LABEL: Record<Status, string> = {
  connecting: 'connecting…',
  connected: 'connected',
  offline: 'offline — reconnecting',
  error: 'error',
};

export function App() {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const client = useRef<SyncClient | null>(null);
  const composing = useRef(false);
  const [status, setStatus] = useState<Status>('connecting');
  const [pending, setPending] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const doc = documentId();
    const c = new SyncClient({
      url: socketUrl(doc),
      clientId: crypto.randomUUID(),
      createSocket: (url) => new WebSocket(url),
      getSelection: () => {
        const ta = textarea.current;
        return ta ? { start: ta.selectionStart, end: ta.selectionEnd } : { start: 0, end: 0 };
      },
      onChange: (state) => {
        setStatus(state.status);
        setPending(state.pending);
        setError(state.error);
        const ta = textarea.current;
        // Never touch the textarea during IME composition; the client holds remote ops.
        if (!ta || composing.current || ta.value === state.text) return;
        const focused = document.activeElement === ta;
        ta.value = state.text; // text is only ever set as a value, never as HTML
        if (focused) ta.setSelectionRange(state.selection.start, state.selection.end);
      },
    });
    client.current = c;
    c.start();
    return () => {
      c.stop();
      client.current = null;
    };
  }, []);

  const selection = (ta: HTMLTextAreaElement) => ({
    start: ta.selectionStart,
    end: ta.selectionEnd,
  });

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      window.prompt('Copy this link', window.location.href);
    }
  }

  return (
    <main className="app">
      <header className="bar">
        <h1>SyncPad</h1>
        <span className={`status status-${status}`} role="status">
          {STATUS_LABEL[status]}
        </span>
        <span className="pending" title="Local edits not yet confirmed by the server">
          {pending} pending
        </span>
        <button type="button" onClick={() => void copyLink()}>
          {copied ? 'Link copied' : 'Copy share link'}
        </button>
      </header>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <textarea
        ref={textarea}
        className="editor"
        spellCheck={false}
        aria-label="Document text"
        placeholder="Start typing. Anyone with this link can edit."
        onInput={(e) =>
          client.current?.localChange(e.currentTarget.value, selection(e.currentTarget))
        }
        onCompositionStart={() => {
          composing.current = true;
          client.current?.compositionStart();
        }}
        onCompositionEnd={(e) => {
          composing.current = false;
          client.current?.compositionEnd(e.currentTarget.value, selection(e.currentTarget));
        }}
      />
      <footer className="note">Anyone with this link can read and edit this document.</footer>
    </main>
  );
}
