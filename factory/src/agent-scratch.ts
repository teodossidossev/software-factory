// The private scratch of a workflow agent session (ADR 0006, "Guards and protected paths"): what a
// guarded launch gives the provider in place of the host's own folders.
//
// Two parts:
// - the attempt's temporary folder (makeSessionTmp, removed with removeSessionTmp when the attempt
//   ends): its TMPDIR and CLAUDE_CODE_TMPDIR, under the host's PID sweep like every session's;
// - the session's run scratch, which a resumed session needs again: <job folder>/agent-scratch/<key>/
//   (mode 0700, outside the PID sweep), with the provider's configuration folder (config/: Claude's
//   CLAUDE_CONFIG_DIR with an empty-object .claude.json, the folders the CLI writes, CLAUDE_WRITTEN,
//   and an empty skills/ folder the launcher binds the selected skills into; Codex's CODEX_HOME) and
//   a home (home/). The host's credentials and settings are never copied there: the launcher binds
//   them read-only at each spawn, so a refresh on the host is what the next spawn sees.
//
// One writer per session: an attempt holds the session's lease (<key>/lease, a lock of its process,
// src/pid-lock.ts) from its launch until its process was reaped; a second attempt of the same
// session, in this process or another live one, is refused (scratch_unsafe). A lease of an ended
// process is stale and taken over.
//
// The references (<job folder>/agent-scratch/references.json, written atomically under
// agent-scratch/.lock) name each session's scratch with the run it belongs to (workspace, ticket,
// created_at), its provider, its source step and its provider session's opaque handle once the
// session's init was verified; they survive steps, pauses and runner exits. A new attempt drops the
// references of another run (a Restart's predecessor) and empties its own folder when it held another
// run's or provider's state. releaseAgentScratch drops a session's reference and deletes its folder
// after that final release; releaseAllAgentScratch releases every session of the job when its run
// ends (src/execution/core.ts: completed, aborted, failed); reconcileAgentScratch deletes every
// folder without a reference and every reference of another run. ownedState answers
// whether a session may be resumed: its reference names this run, provider and step, and its folder
// is there and safe; anything else starts fresh.
//
// Every folder opened here is reached without a symbolic link and is a folder (scratch_unsafe).
import { chmod, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import * as z from 'zod/v4';
import { writeFileAtomic } from './atomic.js';
import type { ArbiterVendor } from './workflow-decision-records.js';
import { makeSessionTmp, removeSessionTmp } from './host-tmp.js';
import { type HeldLock, tryLock, withLock } from './pid-lock.js';
import { GuardRefusal } from './protected-paths.js';
import { CLAUDE_WRITTEN } from './session-wrapper.js';

export const AGENT_SCRATCH_DIR = 'agent-scratch';
const REFERENCES_FILE = 'references.json';
const KEY_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,127}$/;

// The run a session belongs to and its provider and source step.
export interface ScratchOwner {
  workspace: string;
  ticket: string;
  created_at: string;
  vendor: ArbiterVendor;
  step_id: string;
}

const referenceSchema = z.strictObject({
  workspace: z.string().min(1), ticket: z.string().min(1), created_at: z.string().min(1), vendor: z.enum(['claude', 'codex']), step_id: z.string().min(1),
  session: z.string().min(1).nullable(),
});
const referencesSchema = z.strictObject({ schema_version: z.literal(1), sessions: z.record(z.string().regex(KEY_PATTERN), referenceSchema) });
export type ScratchReference = z.infer<typeof referenceSchema>;
type References = z.infer<typeof referencesSchema>;

// One attempt's scratch: the session's key and run scratch, its configuration folder and home, the
// attempt's temporary folder, and end(), which removes that folder and gives the lease back (once
// the attempt's process was reaped). The run scratch stays for a later attempt of the session.
export interface AgentScratch {
  key: string;
  dir: string;
  config: string;
  home: string;
  tmp: string;
  end(): Promise<void>;
}

const unsafe = (message: string): GuardRefusal => new GuardRefusal('scratch_unsafe', message);

// The folder of the job's agent scratch.
export const scratchRoot = (jobDir: string): string => join(jobDir, AGENT_SCRATCH_DIR);

// A folder made when missing (mode 0700) and checked: a folder, reached without a link below base.
async function safeFolder(base: string, path: string): Promise<void> {
  let at = resolve(base);
  for (const part of resolve(path).slice(at.length).split(sep).filter((each) => each !== '')) {
    at = join(at, part);
    await mkdir(at, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') {
        throw unsafe(`The agent scratch could not be made (${error.code ?? 'error'}).`);
      }
    });
    const stat = await lstat(at);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw unsafe('The agent scratch is replaced by a link or another kind of file.');
    }
    // Private to the factory's account, whoever made it before.
    if ((stat.mode & 0o777) !== 0o700) {
      await chmod(at, 0o700);
    }
  }
}

