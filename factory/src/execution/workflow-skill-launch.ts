// Prepare skills from the launch step's pins (ADR 0006, Part 4B).
// Bind verified copies read-only in the wrapper's private /tmp. Disable automatic invocation
// in the copies and mask discovery folders after writable mounts so only the selected skills load.
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import type { AgentScratch } from '../agent-scratch.js';
import { GuardRefusal } from '../protected-paths.js';
import { skillsSource } from '../skills.js';
import type { WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { materializeWorkflowStepSkills, type SkillPins, SkillUnavailableError } from '../workflow-skills.js';
import type { VerifiedSnapshot } from '../workflow-snapshot.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { isGroup, type Group, type Step } from '../workflow-schema.js';
import { place } from '../workflow-graph.js';
import type { Job } from '../jobs.js';
import { type AgentLaunch, type AgentRole, WRITE_ROLES } from './workflow-agent-launch.js';

export const SKILL_UNAVAILABLE = 'skill_unavailable';
export const SKILL_UNAVAILABLE_REASON = 'Pinned skill unavailable';
export const SKILL_UNAVAILABLE_BUTTON = 'Open the job';
export const SKILL_UNAVAILABLE_MESSAGE = 'A skill pinned to this job is missing or corrupt. Restart with the current selection, or abort.';
export const SKILL_HELD_REFUSAL = 'A skill pinned to this job is missing or corrupt: restart the job with the current selection, or abort it.';
// The wrapper mounts ordered copies here as <n>-<id>, starting at 1.
export const PINNED_SKILLS_TARGET = '/tmp/sf-pinned-skills';
export const SKILL_COPIES_DIR = 'skill-copies';
const DISCOVERY = ['.claude/skills', '.agents/skills', '.codex/skills'] as const;

export type SkillHold = { kind: 'needs_human'; code: typeof SKILL_UNAVAILABLE; message: string };
export const skillHold = (): SkillHold => ({ kind: 'needs_human', code: SKILL_UNAVAILABLE, message: SKILL_UNAVAILABLE_MESSAGE });
export const skillFailure = (error: unknown): { hold: SkillHold } | undefined => (error instanceof SkillUnavailableError ? { hold: skillHold() } : undefined);

export interface PinnedLaunch {
  pins: SkillPins;
  stepId: string | undefined;
  skills: string[];
}

// A rebase's conflict turn uses the MR text step's skills.
const ROLE_SKILL_HANDLERS: Readonly<Record<AgentRole, readonly string[]>> = {
  implementer: ['implement', 'fix'], review: ['claude_review'], gate: ['codex_gate'], simplify: ['simplify'], last_review: ['last_review'], mr_text: ['mr_text'], rebase: ['mr_text'],
};

function steps(group: Group): Step[] {
  return group.children.flatMap((child) => (isGroup(child) ? steps(child) : [child]));
}

const handlerOf = (workflow: EffectiveWorkflow, step: Step): string | undefined => (Object.hasOwn(workflow.bindings.actions ?? {}, step.action) ? workflow.bindings.actions![step.action]!.handler : undefined);

// Prefer the launch that dispatch identifies. Parallel steps with the same handler must
// have the same skill list, so falling back to the checkpoint cannot mix their selections.
export async function trustedLaunch(steps: { override(job: Job, handler: string): Promise<{ launch: { stepId: string; attempt: string } } | undefined> } | undefined, job: Job, role: AgentRole): Promise<{ stepId: string; attempt: string } | undefined> {
  for (const handler of ROLE_SKILL_HANDLERS[role]) {
    const found = await steps?.override(job, handler).catch(() => undefined);
    if (found?.launch !== undefined) {
      return found.launch;
    }
  }
  return undefined;
}

const LATE_ROLES: readonly AgentRole[] = ['implementer', 'mr_text', 'rebase', 'last_review'];

// A follow-up turn uses the role's latest matching attempt if the launch step does not fit.
// If MR text, rebase or last review has no matching attempt, look ahead from the cursor.
// A pinless snapshot falls back to recorded skills. An empty pinned list gives the step none.
export function pinnedLaunch(recovery: { snapshot: VerifiedSnapshot; checkpoint?: WorkflowCheckpointV1 | undefined } | undefined, role: AgentRole, position: { stepId: string } | undefined): PinnedLaunch | undefined {
  const pins = recovery?.snapshot.payload.skill_pins;
  if (pins === undefined) {
    return undefined;
  }
  const workflow = recovery!.snapshot.payload.workflow;
  const placed = place(workflow.flow);
  const all = steps(workflow.flow);
  const fits = (step: Step | undefined): step is Step => step !== undefined && ROLE_SKILL_HANDLERS[role].includes(handlerOf(workflow, step) ?? '');
  const byId = (id: string | undefined): Step | undefined => all.find((step) => step.id === id);
  let step = byId(position?.stepId);
  if (!fits(step) && LATE_ROLES.includes(role)) {
    const attempts = Object.values(recovery!.checkpoint?.attempts ?? {}).filter((attempt) => fits(byId(attempt.stepId)));
    step = byId(attempts.sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0)).at(-1)?.stepId);
  }
  if (!fits(step) && role !== 'implementer' && LATE_ROLES.includes(role)) {
    const from = placed.find((each) => each.node.id === position?.stepId)?.entry ?? 0;
    step = placed.filter((each) => each.entry >= from && !isGroup(each.node)).map((each) => each.node as Step).find(fits);
  }
  return { pins, stepId: step?.id, skills: fits(step) ? [...(step.skills ?? [])] : [] };
}

