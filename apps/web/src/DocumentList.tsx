import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Api, DocumentSummary, Me, SearchResult } from './api.js';
import { MAX_IMPORT_CHARACTERS, titleFromFileName } from './files.js';
import { filterByTitle } from './stats.js';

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

/** `items` without the document `id` (used after a delete); keeps null (= not loaded) as is. */
export function withoutDoc<T extends { id: string }>(items: T[] | null, id: string): T[] | null {
  return items && items.filter((d) => d.id !== id);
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
  const [results, setResults] = useState<SearchResult[] | null>(null);
  const searching = query.trim().length >= 2;
  const shown = filterByTitle(docs ?? [], query);
  const fileInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  useEffect(() => {
    document.title = 'My documents · SyncPad';
    api.listDocs().then(
      (r) => setDocs(r.documents),
      (err: Error) => setError(err.message),
    );
  }, [api]);

  // Full-text search (titles and document text) once the query has 2+ characters.
  useEffect(() => {
    if (!searching) {
      setResults(null);
      return;
    }
    const q = query.trim();
    const timer = setTimeout(() => {
      api.search(q).then(
        (r) => setResults(r.results),
        (err: Error) => setError(err.message),
      );
    }, 250);
    return () => clearTimeout(timer);
  }, [api, query, searching]);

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

  async function remove(d: { id: string; title: string }) {
    const name = d.title || 'Untitled';
    if (!window.confirm(`Delete “${name}” for everyone? This cannot be undone.`)) return;
    setError(null);
    setDeleting(d.id);
    try {
      await api.deleteDoc(d.id);
      setDocs((prev) => withoutDoc(prev, d.id));
      setResults((prev) => withoutDoc(prev, d.id));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setDeleting(null);
    }
  }

  /** Delete button, shown only to the owner (the server also enforces this). */
  function deleteButton(d: Pick<DocumentSummary, 'id' | 'title' | 'role'>) {
    if (d.role !== 'owner') return null;
    return (
      <button
        type="button"
        className="delete"
        disabled={deleting === d.id}
        aria-label={`Delete ${d.title || 'Untitled'}`}
        onClick={() => void remove(d)}
      >
        {deleting === d.id ? 'Deleting…' : 'Delete'}
      </button>
    );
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
          placeholder="Search titles and text"
          aria-label="Search my documents"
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
      {searching && results !== null && (
        <>
          {results.length === 0 && <p className="note">Nothing found for “{query.trim()}”.</p>}
          {results.length > 0 && (
            <ul className="doc-list">
              {results.map((d) => (
                <li key={d.id}>
                  <a
                    href={`/?doc=${encodeURIComponent(d.id)}`}
                    className={d.title ? '' : 'untitled'}
                  >
                    {d.title || 'Untitled'}
                  </a>
                  <span className="role">{ROLE_LABEL[d.role]}</span>
                  <time dateTime={d.updatedAt}>{relativeTime(d.updatedAt)}</time>
                  {deleteButton(d)}
                  {d.snippet !== null && <p className="snippet">…{d.snippet}…</p>}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {!searching && docs && docs.length > 0 && shown.length === 0 && (
        <p className="note">No documents match “{query}”.</p>
      )}
      {!searching && shown.length > 0 && (
        <ul className="doc-list">
          {shown.map((d) => (
            <li key={d.id}>
              <a href={`/?doc=${encodeURIComponent(d.id)}`} className={d.title ? '' : 'untitled'}>
                {d.title || 'Untitled'}
              </a>
              <span className="role">{ROLE_LABEL[d.role]}</span>
              <time dateTime={d.updatedAt} title={new Date(d.updatedAt).toLocaleString()}>
                {relativeTime(d.updatedAt)}
              </time>
              {deleteButton(d)}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
