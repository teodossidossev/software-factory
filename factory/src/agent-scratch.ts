// Private scratch for guarded workflow agents (ADR 0006, "Guards and protected paths").
// The host sweeps attempt temp folders by process ID. Keep session scratch for later attempts.
// The launcher binds host credentials and settings read-only so each spawn sees host refreshes.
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

export interface ScratchOwner {
  workspace: string;
  ticket: string;
  created_at: string;
  vendor: ArbiterVendor;
  step_id: string;
}

const referenceSchema = z.strictObject({
  workspace: z.string().min(1), ticket: z.string().min(1), created_at: z.string().min(1), vendor: z.enum(['claude', 'codex']), step_id: z.string().min(1),
  session: z.string().min(1).nullable(), // Null until the provider session is verified.
});
const referencesSchema = z.strictObject({ schema_version: z.literal(1), sessions: z.record(z.string().regex(KEY_PATTERN), referenceSchema) });
export type ScratchReference = z.infer<typeof referenceSchema>;
type References = z.infer<typeof referencesSchema>;

// Call end() after reaping the agent to release the lease and clean up its temporary folder.
export interface AgentScratch {
  key: string;
  dir: string;
  config: string;
  home: string;
  tmp: string;
  end(): Promise<void>;
}

const unsafe = (message: string): GuardRefusal => new GuardRefusal('scratch_unsafe', message);

export const scratchRoot = (jobDir: string): string => join(jobDir, AGENT_SCRATCH_DIR);

// Pass a path under the base. Refuse links and keep every folder below the base private.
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
    if ((stat.mode & 0o777) !== 0o700) {
      await chmod(at, 0o700);
    }
  }
}

// If lstat fails, return an empty reference map. Bad JSON or schema errors throw.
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

// Keep the read and atomic write under the same lock so concurrent updates are preserved.
async function changeReferences(jobDir: string, change: (references: References) => References): Promise<References> {
  await safeFolder(jobDir, scratchRoot(jobDir));
  return withLock(join(scratchRoot(jobDir), '.lock'), async () => {
    const next = change(await readScratchReferences(jobDir));
    await writeFileAtomic(join(scratchRoot(jobDir), REFERENCES_FILE), Buffer.from(`${JSON.stringify(next, null, 2)}\n`));
    return next;
  });
}

export function scratchKey(role: string, stepId: string): string {
  const key = `${role}-${stepId}`.toLowerCase().replace(/[^a-z0-9_.-]/g, '_').slice(0, 128);
  return KEY_PATTERN.test(key) ? key : `s${key}`.slice(0, 128);
}

export interface ScratchInput {
  jobDir: string;
  key: string;
  owner: ScratchOwner;
  tmpRoot?: string | undefined;
}

// The lease excludes a second attempt of this session, even in the same process.
// A later attempt can take over the lease if its holder has exited.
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
      // Clear the old state first so a crash cannot leave it labeled as this session's state.
      await emptyBut(dir, ['lease']);
    }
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
      // Start Claude with a private global config and keep it across attempts.
      // Claude must never see the host's ~/.claude.json.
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
        // If final release dropped the reference during this attempt, try to delete the folder.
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

async function emptyBut(dir: string, keep: readonly string[]): Promise<void> {
  for (const name of await readdir(dir)) {
    if (!keep.includes(name)) {
      await rm(join(dir, name), { recursive: true, force: true });
    }
  }
}

// Record the provider handle only after verifying the session init for this owner.
export async function recordScratchSession(jobDir: string, key: string, owner: ScratchOwner, session: string): Promise<void> {
  await changeReferences(jobDir, (references) => {
    const held = references.sessions[key];
    return held === undefined || !sameOwner(held, owner) ? references : { ...references, sessions: { ...references.sessions, [key]: { ...held, session } } };
  });
}

// Return a handle only for this run, provider and step, with a scratch directory to resume from.
// Missing data or a read error returns undefined so the caller starts a fresh session.
export async function ownedState(jobDir: string, key: string, owner: ScratchOwner): Promise<string | undefined> {
  const held = await readScratchReferences(jobDir).then((references) => references.sessions[key], () => undefined);
  if (held === undefined || !sameOwner(held, owner) || held.session === null) {
    return undefined;
  }
  const stat = await lstat(join(scratchRoot(jobDir), key)).catch(() => undefined);
  return stat !== undefined && stat.isDirectory() ? held.session : undefined;
}

// The Implementer, MR text and rebase share scratch so they can resume the same session.
export const IMPLEMENTER_SESSION = 'implementer';
export const IMPLEMENTER_SCRATCH_KEY = `${IMPLEMENTER_SESSION}-${IMPLEMENTER_SESSION}`;
export function ownedImplementerSession(jobDir: string, job: { workspace: string; ticket: string; created_at: string }): Promise<string | undefined> {
  return ownedState(jobDir, IMPLEMENTER_SCRATCH_KEY, { workspace: job.workspace, ticket: job.ticket, created_at: job.created_at, vendor: 'claude', step_id: IMPLEMENTER_SESSION });
}

// Drop the reference first so an attempt that holds the lease can clean up at end().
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

// Reconciliation failures are logged and never stop pickup.
export async function pickUpAgentScratch(jobDir: string, job: { workspace: string; ticket: string; created_at: string }): Promise<void> {
  await reconcileAgentScratch(jobDir, job).catch((error: unknown) => console.error(`${job.workspace}/${job.ticket}: the agents' scratch could not be reconciled: ${error instanceof Error ? error.message : String(error)}`));
}

export async function releaseAllAgentScratch(jobDir: string): Promise<void> {
  const references = await readScratchReferences(jobDir).catch(() => ({ schema_version: 1 as const, sessions: {} }));
  for (const key of Object.keys(references.sessions)) {
    await releaseAgentScratch(jobDir, key);
  }
  await reconcileAgentScratch(jobDir, undefined);
}

// Take the lease before deleting so a live attempt keeps its folder.
async function deleteUnleased(dir: string): Promise<void> {
  const taken = await tryLock(join(dir, 'lease')).catch(() => undefined);
  if (taken === undefined || !('held' in taken)) {
    return;
  }
  await rm(dir, { recursive: true, force: true });
}

// With run undefined, preserve all references and sweep unreferenced session folders only.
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
