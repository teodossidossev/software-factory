// Say in words what a tool call of the Implementer does, for the line of a running job's card.
// Only the field that says it is shown, because an input can hold the text of a whole file.
import { isAbsolute, relative } from 'node:path';

export const NOW_TEXT_CHARS = 200;

// One line of at most NOW_TEXT_CHARS characters.
export function nowText(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > NOW_TEXT_CHARS ? `${line.slice(0, NOW_TEXT_CHARS - 1)}…` : line;
}

function shownPath(path: string, worktree: string | null): string {
  if (worktree === null || !isAbsolute(path)) {
    return path;
  }
  const inside = relative(worktree, path);
  return inside === '' || inside === '..' || inside.startsWith('../') ? path : inside;
}

function callWords(name: string, input: unknown, worktree: string | null): string | undefined {
  const field = (key: string): string | undefined => {
    const value = (input as Record<string, unknown> | null | undefined)?.[key];
    return typeof value === 'string' && value.trim() !== '' ? value : undefined;
  };
  const after = (words: string, value: string | undefined): string | undefined => (value === undefined ? undefined : `${words} ${value}`);
  const path = (key: string): string | undefined => {
    const value = field(key);
    return value === undefined ? undefined : shownPath(value, worktree);
  };
  switch (name) {
    case 'Bash':
      return field('description') ?? after('Running', field('command')?.trim().split('\n')[0]);
    case 'Read':
      return after('Reading', path('file_path'));
    case 'Edit':
    case 'Write':
      return after('Editing', path('file_path'));
    case 'NotebookEdit':
      return after('Editing', path('notebook_path'));
    case 'Grep':
      return after('Searching for', field('pattern'));
    case 'Glob':
      return after('Looking for files:', field('pattern'));
    default:
      return undefined;
  }
}

export function toolWords(name: string, input: unknown, worktree: string | null): string {
  return nowText(callWords(name, input, worktree) ?? `Using ${name}`);
}
