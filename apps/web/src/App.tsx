import { useEffect, useRef, useState } from 'react';
import { ApiError, createApi, type Api, type Me } from './api.js';
import { CursorOverlay, PresenceList } from './CursorOverlay.js';
import { DocumentList } from './DocumentList.js';
import { CommentsPanel } from './CommentsPanel.js';
import { HistoryPanel } from './HistoryPanel.js';
import { googleIdToken, signInErrorMessage } from './firebase.js';
import { ShareDialog } from './ShareDialog.js';
import type { PeerCursor } from './presence.js';
import { downloadText, exportFileName, type ExportFormat } from './files.js';
import { formatStats, textStats } from './stats.js';
import { SyncClient, type Role, type Status } from './sync.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const api = createApi();

/** The ?doc=<uuid> of the current URL, if valid. */
function docFromUrl(): string | null {
  const doc = new URL(window.location.href).searchParams.get('doc');
  return doc && UUID_RE.test(doc) ? doc : null;
}

/** Creates a new link document id and puts it in the URL without reloading. */
function newLinkDoc(): string {
  const url = new URL(window.location.href);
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

/**
 * Routes: ?doc=<uuid> opens the editor. Without it, signed-in users see "My documents";
 * everyone else gets a new "anyone with the link" document, as in v0.1.
 */
export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [doc, setDoc] = useState<string | null>(docFromUrl);

  useEffect(() => {
    api.me().then(setMe, () => setMe({ authEnabled: false, firebase: null, user: null }));
  }, []);

  useEffect(() => {
    if (doc === null && me !== null && me.user === null) setDoc(newLinkDoc());
  }, [doc, me]);

  if (doc !== null) return <Editor doc={doc} me={me} />;
  if (me?.user) return <DocumentList api={api} me={me} account={<Account me={me} />} />;
  return <main className="app">Loading…</main>;
}

/** Sign-in / signed-in user controls shared by every page. */
export function Account({ me, onError }: { me: Me | null; onError?: (m: string | null) => void }) {
  const [signingIn, setSigningIn] = useState(false);
  const user = me?.user ?? null;

  async function signIn() {
    if (!me?.firebase) return;
    setSigningIn(true);
    onError?.(null);
    try {
      await api.signIn(await googleIdToken(me.firebase));
      window.location.reload(); // reconnect with the new session cookie
    } catch (err) {
      onError?.(err instanceof ApiError ? err.message : signInErrorMessage(err));
      setSigningIn(false);
    }
  }

  async function signOut() {
    await api.logout().catch(() => undefined);
    window.location.assign('/');
  }

  if (user) {
    return (
      <>
        <span className="user" title={user.email}>
          {user.name ?? user.email}
        </span>
        <button type="button" onClick={() => void signOut()}>
          Sign out
        </button>
      </>
    );
  }
  if (!me?.authEnabled) return null;
  return (
    <button type="button" disabled={signingIn} onClick={() => void signIn()}>
      {signingIn ? 'Signing in…' : 'Sign in with Google'}
    </button>
  );
}

/** Opens a new private document (signed-in users) and navigates to it. */
export async function openNewPrivateDoc(client: Api): Promise<void> {
  const { id } = await client.createDoc();
  window.location.assign(`/?doc=${id}`);
}

