/** Export and import helpers (no React). */

export type ExportFormat = 'txt' | 'md';

export const MAX_IMPORT_CHARACTERS = 50_000;

/** A safe download name from the title, e.g. "Project plan.md"; falls back to the doc id. */
export function exportFileName(title: string, doc: string, format: ExportFormat): string {
  const base = [...title.trim()]
    .filter((ch) => !/[\\/:*?"<>|]/.test(ch) && (ch.codePointAt(0) ?? 0) >= 0x20)
    .join('')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 100);
  return `${base || `syncpad-${doc.slice(0, 8)}`}.${format}`;
}

/** The title to use for an imported file: its name without the extension. */
export function titleFromFileName(name: string): string {
  return name.replace(/\.(txt|md|markdown|text)$/i, '').trim() || 'Imported';
}

/** Starts a download of `text` in the browser. */
export function downloadText(fileName: string, text: string, format: ExportFormat): void {
  const type = format === 'md' ? 'text/markdown' : 'text/plain';
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
