// The form of a merge request's text: its title and its headings, the workspace's own as the step with
// the handler mr_text states them in the job's frozen workflow (src/execution/workflow-step-model.ts's
// mrForm) or the factory's (DEFAULT_MR_FORM), which holds for each field that nobody states. Here are the
// loader's checks of the two fields, the form that the two make (mrFormOf) and the checks of a title and
// of a text's headings against a form, in the words of the factory's messages and of the Merge request
// screen; src/mr.ts checks the whole text.
// The page checks with what mr-view sends of the form, and reads headings as mrHeadings does.
import { COMMIT_TYPES, MAX_HEADER_CHARS, MR_REQUIRED_HEADINGS } from './rules.js';

// title: the title with the words {type}, {ticket} and {summary}. headings: the ones a text must have,
// each with its "## ". template: the workspace's Markdown without its line {checks}, whose headings are
// then the only ones of their level and stand in their order; null: the factory's headings, in any place
// and with others beside them. checks: the heading of the section that ends with the factory's ### Checks
// (src/mr.ts's withChecks); null: the text gets none.
export interface MrForm { title: string; headings: readonly string[]; template: string | null; checks: string | null }

export const TESTING_HEADING = '## Testing';
export const DEFAULT_MR_FORM: MrForm = { title: '{type}({ticket}): {summary}', headings: MR_REQUIRED_HEADINGS, template: null, checks: TESTING_HEADING };

const MAX_TITLE_FORM_CHARS = 128;
const MAX_TEMPLATE_BYTES = 16 * 1024;
const MAX_TEMPLATE_HEADINGS = 16;
// The word of a template that marks the section with the factory's ### Checks.
const CHECKS_WORD = '{checks}';
const WORDS = /(\{(?:type|ticket|summary)\})/u;
// With Unicode's own line and paragraph separators, which no title can match (titleRule's dot).
const LINE_BREAK = /[\n\r\p{Zl}\p{Zp}]/u;

// The types that a title of the form may name; none for a form without {type}.
export const titleTypes = (form: string): string[] => (form.includes('{type}') ? [...COMMIT_TYPES] : []);
const typesNote = (form: string, before: string): string => (titleTypes(form).length > 0 ? `${before}with <type> one of ${titleTypes(form).join(', ')}` : '');

// Why the loader refuses a step's title, or undefined. A form whose own text leaves little room for the
// summary passes: the refusal of a title over MAX_HEADER_CHARS is what tells of it.
export function titleFormProblem(form: string): string | undefined {
  const parts = form.split(WORDS);
  const count = (word: string): number => parts.filter((part) => part === word).length;
  const stray = parts.some((part, index) => index % 2 === 0 && /[{}]/u.test(part));
  return [...form].length <= MAX_TITLE_FORM_CHARS && !LINE_BREAK.test(form) && !stray && count('{summary}') === 1 && count('{type}') <= 1 && count('{ticket}') <= 1
    ? undefined : `The form of a title is one line of at most ${MAX_TITLE_FORM_CHARS} characters with {summary} once, {type} and {ticket} at most once, and no other braces.`;
}

// Why the loader refuses a step's template, or undefined. A misplaced {checks} is told first: without any
// heading, the sentence on it says more than the one on the number of headings.
export function templateProblem(template: string): string | undefined {
  if (template.includes(CHECKS_WORD) && checksPlace(template) === undefined) {
    return `${CHECKS_WORD} stands once, on a line of its own under a ## heading.`;
  }
  const headings = mrHeadings(template);
  return Buffer.byteLength(template, 'utf8') <= MAX_TEMPLATE_BYTES && headings.length >= 1 && headings.length <= MAX_TEMPLATE_HEADINGS && new Set(headings).size === headings.length
    ? undefined : `A template is at most ${MAX_TEMPLATE_BYTES / 1024} KiB of Markdown with 1 to ${MAX_TEMPLATE_HEADINGS} different ## headings.`;
}

