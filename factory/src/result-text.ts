// Redact result text and withhold unsafe locations.

export interface Scrub {
  freeText(text: string): string;
}

export function safeText(text: string, scrub: Scrub): string {
  return scrub.freeText(text);
}

// Withhold a path if redaction would change it, so it cannot name the wrong file.
export function safePath(path: string, scrub: Scrub): string | null {
  if (path.trim() === '' || outside(path) || /[\u0000-\u001f\u007f]/.test(path) || scrub.freeText(path) !== path) {
    return null;
  }
  return path;
}

export function outside(path: string): boolean {
  const trimmed = path.trim();
  return trimmed.startsWith('/') || trimmed.startsWith('~') || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.split(/[\\/]/).includes('..');
}

// Check punctuation-delimited parts of a token as paths too.
const PATH_BREAK = /[^\p{L}\p{N}/~.\\_+@%-]+/u;
// Strip leading punctuation before checking for drive paths, whose colon splits the token.
const LEAD = /^[^\p{L}\p{N}/~.\\]+/u;

// Withhold paths before redaction so a replaced prefix cannot hide an outside path.
export function safeReason(text: string, scrub: Scrub): string {
  return scrub.freeText(text.split(/(\s+)/u).map((token) => {
    const withheld = token.trim() !== '' && (outside(token) || outside(token.replace(LEAD, '')) || token.split(PATH_BREAK).some((part) => part !== '' && outside(part)));
    return withheld ? '[path withheld]' : token;
  }).join(''));
}

export const safeLine = (line: unknown): number | null =>
  typeof line === 'number' && Number.isSafeInteger(line) && line >= 1 ? line : null;

export const PATH_LINE = /^([^:\n]+):([1-9][0-9]*)$/;

// Withholding the path also withholds its line number.
export function location(raw: string, scrub: Scrub): { path: string | null; line: number | null } {
  const split = PATH_LINE.exec(raw);
  const line = split === null ? null : safeLine(Number(split[2]));
  if (split !== null && line !== null) {
    const path = safePath(split[1]!, scrub);
    return { path, line: path === null ? null : line };
  }
  return { path: safePath(raw, scrub), line: null };
}
