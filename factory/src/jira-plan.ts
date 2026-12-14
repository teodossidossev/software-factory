// A Jira plan: a Task file saved from one Jira issue (src/setup-ticket.ts), the workspace's plan
// source being jira (src/planning-source.ts). Its front matter, LF-ended, in this order: ticket (the
// issue key), the title JSON-quoted, base, jira_source (https://<site>/browse/<key>), jira_revision
// (a UUIDv4, new at every changed Refresh), jira_snapshot_sha256, then the estimate lines. After a
// blank line, the issue's request text between two standalone delimiter lines; above the largest
// points the factory's split advice follows in its own paragraph. The managed data: the source, the
// revision, the title line, the delimited block, the estimate line and the points line the estimate
// gives; jira_snapshot_sha256 is the sha256 of their UTF-8 JSON array (null for an absent line).
// Every other byte (local notes, other front matter, local points without an estimate) stays the
// user's. The Task writer (src/task-file.ts writeTaskLocked) refuses a write that adds, drops,
// repeats or alters managed data (jira_plan_conflict).
//
// Also the Jira estimate's helpers of any Task: the estimate comment, its points, the split advice
// and the planner skeleton's estimate (jiraDraftRaw); src/task-file.ts exports them as before.
import { createHash, randomUUID } from 'node:crypto';
import { ATTACHMENT_NAME_PATTERN } from './attachments.js';
import { FactoryError } from './errors.js';
import type { JiraPoints } from './issue-import.js';
import { TASK_POINTS, type TaskPoints } from './jobs.js';
import { DRAFT_MARKER, frontMatterParts, OLD_DRAFT_MARKER, parseFrontMatter } from './task-file.js';
import { readWorkspaceEngine } from './workspace-engine.js';

export const SNAPSHOT_OPEN = '<!-- sf:jira-snapshot -->';
export const SNAPSHOT_CLOSE = '<!-- /sf:jira-snapshot -->';
export const JIRA_PLAN_CONFLICT = 'Restore the last imported Jira fields and try again.';
export const JIRA_PLAN_MISSING = 'This Task has no saved Jira source.';
const MANAGED_KEYS = ['jira_source', 'jira_revision', 'jira_snapshot_sha256'] as const;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const FIX_HEADING = /^## Fix \d+\b/u;

// ---------- The Jira estimate of any Task ----------

// The largest of TASK_POINTS: a Jira estimate above it leaves the Task unpointed, to be split.
export const MAX_TASK_POINTS = TASK_POINTS[TASK_POINTS.length - 1];

// The points of a Jira estimate (a finite positive number): the smallest of TASK_POINTS at or
// above it, so an off-scale value or a fraction rounds up; undefined above MAX_TASK_POINTS.
export function jiraTaskPoints(raw: number): TaskPoints | undefined {
  return TASK_POINTS.find((points) => raw <= points);
}

// The advice of a Jira estimate above MAX_TASK_POINTS: the last paragraph of a planner skeleton, the
// paragraph after a Jira plan's snapshot.
export function splitAdvice(raw: number): string {
  return `Split this ticket because its Jira estimate of ${String(raw)} points exceeds ${MAX_TASK_POINTS}.`;
}

// The provenance of a Task's points in its front matter: `# Jira estimate <issue>: <raw>`.
const JIRA_COMMENT = /^# Jira estimate (\S+): ((?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[ \t]*$/;
export const jiraPrefix = (ticket: string): string => `# Jira estimate ${ticket}:`;

