// The plan revision's settings for a workspace (src/plan-revision.ts), from two places read afresh:
// the patch its effective workflow carries on the plan_revision planning stage (a workspace overlay's
// planning.plan_revision, src/workflow.ts; TaskCheckPolicy.revisionPatch reads it in the same load
// as the plan check's policy) and its workspaces.json entry's plan_revision (Workspace.planRevision).
// - enabled: the overlay's, else whether the entry has plan_revision (rounds alone inherit it).
// - rounds, the cap: the overlay's, else the entry's; an explicit disablement keeps it, for the page.
// - executor: Codex, the only one.
// - model and effort: each the overlay's, else its setting's on its own (SF_CODEX_MODEL,
//   SF_CODEX_EFFORT: the gate's Codex settings), else Codex's own config.
// - force_majors: the entry's alone (false without it).
// - skills: the settings files' list (TaskCheckPolicy.revisionSkills), none without one.
// The revision acts only where the automatic checks run (SF_TASK_CHECK_AUTO on and the workspace's
// plan check gate on) and the policy is enabled with a cap (revisionStance). The Workflow page shows
// the same values with their sources (sourcedRevisionPolicy).
import type { CodexEffort } from './config.js';
import type { SkillList } from './planning-skills.js';
import type { Workspace } from './registry.js';
import type { CheckGate } from './task-check-settings.js';
import type { CodexCheckSettings } from './task-check-codex.js';
import type { PlanRevisionPatch } from './workflow-schema.js';

// Where a value of the revision's policy comes from: the workspace overlay, the shared settings file,
// workspaces.json, the environment setting named, or the default.
export type RevisionSource = 'overlay' | 'shared' | 'workspaces.json' | 'SF_CODEX_MODEL' | 'SF_CODEX_EFFORT' | 'default';
export type Sourced<T> = { value: T; source: RevisionSource };

// The revision's policy with each value's source. rounds null: no cap known (the revision cannot
// run); model and effort null: Codex's own config decides.
export interface SourcedRevisionPolicy {
  enabled: Sourced<boolean>;
  executor: Sourced<'codex'>;
  rounds: Sourced<number | null>;
  model: Sourced<string | null>;
  effort: Sourced<string | null>;
  force_majors: Sourced<boolean>;
}

// The entry's plan_revision as the policy reads it; forceMajors undefined: the entry leaves it out.
export type RegistryRevision = { rounds: number; forceMajors?: boolean };

// The policy with its sources from the merged patch, the entry's plan_revision and the Codex settings
// inherited (each undefined when its setting is not set). shared: the fields of the patch that the
// shared settings file set; the workspace overlay set the others.
export function sourcedRevisionPolicy(
  patch: PlanRevisionPatch, registry: RegistryRevision | undefined, codex: { model: string | undefined; effort: string | undefined }, shared: ReadonlyArray<keyof PlanRevisionPatch> = [],
): SourcedRevisionPolicy {
  const stated = <T>(field: keyof PlanRevisionPatch, value: T): Sourced<T> => ({ value, source: shared.includes(field) ? 'shared' : 'overlay' });
  const inherited = <T>(value: T | undefined, source: RevisionSource, otherwise: T): Sourced<T> => (value !== undefined ? { value, source } : { value: otherwise, source: 'default' });
  return {
    enabled: patch.enabled !== undefined ? stated('enabled', patch.enabled) : inherited(registry === undefined ? undefined : true, 'workspaces.json', false),
    executor: patch.executor !== undefined ? stated('executor', patch.executor) : { value: 'codex', source: 'default' },
    rounds: patch.rounds !== undefined ? stated('rounds', patch.rounds) : inherited<number | null>(registry?.rounds, 'workspaces.json', null),
    model: patch.model !== undefined ? stated('model', patch.model) : inherited<string | null>(codex.model, 'SF_CODEX_MODEL', null),
    effort: patch.effort !== undefined ? stated('effort', patch.effort) : inherited<string | null>(codex.effort, 'SF_CODEX_EFFORT', null),
    force_majors: inherited(registry?.forceMajors, 'workspaces.json', false),
  };
}

// The revision's policy as the service goes by it: enabled, the cap (rounds; undefined: none known),
// forceMajors (workspaces.json's force_majors), the Codex fields the overlay states (undefined:
// inherited) and the list of skills (absent without one).
export interface RevisionPolicy {
  enabled: boolean;
  rounds: number | undefined;
  forceMajors: boolean;
  model: string | undefined;
  effort: CodexEffort | undefined;
  skills?: SkillList;
}

// The policy of a workspace from its overlay's patch and its entry's plan_revision.
export function revisionPolicy(patch: PlanRevisionPatch | undefined, registry: Workspace['planRevision']): RevisionPolicy {
  const sourced = sourcedRevisionPolicy(patch ?? {}, registry, { model: undefined, effort: undefined });
  return { enabled: sourced.enabled.value, rounds: sourced.rounds.value ?? undefined, forceMajors: sourced.force_majors.value, model: patch?.model, effort: patch?.effort };
}

// The Codex settings one revision runs with: the gate's (base: its executable, timeout and token
// cap), its model and effort each the policy's when the overlay states it, and the policy's skills. The
// plan check's overlay markers and skills (CodexCheckSettings.overlay, .skills) are left out: a revision
// records no source and has a list of its own.
export function revisionCodexSettings(base: CodexCheckSettings, policy: Pick<RevisionPolicy, 'model' | 'effort' | 'skills'>): CodexCheckSettings {
  const { overlay: _overlay, skills: _skills, ...rest } = base;
  return { ...rest, model: policy.model ?? base.model, effort: policy.effort ?? base.effort, ...(policy.skills !== undefined ? { skills: policy.skills } : {}) };
}

// What the revision may do in a workspace now: checks, whether the automatic checks run (on: the
// machine's switch and the workspace's gate on; off: either is off; invalid: the policy cannot be
// read); policy, the revision's (none when invalid); acts, the checks on and the revision enabled
// with a cap.
export interface RevisionStance {
  checks: 'on' | 'off' | 'invalid';
  policy: RevisionPolicy | undefined;
  acts: boolean;
}

// The stance from the machine's switch (SF_TASK_CHECK_AUTO), the workspace's gate and its entry.
export function revisionStance(enabled: boolean, gate: CheckGate, workspace: Pick<Workspace, 'planRevision'>): RevisionStance {
  if (gate.kind === 'invalid') {
    return { checks: 'invalid', policy: undefined, acts: false };
  }
  const { revisionPatch, revisionSkills } = gate.policy;
  const policy: RevisionPolicy = { ...revisionPolicy(revisionPatch, workspace.planRevision), ...(revisionSkills !== undefined ? { skills: revisionSkills } : {}) };
  const checks = enabled && gate.kind === 'on' ? 'on' : 'off';
  return { checks, policy, acts: checks === 'on' && policy.enabled && policy.rounds !== undefined };
}

// Whether a stance lets a revision of a text with rounds counted run: acting, below the cap.
export const belowCap = (stance: RevisionStance, rounds: number): boolean => stance.acts && rounds < stance.policy!.rounds!;
