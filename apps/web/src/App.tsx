import { useEffect, useRef, useState } from 'react';
import { createApi, signInUrl, type Me } from './api.js';
import { ShareDialog } from './ShareDialog.js';
import { SyncClient, type Role, type Status } from './sync.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const api = createApi();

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

/** Reads and removes ?login=… (set by the server after a failed sign-in). */
function takeLoginError(): string | null {
  const url = new URL(window.location.href);
  const value = url.searchParams.get('login');
  if (value === null) return null;
  url.searchParams.delete('login');
  window.history.replaceState(null, '', url);
  return value === 'email_in_use'
    ? 'That email is already linked to another account.'
    : 'Sign-in failed. Please try again.';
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
  const [doc] = useState(documentId);
  const [status, setStatus] = useState<Status>('connecting');
  const [pending, setPending] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [role, setRole] = useState<Role | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [notice, setNotice] = useState<string | null>(takeLoginError);
  const [sharing, setSharing] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    api.me().then(setMe, () => setMe({ authEnabled: false, user: null }));
  }, []);

  useEffect(() => {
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
        setRole(state.role);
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
  }, [doc]);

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

  async function newPrivateDoc() {
    try {
      const { id } = await api.createDoc();
      window.location.assign(`/?doc=${id}`);
    } catch (err) {
      setNotice((err as Error).message);
    }
  }

  async function signOut() {
    await api.logout().catch(() => undefined);
    window.location.reload();
  }

  const readOnly = role === 'viewer';
  const user = me?.user ?? null;

  return (
    <main className="app">
      <header className="bar">
        <h1>SyncPad</h1>
        <span className={`status status-${status}`} role="status">
          {STATUS_LABEL[status]}
          {readOnly ? ' · view only' : ''}
        </span>
        <span className="pending" title="Local edits not yet confirmed by the server">
          {pending} pending
        </span>
        <button type="button" onClick={() => void copyLink()}>
          {copied ? 'Link copied' : 'Copy link'}
        </button>
        {role === 'owner' && (
          <button type="button" onClick={() => setSharing(true)}>
            Share
          </button>
        )}
        {user ? (
          <>
            <button type="button" onClick={() => void newPrivateDoc()}>
              New private doc
            </button>
            <span className="user" title={user.email}>
              {user.name ?? user.email}
            </span>
            <button type="button" onClick={() => void signOut()}>
              Sign out
            </button>
          </>
        ) : (
          me?.authEnabled && (
            <a className="button" href={signInUrl(window.location)}>
              Sign in with Google
            </a>
          )
        )}
      </header>
      {notice && (
        <p className="error" role="alert">
          {notice}
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <textarea
        ref={textarea}
        className="editor"
        spellCheck={false}
        readOnly={readOnly}
        aria-label="Document text"
        placeholder={readOnly ? 'You can view this document.' : 'Start typing.'}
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
      <footer className="note">
        {role === 'owner'
          ? 'You own this document. Use Share to control who can open it.'
          : 'Anyone with access to this link can see this document.'}
      </footer>
      {sharing && <ShareDialog api={api} doc={doc} onClose={() => setSharing(false)} />}
    </main>
  );
}
