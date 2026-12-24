// The words and locations of the unified results (src/review-results.ts, which exports them again)
// as they are kept: a reviewer's text, a reported path and line, a command step's reason, each made
// safe by the output redaction and the rules below. Pure; knows nothing of a result's form.

// What a mapping needs of the redaction: the reviewers' output redaction of one free text
// (Redactor.freeText).
export interface Scrub {
  freeText(text: string): string;
}

// A finding's text as kept: the reviewer's own words exactly as the classic file keeps them (quoted
// code, paths and every character included), with only the output redaction applied (keys, secrets,
// environment values as [redacted]).
export function safeText(text: string, scrub: Scrub): string {
  return scrub.freeText(text);
}

// A reported location as kept: a path relative to the repository, as given; null when it is empty,
// absolute, under the home (~), climbs out (a .. part), holds a control character or a line break,
// or loses anything to the redaction.
export function safePath(path: string, scrub: Scrub): string | null {
  if (path.trim() === '' || outside(path) || /[\u0000-\u001f\u007f]/.test(path) || scrub.freeText(path) !== path) {
    return null;
  }
  return path;
}

// A path that leads out of the repository: absolute (a drive too), under the home (~), or with a ..
// part.
export function outside(path: string): boolean {
  const trimmed = path.trim();
  return trimmed.startsWith('/') || trimmed.startsWith('~') || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.split(/[\\/]/).includes('..');
}

// The characters a path in a reason is made of: letters, digits and / ~ . \ _ + @ % -. Any other
// character (quotes, brackets, punctuation, = : ; , | # > & and the like) ends one, so the parts of a
// token between them are each checked as a path; and what leads a token before its first letter,
// digit or path sign is not part of a drive path either.
const PATH_BREAK = /[^\p{L}\p{N}/~.\\_+@%-]+/u;
const LEAD = /^[^\p{L}\p{N}/~.\\]+/u;

// A command step's reason as kept: each whitespace-separated token that leads out of the repository
// (absolute, under ~, a drive or a .. part: as it stands, without what leads it, or any part of it
// between the characters no path holds) as [path withheld], then the output redaction (keys,
// secrets, environment values as [redacted]). The paths go first: a redacted value at a path's start
// ([redacted]/rest) would hide the rest from it.
export function safeReason(text: string, scrub: Scrub): string {
  return scrub.freeText(text.split(/(\s+)/u).map((token) => {
    const withheld = token.trim() !== '' && (outside(token) || outside(token.replace(LEAD, '')) || token.split(PATH_BREAK).some((part) => part !== '' && outside(part)));
    return withheld ? '[path withheld]' : token;
  }).join(''));
}

// A line as kept: a whole number from 1 up to the largest safe integer; null otherwise.
export const safeLine = (line: unknown): number | null =>
  typeof line === 'number' && Number.isSafeInteger(line) && line >= 1 ? line : null;

// A path:line, unambiguous: one colon, a path before it without a colon, a whole number after it.
export const PATH_LINE = /^([^:\n]+):([1-9][0-9]*)$/;

// A reported location read as a path and a line: an unambiguous path:line is split; anything else
// is the path as given, with no line. Both pass safePath and safeLine; a withheld path takes its
// line with it.
export function location(raw: string, scrub: Scrub): { path: string | null; line: number | null } {
  const split = PATH_LINE.exec(raw);
  const line = split === null ? null : safeLine(Number(split[2]));
  if (split !== null && line !== null) {
    const path = safePath(split[1]!, scrub);
    return { path, line: path === null ? null : line };
  }
  return { path: safePath(raw, scrub), line: null };
}