function Editor({ doc, me }: { doc: string; me: Me | null }) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const client = useRef<SyncClient | null>(null);
  const composing = useRef(false);
  const [status, setStatus] = useState<Status>('connecting');
  const [pending, setPending] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [role, setRole] = useState<Role | null>(null);
  const [title, setTitle] = useState('');
  const [canRename, setCanRename] = useState(false);
  const [peers, setPeers] = useState<PeerCursor[]>([]);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [text, setText] = useState('');
  const [draft, setDraft] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showComments, setShowComments] = useState(false);
  const [commentsVersion, setCommentsVersion] = useState(0);
  const [copied, setCopied] = useState(false);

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
        setTitle(state.title);
        setCanRename(state.canRename);
        setPeers(state.peers);
        setCanUndo(state.canUndo);
        setCanRedo(state.canRedo);
        setCommentsVersion(state.commentsVersion);
        setText(state.text);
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

  useEffect(() => {
    document.title = title ? `${title} · SyncPad` : 'SyncPad';
  }, [title]);

  // The browser's own undo (Edit menu, context menu, shortcuts) would replay old textarea
  // values over collaborators' edits; route it to the collaborative undo instead.
  useEffect(() => {
    const ta = textarea.current;
    if (!ta) return;
    const onBeforeInput = (e: InputEvent) => {
      if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
        e.preventDefault();
        if (e.inputType === 'historyUndo') client.current?.undo();
        else client.current?.redo();
      }
    };
    ta.addEventListener('beforeinput', onBeforeInput);
    return () => ta.removeEventListener('beforeinput', onBeforeInput);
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

  async function saveTitle() {
    if (draft === null) return;
    const next = draft.trim();
    setDraft(null);
    if (next === title) return;
    try {
      setTitle((await api.setTitle(doc, next)).title);
    } catch (err) {
      setNotice((err as Error).message);
    }
  }

  const readOnly = role === 'viewer';
  const user = me?.user ?? null;

  return (
    <main className="app">
      <header className="bar">
        <h1>
          <a href="/" className="home">
            SyncPad
          </a>
        </h1>
        <input
          className="title"
          aria-label="Document title"
          placeholder="Untitled"
          maxLength={200}
          value={draft ?? title}
          readOnly={!canRename}
          title={canRename ? 'Rename' : 'Only owners and editors can rename'}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => void saveTitle()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') {
              setDraft(null);
              e.currentTarget.blur();
            }
          }}
        />
        <span className={`status status-${status}`} role="status">
          {STATUS_LABEL[status]}
          {readOnly ? ' · view only' : ''}
        </span>
        <PresenceList peers={peers} />
        <span className="pending" title="Local edits not yet confirmed by the server">
          {pending} pending
        </span>
        <select
          aria-label="Download"
          value=""
          onChange={(e) => {
            const format = e.target.value as ExportFormat;
            if (format) downloadText(exportFileName(title, doc, format), text, format);
          }}
        >
          <option value="">Download…</option>
          <option value="txt">as .txt</option>
          <option value="md">as .md</option>
        </select>
        <button
          type="button"
          disabled={!canUndo}
          title="Undo your last change (Ctrl+Z)"
          onClick={() => client.current?.undo()}
        >
          Undo
        </button>
        <button
          type="button"
          disabled={!canRedo}
          title="Redo (Ctrl+Shift+Z)"
          onClick={() => client.current?.redo()}
        >
          Redo
        </button>
        <button type="button" onClick={() => setShowComments((v) => !v)}>
          Comments
        </button>
        <button type="button" onClick={() => setShowHistory(true)}>
          History
        </button>
        <button type="button" onClick={() => void copyLink()}>
          {copied ? 'Link copied' : 'Copy link'}
        </button>
        {role === 'owner' && (
          <button type="button" onClick={() => setSharing(true)}>
            Share
          </button>
        )}
        {user && (
          <>
            <a className="button" href="/">
              My documents
            </a>
            <button
              type="button"
              onClick={() =>
                void openNewPrivateDoc(api).catch((err: Error) => setNotice(err.message))
              }
            >
              New private doc
            </button>
          </>
        )}
        <Account me={me} onError={setNotice} />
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
      <div className="workspace">
        <div className="editor-wrap">
          <textarea
            ref={textarea}
            className="editor editor-text"
            spellCheck={false}
            readOnly={readOnly}
            aria-label="Document text"
            placeholder={readOnly ? 'You can view this document.' : 'Start typing.'}
            onInput={(e) => {
              client.current?.localChange(e.currentTarget.value, selection(e.currentTarget));
              client.current?.cursorMoved(selection(e.currentTarget));
            }}
            onSelect={(e) => client.current?.cursorMoved(selection(e.currentTarget))}
            onKeyDown={(e) => {
              if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
              const k = e.key.toLowerCase();
              if (k === 'z' || k === 'y') {
                e.preventDefault();
                if (k === 'y' || e.shiftKey) client.current?.redo();
                else client.current?.undo();
              }
            }}
            onCompositionStart={() => {
              composing.current = true;
              client.current?.compositionStart();
            }}
            onCompositionEnd={(e) => {
              composing.current = false;
              client.current?.compositionEnd(e.currentTarget.value, selection(e.currentTarget));
            }}
          />
          {peers.some((p) => p.start !== null) && (
            <CursorOverlay text={text} peers={peers} textarea={textarea} />
          )}
        </div>
        {showComments && (
          <CommentsPanel
            api={api}
            doc={doc}
            version={commentsVersion}
            me={me?.user ?? null}
            isOwner={role === 'owner'}
            canResolveAll={role === 'owner' || role === 'editor'}
            selection={() => {
              const ta = textarea.current;
              if (!ta || !client.current || ta.selectionStart === ta.selectionEnd) return null;
              return client.current.anchorsFor(selection(ta));
            }}
            currentText={(t) => {
              const range = client.current?.rangeOf(t.start, t.end);
              if (!range || range.end <= range.start) return null;
              return text.slice(range.start, range.end);
            }}
            reveal={(t) => {
              const ta = textarea.current;
              const range = client.current?.rangeOf(t.start, t.end);
              if (!ta || !range) return;
              ta.focus();
              ta.setSelectionRange(range.start, range.end);
            }}
            onClose={() => setShowComments(false)}
          />
        )}
      </div>
      <footer className="note footer">
        <span>
          {role === 'owner'
            ? 'You own this document. Use Share to control who can open it.'
            : 'Anyone with access to this link can see this document.'}
        </span>
        <span className="stats" aria-live="polite">
          {formatStats(textStats(text))}
        </span>
      </footer>
      {sharing && <ShareDialog api={api} doc={doc} onClose={() => setSharing(false)} />}
      {showHistory && (
        <HistoryPanel
          api={api}
          doc={doc}
          canRestore={role === 'owner' || role === 'editor'}
          onClose={() => setShowHistory(false)}
        />
      )}
    </main>
  );
}
