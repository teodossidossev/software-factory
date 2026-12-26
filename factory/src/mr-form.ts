// Validate the default form or the title and template from the job's frozen workflow.
import { COMMIT_TYPES, MAX_HEADER_CHARS, MR_REQUIRED_HEADINGS } from './rules.js';

// A null template allows extra headings. A template requires its exact ## headings in order.
// checks names the parent heading for the factory's Checks subsection. Null omits it.
export interface MrForm { title: string; headings: readonly string[]; template: string | null; checks: string | null }

export const TESTING_HEADING = '## Testing';
export const DEFAULT_MR_FORM: MrForm = { title: '{type}({ticket}): {summary}', headings: MR_REQUIRED_HEADINGS, template: null, checks: TESTING_HEADING };

const MAX_TITLE_FORM_CHARS = 128;
const MAX_TEMPLATE_BYTES = 16 * 1024;
const MAX_TEMPLATE_HEADINGS = 16;
const CHECKS_WORD = '{checks}';
const WORDS = /(\{(?:type|ticket|summary)\})/u;
// Include Unicode line separators because the title pattern's dot also rejects them.
const LINE_BREAK = /[\n\r\p{Zl}\p{Zp}]/u;

export const titleTypes = (form: string): string[] => (form.includes('{type}') ? [...COMMIT_TYPES] : []);
const typesNote = (form: string, before: string): string => (titleTypes(form).length > 0 ? `${before}with <type> one of ${titleTypes(form).join(', ')}` : '');

// The loader permits forms with little room for a summary. Check the filled title separately.
export function titleFormProblem(form: string): string | undefined {
  const parts = form.split(WORDS);
  const count = (word: string): number => parts.filter((part) => part === word).length;
  const stray = parts.some((part, index) => index % 2 === 0 && /[{}]/u.test(part));
  return [...form].length <= MAX_TITLE_FORM_CHARS && !LINE_BREAK.test(form) && !stray && count('{summary}') === 1 && count('{type}') <= 1 && count('{ticket}') <= 1
    ? undefined : `The form of a title is one line of at most ${MAX_TITLE_FORM_CHARS} characters with {summary} once, {type} and {ticket} at most once, and no other braces.`;
}

// Report a misplaced {checks} first because that tells the user where to put it.
export function templateProblem(template: string): string | undefined {
  if (template.includes(CHECKS_WORD) && checksPlace(template) === undefined) {
    return `${CHECKS_WORD} stands once, on a line of its own under a ## heading.`;
  }
  const headings = mrHeadings(template);
  return Buffer.byteLength(template, 'utf8') <= MAX_TEMPLATE_BYTES && headings.length >= 1 && headings.length <= MAX_TEMPLATE_HEADINGS && new Set(headings).size === headings.length
    ? undefined : `A template is at most ${MAX_TEMPLATE_BYTES / 1024} KiB of Markdown with 1 to ${MAX_TEMPLATE_HEADINGS} different ## headings.`;
}

