// Prepare commits, branches and merge request text.
// Git runs outside the sandbox, with hooks and fsmonitor disabled by runGit.
import { lstat, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { FactoryError } from './errors.js';
import { runGit } from './git.js';
import { DEFAULT_MR_FORM, fencedLines, headerProblem, headingsProblem, type MrForm, shownHeadingsProblems, shownTitleProblem, testingLines } from './mr-form.js';
import { changedPaths } from './patch.js';
import { foreignPushTarget } from './push-target.js';
import { manualClaim, processProblem, testingProblem } from './rules.js';
import { TASK_DIR } from './task-file.js';

const FETCH_TIMEOUT_MS = 60_000;
const LS_REMOTE_TIMEOUT_MS = 15_000;
const PUSH_TIMEOUT_MS = 120_000;
// LFS objects can take longer to upload than the branch.
const LFS_PUSH_TIMEOUT_MS = 600_000;
// Bound the wait for a signing prompt.
export const GIT_TIMEOUT_MS = 60_000;
// Batch paths to stay below the argv limit.
const PATH_CHUNK = 200;
export const MAX_MR_TEXT_BYTES = 64 * 1024;

export interface MrFailure {
  code: string;
  message: string;
}

export function mrTextPath(ticket: string): string {
  return `${TASK_DIR}/${ticket}.mr.md`;
}

async function gitText(cwd: string, args: string[]): Promise<{ ok: boolean; text: string; stderr: string }> {
  const result = await runGit(cwd, args);
  return { ok: result.code === 0, text: result.stdout.toString('utf8').trim(), stderr: result.stderr.trim() };
}

function factoryGit(cwd: string, args: string[]): ReturnType<typeof runGit> {
  return runGit(cwd, args, 1024 * 1024, GIT_TIMEOUT_MS);
}

// Git prints some rebase refusals on stdout.
export function gitFailure(args: string[], result: { code: number | null; stderr: string; stdout: Buffer }): string {
  const command = `git ${args.find((arg, index) => !arg.startsWith('-') && args[index - 1] !== '-c') ?? args[0]}`;
  if (result.code === null) {
    return `${command} did not finish within ${GIT_TIMEOUT_MS / 1000} s`;
  }
  const stderr = result.stderr.trim();
  return `${command} failed: ${(stderr !== '' ? stderr : result.stdout.toString('utf8').trim()).slice(0, 500)}`;
}

async function factoryGitOk(cwd: string, args: string[]): Promise<string> {
  const result = await factoryGit(cwd, args);
  if (result.code !== 0) {
    throw new Error(gitFailure(args, result));
  }
  return result.stdout.toString('utf8');
}

function nulList(output: string): string[] {
  return output.split('\0').filter((entry) => entry !== '');
}

function chunks<T>(items: T[]): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += PATH_CHUNK) {
    result.push(items.slice(start, start + PATH_CHUNK));
  }
  return result;
}

const literal = (path: string): string => `:(literal)${path}`;