// The ticket's Jira estimate in the leading front matter: its one `# Jira estimate <ticket>:`
// line (none, or more than one, is no estimate) when its raw is a finite positive decimal, with the
// front matter's last `points:` line (the one parseFrontMatter keeps), when there is one.
function savedEstimate(content: string, ticket: string): { line: string; raw: number; points: string | undefined } | undefined {
  const front = frontMatterParts(content);
  if (front === undefined) {
    return undefined;
  }
  const lines = front.parts.slice(2, front.end).filter((_, index) => index % 2 === 0);
  const comments = lines.filter((line) => line.startsWith(jiraPrefix(ticket)));
  const match = comments.length === 1 ? JIRA_COMMENT.exec(comments[0]!) : null;
  const raw = match !== null && match[1] === ticket ? Number(match[2]) : NaN;
  if (!Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  return { line: comments[0]!, raw, points: lines.filter((line) => /^points:/.test(line)).at(-1) };
}

// The Jira estimate a Task file records for ticket (savedEstimate); undefined without one.
export function readJiraEstimate(content: string, ticket: string): number | undefined {
  return savedEstimate(content, ticket)?.raw;
}

// A plan written over a planner Task file with the ticket's Jira estimate keeps it: the incoming
// text's own `# Jira estimate <ticket>:` lines go, the saved one goes right before the closing `---`,
// followed by the saved points line when the incoming front matter has no points key (a points key
// of its own, an empty one included, stays as written). The inserted lines end as the line before
// the closing `---` does; every other byte stays. Without a saved estimate the text is as given.
export function carriedEstimate(incoming: string, saved: string, ticket: string): string {
  const estimate = savedEstimate(saved, ticket);
  const front = frontMatterParts(incoming);
  if (estimate === undefined || front === undefined) {
    return incoming;
  }
  const { parts, end } = front;
  const lineEnd = parts[end - 1]!;
  const head: string[] = [];
  for (let index = 0; index < end; index += 2) {
    if (index === 0 || !parts[index]!.startsWith(jiraPrefix(ticket))) {
      head.push(parts[index]!, parts[index + 1]!);
    }
  }
  const points = parseFrontMatter(incoming)?.has('points') === true ? undefined : estimate.points;
  const added = [estimate.line, ...(points !== undefined ? [points] : [])].flatMap((line) => [line, lineEnd]);
  return [...head, ...added, ...parts.slice(end)].join('');
}

// The Jira raw a new planner skeleton takes (Create): none without jira; else refused with
// invalid_content, before anything is written, unless its issue is the ticket, its raw a finite
// positive number and the workspace's engine (read under the state directory root) workflow.
export async function jiraDraftRaw(jira: { issue: string; raw: number } | undefined, ticket: string, workspace: string, root: string): Promise<number | undefined> {
  if (jira === undefined) {
    return undefined;
  }
  if (jira.issue !== ticket || !Number.isFinite(jira.raw) || jira.raw <= 0) {
    throw new FactoryError('invalid_content', `The Jira estimate must be a positive number read from ${ticket} itself.`);
  }
  if ((await readWorkspaceEngine(workspace, root)) === 'classic') {
    throw new FactoryError('invalid_content', `Workspace "${workspace}" runs the classic engine, which takes no Jira estimate.`);
  }
  return jira.raw;
}

// ---------- Rendering a Jira plan ----------

// The issue's title as the front matter holds it: controls and Unicode line or paragraph separators
// as spaces, either snapshot delimiter's < as &lt; (as in the snapshot, escapeDelimiters), ASCII
// double quotes as ”, backslashes as ＼ and a # after whitespace as ＃ (parseFrontMatter would cut it
// as a comment), trimmed; the key when nothing is left.
export function jiraTitle(title: string, key: string): string {
  const spaced = title.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ');
  const clean = escapeDelimiters(spaced).replaceAll('"', '”').replaceAll('\\', '＼').replace(/(?<=\s)#/gu, '＃').trim();
  return clean === '' ? key : clean;
}

// A text with the < of each snapshot delimiter it holds as &lt;.
function escapeDelimiters(text: string): string {
  return text.replaceAll(SNAPSHOT_OPEN, `&lt;${SNAPSHOT_OPEN.slice(1)}`).replaceAll(SNAPSHOT_CLOSE, `&lt;${SNAPSHOT_CLOSE.slice(1)}`);
}

// The title line of a Jira plan: the title JSON-quoted, refused (invalid_content) unless
// parseFrontMatter reads it back as it is.
function titleLine(title: string, key: string): string {
  const value = jiraTitle(title, key);
  const line = `title: ${JSON.stringify(value)}`;
  if (parseFrontMatter(`---\n${line}\n---\n`)?.get('title') !== value) {
    throw new FactoryError('invalid_content', `The title of ${key} cannot be saved in the Task's front matter.`);
  }
  return line;
}

// The saved source of an issue: its page on the Jira site.
export const jiraSourceUrl = (site: string, key: string): string => `https://${site}/browse/${key}`;

// The request text as the snapshot holds it: each delimiter's < as &lt;, the first # of a draft
// marker or a `## Fix N` heading (trimmed) as &#35;, and the ! of a Markdown image that would refer to
// one of the ticket's attachments (attachmentReferences' rule: <ticket>/<name> outside fenced code)
// as &#33;, so none of them acts on the Task file.
export function escapeSnapshot(ticket: string, request: string): string {
  const text = escapeDelimiters(request);
  const prefix = `${ticket}/`;
  let fence: { char: string; length: number } | undefined;
  return text.split('\n').map((raw) => {
    const trimmed = raw.trim();
    const line = trimmed === DRAFT_MARKER || trimmed === OLD_DRAFT_MARKER || FIX_HEADING.test(trimmed) ? raw.replace('#', '&#35;') : raw;
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (marker !== null) {
      const char = marker[1]![0]!;
      const length = marker[1]!.length;
      if (fence === undefined) {
        if (char === '~' || !line.slice(marker[0].length).includes('`')) {
          fence = { char, length };
        }
      } else if (char === fence.char && length >= fence.length && line.slice(marker[0].length).trim() === '') {
        fence = undefined;
      }
      return line;
    }
    if (fence !== undefined) {
      return line;
    }
    return line.replace(/!\[([^\]]*)\]\(([^\s)]*)/g, (match: string, _alt: string, target: string) => (
      target.startsWith(prefix) && ATTACHMENT_NAME_PATTERN.test(target.slice(prefix.length)) ? `&#33;${match.slice(1)}` : match));
  }).join('\n');
}

// The delimited block of a request: the open line, the escaped request ending with a line end, the
// close line and its LF.
function snapshotBlock(ticket: string, request: string): string {
  const body = escapeSnapshot(ticket, request);
  return `${SNAPSHOT_OPEN}\n${body}${body === '' || body.endsWith('\n') ? '' : '\n'}${SNAPSHOT_CLOSE}\n`;
}

// The estimate lines an estimate gives: `# Jira estimate <key>: <raw>` and `points: <points>`
// within MAX_TASK_POINTS (rounded up, jiraTaskPoints), each null when absent.
function estimateLines(ticket: string, jira: JiraPoints | null | undefined): { estimate: string | null; points: string | null } {
  if (jira === null || jira === undefined) {
    return { estimate: null, points: null };
  }
  const points = jiraTaskPoints(jira.raw);
  return { estimate: `${jiraPrefix(ticket)} ${String(jira.raw)}`, points: points === undefined ? null : `points: ${points}` };
}

// The advice paragraph's text above MAX_TASK_POINTS, else null.
const adviceOf = (jira: JiraPoints | null | undefined): string | null => (jira !== null && jira !== undefined && jiraTaskPoints(jira.raw) === undefined ? splitAdvice(jira.raw) : null);

// The snapshot's sha256: of the UTF-8 JSON array of the source, the revision, the title line, the
// block, the estimate line and the estimate's points line (null when absent).
export function snapshotSha256(source: string, revision: string, title: string, block: string, estimate: string | null, points: string | null): string {
  return createHash('sha256').update(JSON.stringify([source, revision, title, block, estimate, points]), 'utf8').digest('hex');
}

// What a Jira plan is made of: the issue read's title, request text and estimate.
export interface JiraSnapshot {
  title: string;
  request: string;
  jira_points?: JiraPoints | null;
}

// A new Jira plan of the issue key on site, based on base (the checkout's default branch).
export function renderJiraPlan(ticket: string, site: string, base: string, issue: JiraSnapshot): string {
  const source = jiraSourceUrl(site, ticket);
  const revision = randomUUID();
  const title = titleLine(issue.title, ticket);
  const block = snapshotBlock(ticket, issue.request);
  const { estimate, points } = estimateLines(ticket, issue.jira_points);
  const sha = snapshotSha256(source, revision, title, block, estimate, points);
  const front = ['---', `ticket: ${ticket}`, title, `base: ${base}`, `jira_source: ${source}`, `jira_revision: ${revision}`, `jira_snapshot_sha256: ${sha}`, estimate, points, '---']
    .filter((line): line is string => line !== null);
  const advice = adviceOf(issue.jira_points);
  return `${front.join('\n')}\n\n${block}${advice === null ? '' : `\n${advice}\n`}`;
}

// ---------- Reading a Jira plan ----------

// The saved source of a Task text: its jira_source value when it is a source (sourceParts), else
// null; the page links it and offers Refresh by it.
export function jiraSourceOf(content: string): string | null {
  const source = parseFrontMatter(content)?.get('jira_source');
  return source !== undefined && sourceParts(source) !== undefined ? source : null;
}

// The site and the key of a saved source (https://<site>/browse/<key>), or undefined.
export function sourceParts(source: string): { site: string; key: string } | undefined {
  const match = /^https:\/\/([A-Za-z0-9.-]+)\/browse\/([A-Z][A-Z0-9_]*-[0-9]+)$/.exec(source);
  return match === null ? undefined : { site: match[1]!, key: match[2]! };
}

// The lines of a text with their indexes in frontMatterParts' parts: the front matter's and the
// body's (the whole text's when it has no front matter).
function lines(content: string): { parts: string[]; end: number; front: number[]; body: number[] } {
  const found = frontMatterParts(content);
  const parts = found?.parts ?? content.split(/(\r?\n)/);
  const end = found?.end ?? -2;
  const indexes = (from: number, to: number): number[] => Array.from({ length: Math.max(0, Math.ceil((to - from) / 2)) }, (_, at) => from + at * 2);
  return { parts, end, front: found === undefined ? [] : indexes(2, end), body: indexes(end + 2, parts.length) };
}

// Whether a text holds any managed mark of a Jira plan: a jira_source, jira_revision or
// jira_snapshot_sha256 line in its front matter, or a delimiter line.
export function hasJiraMarks(content: string): boolean {
  const { parts, front, body } = lines(content);
  return front.some((at) => MANAGED_KEYS.some((key) => parts[at]!.startsWith(`${key}:`))) || body.some((at) => parts[at] === SNAPSHOT_OPEN || parts[at] === SNAPSHOT_CLOSE);
}

// A Jira plan read: the parts, the managed values and where each managed line is.
export interface JiraPlan {
  parts: string[];
  end: number;
  source: string;
  site: string;
  revision: string;
  sha256: string;
  title: string;
  block: string;
  estimate: string | null;
  points: string | null;
  raw: number | null;
  at: { title: number; revision: number; sha: number; estimate: number | null; points: number | null; open: number; close: number };
}

// The refusal of a write or a Refresh whose managed data is not intact.
const conflict = (): FactoryError => new FactoryError('jira_plan_conflict', JIRA_PLAN_CONFLICT);

// The Jira plan of a Task text of ticket: undefined without any managed mark (hasJiraMarks); with
// one, jira_plan_conflict unless the managed data is whole and intact: one source of this ticket's
// key, one UUIDv4 revision, one sha256, one title line, one open line before one close line, at most
// one estimate line of the ticket, exactly the estimate's points line when it gives points, and the
// sha256 of the managed data (snapshotSha256) as recorded.
export function readJiraPlan(content: string, ticket: string): JiraPlan | undefined {
  if (!hasJiraMarks(content)) {
    return undefined;
  }
  const { parts, end, front, body } = lines(content);
  const keyed = (pattern: RegExp): number[] => front.filter((at) => pattern.test(parts[at]!));
  const [sources, revisions, shas, titles, estimates, points] = [/^jira_source:/, /^jira_revision:/, /^jira_snapshot_sha256:/, /^title:/, /^# Jira estimate /, /^points:/].map(keyed) as [number[], number[], number[], number[], number[], number[]];
  const opens = body.filter((at) => parts[at] === SNAPSHOT_OPEN);
  const closes = body.filter((at) => parts[at] === SNAPSHOT_CLOSE);
  if ([sources, revisions, shas, titles, opens, closes].some((found) => found.length !== 1) || opens[0]! > closes[0]! || estimates.length > 1) {
    throw conflict();
  }
  const value = (at: number, key: string): string => parts[at]!.slice(key.length + 1).trim();
  const source = value(sources[0]!, 'jira_source');
  const revision = value(revisions[0]!, 'jira_revision');
  const sha = value(shas[0]!, 'jira_snapshot_sha256');
  const located = sourceParts(source);
  if (located === undefined || located.key !== ticket || !UUID_V4.test(revision) || !SHA256_HEX.test(sha)) {
    throw conflict();
  }
  let raw: number | null = null;
  let pointsAt: number | null = null;
  if (estimates.length === 1) {
    const match = JIRA_COMMENT.exec(parts[estimates[0]!]!);
    raw = match !== null && match[1] === ticket ? Number(match[2]) : NaN;
    if (!Number.isFinite(raw) || raw <= 0) {
      throw conflict();
    }
    const owned = estimateLines(ticket, { issue: ticket, raw }).points;
    if (owned !== null) {
      if (points.length !== 1 || parts[points[0]!] !== owned) {
        throw conflict();
      }
      pointsAt = points[0]!;
    }
  }
  const block = parts.slice(opens[0]!, closes[0]! + 2).join('');
  const estimate = estimates.length === 1 ? parts[estimates[0]!]! : null;
  const pointsLine = pointsAt === null ? null : parts[pointsAt]!;
  if (snapshotSha256(source, revision, parts[titles[0]!]!, block, estimate, pointsLine) !== sha) {
    throw conflict();
  }
  return {
    parts, end, source, site: located.site, revision, sha256: sha, title: parts[titles[0]!]!, block, estimate, points: pointsLine, raw,
    at: { title: titles[0]!, revision: revisions[0]!, sha: shas[0]!, estimate: estimates[0] ?? null, points: pointsAt, open: opens[0]!, close: closes[0]! },
  };
}

// The Jira guard of a write over saved (undefined: no file): a text over a Task without managed
// marks may add none; over a Jira plan, the saved plan must itself be intact (readJiraPlan: a
// snapshot altered outside the writer refuses every write until it is restored) and the text must
// carry its managed data intact, with the saved source, revision and sha256. Else jira_plan_conflict.
export function guardJiraWrite(saved: string | undefined, incoming: string, ticket: string): void {
  if (saved === undefined || !hasJiraMarks(saved)) {
    if (hasJiraMarks(incoming)) {
      throw conflict();
    }
    return;
  }
  const baseline = readJiraPlan(saved, ticket)!;
  const plan = readJiraPlan(incoming, ticket);
  if (plan === undefined || plan.source !== baseline.source || plan.revision !== baseline.revision || plan.sha256 !== baseline.sha256) {
    throw conflict();
  }
}

// The checks of a factory-written Jira plan (Create, Refresh) over saved: the text must be an intact
// Jira plan; over a file, the file must be an intact Jira plan (jira_plan_missing without managed
// marks) of the same source. Else jira_plan_conflict.
export function checkFactoryPlan(saved: string | undefined, incoming: string, ticket: string): void {
  const plan = readJiraPlan(incoming, ticket);
  if (plan === undefined) {
    throw conflict();
  }
  if (saved === undefined) {
    return;
  }
  const baseline = readJiraPlan(saved, ticket);
  if (baseline === undefined) {
    throw new FactoryError('jira_plan_missing', JIRA_PLAN_MISSING);
  }
  if (baseline.source !== plan.source) {
    throw conflict();
  }
}

// The advice paragraph right after the close line (its blank line and its text, when the text is
// the saved estimate's advice): the part index of its text, or null.
function savedAdvice(plan: JiraPlan): number | null {
  const at = plan.at.close + 4;
  return plan.raw !== null && plan.parts[plan.at.close + 2] === '' && plan.parts[at] === adviceOf({ issue: '', raw: plan.raw }) ? at : null;
}

// The Jira plan saved refreshed with the issue read again (its key the ticket): the saved text
// itself when the title line, the block, the estimate lines and the advice are all as saved; else a
// new revision with the new managed data and advice, every other byte as saved. The estimate line
// and its points are replaced in place (inserted before the closing --- when the saved plan has
// none); a new estimate (one other than the saved estimate line) drops every other points line, while
// an unchanged or vanished one drops only the estimate's own points line, so local points survive
// while no new estimate is given (none at all, or the same one above MAX_TASK_POINTS, which owns no
// points). jira_plan_missing or jira_plan_conflict as readJiraPlan.
export function refreshedJiraPlan(saved: string, ticket: string, issue: JiraSnapshot): string {
  const plan = readJiraPlan(saved, ticket);
  if (plan === undefined) {
    throw new FactoryError('jira_plan_missing', JIRA_PLAN_MISSING);
  }
  const title = titleLine(issue.title, ticket);
  const block = snapshotBlock(ticket, issue.request);
  const { estimate, points } = estimateLines(ticket, issue.jira_points);
  const advice = adviceOf(issue.jira_points);
  const oldAdvice = savedAdvice(plan);
  if (title === plan.title && block === plan.block && estimate === plan.estimate && points === plan.points && advice === (oldAdvice === null ? null : plan.parts[oldAdvice])) {
    return saved;
  }
  const revision = randomUUID();
  const sha = snapshotSha256(plan.source, revision, title, block, estimate, points);
  const { parts, end, at } = plan;
  const estimated = [estimate, points].filter((line): line is string => line !== null);
  const supersedes = estimate !== null && estimate !== plan.estimate;
  const out: string[] = [];
  for (let index = 0; index < end; index += 2) {
    const line = parts[index]!;
    const lineEnd = parts[index + 1]!;
    if (index === at.title) {
      out.push(title, lineEnd);
    } else if (index === at.revision) {
      out.push(`jira_revision: ${revision}`, lineEnd);
    } else if (index === at.sha) {
      out.push(`jira_snapshot_sha256: ${sha}`, lineEnd);
    } else if (index === at.estimate) {
      out.push(...estimated.flatMap((each) => [each, '\n']));
    } else if (index === at.points || (supersedes && index !== 0 && /^points:/.test(line))) {
      continue;
    } else {
      out.push(line, lineEnd);
    }
  }
  if (at.estimate === null) {
    out.push(...estimated.flatMap((each) => [each, '\n']));
  }
  const afterBlock = oldAdvice === null ? at.close + 2 : oldAdvice + 2;
  out.push(...parts.slice(end, at.open), block, ...(advice === null ? [] : ['\n', advice, '\n']), ...parts.slice(afterBlock));
  return out.join('');
}