// For each line, whether it belongs to a Markdown code fence, its marks too: for the place of {checks} in
// a template and of the factory's ### Checks in a text (src/mr.ts's sectionRange). A fence opens with three
// or more backticks or tildes, up to three spaces from the line's start, and closes with at least as many
// of the same sign and nothing after them; a line with another backtick after its backticks opens none.
// items: where the text of each open list item begins. The spaces count from the innermost one. A fence in
// a list also ends before a heading at the line's start, and its other lines may stand further left than the
// item, as people write them. A fence that nothing closes reaches the end of a template (toEnd), so it
// refuses a {checks} after it; in a text it is none, so it hides no heading that the validation accepts.
// Stricter than mrHeadings, which reads headings as the page does.
export function fencedLines(lines: readonly string[], toEnd: boolean): boolean[] {
  // Each tab as the spaces up to the next column that 4 divides.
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

// Where a template holds {checks}: the index of its line and the heading it stands under. undefined
// without the word, and where it stands twice, beside other text than white space, in a code fence or
// under no heading that a text of the form has (mrHeadings); a line "# " ends a section, as in a text
// (src/mr.ts's sectionRange).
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

// The form that a step's title and template make, each the factory's where the step does not state it.
// The line {checks} is for the factory alone, so the form's template, which the writer reads, is without it.
export function mrFormOf({ title = DEFAULT_MR_FORM.title, template }: { title?: string | undefined; template?: string | undefined }): MrForm {
  if (template === undefined) {
    return { ...DEFAULT_MR_FORM, title };
  }
  const place = checksPlace(template);
  const asked = place === undefined ? template : template.split('\n').toSpliced(place.line, 1).join('\n');
  return { title, headings: mrHeadings(template), template: asked, checks: place?.heading ?? null };
}

// The problems of a step's title and template, each with its field: their form at a step whose action has
// the handler mr_text (writes), and any of them at every other step (src/workflow-graph.ts's
// ownStepProblems gives each its place in the file).
export function mrFormProblems(step: { title?: string | undefined; template?: string | undefined }, writes: boolean): Array<{ field: 'title' | 'template'; message: string }> {
  return ([['title', titleFormProblem], ['template', templateProblem]] as const).flatMap(([field, problemOf]) => {
    const value = step[field];
    const message = value === undefined ? undefined : writes ? problemOf(value) : `Only a step with the action mr_text takes ${field}: remove it here.`;
    return message === undefined ? [] : [{ field, message }];
  });
}

// The form with its words filled in, each by its own text; without the white space at the form's end,
// which no title keeps (src/mr.ts's mrMessage).
const filled = (form: string, words: Readonly<Record<string, string>>, between = (text: string): string => text): string =>
  form.trimEnd().split(WORDS).map((part, index) => (index % 2 === 0 ? between(part) : words[part]!)).join('');

// The form as a person reads it, "ABC-12 | <summary>", and as the writer is asked for it, with
// "<imperative summary>".
export const shownTitle = (form: string, ticket: string): string => filled(form, { '{type}': '<type>', '{ticket}': ticket, '{summary}': '<summary>' });
export const askedTitle = (form: string, ticket: string): string => filled(form, { '{type}': '<type>', '{ticket}': ticket, '{summary}': '<imperative summary>' });

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The check of a whole title, the commit header too: the form with the ticket, one of COMMIT_TYPES and a
// summary that begins with no white space; at most MAX_HEADER_CHARS characters, no period at the end.
export function titleRule(form: string, ticket: string): RegExp {
  const words = { '{type}': `(${COMMIT_TYPES.join('|')})`, '{ticket}': escapeRegExp(ticket), '{summary}': '\\S.*' };
  return new RegExp(`^(?=.{1,${MAX_HEADER_CHARS}}$)${filled(form, words, escapeRegExp)}(?<!\\.)$`, 'u');
}

// Why a title breaks the form, or undefined when it follows it.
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

// headerProblem in the words of the Merge request screen.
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

// The headings of the second level of a Markdown text, in their order, each with its "## " and without
// the white space at its end: the lines that begin so and have text after it, outside a fence of three
// backticks at the start of a line.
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

// What a text's body must have by a form with a template, when its headings are not exactly the form's;
// undefined for a form without one (missingHeadings).
function exactHeadings(body: string, form: MrForm): string | undefined {
  const found = mrHeadings(body);
  return form.template === null || (found.length === form.headings.length && found.every((heading, index) => heading === form.headings[index]))
    ? undefined : `must have exactly these ## headings, in this order: ${form.headings.map((heading) => heading.slice('## '.length)).join(', ')}`;
}

// The headings of a form without a template that a text's body has nowhere.
function missingHeadings(body: string, form: MrForm): string[] {
  const lines = body.split(/\r?\n/).map((line) => line.trimEnd());
  return form.template !== null ? [] : form.headings.filter((heading) => !lines.includes(heading));
}

// Why the headings of a text's body break the form, or undefined when they follow it.
export function headingsProblem(body: string, form: MrForm): string | undefined {
  const [exact, missing] = [exactHeadings(body, form), missingHeadings(body, form)];
  return exact !== undefined ? `it ${exact}` : missing.length > 0 ? `it lacks the heading(s) ${missing.join(', ')}` : undefined;
}

// Whether a text of the form has the section ## Testing, with the rule on manual checks (src/rules.ts's
// testingProblem): a template may leave it out, and then the rule does not apply.
export const hasTesting = (form: MrForm): boolean => form.headings.includes(TESTING_HEADING);

// The lines of a text's body that the rule on manual checks reads. By a template: from its heading
// ## Testing on, found as mrHeadings finds headings, so an example in a code fence is none; no line for a
// template without that heading. By the factory's headings, which are looked for in any place: every line.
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

// headingsProblem in the words of the Merge request screen: a problem for each missing heading, or one for
// the headings of a template.
export function shownHeadingsProblems(body: string, form: MrForm): string[] {
  const exact = exactHeadings(body, form);
  return exact !== undefined ? [`It ${exact}.`] : missingHeadings(body, form).map((heading) => `Missing heading: ${heading}.`);
}