export async function resolveTarget(cwd: string, base: string): Promise<{ ref: string; commit: string }> {
  const remotes = (await gitText(cwd, ['remote'])).text.split('\n');
  let ref = `refs/heads/${base}`;
  if (remotes.includes('origin')) {
    const fetch = await runGit(cwd, ['fetch', '--no-recurse-submodules', 'origin', base], 1024 * 1024, FETCH_TIMEOUT_MS);
    if (fetch.code !== 0) {
      if (/couldn't find remote ref/i.test(fetch.stderr)) {
        throw new FactoryError('base_not_found', `The base "${base}" does not exist on origin.`);
      }
      throw new FactoryError('fetch_failed', fetch.code === null ? 'git fetch origin did not finish within 60 s.' : 'git fetch origin failed.');
    }
    ref = `refs/remotes/origin/${base}`;
  }
  const resolved = await gitText(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!resolved.ok || resolved.text === '') {
    throw new FactoryError('base_not_found', `The base "${base}" was not found${ref.startsWith('refs/remotes') ? ' on origin' : ''}.`);
  }
  return { ref: ref.replace(/^refs\/(heads|remotes)\//, ''), commit: resolved.text };
}

async function gitDir(cwd: string): Promise<string> {
  return resolve(cwd, (await factoryGitOk(cwd, ['rev-parse', '--git-dir'])).trim());
}

// Count a symlink as present. Propagate errors other than a missing path.
export async function isThere(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' || error.code === 'ENOTDIR' ? false : Promise.reject(error)));
}

// Propagate read errors so a caller cannot publish or switch over an open rebase.
export async function rebaseInProgress(cwd: string): Promise<boolean> {
  const dir = await gitDir(cwd);
  return (await isThere(join(dir, 'rebase-merge'))) || (await isThere(join(dir, 'rebase-apply')));
}

export async function gitBusy(cwd: string): Promise<boolean> {
  return (await rebaseInProgress(cwd)) || (await isThere(join(await gitDir(cwd), 'index.lock')));
}

export function mrTextProblem(ticket: string, text: string, product = false, form: MrForm = DEFAULT_MR_FORM): string | undefined {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (text.trim() === '') {
    return 'it is empty';
  }
  if (bytes > MAX_MR_TEXT_BYTES) {
    return `it has ${bytes} bytes, more than ${MAX_MR_TEXT_BYTES}`;
  }
  const first = text.split(/\r?\n/, 1)[0]!;
  const header = headerProblem(ticket, first, form.title);
  if (header !== undefined) {
    return `its first line "${first.slice(0, 100)}" is not a valid title: ${header}`;
  }
  const { body } = mrMessage(text);
  // Use the original lines so an empty `## ` heading still ends the manual-check section.
  const written = text.slice(first.length);
  return headingsProblem(body, form) ?? testingProblem(testingLines(written, form)) ?? processProblem(ticket, body.split('\n'), product);
}

// Missing, unreadable, nonregular and empty files return mr_text_missing.
export async function readMrText(cwd: string, ticket: string, product = false, form: MrForm = DEFAULT_MR_FORM): Promise<{ ok: true; text: string } | ({ ok: false } & MrFailure)> {
  const fail = (code: string, message: string) => ({ ok: false as const, code, message });
  const path = mrTextPath(ticket);
  let text: string;
  try {
    const stats = await lstat(join(cwd, path));
    if (!stats.isFile()) {
      return fail('mr_text_missing', `${path} is not a regular file.`);
    }
    if (stats.size > MAX_MR_TEXT_BYTES) {
      return fail('mr_text_invalid', `${path} has ${stats.size} bytes, more than ${MAX_MR_TEXT_BYTES}.`);
    }
    text = await readFile(join(cwd, path), 'utf8');
  } catch { // missing or unreadable: reported as mr_text_missing
    return fail('mr_text_missing', `${path} does not exist.`);
  }
  const invalid = mrTextProblem(ticket, text, product, form);
  if (invalid !== undefined) {
    return fail(text.trim() === '' ? 'mr_text_missing' : 'mr_text_invalid', `${path} is invalid: ${invalid}.`);
  }
  return { ok: true, text };
}

function sectionRange(lines: string[], heading: string, from: number, to: number, stop: RegExp): { start: number; end: number } | undefined {
  const fenced = fencedLines(lines.slice(from, to), false);
  const next = (after: number, matches: (line: string) => boolean): number => lines.findIndex((line, index) => index >= after && index < to && fenced[index - from] === false && matches(line));
  const start = next(from, (line) => line.trimEnd() === heading);
  const end = next(start + 1, (line) => stop.test(line));
  return start < 0 ? undefined : { start, end: end < 0 ? to : end };
}

export const CHECKS_HEADING = '### Checks';

// Match kinds to lines in order so an overflow note can point to the omitted records.
export function withChecks(text: string, heading: string, lines: string | readonly string[], iteration: number, kinds: ReadonlyArray<'tests' | 'e2e'> = ['tests']): string {
  const entries = typeof lines === 'string' ? [lines] : [...lines];
  const more = (rest: number): string => `- See ${kinds.slice(-rest).map((kind) => `${kind}-${iteration}.json`).join(' and ')} of the job.`;
  return withSubsection(text, CHECKS_HEADING, entries, more, heading);
}

// Replace the existing subsection even if a model or user wrote it. Skip the title
// when scanning for headings or fences. Omit the subsection if even its summary cannot fit.
function withSubsection(text: string, heading: string, entries: string[], more: (rest: number) => string, parent: string): string {
  const lines = text.split('\n');
  const range = sectionRange(lines, parent, 1, lines.length, /^#{1,2} /u);
  if (range === undefined) {
    return text;
  }
  const old = sectionRange(lines, heading, range.start + 1, range.end, /^#{1,3} /u);
  const body = old === undefined
    ? lines.slice(range.start + 1, range.end)
    : [...lines.slice(range.start + 1, old.start), ...lines.slice(old.end, range.end)];
  while (body.length > 0 && body.at(-1)!.trim() === '') {
    body.pop();
  }
  const build = (section: string[]): string => [...lines.slice(0, range.start + 1), ...section, ...lines.slice(range.end)].join('\n');
  const lead = body.some((line) => line.trim() !== '') ? [...body, ''] : body;
  for (let shown = entries.length; shown >= 0; shown -= 1) {
    const rest = entries.length - shown;
    const list = [...entries.slice(0, shown), ...(rest > 0 ? [more(rest)] : [])];
    const result = build([...lead, heading, ...list, ...(range.end < lines.length ? [''] : [])]);
    if (Buffer.byteLength(result, 'utf8') <= MAX_MR_TEXT_BYTES) {
      return result;
    }
  }
  return build(range.end < lines.length ? [...body, ''] : body);
}

// Normalize CRLF to LF and strip trailing whitespace, including Markdown hard breaks.
export function mrMessage(text: string): { title: string; body: string } {
  const [title = '', ...rest] = text.split(/\r?\n/).map((line) => line.trimEnd());
  while (rest.length > 0 && rest[0] === '') {
    rest.shift();
  }
  while (rest.length > 0 && rest.at(-1) === '') {
    rest.pop();
  }
  return { title, body: rest.join('\n') };
}

export function messageText(message: { title: string; body: string }): string {
  return `${message.body === '' ? message.title : `${message.title}\n\n${message.body}`}\n`;
}

export function sameMessage(a: { title: string; body: string }, b: { title: string; body: string }): boolean {
  return a.title === b.title && a.body === b.body;
}

export async function commitMessage(cwd: string, commit: string): Promise<{ title: string; body: string } | undefined> {
  const result = await runGit(cwd, ['log', '-1', '--format=%B', commit, '--']);
  return result.code === 0 ? mrMessage(result.stdout.toString('utf8')) : undefined;
}

// An unreachable origin is branch_locked because an unverified name may already be in use.
export async function branchesOnOrigin(cwd: string, names: string[]): Promise<Set<string>> {
  const refs = names.map((name) => `refs/heads/${name}`);
  const result = await runGit(cwd, ['ls-remote', 'origin', ...refs], 1024 * 1024, LS_REMOTE_TIMEOUT_MS);
  if (result.code !== 0) {
    const why = result.code === null ? `no answer within ${LS_REMOTE_TIMEOUT_MS / 1000} s` : result.stderr.trim().slice(0, 300);
    throw new FactoryError('branch_locked', `Could not check origin for ${names[0]}: ${why}`);
  }
  const found = new Set(result.stdout.toString('utf8').split('\n').map((line) => line.split('\t')[1]?.trim()));
  return new Set(names.filter((_name, index) => found.has(refs[index])));
}

export async function worktreesOn(checkout: string, branch: string): Promise<string[]> {
  const listed = await runGit(checkout, ['worktree', 'list', '--porcelain', '-z']);
  if (listed.code !== 0) {
    throw new Error(gitFailure(['worktree'], listed));
  }
  const paths: string[] = [];
  let path: string | undefined;
  for (const field of nulList(listed.stdout.toString('utf8'))) {
    if (field.startsWith('worktree ')) {
      path = field.slice('worktree '.length);
    } else if (field === `branch refs/heads/${branch}` && path !== undefined) {
      paths.push(path);
    }
  }
  return paths;
}

export async function validBranchName(cwd: string, name: string): Promise<boolean> {
  return name !== '' && !name.startsWith('-') && (await runGit(cwd, ['check-ref-format', '--branch', name])).code === 0;
}

export function mrProblems(
  ticket: string, message: { title: string; body: string }, branch: string, base: string, form: MrForm = DEFAULT_MR_FORM,
): Array<{ field: 'title' | 'body' | 'branch' | 'base'; message: string }> {
  const problems: Array<{ field: 'title' | 'body' | 'branch' | 'base'; message: string }> = [];
  const title = shownTitleProblem(ticket, message.title, form.title);
  if (title !== undefined) {
    problems.push({ field: 'title', message: title });
  }
  if (branch.trim() === '') {
    problems.push({ field: 'branch', message: 'The branch is required.' });
  }
  if (base.trim() === '') {
    problems.push({ field: 'base', message: 'The base branch is required.' });
  }
  for (const problem of shownHeadingsProblems(message.body, form)) {
    problems.push({ field: 'body', message: problem });
  }
  const claim = manualClaim(testingLines(message.body, form));
  if (claim !== undefined) {
    problems.push({ field: 'body', message: `Testing claim: the ## Testing line "${claim.trim().slice(0, 90)}" reads as a check that was run. Anything not run goes on a line starting with "Not checked:".` });
  }
  const notForReviewers = processProblem(ticket, message.body.split('\n'));
  if (notForReviewers !== undefined) {
    problems.push({ field: 'body', message: `Not for the reviewers: ${notForReviewers}.` });
  }
  return problems;
}

// Only index gitlinks that are directories on disk qualify.
export async function submodulePaths(cwd: string, paths: string[]): Promise<string[]> {
  const gitlinks = new Set<string>();
  for (const chunk of chunks(paths)) {
    const output = await factoryGitOk(cwd, ['ls-files', '--stage', '-z', '--', ...chunk.map(literal)]);
    for (const entry of nulList(output)) {
      const match = /^160000 [0-9a-f]+ \d+\t(.*)$/s.exec(entry);
      if (match !== null) {
        gitlinks.add(match[1]!);
      }
    }
  }
  const result: string[] = [];
  for (const path of paths) {
    if (gitlinks.has(path) && (await lstat(join(cwd, path)).then((stats) => stats.isDirectory(), () => false))) {
      result.push(path);
    }
  }
  return result;
}

// Share the patch's path filters and exclude submodule pointers from the factory commit.
export async function commitPaths(cwd: string, baseCommit: string): Promise<string[]> {
  const { tracked, untracked } = await changedPaths(cwd, baseCommit);
  const paths = [...new Set([...tracked, ...untracked])].sort();
  const submodules = new Set(await submodulePaths(cwd, paths));
  return paths.filter((path) => !submodules.has(path));
}

export async function unmergedPaths(cwd: string): Promise<string[]> {
  return nulList(await factoryGitOk(cwd, ['diff', '--name-only', '-z', '--diff-filter=U'])).sort();
}

// A conflict leaves the rebase open for the caller. An unreviewed result leaves HEAD and
// the index at the supplied base or parent commit. Null paths means the differences are unknown.
export type Prepared =
  | { kind: 'ready' }
  | { kind: 'conflict'; files: string[] }
  | { kind: 'failed'; failure: MrFailure }
  | { kind: 'unreviewed'; paths: string[] | null };

export const MAX_UNREVIEWED_PATHS = 50;

function unreviewedPathsText(iteration: number, paths: string[] | null): string {
  if (paths === null) {
    return `not known (the tree recorded for iteration ${iteration} cannot be read)`;
  }
  const more = paths.length - MAX_UNREVIEWED_PATHS;
  return paths.slice(0, MAX_UNREVIEWED_PATHS).join(', ') + (more > 0 ? ` and ${more} more` : '');
}

export function unreviewedNote(iteration: number, paths: string[] | null): string {
  return [
    '## MR preparation',
    '',
    `Nothing was committed: the worktree no longer matches iteration ${iteration}, the iteration that was reviewed. Changed since then: ${unreviewedPathsText(iteration, paths)}. This iteration is the worktree as it is now.`,
  ].join('\n');
}

// Keep this pattern in sync with unreviewedNote. The report marks an iteration from MR preparation.
export function isUnreviewedReport(report: string): boolean {
  return /^## MR preparation\n\nNothing was committed: the worktree no longer matches iteration \d+, the iteration that was reviewed\./m.test(report);
}

export function unreviewedAgainMessage(iteration: number, paths: string[] | null): string {
  const changed = (paths === null ? 'files ' : '') + unreviewedPathsText(iteration, paths);
  return `The worktree changed again after the review of iteration ${iteration}, in ${changed}: something rewrites these files at every MR preparation (the workspace's test command, or the MR text turn). Tell the Implementer how to leave them as they were reviewed, or abort.`;
}

// Plain rebase --abort can overwrite a branch moved by hand. For a factory rebase with
// an ownership check, reset with detached HEAD and reattach at the branch's current tip.
// Retry if it moves during the reset. A retry can also finish an interrupted abort.
export async function abortRebase(cwd: string): Promise<boolean> {
  if (!(await rebaseInProgress(cwd))) return false;
  const read = async (name: string): Promise<string> => readFile(join(await gitDir(cwd), 'rebase-merge', name), 'utf8').then((text) => text.trim(), (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
  const own = new RegExp(`^(exec|x) .*${REBASE_ACTION} `, 'm').test(`${await read('done')}\n${await read('git-rebase-todo')}`);
  if (!own) return factoryGitOk(cwd, ['rebase', '--abort']).then(() => true);
  const branch = await read('head-name');
  const said = ['-m', 'rebase (abort)']; // Keep abort entries out of the rebase pick lookup.
  const tip = async (): Promise<string> => (await gitText(cwd, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`])).text;
  for (let tries = 0; tries < 5; tries += 1) {
    // Restore a deleted branch only if it is still missing.
    if ((await tip()) === '') await factoryGitOk(cwd, ['update-ref', ...said, branch, await read('orig-head'), '']);
    const at = await tip();
    await factoryGitOk(cwd, ['update-ref', '--no-deref', ...said, 'HEAD', at]); // Detach before reset.
    await factoryGitOk(cwd, ['reset', '-q', '--hard']);
    await factoryGitOk(cwd, ['symbolic-ref', ...said, 'HEAD', branch]);
    if ((await tip()) === at) return factoryGitOk(cwd, ['rebase', '--quit']).then(() => true);
  }
  throw new Error(`${branch} kept changing while its rebase was aborted, so the rebase is still in progress`);
}

async function startAt(cwd: string, commit: string, own: OwnCommits | undefined): Promise<Extract<Prepared, { kind: 'failed' }> | undefined> {
  const started = own === undefined ? void (await factoryGitOk(cwd, ['reset', '-q', '--mixed', commit])) : await own.start(commit);
  return started === undefined || started.code === 0 ? undefined : { kind: 'failed', failure: { code: 'mr_commit_failed', message: `${gitFailure(['reset'], started)}.` } };
}

export type BaseOutcome = { state: 'current' | 'done' | 'failed'; files: string[] };
export interface OwnRebase { branch: string; from: string; exec: (target: string) => string }
// Move only the job's branch from its expected tip. Record each new commit before moving
// the branch so recovery can identify it.
export interface OwnCommits { start: (commit: string) => ReturnType<typeof runGit>; commit: (messagePath: string, tree: string) => ReturnType<typeof runGit>; rebase: () => OwnRebase }
// Reset to the base without touching working files so a retry produces one commit.
// With onlyOwn, replay just this job's commit so it leaves behind the other ticket's commit.
export async function commitAndRebase(
  cwd: string,
  input: { baseCommit: string; targetCommit: string; mrText: string; onlyOwn?: boolean; reviewedTree?: string; onBase?: (outcome: BaseOutcome) => Promise<void> | void; own?: OwnCommits },
): Promise<Prepared> {
  const { baseCommit, targetCommit, mrText, reviewedTree } = input;
  const moved = await startAt(cwd, baseCommit, input.own);
  if (moved !== undefined) {
    return moved;
  }
  for (const chunk of chunks(await commitPaths(cwd, baseCommit))) {
    await factoryGitOk(cwd, ['add', '--all', '--', ...chunk.map(literal)]);
  }
  const tree = (await factoryGitOk(cwd, ['write-tree'])).trim();
  if (reviewedTree !== undefined && tree !== reviewedTree) {
    const listed = await factoryGit(cwd, ['diff-index', '--cached', '--name-only', '-z', reviewedTree]);
    const differ = listed.code === 0 && !listed.truncated ? nulList(listed.stdout.toString('utf8')) : [];
    return (await startAt(cwd, baseCommit, input.own)) ?? { kind: 'unreviewed', paths: differ.length > 0 ? differ : null };
  }
  const staged = await factoryGit(cwd, ['diff', '--cached', '--quiet', baseCommit]);
  if (staged.code === 0) {
    return { kind: 'failed', failure: { code: 'mr_empty', message: 'The reviewed change has nothing to commit against the base.' } };
  }
  if (staged.code !== 1) {
    throw new Error(gitFailure(['diff'], staged));
  }
  // Keep the message file out of the worktree. Verbatim cleanup preserves Markdown headings.
  const { title, body } = mrMessage(mrText);
  const messagePath = resolve(cwd, (await factoryGitOk(cwd, ['rev-parse', '--git-path', 'factory-commit-msg'])).trim());
  const commitArgs = ['commit', '-q', '--cleanup=verbatim', '-F', messagePath];
  let committed: Awaited<ReturnType<typeof runGit>>;
  try {
    await writeFile(messagePath, messageText({ title, body }));
    committed = await (input.own?.commit(messagePath, tree) ?? factoryGit(cwd, commitArgs));
  } finally {
    await rm(messagePath, { force: true });
  }
  if (committed.code !== 0) {
    return { kind: 'failed', failure: { code: 'mr_commit_failed', message: `${gitFailure(commitArgs, committed)}.` } };
  }
  if ((await factoryGit(cwd, ['merge-base', '--is-ancestor', targetCommit, 'HEAD'])).code === 0) {
    await input.onBase?.({ state: 'current', files: [] });
    return { kind: 'ready' };
  }
  const rebased = await rebaseOnto(cwd, targetCommit, input.onlyOwn === true ? baseCommit : undefined, input.own?.rebase());
  await input.onBase?.(rebased.kind === 'ready' ? { state: 'done', files: [] } : { state: 'failed', files: rebased.kind === 'conflict' ? rebased.files : [] });
  return rebased;
}

// Tag rebase entries in HEAD's reflog so the exec can find its picks even after a manual amend.
export const REBASE_ACTION = 'software-factory rebase';
const factoryRebase = (cwd: string, args: string[], config: string[] = []): ReturnType<typeof runGit> =>
  runGit(cwd, ['-c', 'core.editor=true', '-c', 'core.logAllRefUpdates=true', ...config, 'rebase', ...args], 1024 * 1024, GIT_TIMEOUT_MS, { GIT_REFLOG_ACTION: REBASE_ACTION });

// A conflict leaves the rebase open. With own, disable autostash and rebase.updateRefs
// so Git cannot hide edits or move other branches. Use config for older Git versions.
export async function rebaseOnto(cwd: string, targetCommit: string, baseCommit?: string, own?: OwnRebase): Promise<Exclude<Prepared, { kind: 'unreviewed' }>> {
  if (own !== undefined && ((await gitText(cwd, ['symbolic-ref', '--quiet', 'HEAD'])).text !== `refs/heads/${own.branch}` || (await gitText(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).text !== own.from)) {
    return { kind: 'failed', failure: { code: 'mr_rebase_failed', message: `The worktree is no longer on ${own.branch} at ${own.from.slice(0, 12)}, so nothing was rebased.` } };
  }
  const rebased = await factoryRebase(cwd, ['-q', ...(own !== undefined ? ['--no-autostash', '--exec', own.exec(targetCommit)] : []), ...(baseCommit !== undefined ? ['--onto', targetCommit, baseCommit] : [targetCommit]), ...(own !== undefined ? [own.branch] : [])], own !== undefined ? ['-c', 'rebase.updateRefs=false'] : []);
  if (rebased.code === 0) {
    return { kind: 'ready' };
  }
  const files = rebased.code === null ? [] : await unmergedPaths(cwd);
  if (files.length > 0) {
    return { kind: 'conflict', files };
  }
  await abortRebase(cwd);
  return { kind: 'failed', failure: { code: 'mr_rebase_failed', message: `${gitFailure(['rebase'], rebased)}.` } };
}

const CONFLICT_MARKER = /^(<<<<<<< |=======\r?$|>>>>>>> )/m;

export async function filesWithMarkers(cwd: string, files: string[]): Promise<string[]> {
  const marked: string[] = [];
  for (const file of files) {
    const text = await readFile(join(cwd, file), 'utf8').catch(() => '');
    if (CONFLICT_MARKER.test(text)) {
      marked.push(file);
    }
  }
  return marked;
}

// After landing recovery, require the reviewed tree and original parent. Keep an empty Fix
// as a commit so the push adds exactly one. See the Handbook's Git rules on pushed branches.
export async function commitOnPushedBranch(cwd: string, input: { parent: string; mrText: string; reviewedTree: string | undefined; own?: OwnCommits }):Promise<Exclude<Prepared, { kind: 'conflict' }>> {
  const { parent, mrText, reviewedTree } = input;
  const head = (await factoryGitOk(cwd, ['rev-parse', 'HEAD'])).trim();
  if (head !== parent || reviewedTree === undefined) {
    return { kind: 'failed', failure: { code: 'mr_commit_failed', message: head !== parent ? `The worktree's HEAD is ${head}, not ${parent}, the commit the recovery's Clean commit must sit on.` : 'The reviewed iteration has no recorded tree to commit.' } };
  }
  const moved = await startAt(cwd, parent, input.own);
  if (moved !== undefined) {
    return moved;
  }
  for (const chunk of chunks(await commitPaths(cwd, parent))) {
    await factoryGitOk(cwd, ['add', '--all', '--', ...chunk.map(literal)]);
  }
  if ((await factoryGitOk(cwd, ['write-tree'])).trim() !== reviewedTree) {
    const listed = await factoryGit(cwd, ['diff-index', '--cached', '--name-only', '-z', reviewedTree]);
    const differ = listed.code === 0 && !listed.truncated ? nulList(listed.stdout.toString('utf8')) : [];
    return (await startAt(cwd, parent, input.own)) ?? { kind: 'unreviewed', paths: differ.length > 0 ? differ : null };
  }
  const { title, body } = mrMessage(mrText);
  const messagePath = resolve(cwd, (await factoryGitOk(cwd, ['rev-parse', '--git-path', 'factory-commit-msg'])).trim());
  const commitArgs = ['commit', '-q', '--allow-empty', '--cleanup=verbatim', '-F', messagePath];
  let committed: Awaited<ReturnType<typeof runGit>>;
  try {
    await writeFile(messagePath, messageText({ title, body }));
    committed = await (input.own?.commit(messagePath, reviewedTree) ?? factoryGit(cwd, commitArgs));
  } finally {
    await rm(messagePath, { force: true });
  }
  if (committed.code !== 0) {
    return { kind: 'failed', failure: { code: 'mr_commit_failed', message: `${gitFailure(commitArgs, committed)}.` } };
  }
  return { kind: 'ready' };
}

export const PROTECTED_BRANCHES: readonly string[] = ['main', 'master'];

export function pushProtection(branch: string, base: string): MrFailure | undefined {
  if (branch !== base && !PROTECTED_BRANCHES.includes(branch)) {
    return undefined;
  }
  return { code: 'mr_push_protected', message: `refusing to push ${branch}: nothing is pushed to main, master or the base branch (${base}) directly; every change goes through a merge request` };
}

// Read attributes from the pushed commit so checkout edits cannot hide LFS files.
// Without check-attr --source, count every changed path as LFS if a committed .gitattributes
// names filter=lfs.
async function lfsPaths(cwd: string, source: string, changed: string[]): Promise<string[]> {
  const attrArgs = ['check-attr', '-z', `--source=${source}`, 'filter', '--stdin'];
  const attrs = await runGit(cwd, attrArgs, 64 * 1024 * 1024, GIT_TIMEOUT_MS, {}, changed.map((path) => `${path}\0`).join(''));
  if (attrs.code === 0 && !attrs.truncated) {
    const fields = attrs.stdout.toString('utf8').split('\0');
    const paths: string[] = [];
    for (let index = 0; index + 2 < fields.length; index += 3) {
      if (fields[index + 2] === 'lfs') {
        paths.push(fields[index]!);
      }
    }
    return paths;
  }
  // Use Git's usage exit code for the fallback so it works in any locale.
  if (attrs.code !== 129) {
    throw new Error(gitFailure(attrArgs, attrs));
  }
  const grepArgs = ['grep', '-q', 'filter=lfs', source, '--', '.gitattributes', '**/.gitattributes'];
  const grep = await factoryGit(cwd, grepArgs);
  if (grep.code !== 0 && grep.code !== 1) {
    throw new Error(gitFailure(grepArgs, grep));
  }
  return grep.code === 0 ? changed : [];
}

// Git LFS uses the worktree's .lfsconfig, then the index, then HEAD. Match that order
// when checking which host could receive the objects.
async function checkoutLfsConfig(cwd: string): Promise<Buffer | undefined> {
  const top = await gitText(cwd, ['rev-parse', '--show-toplevel']);
  const path = join(top.ok && top.text !== '' ? top.text : cwd, '.lfsconfig');
  const stats = await lstat(path).catch(() => undefined);
  if (stats !== undefined) {
    if (!stats.isFile() || stats.size > 1024 * 1024) {
      throw new Error('the checkout\'s .lfsconfig is not a regular file of at most 1 MiB');
    }
    return readFile(path);
  }
  return (await committedFile(cwd, ':.lfsconfig')) ?? (await committedFile(cwd, 'HEAD:.lfsconfig'));
}

async function committedFile(cwd: string, spec: string): Promise<Buffer | undefined> {
  const result = await factoryGit(cwd, ['cat-file', 'blob', spec]);
  if (result.truncated) {
    throw new Error(`${spec} is over 1 MiB`);
  }
  return result.code === 0 ? result.stdout : undefined;
}

// Use the empty tree when there is no merge base so new LFS paths are still checked.
async function pushedLfs(cwd: string, base: string, source: string): Promise<{ upstream: string; lower: string; paths: string[] } | undefined> {
  if ((await factoryGit(cwd, ['rev-parse', '--verify', '--quiet', `${source}^{commit}`])).code !== 0) {
    return undefined;
  }
  const tracking = `refs/remotes/origin/${base}`;
  const upstream = (await factoryGit(cwd, ['rev-parse', '--verify', '--quiet', `${tracking}^{commit}`])).code === 0 ? tracking : `refs/heads/${base}`;
  const mergeBase = await gitText(cwd, ['merge-base', source, upstream]);
  const lower = mergeBase.ok && mergeBase.text !== '' ? mergeBase.text : (await factoryGitOk(cwd, ['hash-object', '-t', 'tree', '/dev/null'])).trim();
  const changed = nulList(await factoryGitOk(cwd, ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=AMT', lower, source, '--']));
  return { upstream, lower, paths: changed.length === 0 ? [] : await lfsPaths(cwd, source, changed) };
}

// The guard scans pointers, so reject pushes that could send unscanned LFS content.
export async function refuseGuardedLfs(cwd: string, base: string, source: string): Promise<void> {
  const paths = (await pushedLfs(cwd, base, source).catch((error: Error) => Promise.reject(new FactoryError('guard_failed', `The guard's Git LFS check failed: ${error.message}`))))?.paths ?? [];
  if (paths.length > 0) {
    const named = `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ` and ${paths.length - 5} more` : ''}`;
    throw new FactoryError('guard_failed', `The guard cannot read LFS content; this workspace is guarded, so LFS files are not pushed: ${named}`);
  }
}

// Hooks are disabled, so send LFS objects explicitly before pushing the ref. Check both
// the pushed and effective .lfsconfig so job changes cannot redirect objects or credentials.
async function pushLfsObjects(cwd: string, branch: string, base: string, source: string): Promise<MrFailure | undefined> {
  const failed = (message: string): MrFailure => ({ code: 'mr_push_failed', message });
  const range = await pushedLfs(cwd, base, source);
  if (range === undefined || range.paths.length === 0) {
    return undefined;
  }
  if ((await factoryGit(cwd, ['lfs', 'version'])).code !== 0) {
    return failed(`git push origin ${branch} failed: the job changes Git LFS files and git-lfs is not installed`);
  }
  const configArgs = ['diff', '--quiet', range.lower, source, '--', '.lfsconfig'];
  const config = await factoryGit(cwd, configArgs);
  if (config.code === 1) {
    return failed(`refusing to push ${branch}: the job changed .lfsconfig; push it yourself after checking it`);
  }
  if (config.code !== 0) {
    throw new Error(gitFailure(configArgs, config));
  }
  const inCheckout = await checkoutLfsConfig(cwd);
  const same = async (spec: string): Promise<boolean> => {
    const committed = await committedFile(cwd, spec);
    return inCheckout === undefined ? committed === undefined : committed !== undefined && committed.equals(inCheckout);
  };
  if (!(await same(`${range.upstream}:.lfsconfig`)) && !(await same(`${range.lower}:.lfsconfig`))) {
    return failed(`refusing to push ${branch}: the checkout's .lfsconfig is not the one of ${base}; push it yourself after checking it`);
  }
  const lfs = await runGit(cwd, ['lfs', 'push', 'origin', source], 1024 * 1024, LFS_PUSH_TIMEOUT_MS);
  if (lfs.code === 0) {
    return undefined;
  }
  const detail = lfs.code === null ? `it did not finish within ${LFS_PUSH_TIMEOUT_MS / 1000} s` : (lfs.stderr.trim() || lfs.stdout.toString('utf8').trim()).slice(0, 1000);
  return failed(`git lfs push origin ${branch} failed: ${detail}`);
}

// With alone, suppress tags and submodule pushes even if Git config enables them.
export async function pushBranch(cwd: string, branch: string, base: string, source?: string, { alone = false }: { alone?: boolean } = {}): Promise<MrFailure | undefined> {
  const protectedFailure = pushProtection(branch, base);
  if (protectedFailure !== undefined) return protectedFailure;
  const foreign = await foreignPushTarget(cwd);
  if (foreign !== undefined) return { code: 'mr_push_failed', message: `refusing to push ${branch}: ${foreign}` };
  const lfsFailure = await pushLfsObjects(cwd, branch, base, source ?? `refs/heads/${branch}`)
    .catch((error: Error): MrFailure => ({ code: 'mr_push_failed', message: `git push origin ${branch} failed: the Git LFS check failed: ${error.message}` }));
  if (lfsFailure !== undefined) {
    return lfsFailure;
  }
  const refspec = source === undefined ? `${branch}:${branch}` : `${source}:refs/heads/${branch}`;
  const result = await runGit(cwd, ['push', ...(alone ? ['--no-follow-tags', '--recurse-submodules=no'] : []), 'origin', refspec], 1024 * 1024, PUSH_TIMEOUT_MS);
  if (result.code === 0) {
    return undefined;
  }
  const detail = result.code === null ? 'it did not finish within 120 s' : result.stderr.trim().slice(0, 1000);
  return { code: 'mr_push_failed', message: `git push origin ${branch} failed: ${detail}` };
}

export async function originUrl(cwd: string): Promise<string | undefined> {
  const result = await gitText(cwd, ['remote', 'get-url', 'origin']);
  return result.ok && result.text !== '' ? result.text : undefined;
}

// Preserve the port for HTTP(S) hosts. Leave URL path escapes for callers to decode.
export function parseOrigin(url: string): { host: string; path: string } | undefined {
  let host: string;
  let path: string;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(url);
  if (/^(https?|ssh|git):\/\//.test(url)) {
    const parsed = URL.parse(url);
    if (parsed === null || parsed.hostname === '') {
      return undefined;
    }
    host = parsed.protocol.startsWith('http') ? parsed.host : parsed.hostname;
    path = parsed.pathname;
  } else if (scp !== null) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    return undefined;
  }
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  if (path === '' || !path.includes('/')) {
    return undefined;
  }
  return { host, path };
}

export function mergeRequestLink(url: string, base: string, branch: string): string | undefined {
  const origin = parseOrigin(url);
  if (origin === undefined) {
    return undefined;
  }
  const { host, path } = origin;
  if (host === 'github.com') {
    return `https://${host}/${path}/compare/${base}...${branch}?expand=1`;
  }
  return `https://${host}/${path}/-/merge_requests/new?merge_request[source_branch]=${branch}&merge_request[target_branch]=${base}`;
}
