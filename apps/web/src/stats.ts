/** Word, character and line counts for the status bar. Characters are code points (emoji = 1). */
export interface TextStats {
  words: number;
  characters: number;
  lines: number;
}

export function textStats(text: string): TextStats {
  let characters = 0;
  for (const _ of text) characters++;
  const trimmed = text.trim();
  return {
    words: trimmed === '' ? 0 : trimmed.split(/\s+/u).length,
    characters,
    lines: text === '' ? 0 : text.split('\n').length,
  };
}

export function formatStats({ words, characters }: TextStats): string {
  const plural = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`;
  return `${plural(words, 'word')} · ${plural(characters, 'character')}`;
}

/** Case-insensitive title filter for "My documents"; empty titles match "Untitled". */
export function matchesTitle(title: string, query: string): boolean {
  const q = query.trim().toLocaleLowerCase();
  if (q === '') return true;
  return (title || 'Untitled').toLocaleLowerCase().includes(q);
}
