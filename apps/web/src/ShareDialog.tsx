import { useEffect, useState, type FormEvent } from 'react';
import type { Api, LinkAccess, Sharing } from './api.js';

const LINK_LABEL: Record<LinkAccess, string> = {
  none: 'Only people added below',
  view: 'Anyone with the link can view',
  edit: 'Anyone with the link can edit',
};

interface Props {
  api: Api;
  doc: string;
  onClose: () => void;
}

/** Owner-only dialog: invite by email with a role, remove people, set link access. */
export function ShareDialog({ api, doc, onClose }: Props) {
  const [sharing, setSharing] = useState<Sharing | null>(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'editor' | 'viewer'>('editor');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.sharing(doc).then(setSharing, (err: Error) => setError(err.message));
  }, [api, doc]);

  async function run(action: () => Promise<Sharing>) {
    setBusy(true);
    setError(null);
    try {
      setSharing(await action());
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function invite(e: FormEvent) {
    e.preventDefault();
    if (await run(() => api.setMember(doc, email.trim(), role))) setEmail('');
  }

  return (
    <div className="backdrop" role="presentation" onClick={onClose}>
      <section
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="share-title">Share</h2>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <form className="invite" onSubmit={(e) => void invite(e)}>
          <input
            type="email"
            required
            placeholder="Email address (they can sign in later)"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-label="Email"
          />
          <select
            value={role}
            onChange={(e) => setRole(e.target.value as 'editor' | 'viewer')}
            aria-label="Role"
          >
            <option value="editor">Editor</option>
            <option value="viewer">Viewer</option>
          </select>
          <button type="submit" disabled={busy}>
            Invite
          </button>
        </form>
        <ul className="members">
          {sharing?.members.map((m) => (
            <li key={m.email}>
              <span className="who" title={m.email}>
                {m.name ? `${m.name} (${m.email})` : m.email}
              </span>
              {m.role === 'owner' ? (
                <span className="role">Owner</span>
              ) : (
                <>
                  <select
                    value={m.role}
                    disabled={busy}
                    aria-label={`Role for ${m.email}`}
                    onChange={(e) =>
                      void run(() =>
                        api.setMember(doc, m.email, e.target.value as 'editor' | 'viewer'),
                      )
                    }
                  >
                    <option value="editor">Editor</option>
                    <option value="viewer">Viewer</option>
                  </select>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void run(() => api.setMember(doc, m.email, null))}
                  >
                    Remove
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (
                        window.confirm(
                          `Make ${m.email} the owner? You will become an editor and can no longer manage sharing.`,
                        )
                      ) {
                        void run(() => api.transferOwner(doc, m.email)).then((ok) => {
                          if (ok) onClose();
                        });
                      }
                    }}
                  >
                    Make owner
                  </button>
                </>
              )}
            </li>
          ))}
          {sharing?.invites.map((inv) => (
            <li key={`invite:${inv.email}`} className="invite-pending">
              <span className="who" title="Gets access when they first sign in">
                {inv.email} <em>(invited)</em>
              </span>
              <span className="role">{inv.role === 'editor' ? 'Editor' : 'Viewer'}</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(() => api.setMember(doc, inv.email, null))}
              >
                Cancel invite
              </button>
            </li>
          ))}
        </ul>
        <label className="link">
          Link access
          <select
            value={sharing?.linkAccess ?? 'none'}
            disabled={busy || !sharing}
            onChange={(e) => void run(() => api.setLinkAccess(doc, e.target.value as LinkAccess))}
          >
            {(Object.keys(LINK_LABEL) as LinkAccess[]).map((k) => (
              <option key={k} value={k}>
                {LINK_LABEL[k]}
              </option>
            ))}
          </select>
        </label>
        <div className="actions">
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => {
              if (window.confirm('Delete this document for everyone? This cannot be undone.')) {
                setBusy(true);
                api.deleteDoc(doc).then(
                  () => window.location.assign('/'),
                  (err: Error) => {
                    setError(err.message);
                    setBusy(false);
                  },
                );
              }
            }}
          >
            Delete document
          </button>
          <button type="button" onClick={onClose}>
            Done
          </button>
        </div>
      </section>
    </div>
  );
}
