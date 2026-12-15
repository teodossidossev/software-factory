// A pin-bearing workflow claim's skills at each guarded agent launch (ADR 0006, Part 4B;
// src/workflow-skills.ts holds the selection and the pins). A launch of a job whose verified
// snapshot has skill_pins (pinnedLaunch) loads exactly the selection of its step:
// - the step: the one running attempt dispatch began for the role's handler, passed from
//   workflow-dispatch-steps.ts (trustedLaunch), else the checkpoint's cursor or active child
//   (launchPosition); an Implementer turn at a stop takes the newest Implementer attempt's step; the
//   MR text's rewrites and the rebase's conflict turn their originating (newest) MR text step's; the
//   last review its own step, begun or next in the flow (pinnedLaunch). Parallel children with one
//   handler carry one list (src/workflow-graph.ts), so no launch can take a sibling's selection;
// - per spawn (prepareWorkflowStepSkills, after the guard's preflight and the scratch, before the
//   protected path policy): the selected skills copied, in order, from their verified bundles into a
//   private attempt folder of the job's folder (hidden: the state folder is), each SKILL.md with
//   disable-model-invocation: true, and that folder bound read-only at PINNED_SKILLS_TARGET in the
//   wrapper's private /tmp, outside every discovery root: its mount point cannot be written to or
//   replaced, and /tmp itself is the wrapper's own mount;
// - the host's skill roots hidden (~/.agents/skills, skillsSource().dir and the real paths their
//   links lead to, beside the provider homes the policy hides already), the bundles and the copies'
//   folder hidden, and the discovery folders a provider would read inside the writable worktree and
//   the scratch (.claude/skills, .agents/skills and .codex/skills of the worktree, the scratch and
//   its home, and the scratch configuration's skills) masked read-only and empty after the writable
//   binds (one that is a link masked at its real path; one that leads to / refuses);
// - the agent told first, in order, to read and follow each mounted SKILL.md (withSkills), its
//   prompt, images and history otherwise as they are.
// A pinned content that is missing or corrupt (an absent bundle that cannot be rebuilt from the
// mirror's local Git objects, one that does not verify, a front matter that is not a mapping) is the
// native skill_unavailable hold (needs_human, Restart or Abort), before the provider starts; a mount
// that is unsafe stays the guard's sandbox_unavailable refusal. A pinless launch (a classic claim, or a
// workflow job claimed before pins) keeps its recorded skills as before.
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

// The native hold of a pinned skill that is missing or corrupt, and its words.
export const SKILL_UNAVAILABLE = 'skill_unavailable';
export const SKILL_UNAVAILABLE_REASON = 'Pinned skill unavailable';
export const SKILL_UNAVAILABLE_BUTTON = 'Open the job';
export const SKILL_UNAVAILABLE_MESSAGE = 'A skill pinned to this job is missing or corrupt. Restart with the current selection, or abort.';
// The refusal of a command sent to a job at that hold (agent-holds.ts's skillHeldRefusal).
export const SKILL_HELD_REFUSAL = 'A skill pinned to this job is missing or corrupt: restart the job with the current selection, or abort it.';
// Where the selected skills are mounted in the wrapper (its private /tmp), each at <n>-<id>.
export const PINNED_SKILLS_TARGET = '/tmp/sf-pinned-skills';
// The job's folder of the attempts' private copies.
export const SKILL_COPIES_DIR = 'skill-copies';
// The discovery folders masked in the worktree, the scratch and the scratch's home.
const DISCOVERY = ['.claude/skills', '.agents/skills', '.codex/skills'] as const;

// The hold a launch ends with when a pinned skill is missing or corrupt (an AgentHold).
export type SkillHold = { kind: 'needs_human'; code: typeof SKILL_UNAVAILABLE; message: string };
export const skillHold = (): SkillHold => ({ kind: 'needs_human', code: SKILL_UNAVAILABLE, message: SKILL_UNAVAILABLE_MESSAGE });
// The hold of a launch whose pinned skills could not be prepared; undefined for any other failure.
export const skillFailure = (error: unknown): { hold: SkillHold } | undefined => (error instanceof SkillUnavailableError ? { hold: skillHold() } : undefined);

// A pin-bearing launch's selection: the verified snapshot's pins, the step whose skills it loads
// (undefined: none of the role's) and those skills in order (none for an empty or absent list).
export interface PinnedLaunch {
  pins: SkillPins;
  stepId: string | undefined;
  skills: string[];
}

