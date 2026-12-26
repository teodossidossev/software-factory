// Lists tracked product decision documents matched by norms.json's decision_docs globs.
// Prompts get paths and sizes. Agents read the documents themselves.
import { realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { runGit } from './git.js';
import { norms } from './norms.js';
import { configDir } from './registry.js';
import { matchesGlob } from './rules.js';

export const MAX_LISTED_DECISION_DOCS = 60;
const MAX_LISTING_BYTES = 64 * 1024 * 1024;
const LISTING_TIMEOUT_MS = 60_000;

export interface DecisionDoc { path: string; bytes: number }
export interface DecisionDocs { docs: DecisionDoc[]; left_out: number }

const none = (): DecisionDocs => ({ docs: [], left_out: 0 });

// Use the index mode to exclude symlinks and submodules even if the worktree differs.
function regularPaths(listing: string): string[] {
  const paths = new Set<string>();
  for (const entry of listing.split('\0')) {
    const tab = entry.indexOf('\t');
    const mode = entry.slice(0, entry.indexOf(' '));
    const path = entry.slice(tab + 1);
    if (tab > 0 && (mode === '100644' || mode === '100755')) {
      paths.add(path);
    }
  }
  return [...paths];
}

// Reject symlinks in any part of the worktree path.
async function regularSize(root: string, path: string): Promise<number | undefined> {
  const full = join(root, path);
  try {
    if (await realpath(full) !== full) {
      return undefined;
    }
    const info = await stat(full);
    return info.isFile() ? info.size : undefined;
  } catch { // Skip missing or unreadable documents.
    return undefined;
  }
}

// Sort paths by code unit. Return an empty list if Git fails or its listing is truncated.
// Never throws. Skip individual documents that cannot be read.
export async function decisionDocs(dir: string, globs: readonly string[]): Promise<DecisionDocs> {
  if (globs.length === 0) {
    return none();
  }
  let root: string;
  let listing: string;
  try {
    root = await realpath(dir);
    const listed = await runGit(root, ['ls-files', '-s', '-z'], MAX_LISTING_BYTES, LISTING_TIMEOUT_MS);
    if (listed.code !== 0 || listed.truncated) {
      return none();
    }
    listing = listed.stdout.toString('utf8');
  } catch { // An unreadable checkout or failed Git command gives no documents.
    return none();
  }
  const matched = regularPaths(listing).filter((path) => globs.some((glob) => glob === path || matchesGlob(path, glob))).sort();
  const sizes = await Promise.all(matched.map((path) => regularSize(root, path)));
  const docs = matched.flatMap((path, index) => (sizes[index] === undefined ? [] : [{ path, bytes: sizes[index] }]));
  return { docs: docs.slice(0, MAX_LISTED_DECISION_DOCS), left_out: Math.max(0, docs.length - MAX_LISTED_DECISION_DOCS) };
}

// Reads norms.json from config on each call. Never throws.
export async function workspaceDecisionDocs(workspace: string, dir: string, config: string = configDir()): Promise<DecisionDocs> {
  return decisionDocs(dir, (await norms(workspace, config)).norms.decision_docs);
}

// JSON-quote paths containing U+0000 through U+001F to keep them on one line.
// Quote a leading double quote so it cannot be mistaken for an already quoted path.
export function decisionBlock(list: DecisionDocs | undefined): string[] {
  if (list === undefined || list.docs.length === 0) {
    return [];
  }
  const shown = (path: string): string => (/^"|[\u0000-\u001f]/.test(path) ? JSON.stringify(path) : path);
  return [
    '<decision_documents>',
    ...list.docs.map((doc) => `${shown(doc.path)} (${doc.bytes} bytes)`),
    ...(list.left_out > 0 ? [`(${list.left_out} more ${list.left_out === 1 ? 'is' : 'are'} not listed)`] : []),
    '</decision_documents>',
  ];
}

export const DECISION_CHECK_LINES: readonly string[] = [
  '- The decision documents below (<decision_documents>) say what was decided about the product: its concepts, its domain rules, its architecture. Read the glossary and terminology pages, and the decision records and architecture pages whose titles bear on the Task.',
  '- A Task that contradicts a decision document is a `contradiction`, always a blocker: `where` is `<path>#<heading>`, and `problem` quotes the sentence it contradicts.',
  '- A Task that decides something of the product that no decision document covers (a concept\'s name or meaning, a rule of the domain, what the user sees or may do) is a `decision`: say what is decided and what the Task assumes.',
  '- Coding style and conventions are not part of this check against the decision documents.',
];

export function checkDecisionLines(list: DecisionDocs | undefined): string[] {
  const block = decisionBlock(list);
  return block.length === 0 ? [] : [...DECISION_CHECK_LINES, ...block];
}

export function reviewDecisionLines(list: DecisionDocs | undefined): string[] {
  const block = decisionBlock(list);
  return block.length === 0 ? [] : ['', ...block];
}
