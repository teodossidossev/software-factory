// MR preparation steps on the work checkout, all through runGit: the target, the MR text, the
// factory's commit and rebase at Clean, the conflict resolution around it, the push and the merge
// request link. Git runs here outside the sandbox; runGit (git.ts) keeps the repository's hooks and
// fsmonitor off, and the push sends Git LFS objects itself (pushLfsObjects).
// The Execution drives them around the Implementer's turns; this module runs no turn.
import { type FileHandle, lstat, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { FactoryError } from './errors.js';
import { runGit } from './git.js';
import { DEFAULT_MR_FORM, fencedLines, headerProblem, headingsProblem, type MrForm, shownHeadingsProblems, shownTitleProblem, testingLines } from './mr-form.js';
import { changedPaths, writeResolutionPatch } from './patch.js';
import { foreignPushTarget } from './push-target.js';
import { manualClaim, processProblem, testingProblem } from './rules.js';
import { TASK_DIR } from './task-file.js';

const FETCH_TIMEOUT_MS = 60_000;
// The check of origin before a branch rename (git ls-remote).
const LS_REMOTE_TIMEOUT_MS = 15_000;
const PUSH_TIMEOUT_MS = 120_000;
// `git lfs push` of the job's LFS objects before the branch; they may be large.
const LFS_PUSH_TIMEOUT_MS = 600_000;
// Each Git call of the commit and the rebase; a signing prompt that never returns ends here.
export const GIT_TIMEOUT_MS = 60_000;
// Paths per Git call, well below the argv limit.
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

// Git as the factory runs it in the worktree at Clean: with a timeout. No repository hook runs
// (runGit in git.ts switches them off for every factory Git call).
function factoryGit(cwd: string, args: string[]): ReturnType<typeof runGit> {
  return runGit(cwd, args, 1024 * 1024, GIT_TIMEOUT_MS);
}

// Why a factory Git call failed: its stderr, or its stdout when stderr is empty (Git prints some
// rebase refusals on stdout).
export function gitFailure(args: string[], result: { code: number | null; stderr: string; stdout: Buffer }): string {
  const command = `git ${args.find((arg, index) => !arg.startsWith('-') && args[index - 1] !== '-c') ?? args[0]}`;
  if (result.code === null) {
    return `${command} did not finish within ${GIT_TIMEOUT_MS / 1000} s`;
  }
  const stderr = result.stderr.trim();
  return `${command} failed: ${(stderr !== '' ? stderr : result.stdout.toString('utf8').trim()).slice(0, 500)}`;
}

// stdout of a factory Git call that must succeed.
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

// The ref to start from or rebase onto: origin/<base> after a fetch when origin exists, else the
// local <base>; and its commit.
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

// The worktree's Git directory; throws when Git does not name it.
async function gitDir(cwd: string): Promise<string> {
  return resolve(cwd, (await factoryGitOk(cwd, ['rev-parse', '--git-dir'])).trim());
}

// Whether anything (a symbolic link too) is at path: only a path confirmed missing is not there, and any
// other failure throws.
export async function isThere(path: string): Promise<boolean> {
  return lstat(path).then(() => true, (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' || error.code === 'ENOTDIR' ? false : Promise.reject(error)));
}

// True while a rebase is in progress in the worktree. Throws when that cannot be told: a caller that took
// it for "none" would publish, commit or switch over an open rebase.
export async function rebaseInProgress(cwd: string): Promise<boolean> {
  const dir = await gitDir(cwd);
  return (await isThere(join(dir, 'rebase-merge'))) || (await isThere(join(dir, 'rebase-apply')));
}

// True while a rebase is in progress or Git holds the index lock. Throws as rebaseInProgress does.
export async function gitBusy(cwd: string): Promise<boolean> {
  return (await rebaseInProgress(cwd)) || (await isThere(join(await gitDir(cwd), 'index.lock')));
}

// Problems of the MR text, or undefined when it is valid; product: the workspace is a product
// workspace, whose text may not tell how the change was made either (processProblem); form: the job's.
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
  // The rule on manual checks reads the lines as they are written: "## " ends a section, and mrMessage's "##" does not.
  const written = text.slice(first.length);
  return headingsProblem(body, form) ?? testingProblem(testingLines(written, form)) ?? processProblem(ticket, body.split('\n'), product);
}

// The MR text the Implementer wrote into the worktree, validated (mrTextProblem with product and form):
// missing or empty is mr_text_missing, any other problem mr_text_invalid.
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

// Within the lines from to to, the index of heading and of the next line that matches stop after
// it, both outside a code fence (fencedLines; end is to without one); undefined when the heading is absent.
function sectionRange(lines: string[], heading: string, from: number, to: number, stop: RegExp): { start: number; end: number } | undefined {
  const fenced = fencedLines(lines.slice(from, to), false);
  const next = (after: number, matches: (line: string) => boolean): number => lines.findIndex((line, index) => index >= after && index < to && fenced[index - from] === false && matches(line));
  const start = next(from, (line) => line.trimEnd() === heading);
  const end = next(start + 1, (line) => stop.test(line));
  return start < 0 ? undefined : { start, end: end < 0 ? to : end };
}

// The factory's subsection of the workspace's test command and e2e command.
export const CHECKS_HEADING = '### Checks';

// The MR text with the factory's ### Checks subsection at the end of the section under heading (the
// form's: MrForm.checks): one line or several, in order (the workspace's test command's, then its e2e
// command's), of the iteration the MR is prepared from, replacing any ### Checks already there (an
// earlier preparation's, the model's or the user's own). kinds: the record each line comes from, in the
// same order (default: the test command's); a list cut to fit ends with a line naming the records of
// the lines cut.
export function withChecks(text: string, heading: string, lines: string | readonly string[], iteration: number, kinds: ReadonlyArray<'tests' | 'e2e'> = ['tests']): string {
  const entries = typeof lines === 'string' ? [lines] : [...lines];
  const more = (rest: number): string => `- See ${kinds.slice(-rest).map((kind) => `${kind}-${iteration}.json`).join(' and ')} of the job.`;
  return withSubsection(text, CHECKS_HEADING, entries, more, heading);
}

// The MR text with a subsection the factory writes (heading) at the end of a section (parent), one
// line per entry, replacing any such subsection already there (the model's, the user's or an
// earlier preparation's); the rest of the section, a lone `- None.` too, stays. Without the section
// the text stays as it is. entries: at least one.
// The list is cut, with a closing line (more) that counts the rest, so the text stays within
// MAX_MR_TEXT_BYTES. The first line, the title, is no heading and no fence, whatever it says.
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

// The MR text as one message, for the factory's commit and for the forge's merge request alike:
// the title is the first line, the body is the rest without the blank lines around it. CRLF
// becomes LF and every line loses its trailing whitespace (a Markdown hard break is lost).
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

// A message as the factory writes it, into the commit and into mr.md: the title, a blank
// line, the body and a final newline; the title and a newline when the body is empty.
export function messageText(message: { title: string; body: string }): string {
  return `${message.body === '' ? message.title : `${message.title}\n\n${message.body}`}\n`;
}

// Whether two messages have the same title and body.
export function sameMessage(a: { title: string; body: string }, b: { title: string; body: string }): boolean {
  return a.title === b.title && a.body === b.body;
}

// The message of a commit as mrMessage reads it (title and body), or undefined when the commit
// cannot be read. Local only.
export async function commitMessage(cwd: string, commit: string): Promise<{ title: string; body: string } | undefined> {
  const result = await runGit(cwd, ['log', '-1', '--format=%B', commit, '--']);
  return result.code === 0 ? mrMessage(result.stdout.toString('utf8')) : undefined;
}

// The branches of names that exist on origin (refs/heads/<name>), by one `git ls-remote` with a
// 15 s timeout; an origin that cannot be asked is branch_locked "Could not check origin for
// <first name>: <Git's message>".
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

// The worktrees of the checkout (the checkout itself included) that have branch checked out.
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

// Whether name is a branch name Git takes (`check-ref-format --branch`), not an option.
export async function validBranchName(cwd: string, name: string): Promise<boolean> {
  return name !== '' && !name.startsWith('-') && (await runGit(cwd, ['check-ref-format', '--branch', name])).code === 0;
}

// Every problem of an MR text and its branch and base for the Merge request screen, each
// with its field, in the screen's words: the title against the form's rule (shownTitleProblem),
// the body once per missing required heading, or once for headings that are not a template's, and once
// for a manual check claimed as run (testingProblem), once for the factory's notes or an id of a
// decision or a finding (processProblem: the reader rule), an empty branch or base. The same rules as
// mrTextProblem, every problem listed.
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

// The subset of paths that are submodules: a directory in the worktree whose index entry has
// mode 160000. Their pointer is never committed by the factory (Git rules).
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

// The paths the factory commits: the Patch's paths against baseCommit (tracked and untracked,
// filtered as the Patch is) without the submodules.
export async function commitPaths(cwd: string, baseCommit: string): Promise<string[]> {
  const { tracked, untracked } = await changedPaths(cwd, baseCommit);
  const paths = [...new Set([...tracked, ...untracked])].sort();
  const submodules = new Set(await submodulePaths(cwd, paths));
  return paths.filter((path) => !submodules.has(path));
}

// The paths left unmerged by a stopped rebase.
export async function unmergedPaths(cwd: string): Promise<string[]> {
  return nulList(await factoryGitOk(cwd, ['diff', '--name-only', '-z', '--diff-filter=U'])).sort();
}

// How the factory's commit and rebase at Clean ended: the branch is ready, the rebase stopped on
// conflicts in files (and stays in progress), or a failure (no rebase left in progress); or
// nothing was committed because the staged tree is not the reviewed one (unreviewed): paths are
// the paths that differ, null when they cannot be listed; nothing is left staged and HEAD is at
// the base commit.
export type Prepared =
  | { kind: 'ready' }
  | { kind: 'conflict'; files: string[] }
  | { kind: 'failed'; failure: MrFailure }
  | { kind: 'unreviewed'; paths: string[] | null };

// The most paths the messages of an unreviewed change name; the rest are counted.
export const MAX_UNREVIEWED_PATHS = 50;

// The text that names the paths of an unreviewed change in its messages: the first
// MAX_UNREVIEWED_PATHS, the rest counted; for null, that the tree recorded for the iteration
// cannot be read.
function unreviewedPathsText(iteration: number, paths: string[] | null): string {
  if (paths === null) {
    return `not known (the tree recorded for iteration ${iteration} cannot be read)`;
  }
  const more = paths.length - MAX_UNREVIEWED_PATHS;
  return paths.slice(0, MAX_UNREVIEWED_PATHS).join(', ') + (more > 0 ? ` and ${more} more` : '');
}

// The Report section of the iteration that brings an unreviewed change back to review.
export function unreviewedNote(iteration: number, paths: string[] | null): string {
  return [
    '## MR preparation',
    '',
    `Nothing was committed: the worktree no longer matches iteration ${iteration}, the iteration that was reviewed. Changed since then: ${unreviewedPathsText(iteration, paths)}. This iteration is the worktree as it is now.`,
  ].join('\n');
}

// Whether a Report carries the note of an unreviewed change (unreviewedNote): the iteration was
// published by MR preparation, not by an Implementer turn.
export function isUnreviewedReport(report: string): boolean {
  return /^## MR preparation\n\nNothing was committed: the worktree no longer matches iteration \d+, the iteration that was reviewed\./m.test(report);
}

// The message of the stop unreviewed_change: the worktree changed again after the review of an
// iteration that itself brought an unreviewed change back to review.
export function unreviewedAgainMessage(iteration: number, paths: string[] | null): string {
  const changed = (paths === null ? 'files ' : '') + unreviewedPathsText(iteration, paths);
  return `The worktree changed again after the review of iteration ${iteration}, in ${changed}: something rewrites these files at every MR preparation (the workspace's test command, or the MR text turn). Tell the Implementer how to leave them as they were reviewed, or abort.`;
}

// Aborts a rebase in progress; true when there was one (also one that sf serve left behind when
// it restarted during a conflict turn). `git rebase --abort` puts the branch back at the commit the
// rebase began at, whatever it holds by then. One that moves only its own branch (OwnRebase, known by
// its exec) never writes that branch here, which a rebase moves only at its end: the worktree goes back
// onto it at the commit it holds, again when that changed meanwhile. One that keeps changing throws, the
// rebase still in progress; that abort, or one cut off, is done again whole by the next.
export async function abortRebase(cwd: string): Promise<boolean> {
  if (!(await rebaseInProgress(cwd))) return false;
  const read = async (name: string): Promise<string> => readFile(join(await gitDir(cwd), 'rebase-merge', name), 'utf8').then((text) => text.trim(), (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
  const own = new RegExp(`^(exec|x) .*${REBASE_ACTION} `, 'm').test(`${await read('done')}\n${await read('git-rebase-todo')}`);
  if (!own) return factoryGitOk(cwd, ['rebase', '--abort']).then(() => true);
  const branch = await read('head-name');
  const said = ['-m', 'rebase (abort)']; // not REBASE_ACTION's, which names the commits it made
  const tip = async (): Promise<string> => (await gitText(cwd, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`])).text;
  for (let tries = 0; tries < 5; tries += 1) {
    if ((await tip()) === '') await factoryGitOk(cwd, ['update-ref', ...said, branch, await read('orig-head'), '']); // deleted meanwhile: made again, only while it is missing
    const at = await tip();
    await factoryGitOk(cwd, ['update-ref', '--no-deref', ...said, 'HEAD', at]); // on no branch, so the reset moves none
    await factoryGitOk(cwd, ['reset', '-q', '--hard']);
    await factoryGitOk(cwd, ['symbolic-ref', ...said, 'HEAD', branch]);
    if ((await tip()) === at) return factoryGitOk(cwd, ['rebase', '--quit']).then(() => true);
  }
  throw new Error(`${branch} kept changing while its rebase was aborted, so the rebase is still in progress`);
}

// The branch and the index at commit, the working tree as it is; the failure when own (OwnCommits below)
// refuses to move its branch.
async function startAt(cwd: string, commit: string, own: OwnCommits | undefined): Promise<Extract<Prepared, { kind: 'failed' }> | undefined> {
  const started = own === undefined ? void (await factoryGitOk(cwd, ['reset', '-q', '--mixed', commit])) : await own.start(commit);
  return started === undefined || started.code === 0 ? undefined : { kind: 'failed', failure: { code: 'mr_commit_failed', message: `${gitFailure(['reset'], started)}.` } };
}

// The reviewed change as one commit on top of baseCommit, rebased onto targetCommit. Branch and
// index start at baseCommit (`reset --mixed`, which leaves the working tree alone), undoing a
// commit already on the branch (a fix after Clean, a retry) and anything staged before, so the
// result is always one commit. Identity and signing come from the user's Git configuration.
// onlyOwn (a job that builds on another ticket, src/builds-on.ts): only that one commit is replayed
// onto targetCommit (`rebase --onto <targetCommit> <baseCommit>`), so the other ticket's earlier
// prepared commit under it, which its new one does not contain, is left behind.
// With reviewedTree (the commit_tree of the reviewed iteration), a staged tree that is not it is
// not committed (unreviewed).
// onBase hears how the committed change was brought onto targetCommit: current (targetCommit already
// under it), done (rebased) or failed (a conflict, with its files, or a failed rebase); it is not
// called when nothing was committed.
// own: in place of the calls that move whatever branch HEAD is on, those that move only the job's own
// branch from the commit the factory left it at, each commit recorded before the branch holds it: start
// puts the branch at a commit and the index with it, commit makes the commit of a tree there, rebase
// names the branch to rebase, the commit it holds and the --exec after each pick onto a target. One that
// finds another commit fails and moves nothing.
export type BaseOutcome = { state: 'current' | 'done' | 'failed'; files: string[] };
export interface OwnRebase { branch: string; from: string; exec: (target: string) => string }
export interface OwnCommits { start: (commit: string) => ReturnType<typeof runGit>; commit: (messagePath: string, tree: string) => ReturnType<typeof runGit>; rebase: () => OwnRebase }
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
  // The message is the whole MR text, through a file in the Git dir (never a change of the
  // worktree; runGit has no stdin), kept verbatim so its # headings stay.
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

// A rebase of the factory's, or its continue: its own entries in HEAD's reflog begin with REBASE_ACTION, so
// the commits it made are told from one made by hand meanwhile (ownCommits' exec).
export const REBASE_ACTION = 'software-factory rebase';
const factoryRebase = (cwd: string, args: string[], config: string[] = []): ReturnType<typeof runGit> =>
  runGit(cwd, ['-c', 'core.editor=true', '-c', 'core.logAllRefUpdates=true', ...config, 'rebase', ...args], 1024 * 1024, GIT_TIMEOUT_MS, { GIT_REFLOG_ACTION: REBASE_ACTION });

// The branch checked out in cwd rebased onto targetCommit: with baseCommit only its commits after
// it are replayed (`git rebase -q --onto <targetCommit> <baseCommit>`), without it every commit not
// on targetCommit (`git rebase -q <targetCommit>`). ready; conflict with the unmerged files, the
// rebase left in progress for the conflict turn; failed (mr_rebase_failed with Git's text) after
// the rebase was aborted. own (OwnCommits): only that branch is rebased and moved (whatever rebase.updateRefs
// says; off in the config, as Git before 2.38 has no flag for it), nothing when the worktree is not on it at
// its commit, nor (whatever rebase.autoStash says) over an uncommitted change of a tracked file; its exec
// runs after each commit, before the branch moves (a rebase continued after a conflict runs it too).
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

// A line a conflict resolution must not leave behind.
const CONFLICT_MARKER = /^(<<<<<<< |=======\r?$|>>>>>>> )/m;

// The files of a stopped rebase that still hold a conflict marker line.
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

// After the conflict turn: every change of the worktree against the target is staged (the
// conflicted files and any other file the turn changed, filtered as the factory's commit is, but
// not a deletion it staged itself, in neither index nor working tree) and the rebase continues. A
// file still holding a marker aborts the rebase (mr_conflict). A failed continue first saves the
// resolved worktree, a patch against targetCommit (save opens the file, runs the given writer on
// it, returns its path), then aborts the rebase (mr_conflict naming the patch); no retry.
export async function continueRebase(
  cwd: string, input: { files: string[]; targetCommit: string; save: (write: (handle: FileHandle) => Promise<void>) => Promise<string> },
): Promise<MrFailure | undefined> {
  const { files, targetCommit, save } = input;
  const conflict = (detail: string): MrFailure => ({ code: 'mr_conflict', message: `The rebase had conflicts in ${files.join(', ')}; ${detail} The rebase was aborted.` });
  const marked = await filesWithMarkers(cwd, files);
  if (marked.length > 0) {
    await abortRebase(cwd);
    return conflict(`conflict markers are left in ${marked.join(', ')}.`);
  }
  const changed = await commitPaths(cwd, targetCommit);
  for (const chunk of chunks([...new Set([...files, ...changed])].sort())) {
    const present = new Set(nulList(await factoryGitOk(cwd, ['ls-files', '-z', '--cached', '--others', '--', ...chunk.map(literal)])));
    const staged = chunk.filter((path) => present.has(path)).map(literal);
    if (staged.length > 0) {
      await factoryGitOk(cwd, ['add', '--all', '--', ...staged]);
    }
  }
  const continued = await factoryRebase(cwd, ['--continue']);
  if (continued.code !== 0) {
    // The saved patch first, so a message cut short still names it.
    let kept: string;
    try {
      kept = `the resolved files are saved in ${await save((handle) => writeResolutionPatch(cwd, targetCommit, handle.fd))}, a patch against ${targetCommit}`;
    } catch (error) {
      kept = `the resolved files could not be saved (${(error as Error).message.slice(0, 200)})`;
    }
    await abortRebase(cwd);
    return { code: 'mr_conflict', message: `The rebase had conflicts in ${files.join(', ')}; ${kept}. ${gitFailure(['rebase'], continued)}. The rebase was aborted.` };
  }
  return undefined;
}

// Clean of a branch the automatic landing recovered after its push (src/execution/auto-land-recovery.ts;
// Handbook, Git rules): the reviewed change as one commit on top of parent (the recovery's
// fix_parent_sha, which HEAD must be), with the whole MR text as its message, never rebased. A
// staged tree that is not reviewedTree is not committed (unreviewed); without one nothing is
// (mr_commit_failed). An empty Fix still gets its commit (--allow-empty): the push adds exactly one.
// own: commitAndRebase's.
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

// Nothing is pushed to main (or master) or to the job's base directly; every change reaches it
// through a merge request (Handbook, Git rules).
export const PROTECTED_BRANCHES: readonly string[] = ['main', 'master'];

export function pushProtection(branch: string, base: string): MrFailure | undefined {
  if (branch !== base && !PROTECTED_BRANCHES.includes(branch)) {
    return undefined;
  }
  return { code: 'mr_push_protected', message: `refusing to push ${branch}: nothing is pushed to main, master or the base branch (${base}) directly; every change goes through a merge request` };
}

// The changed paths of the pushed range whose filter attribute is lfs, read from the pushed commit
// (source), not from the checkout's working tree. A Git without `check-attr --source` (before 2.40)
// counts every changed path as LFS once a .gitattributes of the commit names filter=lfs.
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
  // 129 is Git's usage error: an unknown option, whatever the locale's wording.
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

// The .lfsconfig git-lfs reads in the checkout cwd, which may name the LFS host: the working
// tree's file, else the index's, else HEAD's; undefined when there is none. A working-tree entry
// that is not a regular file, or a file over 1 MiB, throws.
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

// The blob at spec (<tree-ish>:<path>, or :<path> for the index), or undefined when there is none.
async function committedFile(cwd: string, spec: string): Promise<Buffer | undefined> {
  const result = await factoryGit(cwd, ['cat-file', 'blob', spec]);
  if (result.truncated) {
    throw new Error(`${spec} is over 1 MiB`);
  }
  return result.code === 0 ? result.stdout : undefined;
}

// The range a push of source publishes, from its merge base with the base (origin's, else the local
// branch; else the empty tree), and its LFS paths. Undefined when source is no commit.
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

// The guard cannot read LFS content (it scans the pointers), so a guarded workspace pushes no LFS
// file: guard_failed when the push of source holds one, before anything is pushed.
export async function refuseGuardedLfs(cwd: string, base: string, source: string): Promise<void> {
  const paths = (await pushedLfs(cwd, base, source).catch((error: Error) => Promise.reject(new FactoryError('guard_failed', `The guard's Git LFS check failed: ${error.message}`))))?.paths ?? [];
  if (paths.length > 0) {
    const named = `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ` and ${paths.length - 5} more` : ''}`;
    throw new FactoryError('guard_failed', `The guard cannot read LFS content; this workspace is guarded, so LFS files are not pushed: ${named}`);
  }
}

// `git lfs pre-push` never runs from the factory, so the push sends the LFS objects of the pushed
// range itself (`git lfs push origin <source>`). Refused without git-lfs, when the job changed
// .lfsconfig (another host could get the objects and credentials), and when the checkout's
// .lfsconfig (checkoutLfsConfig) is neither the base's nor the merge base's. Undefined unless refused.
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

// source: the ref pushed to the branch (e.g. the saved commit of a handed-over job,
// refs/factory/<ticket>); the branch itself by default. The protections are the same. Refused when
// origin pushes to another project (foreignPushTarget). Git LFS objects of the job go first (pushLfsObjects).
// alone: no tag and no submodule goes with the branch, whatever the user's Git settings say.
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

// The host and the repository path of an origin URL (https, ssh, git or scp-like): the host with
// its port for http(s), without it otherwise; the path without slashes around it and without
// .git. Undefined for a local path or a URL without an owner/repository path.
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

// The page that opens a merge request for branch into base, derived from the origin URL:
// GitHub's compare view for github.com, GitLab's new merge request form otherwise.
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