// The action handlers of the steps each role's skills come from (the rebase's: the MR text step's).
const ROLE_SKILL_HANDLERS: Readonly<Record<AgentRole, readonly string[]>> = {
  implementer: ['implement', 'fix'], review: ['claude_review'], gate: ['codex_gate'], simplify: ['simplify'], last_review: ['last_review'], mr_text: ['mr_text'], rebase: ['mr_text'],
};

// Every step of the flow, depth first.
function steps(group: Group): Step[] {
  return group.children.flatMap((child) => (isGroup(child) ? steps(child) : [child]));
}

// The handler of a step's action binding; undefined when the action is not bound.
const handlerOf = (workflow: EffectiveWorkflow, step: Step): string | undefined => (Object.hasOwn(workflow.bindings.actions ?? {}, step.action) ? workflow.bindings.actions![step.action]!.handler : undefined);

// The trusted destination of a launch in its role: the one running attempt dispatch began for one of
// the role's handlers (src/execution/workflow-dispatch-steps.ts's override: the cursor's attempt or
// the active child of its join); undefined without dispatch, without such an attempt, or with two.
export async function trustedLaunch(steps: { override(job: Job, handler: string): Promise<{ launch: { stepId: string; attempt: string } } | undefined> } | undefined, job: Job, role: AgentRole): Promise<{ stepId: string; attempt: string } | undefined> {
  for (const handler of ROLE_SKILL_HANDLERS[role]) {
    const found = await steps?.override(job, handler).catch(() => undefined);
    if (found?.launch !== undefined) {
      return found.launch;
    }
  }
  return undefined;
}

// Roles whose launch may come after its step's attempt ended or before it began: an Implementer turn
// at a stop, the MR text's rewrite, the rebase's conflict turn, the last review run beside MR preparation.
const LATE_ROLES: readonly AgentRole[] = ['implementer', 'mr_text', 'rebase', 'last_review'];

// The selection of a launch (the file's header); undefined for a pinless snapshot or none verified.
// position: the launch's step: the trusted one dispatch began (trustedLaunch), else the checkpoint's
// (launchPosition). A position whose step is not the role's: for LATE_ROLES the step of the newest
// attempt of the role's steps (the originating one), else, for the MR text, the rebase and the last
// review before any began, the first of the role's steps at or after the cursor in flow order.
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

// What a pin-bearing launch adds to its policy (src/protected-paths.ts): the folders hidden, the
// discovery folders masked, the folders above them read-only again in a writable worktree (so none is
// renamed away and made again) and the copies' read-only mount.
export interface PinnedPolicy {
  hide: string[];
  masks: string[];
  readOnly?: string[];
  mounts: Array<{ source: string; target: string }>;
}

// A launch's prepared skills: its policy's part, the SKILL.md paths as the agent sees them, in
// order, and the copies' removal at the attempt's end.
export interface StepSkills {
  policy: PinnedPolicy;
  paths: string[];
  dispose(): Promise<void>;
}

// The masks of a launch: each discovery folder that exists, a link at its real path; a link to /
// refuses (mount_unsafe).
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

// Discovery folders made where missing under root (mode 0700), so each is masked even before an agent
// of the launch could create it: component by component, never through a link or past a file (one
// already there is left for masks, which masks a link's real path). reason: the refusal of a folder
// that cannot be made (the scratch's scratch_unsafe, the worktree's mount_unsafe).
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

// Refuses (mount_unsafe) a worktree whose discovery folders' parent is a symbolic link.
async function linkedParents(worktree: string): Promise<void> {
  for (const name of new Set(DISCOVERY.map((path) => path.split('/')[0]!))) {
    if ((await lstat(join(worktree, name)).catch(() => undefined))?.isSymbolicLink() === true) {
      throw new GuardRefusal('mount_unsafe', 'A skill discovery folder of the worktree is reached through a link.');
    }
  }
}

// Prepares a pin-bearing launch's skills (the file's header); undefined for a pinless launch. A
// SkillUnavailableError when the pinned content is missing or corrupt, a GuardRefusal when a mask
// is unsafe; nothing is left behind on either.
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
    // A writable worktree's too: its agent could otherwise make one during the launch (a read-only worktree cannot).
    const writable = WRITE_ROLES.includes(launch.context.role);
    // There a discovery folder's parent (.claude, .agents, .codex) reached through a link refuses: the
    // agent could replace the link with a folder of its own, which neither a mask nor a read-only bind holds.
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

// The prompt with the instructions to read and follow the mounted skills first, in order; the
// prompt as it is without any.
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
