// A Jira plan stores imported text between standalone delimiters in a Task file.
// The snapshot hash covers the source, revision, title line, block and estimate lines.
// Ordinary Task saves must carry those values intact. Refresh can replace them.
import { createHash, randomUUID } from 'node:crypto';
import { ATTACHMENT_NAME_PATTERN } from './attachments.js';
import { FactoryError } from './errors.js';
import type { JiraPoints } from './issue-import.js';
import { TASK_POINTS, type TaskPoints } from './jobs.js';
import { DRAFT_MARKER, frontMatterParts, OLD_DRAFT_MARKER, parseFrontMatter } from './task-file.js';

export const SNAPSHOT_OPEN = '<!-- sf:jira-snapshot -->';
export const SNAPSHOT_CLOSE = '<!-- /sf:jira-snapshot -->';
export const JIRA_PLAN_CONFLICT = 'Restore the last imported Jira fields and try again.';
export const JIRA_PLAN_MISSING = 'This Task has no saved Jira source.';
const MANAGED_KEYS = ['jira_source', 'jira_revision', 'jira_snapshot_sha256'] as const;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const FIX_HEADING = /^## Fix \d+\b/u;

// ---------- The Jira estimate of any Task ----------

export const MAX_TASK_POINTS = TASK_POINTS[TASK_POINTS.length - 1];

// Round up to the next task size. Estimates above the scale require a split.
export function jiraTaskPoints(raw: number): TaskPoints | undefined {
  return TASK_POINTS.find((points) => raw <= points);
}

export function splitAdvice(raw: number): string {
  return `Split this ticket because its Jira estimate of ${String(raw)} points exceeds ${MAX_TASK_POINTS}.`;
}

const JIRA_COMMENT = /^# Jira estimate (\S+): ((?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[ \t]*$/;
export const jiraPrefix = (ticket: string): string => `# Jira estimate ${ticket}:`;

// Use the last points line to match parseFrontMatter. Duplicate estimate lines are invalid.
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

export function readJiraEstimate(content: string, ticket: string): number | undefined {
  return savedEstimate(content, ticket)?.raw;
}

// Keep the saved estimate when replacing a planner Task. Carry its points only if the
// incoming Task has no points key. An empty key counts. Match the surrounding line endings.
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

export function jiraDraftRaw(jira: { issue: string; raw: number } | undefined, ticket: string): number | undefined {
  if (jira === undefined) {
    return undefined;
  }
  if (jira.issue !== ticket || !Number.isFinite(jira.raw) || jira.raw <= 0) {
    throw new FactoryError('invalid_content', `The Jira estimate must be a positive number read from ${ticket} itself.`);
  }
  return jira.raw;
}

// ---------- Rendering a Jira plan ----------

