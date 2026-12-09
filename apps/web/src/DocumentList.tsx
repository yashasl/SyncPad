import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Api, DocumentSummary, Me } from './api.js';
import { MAX_IMPORT_CHARACTERS, titleFromFileName } from './files.js';
import { matchesTitle } from './stats.js';

const ROLE_LABEL = { owner: 'Owner', editor: 'Editor', viewer: 'Viewer' } as const;

/** "5 minutes ago"-style label for a timestamp. */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const sec = Math.round((now - Date.parse(iso)) / 1000);
  if (!Number.isFinite(sec)) return '';
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  const steps: [number, Intl.RelativeTimeFormatUnit][] = [
    [60, 'second'],
    [60, 'minute'],
    [24, 'hour'],
    [7, 'day'],
    [4.35, 'week'],
    [12, 'month'],
  ];
  let value = -sec;
  for (const [size, unit] of steps) {
    if (Math.abs(value) < size) return rtf.format(Math.round(value), unit);
    value /= size;
  }
  return rtf.format(Math.round(value), 'year');
}

interface Props {
  api: Api;
  me: Me;
  account: ReactNode;
}

/** Home page for signed-in users: their documents (owned and shared), newest edit first. */
export function DocumentList({ api, account }: Props) {
  const [docs, setDocs] = useState<DocumentSummary[] | null>(null);
  const [query, setQuery] = useState('');
  const [importing, setImporting] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = 'My documents · SyncPad';
    api.listDocs().then(
      (r) => setDocs(r.documents),
      (err: Error) => setError(err.message),
    );
  }, [api]);

  async function importFile(file: File) {
    setError(null);
    setImporting(true);
    try {
      const text = await file.text();
      if ([...text].length > MAX_IMPORT_CHARACTERS) {
        throw new Error(
          `Files can have at most ${MAX_IMPORT_CHARACTERS.toLocaleString()} characters.`,
        );
      }
      const { id } = await api.importDoc(titleFromFileName(file.name), text);
      window.location.assign(`/?doc=${id}`);
    } catch (err) {
      setError((err as Error).message);
      setImporting(false);
    }
  }

  async function create() {
    try {
      const { id } = await api.createDoc();
      window.location.assign(`/?doc=${id}`);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <main className="app">
      <header className="bar">
        <h1>SyncPad</h1>
        <button type="button" onClick={() => void create()}>
          New private doc
        </button>
        <button type="button" disabled={importing} onClick={() => fileInput.current?.click()}>
          {importing ? 'Importing…' : 'Import file'}
        </button>
        <input
          ref={fileInput}
          type="file"
          accept=".txt,.md,.markdown,text/plain,text/markdown"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void importFile(file);
          }}
        />
        {account}
      </header>
      <div className="list-head">
        <h2 className="list-title">My documents</h2>
        <input
          type="search"
          className="search"
          placeholder="Filter by title"
          aria-label="Filter documents by title"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {docs === null && !error && <p className="note">Loading…</p>}
      {docs?.length === 0 && (
        <p className="note">No documents yet. Create one with “New private doc”.</p>
      )}
      {docs && docs.length > 0 && !docs.some((d) => matchesTitle(d.title, query)) && (
        <p className="note">No documents match “{query}”.</p>
      )}
      {docs && docs.length > 0 && (
        <ul className="doc-list">
          {docs
            .filter((d) => matchesTitle(d.title, query))
            .map((d) => (
              <li key={d.id}>
                <a href={`/?doc=${encodeURIComponent(d.id)}`} className={d.title ? '' : 'untitled'}>
                  {d.title || 'Untitled'}
                </a>
                <span className="role">{ROLE_LABEL[d.role]}</span>
                <time dateTime={d.updatedAt} title={new Date(d.updatedAt).toLocaleString()}>
                  {relativeTime(d.updatedAt)}
                </time>
              </li>
            ))}
        </ul>
      )}
    </main>
  );
}
