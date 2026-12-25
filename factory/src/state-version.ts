// The state format version: <state dir>/state-version holds a whole number, the format
// of the state files the factory last wrote. sf serve and every runner (sf run) check it at start:
// a missing file gets the current version; an equal one goes on; a lower one runs the migrations
// from it to the current one in order, then the new number is written; a higher one refuses with
// state_too_new, since an older factory cannot know what a newer one wrote.
// Any later change of a state file's format raises STATE_VERSION and adds its migration to
// MIGRATIONS (factory/README.md, "Changing the state format").
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';

export const STATE_VERSION_FILE = 'state-version';
// The format this release reads and writes.
export const STATE_VERSION = 34;

// One step of the format: the state written at version from becomes the state of version from + 1.
export interface Migration {
  from: number;
  run(stateDir: string): Promise<void>;
}

// The migrations, one per step.
export const MIGRATIONS: readonly Migration[] = [
  // 1 → 2: job.json may hold claude_review, which an older factory's strict schema refuses.
  // A job without it counts as true (claudeReviews), so nothing is rewritten.
  { from: 1, run: async () => undefined },
  // 2 → 3: queue.json may hold last_start, which an older factory's strict schema refuses.
  // A queue without it has had no start recorded yet, so nothing is rewritten.
  { from: 2, run: async () => undefined },
  // 3 → 4: a digest record's model texts are {text, en} objects and it may hold in_progress, which
  // an older factory's page reads wrongly. The page reads a record without them, so nothing is
  // rewritten.
  { from: 3, run: async () => undefined },
  // 4 → 5: a queue entry may hold retry_at and retries (a start that could not fetch, tried again),
  // which an older factory's strict schema refuses. An entry without them has never failed so,
  // so nothing is rewritten.
  { from: 4, run: async () => undefined },
  // 5 → 6: job.json may hold stalled_fixes, least_open, gate_stalled, gate_budget_from and important,
  // which an older factory's strict schema refuses. A job without them has no round counted, its
  // budget counts from 0 and it is not important, so nothing is rewritten.
  { from: 5, run: async () => undefined },
  // 6 → 7: a pin in pins.json may hold url (a pin of another page), which an older factory's strict
  // schema refuses. A pin without it is a dashboard pin, so nothing is rewritten.
  { from: 6, run: async () => undefined },
  // 7 → 8: job.json may hold fix_session, session_cost_usd and unpublished_cost_usd, which an older
  // factory's strict schema refuses. A job without them resumes its session for every fix round and
  // has no cost carried, so nothing is rewritten.
  { from: 7, run: async () => undefined },
  // 8 → 9: job.json may hold findings_checklist, which an older factory's strict schema refuses. A
  // job without it was given no findings checklist, so nothing is rewritten.
  { from: 8, run: async () => undefined },
  // 9 → 10: job.json may hold quick_fix (a quick fix under way), which an older factory's strict
  // schema refuses. A job without it runs no quick fix, so nothing is rewritten.
  { from: 9, run: async () => undefined },
  // 10 → 11: job.json may hold clean, an iteration's meta.json delta and a stored review or gate item
  // outside_delta, which an older factory's strict schemas refuse or misread. A job without clean has
  // no clean round recorded, an iteration without delta was reviewed whole, and an item without
  // outside_delta gave no reason, so nothing is rewritten.
  { from: 10, run: async () => undefined },
  // 11 → 12: a job's handover record may hold comment_char (the checkout's core.commentChar before
  // the hand-over and the character the factory set), which an older factory's strict schema
  // refuses. A record without it set no comment character, so nothing is rewritten.
  { from: 11, run: async () => undefined },
  // 12 → 13: job.json may hold engine and canary_revision (the claim's engine, a workflow canary's
  // classic revision), which an older factory's strict schema refuses. A job without engine was
  // claimed on the classic engine and one without canary_revision is no canary, so nothing is
  // rewritten.
  { from: 12, run: async () => undefined },
  // 13 → 14: job.json may hold limit.kind (login: a park on an expired Claude login) and
  // login_retries (the times of those parks), which an older factory's strict schema refuses. A
  // limit without kind is a usage limit and a job without login_retries has no such park counted,
  // so nothing is rewritten.
  { from: 13, run: async () => undefined },
  // 14 → 15: a queue entry may hold revision (the factory's plan revision of the entry), which an
  // older factory's strict schema refuses. An entry without it was never revised, so nothing is
  // rewritten.
  { from: 14, run: async () => undefined },
  // 15 → 16: job.json may hold landing_recovery (the automatic landing's recovery of a pushed job),
  // simplify.json skipped_by, the event log simplify_chosen by and auto_land events, and the state
  // folder auto-land/ (the landing records), which an older factory's strict schemas refuse or
  // ignore. A job without landing_recovery is not recovering, a Skip without skipped_by or by is the
  // user's, and no auto-land/ folder means no landing ever ran, so nothing is rewritten.
  { from: 15, run: async () => undefined },
  // 16 → 17: a workflow checkpoint may hold version 2 resolutions (schema_version 2, actor user or
  // arbiter), arbitrations and arbitration_notices, a ledger entry's settlement by, reason and
  // resolution (an arbiter's accepted risk), and the event log workflow_arbitration events, which an
  // older factory's strict schemas refuse or ignore. Version 1 resolutions stay as they are: untagged,
  // the user's, their IDs unchanged; a checkpoint without arbitrations had none, and a settlement
  // without by is the user's, so nothing is rewritten.
  { from: 16, run: async () => undefined },
  // 17 → 18: job.json may hold workflow_write_grant (a workflow claim's approved Files), and a job's
  // folder may hold agent-scratch/ (its workflow agents' private run scratch and their references)
  // and agent-refusals/ (the records proving a sandbox refusal), and a decision request's
  // infrastructure cause may be sandbox_unavailable with its reason, which an older factory's strict
  // schema refuses or ignores. A job without the grant has no write grant, one without agent-scratch/
  // has no agent state to resume, and an older request has no such cause, so nothing is rewritten.
  { from: 17, run: async () => undefined },
  // 18 → 19: a workflow snapshot may hold budget_fuse (an opted-in claim's frozen thresholds) and its
  // workflow limits.calibrated_budget, a checkpoint budget_warning and an enriched cost_cap stop
  // (provider, measured_total, effective_cap, source), and the event log budget_warning and
  // budget_calibration_off events, which an older factory's strict schemas refuse or ignore. A
  // snapshot without them is opted out, a checkpoint without budget_warning warned of nothing, and a
  // legacy cost_cap stop names its usage alone, so nothing is rewritten.
  { from: 18, run: async () => undefined },
  // 19 → 20: job.json may hold paused.from preparing_mr, the paused.step mr_text, mr_rebase or move_rebase and
  // paused.mr with its source_commit (a classic MR preparation parked on a usage limit), and the event log a task_changed applied: false
  // and an interrupted event of those steps, which an older factory's strict schemas refuse. A job without them
  // parked no MR preparation, so nothing is rewritten.
  { from: 19, run: async () => undefined },
  // 20 → 21: a checkpoint attempt may hold admitted_turn (a fused run's Implementer turn stamped at
  // its dequeue), which an older factory's strict schema refuses. An attempt without it has no turn
  // stamped, its admitted_at read as before, so nothing is rewritten.
  { from: 20, run: async () => undefined },
  // 21 → 22: a gate result's finding may hold ledger_id, and a gate override's item (gate-override.json
  // and its saved continuation input) holds ledger_id or null, which an older factory ignores: it would
  // judge an Accept by path and text alone. A finding without it names no ledger entry and an item
  // without it is judged by path and text, so nothing is rewritten.
  { from: 21, run: async () => undefined },
  // 22 → 23: a checkpoint decision may hold the rule commit_conflict_review (a resolved rebase
  // conflict at Commit back to review), a checkpoint attempt conflict_record (the digest of the
  // Commit's rollback record), turn_stamp (the Commit's conflict turn stamped at its dequeue) and
  // turn_refusal (that turn's bound sandbox refusal), and a job's folder
  // commit-conflict.json (the conflict's rollback record), which an older factory's strict schemas
  // refuse or ignore. A checkpoint without them resolved no conflict at Commit and a job without the
  // record has none under way, so nothing is rewritten.
  { from: 22,run: async () => undefined },
  // 23 → 24: a workflow snapshot may hold resolved_limits (the names of the limits its claim resolved
  // into workflow.limits), which an older factory's snapshot check refuses. A snapshot without it
  // resolved none and its job's launches use the factory's settings, so nothing is rewritten.
  { from: 23, run: async () => undefined },
  // 24 → 25: a checkpoint attempt may hold design_tree (the tree a Design review judges) and
  // design_proof (what the completed review proves of it), and the checkpoint delivered_commit (the
  // delivered commit beside its bound result) and branch_tip (a commit the factory left on the branch
  // undelivered), which an older factory's strict schema refuses. A checkpoint without them reads as
  // one without proof, so nothing is rewritten.
  { from: 24, run: async () => undefined },
  // 25 → 26: a job's skills event may hold steps (the lists its workflow gives its steps), which an
  // older factory would pass over and launch those steps with their roles' skills. An event without it
  // gave no step a list of its own, so nothing is rewritten.
  { from: 25, run: async () => undefined },
  // 26 → 27: an iteration's folder may hold results of the kind skill (skill.result-<attempt>.json, a
  // workspace's own step), a checkpoint a binding to one and the event log own_step events, which an
  // older factory leaves out, refuses or passes over. A job without them ran no such step, so nothing
  // is rewritten.
  { from: 26, run: async () => undefined },
  // 27 → 28: a workflow snapshot may hold a workspace's own step (an action with the handler skill, a
  // step's findings), which an older factory's snapshot check refuses. A snapshot without one has no
  // such step to run, so nothing is rewritten.
  { from: 27, run: async () => undefined },
  // 28 → 29: a workflow file and a job's skills event may give the steps simplify and last_review a
  // list, which an older factory would pass over: its last review would follow last_review_skill or not
  // run, its simplification pass would go without the skills. A job without the lists runs as before, so
  // nothing is rewritten.
  { from: 28, run: async () => undefined },
  // 29 → 30: a workflow snapshot's resolved_limits may name stalled_review_rounds, stalled_gate_rounds
  // and gate_token_budget, which an older factory's snapshot check refuses. A job whose snapshot does
  // not name them goes on with the factory's settings, so nothing is rewritten.
  { from: 29, run: async () => undefined },
  // 30 → 31: a workflow snapshot may hold the settings files' reviews section, which an older factory's
  // snapshot check refuses. A job without it goes on with the claude_review of its job.json, so nothing
  // is rewritten.
  { from: 30, run: async () => undefined },
  // 31 → 32: the reviews section of a workflow snapshot may hold gate_level, gate_full_paths and
  // sensitive_paths, which an older factory's snapshot check refuses. A job whose section states none
  // of them goes on with the factory's settings, so nothing is rewritten.
  { from: 31, run: async () => undefined },
  // 32 → 33: a workflow snapshot's resolved_limits may name quick_fix_max_lines, quick_fix_max_files and
  // tool_stall_minutes, which an older factory's snapshot check refuses. A job whose snapshot does not
  // name them goes on with the factory's settings, so nothing is rewritten.
  { from: 32, run: async () => undefined },
  // 33 → 34: a step of a workflow snapshot may hold title and template (the form of the merge request),
  // which an older factory's snapshot check refuses. A job whose snapshot has neither uses the factory's
  // form, so nothing is rewritten.
  { from: 33, run: async () => undefined },
];

export interface StateVersionOptions {
  current?: number;
  migrations?: readonly Migration[];
}

// What the check found and did: the version in the file (undefined: none), and the migrations run.
export interface StateVersionCheck {
  found: number | undefined;
  version: number;
  migrated: number[];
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

// The check at the start of sf serve and of every runner (see the top of this file).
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
    // Each step is recorded, so a failure later starts again from the step that failed.
    await writeVersion(path, version + 1);
  }
  return { found, version: current, migrated };
}