// The references as the file holds them; none when there is no file. A file that does not parse is
// refused (scratch_unsafe): a reference is never guessed.
export async function readScratchReferences(jobDir: string): Promise<References> {
  const path = join(scratchRoot(jobDir), REFERENCES_FILE);
  const stat = await lstat(path).catch(() => undefined);
  if (stat === undefined) {
    return { schema_version: 1, sessions: {} };
  }
  if (!stat.isFile()) {
    throw unsafe('The agent scratch references are not a regular file.');
  }
  const parsed = referencesSchema.safeParse(JSON.parse(await readFile(path, 'utf8').catch(() => 'null')));
  if (!parsed.success) {
    throw unsafe('The agent scratch references do not parse.');
  }
  return parsed.data;
}

// Changes the references under the scratch's lock, written atomically.
async function changeReferences(jobDir: string, change: (references: References) => References): Promise<References> {
  await safeFolder(jobDir, scratchRoot(jobDir));
  return withLock(join(scratchRoot(jobDir), '.lock'), async () => {
    const next = change(await readScratchReferences(jobDir));
    await writeFileAtomic(join(scratchRoot(jobDir), REFERENCES_FILE), Buffer.from(`${JSON.stringify(next, null, 2)}\n`));
    return next;
  });
}

// The key of a session: its role and its source step, as file names allow.
export function scratchKey(role: string, stepId: string): string {
  const key = `${role}-${stepId}`.toLowerCase().replace(/[^a-z0-9_.-]/g, '_').slice(0, 128);
  return KEY_PATTERN.test(key) ? key : `s${key}`.slice(0, 128);
}

// What an attempt's scratch is prepared from: the job's folder, the session's key and owner, and
// where the attempt's temporary folder is made.
export interface ScratchInput {
  jobDir: string;
  key: string;
  owner: ScratchOwner;
  tmpRoot?: string | undefined;
}

// Prepares an attempt's scratch (the file's header): the run scratch made or kept (a reference of
// another run or provider replaces it with an empty one), the lease taken (scratch_unsafe while
// another live attempt holds it) and the attempt's temporary folder made.
export async function prepareAgentScratch(input: ScratchInput): Promise<AgentScratch> {
  if (!KEY_PATTERN.test(input.key)) {
    throw unsafe('The agent scratch key is not a plain name.');
  }
  const dir = join(scratchRoot(input.jobDir), input.key);
  await safeFolder(input.jobDir, dir);
  const taken = await tryLock(join(dir, 'lease'));
  if (!('held' in taken)) {
    throw unsafe('Another attempt of this agent session is running.');
  }
  const lease: HeldLock = taken.held;
  let tmp: string | undefined;
  try {
    const held = (await readScratchReferences(input.jobDir)).sessions[input.key];
    if (held !== undefined && !sameOwner(held, input.owner)) {
      // Another run's or provider's state: never resumed, emptied before this session uses it.
      await emptyBut(dir, ['lease']);
    }
    // This session's reference, and none of another run's (a Restart's predecessor) is kept.
    const { workspace, ticket, created_at, vendor, step_id } = input.owner;
    await changeReferences(input.jobDir, (references) => ({
      ...references, sessions: {
        ...Object.fromEntries(Object.entries(references.sessions).filter(([, entry]) => entry.workspace === workspace && entry.ticket === ticket && entry.created_at === created_at)),
        [input.key]: { workspace, ticket, created_at, vendor, step_id, session: held !== undefined && sameOwner(held, input.owner) ? held.session : null },
      },
    }));
    const config = join(dir, 'config');
    const home = join(dir, 'home');
    for (const folder of [config, home]) {
      await safeFolder(input.jobDir, folder);
    }
    if (input.owner.vendor === 'claude') {
      for (const name of [...CLAUDE_WRITTEN, 'skills']) {
        await safeFolder(input.jobDir, join(config, name));
      }
      // An empty-object global config of its own: the host's ~/.claude.json is never seen.
      await writeFile(join(config, '.claude.json'), '{}', { flag: 'wx', mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') {
          throw unsafe(`The agent's global config could not be made (${error.code ?? 'error'}).`);
        }
      });
      const global = await lstat(join(config, '.claude.json'));
      if (!global.isFile() || global.nlink !== 1) {
        throw unsafe('The agent\'s global config is not a regular file.');
      }
    }
    tmp = await makeSessionTmp(input.tmpRoot);
    const attemptTmp = tmp;
    let ended = false;
    return {
      key: input.key, dir, config, home, tmp: attemptTmp,
      end: async () => {
        if (ended) {
          return;
        }
        ended = true;
        await removeSessionTmp(attemptTmp);
        await lease.release();
        // Released for good while this attempt ran (its reference dropped): the folder goes now.
        const held = await readScratchReferences(input.jobDir).then((references) => Object.hasOwn(references.sessions, input.key), () => true);
        await (held ? undefined : deleteUnleased(dir));
      },
    };
  } catch (error) {
    await removeSessionTmp(tmp);
    await lease.release();
    throw error;
  }
}

const sameOwner = (reference: ScratchReference, owner: ScratchOwner): boolean => reference.workspace === owner.workspace && reference.ticket === owner.ticket
  && reference.created_at === owner.created_at && reference.vendor === owner.vendor && reference.step_id === owner.step_id;