// Keep the title on one line and escape syntax that could change how the Task is parsed.
// parseFrontMatter strips trailing comments even inside quotes.
export function jiraTitle(title: string, key: string): string {
  const spaced = title.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ');
  const clean = escapeDelimiters(spaced).replaceAll('"', '”').replaceAll('\\', '＼').replace(/(?<=\s)#/gu, '＃').trim();
  return clean === '' ? key : clean;
}

function escapeDelimiters(text: string): string {
  return text.replaceAll(SNAPSHOT_OPEN, `&lt;${SNAPSHOT_OPEN.slice(1)}`).replaceAll(SNAPSHOT_CLOSE, `&lt;${SNAPSHOT_CLOSE.slice(1)}`);
}

function titleLine(title: string, key: string): string {
  const value = jiraTitle(title, key);
  const line = `title: ${JSON.stringify(value)}`;
  if (parseFrontMatter(`---\n${line}\n---\n`)?.get('title') !== value) {
    throw new FactoryError('invalid_content', `The title of ${key} cannot be saved in the Task's front matter.`);
  }
  return line;
}

export const jiraSourceUrl = (site: string, key: string): string => `https://${site}/browse/${key}`;

// Keep imported text from acting as Task delimiters, draft markers, Fix headings or
// attachment references. Match attachmentReferences when skipping fenced code.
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

function snapshotBlock(ticket: string, request: string): string {
  const body = escapeSnapshot(ticket, request);
  return `${SNAPSHOT_OPEN}\n${body}${body === '' || body.endsWith('\n') ? '' : '\n'}${SNAPSHOT_CLOSE}\n`;
}

function estimateLines(ticket: string, jira: JiraPoints | null | undefined): { estimate: string | null; points: string | null } {
  if (jira === null || jira === undefined) {
    return { estimate: null, points: null };
  }
  const points = jiraTaskPoints(jira.raw);
  return { estimate: `${jiraPrefix(ticket)} ${String(jira.raw)}`, points: points === undefined ? null : `points: ${points}` };
}

const adviceOf = (jira: JiraPoints | null | undefined): string | null => (jira !== null && jira !== undefined && jiraTaskPoints(jira.raw) === undefined ? splitAdvice(jira.raw) : null);

// Hash a UTF-8 JSON array in this order. Use null for absent estimate or points lines.
export function snapshotSha256(source: string, revision: string, title: string, block: string, estimate: string | null, points: string | null): string {
  return createHash('sha256').update(JSON.stringify([source, revision, title, block, estimate, points]), 'utf8').digest('hex');
}

export interface JiraSnapshot {
  title: string;
  request: string;
  jira_points?: JiraPoints | null;
}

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

export function jiraSourceOf(content: string): string | null {
  const source = parseFrontMatter(content)?.get('jira_source');
  return source !== undefined && sourceParts(source) !== undefined ? source : null;
}

export function sourceParts(source: string): { site: string; key: string } | undefined {
  const match = /^https:\/\/([A-Za-z0-9.-]+)\/browse\/([A-Z][A-Z0-9_]*-[0-9]+)$/.exec(source);
  return match === null ? undefined : { site: match[1]!, key: match[2]! };
}

// Retain the original line endings so refresh can splice in changes.
function lines(content: string): { parts: string[]; end: number; front: number[]; body: number[] } {
  const found = frontMatterParts(content);
  const parts = found?.parts ?? content.split(/(\r?\n)/);
  const end = found?.end ?? -2;
  const indexes = (from: number, to: number): number[] => Array.from({ length: Math.max(0, Math.ceil((to - from) / 2)) }, (_, at) => from + at * 2);
  return { parts, end, front: found === undefined ? [] : indexes(2, end), body: indexes(end + 2, parts.length) };
}

export function hasJiraMarks(content: string): boolean {
  const { parts, front, body } = lines(content);
  return front.some((at) => MANAGED_KEYS.some((key) => parts[at]!.startsWith(`${key}:`))) || body.some((at) => parts[at] === SNAPSHOT_OPEN || parts[at] === SNAPSHOT_CLOSE);
}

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

const conflict = (): FactoryError => new FactoryError('jira_plan_conflict', JIRA_PLAN_CONFLICT);

// Return undefined for an ordinary Task. A single Jira mark requires a valid snapshot.
// A Jira estimate within the task size scale requires a matching points line in the snapshot.
// Otherwise points are local and can be edited.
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

// Check the saved snapshot too. If someone edits managed content on disk, an ordinary
// save cannot overwrite that snapshot until it is restored.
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

// Use this guard for factory writes that add or replace a snapshot. Refresh must keep its source.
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

// Replace the paragraph after the snapshot only if it matches the saved estimate's advice.
function savedAdvice(plan: JiraPlan): number | null {
  const at = plan.at.close + 4;
  return plan.raw !== null && plan.parts[plan.at.close + 2] === '' && plan.parts[at] === adviceOf({ issue: '', raw: plan.raw }) ? at : null;
}

// Keep the revision on a refresh with identical content. A new estimate replaces all
// points lines. With the same estimate or no estimate, keep any locally set points.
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