export interface PinnedPolicy {
  hide: string[];
  masks: string[];
  readOnly?: string[];
  mounts: Array<{ source: string; target: string }>;
}

export interface StepSkills {
  policy: PinnedPolicy;
  paths: string[];
  dispose(): Promise<void>;
}

async function masks(roots: readonly string[], extra: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const path of [...roots.flatMap((root) => DISCOVERY.map((name) => join(root, name))), ...extra]) {
    const info = await lstat(path).catch(() => undefined);
    if (info === undefined) {
      continue;
    }
    const real = info.isSymbolicLink() ? await realpath(path).catch(() => undefined) : resolve(path);
    if (real === '/') {
      throw new GuardRefusal('mount_unsafe', 'A skill discovery folder leads to the root.');
    }
    if (real !== undefined) {
      found.push(real);
    }
  }
  return [...new Set(found)];
}

// Create missing discovery folders so the sandbox can mask them before the agent writes.
// Stop at a file or symlink. masks() handles any link at the discovery path.
async function discoveryFolders(paths: readonly string[], root: string, reason: 'scratch_unsafe' | 'mount_unsafe'): Promise<void> {
  for (const path of paths) {
    let at = root;
    for (const part of relative(root, path).split(sep)) {
      at = join(at, part);
      await mkdir(at, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => (error.code === 'EEXIST' ? undefined : Promise.reject(new GuardRefusal(reason, 'A skill discovery folder could not be made.'))));
      if (!(await lstat(at)).isDirectory()) {
        break;
      }
    }
  }
}

// A writable worktree's discovery parent cannot be a symlink the agent could replace.
async function linkedParents(worktree: string): Promise<void> {
  for (const name of new Set(DISCOVERY.map((path) => path.split('/')[0]!))) {
    if ((await lstat(join(worktree, name)).catch(() => undefined))?.isSymbolicLink() === true) {
      throw new GuardRefusal('mount_unsafe', 'A skill discovery folder of the worktree is reached through a link.');
    }
  }
}

// Call before building the protected-path policy. A bad pin holds the job. An unsafe mount
// refuses the sandbox. On failure, remove the private skill copies.
export async function prepareWorkflowStepSkills(launch: AgentLaunch, scratch: Pick<AgentScratch, 'key' | 'dir' | 'home' | 'config'>): Promise<StepSkills | undefined> {
  const pinned = launch.pinned;
  if (pinned === undefined) {
    return undefined;
  }
  const home = launch.env.HOME || homedir();
  const root = join(launch.jobDir, SKILL_COPIES_DIR);
  const copies = join(root, `${scratch.key}-${randomBytes(8).toString('hex')}`);
  const dispose = (): Promise<void> => rm(copies, { recursive: true, force: true });
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const made = pinned.skills.length === 0 ? [] : await materializeWorkflowStepSkills(pinned.pins, pinned.skills, { configRoot: launch.configDir, stateRoot: launch.stateDir }, copies);
    await discoveryFolders([...[scratch.dir, scratch.home].flatMap((folder) => DISCOVERY.map((name) => join(folder, name))), join(scratch.config, 'skills')], scratch.dir, 'scratch_unsafe');
    const writable = WRITE_ROLES.includes(launch.context.role);
    // Keep discovery parents read-only so the agent cannot rename and recreate a masked folder.
    await (writable ? linkedParents(launch.worktree) : undefined);
    await (writable ? discoveryFolders(DISCOVERY.map((name) => join(launch.worktree, name)), launch.worktree, 'mount_unsafe') : undefined);
    const policy: PinnedPolicy = {
      hide: [join(home, '.agents', 'skills'), skillsSource(launch.env).dir, join(launch.stateDir, 'skill-sources'), root],
      masks: await masks([launch.worktree, scratch.dir, scratch.home], [join(scratch.config, 'skills')]),
      readOnly: writable ? DISCOVERY.map((name) => join(launch.worktree, name.split('/')[0]!)) : [],
      mounts: made.length === 0 ? [] : [{ source: copies, target: PINNED_SKILLS_TARGET }],
    };
    return { policy, paths: made.map((copy) => `${PINNED_SKILLS_TARGET}/${basename(copy.dir)}/SKILL.md`), dispose };
  } catch (error) {
    await dispose();
    throw error instanceof SkillUnavailableError || error instanceof GuardRefusal ? error : new SkillUnavailableError('The pinned skills could not be prepared.');
  }
}

export function withSkills(prompt: string, paths: readonly string[]): string {
  if (paths.length === 0) {
    return prompt;
  }
  return [
    '<skills>',
    'Before anything else, read each of these skill files in full and follow it while you work, in this order (each is read-only; its support files are beside it):',
    ...paths.map((path, index) => `${index + 1}. ${path}`),
    '</skills>',
    '',
    prompt,
  ].join('\n');
}