// Count fence indentation from the innermost list item. End a list fence at a heading
// at the left margin, and allow its contents to sit left of the item. An unclosed fence
// hides the rest of a template, where {checks} must stay visible. In an MR body it
// hides nothing so the factory can find headings the validator accepts.
export function fencedLines(lines: readonly string[], toEnd: boolean): boolean[] {
  // Expand tabs to four-column stops before checking indentation.
  const spaced = lines.map((line) => line.split('\t').reduce((text, part) => text.padEnd(4 * (Math.floor(text.length / 4) + 1)) + part));
  const closing = spaced.map((line) => /^( *)(`{3,}|~{3,})\s*$/u.exec(line));
  const fenced = lines.map(() => false);
  let items: number[] = [];
  for (let index = 0; index < spaced.length; index += 1) {
    const line = spaced[index]!;
    const left = line.trim() === '' ? Infinity : line.search(/[^ ]/u);
    items = items.filter((begin) => begin <= left);
    for (const [marker] of line.slice(items.at(-1) ?? 0).matchAll(/ *(?:[-*+]|\d{1,9}[.)]) +/guy)) {
      items.push((items.at(-1) ?? 0) + marker.length);
    }
    const item = items.at(-1) ?? 0;
    const marks = /^ {0,3}(`{3,}(?!.*`)|~{3,})/u.exec(line.slice(item))?.[1];
    if (marks === undefined) {
      continue;
    }
    const headed = (at: number): boolean => item > 0 && /^#{1,6} /u.test(spaced[at]!);
    let end = index + 1;
    while (end < spaced.length && !headed(end) && !(closing[end]?.[2]!.startsWith(marks) === true && closing[end]![1]!.length <= item + 3)) {
      end += 1;
    }
    if (end < spaced.length || toEnd) {
      const next = end < spaced.length && headed(end) ? end : end + 1;
      fenced.fill(true, index, next);
      index = next - 1;
    }
  }
  return fenced;
}

function checksPlace(template: string): { line: number; heading: string } | undefined {
  if (template.split(CHECKS_WORD).length !== 2) {
    return undefined;
  }
  const lines = template.split('\n');
  const fenced = fencedLines(lines, true);
  let heading: string | undefined;
  for (const [index, line] of lines.entries()) {
    if (fenced[index] === true) {
      continue;
    }
    if (line.trim() === CHECKS_WORD) {
      return heading === undefined || !mrHeadings(template).includes(heading) ? undefined : { line: index, heading };
    }
    if (line.startsWith('# ')) {
      heading = undefined;
    } else if (line.trimEnd().startsWith('## ')) {
      heading = line.trimEnd();
    }
  }
  return undefined;
}

// Remove the factory's {checks} marker before showing the template to the writer.
export function mrFormOf({ title = DEFAULT_MR_FORM.title, template }: { title?: string | undefined; template?: string | undefined }): MrForm {
  if (template === undefined) {
    return { ...DEFAULT_MR_FORM, title };
  }
  const place = checksPlace(template);
  const asked = place === undefined ? template : template.split('\n').toSpliced(place.line, 1).join('\n');
  return { title, headings: mrHeadings(template), template: asked, checks: place?.heading ?? null };
}

export function mrFormProblems(step: { title?: string | undefined; template?: string | undefined }, writes: boolean): Array<{ field: 'title' | 'template'; message: string }> {
  return ([['title', titleFormProblem], ['template', templateProblem]] as const).flatMap(([field, problemOf]) => {
    const value = step[field];
    const message = value === undefined ? undefined : writes ? problemOf(value) : `Only a step with the action mr_text takes ${field}: remove it here.`;
    return message === undefined ? [] : [{ field, message }];
  });
}

// Trim the form just as mrMessage trims the finished title.
const filled = (form: string, words: Readonly<Record<string, string>>, between = (text: string): string => text): string =>
  form.trimEnd().split(WORDS).map((part, index) => (index % 2 === 0 ? between(part) : words[part]!)).join('');

export const shownTitle = (form: string, ticket: string): string => filled(form, { '{type}': '<type>', '{ticket}': ticket, '{summary}': '<summary>' });
export const askedTitle = (form: string, ticket: string): string => filled(form, { '{type}': '<type>', '{ticket}': ticket, '{summary}': '<imperative summary>' });

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function titleRule(form: string, ticket: string): RegExp {
  const words = { '{type}': `(${COMMIT_TYPES.join('|')})`, '{ticket}': escapeRegExp(ticket), '{summary}': '\\S.*' };
  return new RegExp(`^(?=.{1,${MAX_HEADER_CHARS}}$)${filled(form, words, escapeRegExp)}(?<!\\.)$`, 'u');
}

export function headerProblem(ticket: string, header: string, form: string = DEFAULT_MR_FORM.title): string | undefined {
  if (titleRule(form, ticket).test(header)) {
    return undefined;
  }
  const length = [...header].length;
  if (length > MAX_HEADER_CHARS) {
    return `it has ${length} characters, more than ${MAX_HEADER_CHARS}`;
  }
  if (header.endsWith('.')) {
    return 'it ends with a period';
  }
  return `it must match "${askedTitle(form, ticket)}"${typesNote(form, ' ')}`;
}

export function shownTitleProblem(ticket: string, title: string, form: string): string | undefined {
  if (headerProblem(ticket, title, form) === undefined) {
    return undefined;
  }
  const length = [...title].length;
  return title.trim() === '' ? 'The title is required.'
    : length > MAX_HEADER_CHARS ? `The title has ${length} characters, more than ${MAX_HEADER_CHARS}.`
    : title.endsWith('.') ? 'The title ends with a period.'
    : `The title must read "${shownTitle(form, ticket)}"${typesNote(form, ', ')}.`;
}

// Match the Merge request screen's fence rule. Only backticks at the left margin toggle it.
export function mrHeadings(text: string): string[] {
  let fenced = false;
  return text.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => {
    if (line.startsWith('```')) {
      fenced = !fenced;
      return false;
    }
    return !fenced && line.startsWith('## ');
  });
}

function exactHeadings(body: string, form: MrForm): string | undefined {
  const found = mrHeadings(body);
  return form.template === null || (found.length === form.headings.length && found.every((heading, index) => heading === form.headings[index]))
    ? undefined : `must have exactly these ## headings, in this order: ${form.headings.map((heading) => heading.slice('## '.length)).join(', ')}`;
}

function missingHeadings(body: string, form: MrForm): string[] {
  const lines = body.split(/\r?\n/).map((line) => line.trimEnd());
  return form.template !== null ? [] : form.headings.filter((heading) => !lines.includes(heading));
}

export function headingsProblem(body: string, form: MrForm): string | undefined {
  const [exact, missing] = [exactHeadings(body, form), missingHeadings(body, form)];
  return exact !== undefined ? `it ${exact}` : missing.length > 0 ? `it lacks the heading(s) ${missing.join(', ')}` : undefined;
}

export const hasTesting = (form: MrForm): boolean => form.headings.includes(TESTING_HEADING);

// With a template, skip fenced Testing headings before handing off to the manual-check rule.
export function testingLines(body: string, form: MrForm): string[] {
  const lines = body.split(/\r?\n/);
  if (form.template === null) {
    return lines;
  }
  let fenced = false;
  const start = lines.findIndex((line) => {
    fenced = line.startsWith('```') ? !fenced : fenced;
    return !fenced && line.trimEnd() === TESTING_HEADING;
  });
  return start >= 0 && hasTesting(form) ? lines.slice(start) : [];
}

export function shownHeadingsProblems(body: string, form: MrForm): string[] {
  const exact = exactHeadings(body, form);
  return exact !== undefined ? [`It ${exact}.`] : missingHeadings(body, form).map((heading) => `Missing heading: ${heading}.`);
}
