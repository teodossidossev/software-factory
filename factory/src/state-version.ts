// <state dir>/state-version holds the state format as a positive integer.
// Check it before reading state so an older factory refuses a newer format.
// For a format change, raise STATE_VERSION and add a migration. See factory/README.md,
// "Changing the state format".
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';

export const STATE_VERSION_FILE = 'state-version';
export const STATE_VERSION = 50;

export interface Migration {
  from: number; // The step migrates from this version to the next.
  run(stateDir: string): Promise<void>;
}

// A step can leave files alone when readers handle both formats. The new version
// keeps older releases from opening the state.
export const MIGRATIONS: readonly Migration[] = [
  { from: 1, run: async () => undefined },
  { from: 2, run: async () => undefined },
  { from: 3, run: async () => undefined },
  { from: 4, run: async () => undefined },
  { from: 5, run: async () => undefined },
  { from: 6, run: async () => undefined },
  { from: 7, run: async () => undefined },
  { from: 8, run: async () => undefined },
  { from: 9, run: async () => undefined },
  { from: 10, run: async () => undefined },
  { from: 11, run: async () => undefined },
  { from: 12, run: async () => undefined },
  { from: 13, run: async () => undefined },
  { from: 14, run: async () => undefined },
  { from: 15, run: async () => undefined },
  { from: 16, run: async () => undefined },
  { from: 17, run: async () => undefined },
  { from: 18, run: async () => undefined },
  { from: 19, run: async () => undefined },
  { from: 20, run: async () => undefined },
  { from: 21, run: async () => undefined },
  { from: 22,run: async () => undefined },
  { from: 23, run: async () => undefined },
  { from: 24, run: async () => undefined },
  { from: 25, run: async () => undefined },
  { from: 26, run: async () => undefined },
  { from: 27, run: async () => undefined },
  { from: 28, run: async () => undefined },
  { from: 29, run: async () => undefined },
  { from: 30, run: async () => undefined },
  { from: 31, run: async () => undefined },
  { from: 32, run: async () => undefined },
  { from: 33, run: async () => undefined },
  { from: 34, run: async () => undefined },
  { from: 35, run: async () => undefined },
  { from: 36, run: async () => undefined },
  { from: 37, run: async () => undefined },
  { from: 38, run: async () => undefined },
  // A runner at 39 does not know a judgement. It may refuse the result or follow it as a failed session.
  { from: 39, run: async () => undefined },
  // A runner at 40 refuses the saved result of a step with skills that names files. It can also take
  // such a step up as one that only reads, or start one without the files of the steps before it.
  { from: 40, run: async () => undefined },
  // A runner at 41 takes the question at a used-up edge cap for an ordinary stop, and refuses a
  // checkpoint with a saved answer to it.
  { from: 41, run: async () => undefined },
  // A runner at 42 refuses a workflow with a step before Implement, or stops a job that reached
  // Implement from such a step, because it cannot hand it to the Implementer.
  { from: 42, run: async () => undefined },
  // A runner at 43 refuses a workflow with a command or a question before Implement.
  { from: 43, run: async () => undefined },
  // A runner at 44 refuses a workflow with several readers after Implement.
  { from: 44, run: async () => undefined },
  // A runner at 45 refuses a workflow with a command or a question after Implement.
  { from: 45, run: async () => undefined },
  // A runner at 46 refuses a queue whose entry names the text it asked about. It also takes the note
  // of a revision that waits for a decision for none, and would check or revise that text.
  { from: 46, run: async () => undefined },
  // A runner at 47 takes the note of a targeted revision that allows a follow-up for none, and could
  // start a Task that needs no ordinary check before the check that the note awaits.
  { from: 47, run: async () => undefined },
  // A runner at 48 does not read the mark of a rule's finding in meta.json, and would leave that
  // finding to the reviews.
  { from: 48, run: async () => undefined },
  // A runner at 49 refuses a workflow with a question that names the step whose drafts it offers.
  { from: 49, run: async () => undefined },
];

export interface StateVersionOptions {
  current?: number;
  migrations?: readonly Migration[];
}

export interface StateVersionCheck {
  found: number | undefined;
  version: number;
  migrated: number[]; // The starting version of each migration run.
}

async function readVersion(path: string): Promise<number | undefined> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  const value = text.trim();
  if (!/^\d+$/.test(value) || Number(value) < 1) {
    throw new FactoryError('state_version_invalid', `state_version_invalid: state-version in the state directory must hold a whole number, got "${value.slice(0, 40)}".`);
  }
  return Number(value);
}

const writeVersion = async (path: string, version: number): Promise<void> => writeFileAtomic(path, Buffer.from(`${version}\n`, 'utf8'));

export async function checkStateVersion(stateDir: string, { current = STATE_VERSION, migrations = MIGRATIONS }: StateVersionOptions = {}): Promise<StateVersionCheck> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, STATE_VERSION_FILE);
  const found = await readVersion(path);
  if (found === undefined) {
    await writeVersion(path, current);
    return { found, version: current, migrated: [] };
  }
  if (found > current) {
    throw new FactoryError(
      'state_too_new',
      `state_too_new: the state was written by a newer factory (state format ${found}, this factory reads ${current}); update the factory (sf update).`,
    );
  }
  const migrated: number[] = [];
  for (let version = found; version < current; version += 1) {
    const step = migrations.find((migration) => migration.from === version);
    if (step === undefined) {
      throw new FactoryError('state_migration_missing', `state_migration_missing: no migration of the state format from ${version} to ${version + 1}.`);
    }
    await step.run(stateDir);
    migrated.push(version);
    // Record each step so a later migration failure does not repeat completed steps.
    await writeVersion(path, version + 1);
  }
  return { found, version: current, migrated };
}
