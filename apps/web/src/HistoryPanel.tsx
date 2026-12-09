import { useEffect, useState } from 'react';
import type { Api, Version } from './api.js';
import { relativeTime } from './DocumentList.js';

interface Props {
  api: Api;
  doc: string;
  canRestore: boolean;
  onClose: () => void;
}

/** Timeline of past versions with a read-only preview; editors can restore one. */
export function HistoryPanel({ api, doc, canRestore, onClose }: Props) {
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.history(doc).then(
      (r) => setVersions(r.versions),
      (err: Error) => setError(err.message),
    );
  }, [api, doc]);

  useEffect(() => {
    if (selected === null) return;
    setPreview(null);
    api.version(doc, selected).then(
      (r) => setPreview(r.text),
      (err: Error) => setError(err.message),
    );
  }, [api, doc, selected]);

  async function restore() {
    if (selected === null) return;
    if (!window.confirm('Restore this version? Your current text is kept in the history.')) return;
    setBusy(true);
    setError(null);
    try {
      await api.restore(doc, selected);
      onClose(); // the restored text arrives as live edits
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <div className="backdrop" role="presentation" onClick={onClose}>
      <section
        className="dialog history"
        role="dialog"
        aria-modal="true"
        aria-labelledby="history-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="history-title">Version history</h2>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {versions === null && !error && <p className="note">Loading…</p>}
        {versions?.length === 0 && <p className="note">No edits yet.</p>}
        <div className="history-body">
          <ul className="versions">
            {versions?.map((v, i) => (
              <li key={v.seq}>
                <button
                  type="button"
                  className={v.seq === selected ? 'selected' : ''}
                  onClick={() => setSelected(v.seq)}
                >
                  <span>{i === 0 ? 'Current version' : relativeTime(v.at)}</span>
                  <small>
                    {new Date(v.at).toLocaleString()} · {v.ops} {v.ops === 1 ? 'edit' : 'edits'}
                  </small>
                </button>
              </li>
            ))}
          </ul>
          <textarea
            className="preview editor-text"
            readOnly
            aria-label="Selected version"
            placeholder={selected === null ? 'Select a version to see it' : 'Loading…'}
            value={preview ?? ''}
          />
        </div>
        <div className="actions">
          {canRestore && (
            <button
              type="button"
              disabled={
                busy || selected === null || preview === null || selected === versions?.[0]?.seq
              }
              onClick={() => void restore()}
            >
              Restore this version
            </button>
          )}
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>
      </section>
    </div>
  );
}
