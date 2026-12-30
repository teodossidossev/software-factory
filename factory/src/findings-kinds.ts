// The recurring kinds of finding of a workspace in <state>/findings/<workspace>.json: how they are
// saved and read, and what the page Recurring findings gets. findings-checklist.ts groups them and writes them
// together with the developer's list.
import { createHash } from 'node:crypto';
import { constants, open } from 'node:fs/promises';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { jobSchema } from './jobs.js';
import { ledgerSchema } from './ledger.js';
import { loadRegistry, WORKSPACE_NAME_PATTERN } from './registry.js';

export const FINDINGS_DIR = 'findings';
export const MAX_KINDS = 12;
export const MAX_EXAMPLES = 3;
export const MAX_PLACES = 100;
export const MAX_PROBLEM_CHARS = 600;
export const MAX_SENTENCE_CHARS = 200;

// What can find a kind without a model: a rule on an added line or file, only code, or neither.
export const KIND_CHECKS = ['rule', 'code', 'review'] as const;

// Reject code patterns without banning ordinary words such as return and class.
const PLAIN_TEXT = /^[\p{L}\p{N} ,.:'’?!()-]+$/u;

// Use Unicode letter and digit classes so the same rules apply across scripts.
const NOT_GENERIC: readonly RegExp[] = [
  /(?:^|\s)-|!(?=\S)|(?<![\p{L}\p{N}_])0x[0-9a-f]+/iu,
  /\b(?:makefile|dockerfile|jenkinsfile|gemfile|rakefile|procfile|vagrantfile|gulpfile|gruntfile|readme|license|changelog|codeowners)\b/iu,
  /["“”]|(?:^|\s)'[^'\s]+'/u,
  /(?<![\p{L}\p{N}_])\p{L}[\p{L}\p{N}]*-\p{N}+(?![\p{L}\p{N}_])/u,
  // Reject mixed letters and digits, with an exception for ordinals.
  /(?<![\p{L}\p{N}_])(?!\p{N}+(?:st|nd|rd|th)(?![\p{L}\p{N}_]))(?=[\p{L}\p{N}]*\p{L})(?=[\p{L}\p{N}]*\p{N})[\p{L}\p{N}]+/iu,
  /[/\\]/u,
  /\.(?=\S)/u,
  /[`{}<>=;$#|]/u,
  /[\p{L}\p{N}_]\(|::|->|=>/u,
  /\p{Ll}\p{Lu}/u,
  /\p{Lu}{2,}\p{Ll}{2,}/u,
  /[\p{L}\p{N}]_|_[\p{L}\p{N}]/u,
];
// Ignore these dots when looking for filenames and member access.
const ABBREVIATIONS = /\b(?:e\.g|i\.e|etc|vs)\./giu;

// Within a sentence, allow capitalized words only if they consist of up to five capitals.
function namesSomething(text: string): boolean {
  for (const match of text.matchAll(/(?<![\p{L}\p{N}_])\p{Lu}[\p{L}\p{N}_]*/gu)) {
    const before = text.slice(0, match.index).trimEnd();
    const startsSentence = before === '' || /[.!?:]$/u.test(before);
    if (!startsSentence && !/^\p{Lu}{1,5}$/u.test(match[0])) {
      return true;
    }
  }
  return false;
}

export function isGeneric(text: string): boolean {
  const plain = text.replace(ABBREVIATIONS, ' ');
  return text !== '' && text.length <= MAX_SENTENCE_CHARS && PLAIN_TEXT.test(text) && NOT_GENERIC.every((pattern) => !pattern.test(plain)) && !namesSomething(plain);
}

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

// The sentence alone makes the ID, so a kind that comes back with its sentence has its ID again. The
// ID has the form of a rule's ID in checks.json.
export const kindId = (sentence: string): string => `kind-${sha256(sentence).slice(0, 12)}`;

const count = z.number().int().min(0);
// An entry of the ledger, whose fields say where a finding is.
const entry = ledgerSchema.element.shape;
// A place names the ticket and its run, not the job's folder, which gets another name in the archive.
const placeSchema = z.strictObject({ ticket: jobSchema.shape.ticket, run: jobSchema.shape.created_at, iteration: entry.iteration, finding: entry.id, path: entry.path });
const kindSchema = z.strictObject({
  id: z.string(),
  sentence: z.string().refine(isGeneric),
  check: z.enum(KIND_CHECKS),
  findings: count,
  tickets: count,
  // The newest first, as the places.
  examples: z.array(z.strictObject({ ticket: jobSchema.shape.ticket, problem: entry.problem.max(MAX_PROBLEM_CHARS) })).max(MAX_EXAMPLES),
  places: z.array(placeSchema).max(MAX_PLACES),
}).refine((kind) => kind.id === kindId(kind.sentence));
const savedSchema = z.strictObject({
  schema_version: z.literal(1),
  // The UTC day of the grouping, as in the first line of the developer's list.
  date: z.iso.date(),
  // The developer's list that the kinds belong to.
  list_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  findings: count,
  tickets: count,
  // Repeated IDs are repeated sentences too, because the sentence makes the ID.
  kinds: z.array(kindSchema).min(1).max(MAX_KINDS).refine((kinds) => new Set(kinds.map(({ id }) => id)).size === kinds.length),
});
export type Kind = z.output<typeof kindSchema>;
export type SavedKinds = z.output<typeof savedSchema>;

export function findingsPath(stateDir: string, workspace: string, extension: 'md' | 'json'): string {
  if (!WORKSPACE_NAME_PATTERN.test(workspace)) {
    throw new FactoryError('bad_request', `"${workspace}" is not a workspace name.`);
  }
  return join(stateDir, FINDINGS_DIR, `${workspace}.${extension}`);
}

export async function writeKinds(stateDir: string, workspace: string, kinds: Omit<SavedKinds, 'schema_version'>): Promise<void> {
  const saved: SavedKinds = savedSchema.parse({ schema_version: 1, ...kinds });
  await writeFileAtomic(findingsPath(stateDir, workspace, 'json'), Buffer.from(`${JSON.stringify(saved, null, 2)}\n`, 'utf8'), 0o600);
}

export type KindsFile = { state: 'kinds'; saved: SavedKinds; mtimeMs: number } | { state: 'none' } | { state: 'unreadable' };

// Only a file that is not there counts as none. A link, a pipe and a file that fails the schema are
// unreadable.
export async function readKinds(stateDir: string, workspace: string): Promise<KindsFile> {
  const path = findingsPath(stateDir, workspace, 'json');
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      const parsed = info.isFile() ? savedSchema.safeParse(JSON.parse(await handle.readFile('utf8'))) : undefined;
      return parsed?.success === true ? { state: 'kinds', saved: parsed.data, mtimeMs: info.mtimeMs } : { state: 'unreadable' };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'unreadable' };
  }
}

export type WorkspaceKinds = { workspace: string; kinds: Array<Omit<Kind, 'places'>> } & (
  { state: 'kinds'; date: string; findings: number; tickets: number } | { state: 'none' | 'unreadable'; date: null; findings: null; tickets: null });

// The registered workspaces in the order of the page Workspaces. The places of the findings and their
// paths stay in the saved file.
export async function kindsForClients(stateDir: string, configRoot?: string): Promise<WorkspaceKinds[]> {
  const { workspaces } = await loadRegistry(configRoot);
  return Promise.all(Object.keys(workspaces).sort().map(async (workspace): Promise<WorkspaceKinds> => {
    const file = await readKinds(stateDir, workspace);
    if (file.state !== 'kinds') {
      return { workspace, state: file.state, date: null, findings: null, tickets: null, kinds: [] };
    }
    const { date, findings, tickets, kinds } = file.saved;
    return { workspace, state: 'kinds', date, findings, tickets, kinds: kinds.map(({ places: _places, ...kind }) => kind) };
  }));
}