// Removes everything in a folder but the named entries.
async function emptyBut(dir: string, keep: readonly string[]): Promise<void> {
  for (const name of await readdir(dir)) {
    if (!keep.includes(name)) {
      await rm(join(dir, name), { recursive: true, force: true });
    }
  }
}

// Saves a verified session's opaque handle with its reference (the session's init was seen for
// this run, provider and step); nothing when the reference is another run's or gone.
export async function recordScratchSession(jobDir: string, key: string, owner: ScratchOwner, session: string): Promise<void> {
  await changeReferences(jobDir, (references) => {
    const held = references.sessions[key];
    return held === undefined || !sameOwner(held, owner) ? references : { ...references, sessions: { ...references.sessions, [key]: { ...held, session } } };
  });
}

// The handle of a session that may be resumed: its reference names this run, provider and step,
// holds a handle, and its run scratch is there and safe; undefined otherwise (the session starts fresh).
export async function ownedState(jobDir: string, key: string, owner: ScratchOwner): Promise<string | undefined> {
  const held = await readScratchReferences(jobDir).then((references) => references.sessions[key], () => undefined);
  if (held === undefined || !sameOwner(held, owner) || held.session === null) {
    return undefined;
  }
  const stat = await lstat(join(scratchRoot(jobDir), key)).catch(() => undefined);
  return stat !== undefined && stat.isDirectory() ? held.session : undefined;
}

// The source step and key the Implementer's session (its turns, the MR text's, the rebase's) keeps
// its scratch under, and the handle of that session that may be resumed for a workflow claim's run
// (ownedState); undefined: nothing owned, the session starts fresh.
export const IMPLEMENTER_SESSION = 'implementer';
export const IMPLEMENTER_SCRATCH_KEY = `${IMPLEMENTER_SESSION}-${IMPLEMENTER_SESSION}`;
export function ownedImplementerSession(jobDir: string, job: { workspace: string; ticket: string; created_at: string }): Promise<string | undefined> {
  return ownedState(jobDir, IMPLEMENTER_SCRATCH_KEY, { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, vendor: 'claude', step_id: IMPLEMENTER_SESSION });
}

// The final release of a session's scratch: its reference dropped, then its folder deleted. A
// session whose lease a live attempt holds keeps its folder until that attempt's end, which deletes it.
export async function releaseAgentScratch(jobDir: string, key: string): Promise<void> {
  if (!KEY_PATTERN.test(key) || (await lstat(scratchRoot(jobDir)).catch(() => undefined)) === undefined) {
    return;
  }
  await changeReferences(jobDir, (references) => {
    const { [key]: _dropped, ...sessions } = references.sessions;
    return { ...references, sessions };
  });
  await deleteUnleased(join(scratchRoot(jobDir), key));
}

// The pickup of a workflow claim's job no runner holds (src/execution/start.ts): its scratch
// reconciled for its run; a failure is reported and changes nothing of the pickup.
export async function pickUpAgentScratch(jobDir: string, job: { workspace: string; ticket: string; created_at: string; engine?: string | undefined }): Promise<void> {
  if (job.engine === 'workflow') {
    await reconcileAgentScratch(jobDir, job).catch((error: unknown) => console.error(`${job.workspace}/${job.ticket}: the agents' scratch could not be reconciled: ${error instanceof Error ? error.message : String(error)}`));
  }
}

// Releases every session of the job (its run's end, Abort, Reset and archive, Restart, the run's supersession).
export async function releaseAllAgentScratch(jobDir: string): Promise<void> {
  const references = await readScratchReferences(jobDir).catch(() => ({ schema_version: 1 as const, sessions: {} }));
  for (const key of Object.keys(references.sessions)) {
    await releaseAgentScratch(jobDir, key);
  }
  await reconcileAgentScratch(jobDir, undefined);
}

// Deletes a session's folder unless a live attempt holds its lease.
async function deleteUnleased(dir: string): Promise<void> {
  const taken = await tryLock(join(dir, 'lease')).catch(() => undefined);
  if (taken === undefined || !('held' in taken)) {
    return;
  }
  await rm(dir, { recursive: true, force: true });
}

// At the job's pickup: every reference of another run than the job's (created_at) dropped, and every
// session folder without a reference deleted (unless a live attempt holds it). run undefined: every
// unreferenced folder alone.
export async function reconcileAgentScratch(jobDir: string, run: Pick<ScratchOwner, 'workspace' | 'ticket' | 'created_at'> | undefined): Promise<void> {
  const root = scratchRoot(jobDir);
  const stat = await lstat(root).catch(() => undefined);
  if (stat === undefined) {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw unsafe('The agent scratch is replaced by a link or another kind of file.');
  }
  const references = run === undefined ? await readScratchReferences(jobDir) : await changeReferences(jobDir, (held) => ({
    ...held, sessions: Object.fromEntries(Object.entries(held.sessions).filter(([, entry]) => entry.workspace === run.workspace && entry.ticket === run.ticket && entry.created_at === run.created_at)),
  }));
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && KEY_PATTERN.test(entry.name) && !Object.hasOwn(references.sessions, entry.name)) {
      await deleteUnleased(join(root, entry.name));
    }
  }
}
