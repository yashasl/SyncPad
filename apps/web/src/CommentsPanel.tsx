import { useEffect, useState } from 'react';
import type { Anchor, Api, Thread } from './api.js';
import { relativeTime } from './DocumentList.js';

interface Props {
  api: Api;
  doc: string;
  /** Bumps when the server reports a change, so the list is refetched. */
  version: number;
  /** The signed-in user (null = read-only). */
  me: { id: string } | null;
  isOwner: boolean;
  canResolveAll: boolean;
  /** Anchors for the current editor selection, or null if nothing is selected. */
  selection: () => { start: Anchor; end: Anchor; quote: string } | null;
  /** Current text at a thread's anchors, or null if it is no longer in the document. */
  currentText: (t: Thread) => string | null;
  /** Selects a thread's text in the editor. */
  reveal: (t: Thread) => void;
  onClose: () => void;
}

/** Side panel with comment threads anchored to text. Everything is rendered as plain text. */
export function CommentsPanel(props: Props) {
  const { api, doc, version, me } = props;
  const [threads, setThreads] = useState<Thread[] | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const [draft, setDraft] = useState('');
  const [replies, setReplies] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.comments(doc).then(
      (r) => setThreads(r.threads),
      (err: Error) => setError(err.message),
    );
  }, [api, doc, version]);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      setThreads((await api.comments(doc)).threads);
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function addThread() {
    const sel = props.selection();
    if (!sel) {
      setError('Select some text in the document first.');
      return;
    }
    if (await run(() => api.addComment(doc, { body: draft, ...sel }))) setDraft('');
  }

  const visible = threads?.filter((t) => showResolved || !t.resolved) ?? [];
  const mayDelete = (authorId: string | null) =>
    me !== null && (authorId === me.id || props.isOwner);

  return (
    <aside className="comments" aria-label="Comments">
      <div className="comments-head">
        <h2>Comments</h2>
        <button type="button" onClick={props.onClose} aria-label="Close comments">
          ×
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {me ? (
        <form
          className="comment-new"
          onSubmit={(e) => {
            e.preventDefault();
            void addThread();
          }}
        >
          <textarea
            aria-label="New comment"
            placeholder="Select text, then write a comment"
            maxLength={2000}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <button type="submit" disabled={busy || draft.trim() === ''}>
            Comment on selection
          </button>
        </form>
      ) : (
        <p className="note">Sign in to comment.</p>
      )}
      <label className="note">
        <input
          type="checkbox"
          checked={showResolved}
          onChange={(e) => setShowResolved(e.target.checked)}
        />{' '}
        Show resolved
      </label>
      {threads === null && !error && <p className="note">Loading…</p>}
      {threads !== null && visible.length === 0 && <p className="note">No comments.</p>}
      <ul className="threads">
        {visible.map((t) => {
          const now = props.currentText(t);
          return (
            <li key={t.id} className={t.resolved ? 'resolved' : ''}>
              <button type="button" className="quote" onClick={() => props.reveal(t)}>
                {now === null ? (
                  <em>{t.quote ? `“${t.quote}” (text removed)` : '(text removed)'}</em>
                ) : (
                  `“${now.length > 120 ? `${now.slice(0, 120)}…` : now}”`
                )}
              </button>
              <p className="comment-meta">
                <strong>{t.author}</strong> · {relativeTime(t.createdAt)}
              </p>
              <p className="comment-body">{t.body}</p>
              {t.replies.map((r) => (
                <div key={r.id} className="reply">
                  <p className="comment-meta">
                    <strong>{r.author}</strong> · {relativeTime(r.createdAt)}
                    {mayDelete(r.authorId) && (
                      <button
                        type="button"
                        className="link-button"
                        disabled={busy}
                        onClick={() => void run(() => api.deleteComment(doc, r.id))}
                      >
                        Delete
                      </button>
                    )}
                  </p>
                  <p className="comment-body">{r.body}</p>
                </div>
              ))}
              <div className="comment-actions">
                {me && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const body = replies[t.id] ?? '';
                      void run(() => api.reply(doc, t.id, body)).then((ok) => {
                        if (ok) setReplies((m) => ({ ...m, [t.id]: '' }));
                      });
                    }}
                  >
                    <input
                      aria-label="Reply"
                      placeholder="Reply"
                      maxLength={2000}
                      value={replies[t.id] ?? ''}
                      onChange={(e) => setReplies((m) => ({ ...m, [t.id]: e.target.value }))}
                    />
                  </form>
                )}
                {me && (t.authorId === me.id || props.canResolveAll) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void run(() => api.resolveThread(doc, t.id, !t.resolved))}
                  >
                    {t.resolved ? 'Reopen' : 'Resolve'}
                  </button>
                )}
                {mayDelete(t.authorId) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void run(() => api.deleteComment(doc, t.id))}
                  >
                    Delete
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
