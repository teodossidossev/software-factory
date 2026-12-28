// Resolve plan revision settings from the merged workflow and workspaces.json.
// The gate's Codex settings supply the defaults for model and effort.
import type { CodexEffort } from './config.js';
import type { SkillList } from './planning-skills.js';
import type { Workspace } from './registry.js';
import type { CheckGate } from './task-check-settings.js';
import type { CodexCheckSettings } from './task-check-codex.js';
import type { PlanRevisionPatch } from './workflow-schema.js';

export type RevisionSource = 'overlay' | 'shared' | 'workspaces.json' | 'SF_CODEX_MODEL' | 'SF_CODEX_EFFORT' | 'default';
export type Sourced<T> = { value: T; source: RevisionSource };

// Null rounds mean no cap is configured. Null model and effort defer to Codex's own config.
export interface SourcedRevisionPolicy {
  enabled: Sourced<boolean>;
  executor: Sourced<'codex'>;
  rounds: Sourced<number | null>;
  model: Sourced<string | null>;
  effort: Sourced<string | null>;
  force_majors: Sourced<boolean>;
}

export type RegistryRevision = { rounds: number; forceMajors?: boolean };

// The shared list identifies which fields of the merged patch came from shared settings.
export function sourcedRevisionPolicy(
  patch: PlanRevisionPatch, registry: RegistryRevision | undefined, codex: { model: string | undefined; effort: string | undefined }, shared: ReadonlyArray<keyof PlanRevisionPatch> = [],
): SourcedRevisionPolicy {
  const stated = <T>(field: keyof PlanRevisionPatch, value: T): Sourced<T> => ({ value, source: shared.includes(field) ? 'shared' : 'overlay' });
  const inherited = <T>(value: T | undefined, source: RevisionSource, otherwise: T): Sourced<T> => (value !== undefined ? { value, source } : { value: otherwise, source: 'default' });
  return {
    enabled: patch.enabled !== undefined ? stated('enabled', patch.enabled) : inherited(registry === undefined ? undefined : true, 'workspaces.json', false),
    executor: patch.executor !== undefined ? stated('executor', patch.executor) : { value: 'codex', source: 'default' },
    // Keep the configured cap visible on the Workflow page even when revisions are disabled.
    rounds: patch.rounds !== undefined ? stated('rounds', patch.rounds) : inherited<number | null>(registry?.rounds, 'workspaces.json', null),
    model: patch.model !== undefined ? stated('model', patch.model) : inherited<string | null>(codex.model, 'SF_CODEX_MODEL', null),
    effort: patch.effort !== undefined ? stated('effort', patch.effort) : inherited<string | null>(codex.effort, 'SF_CODEX_EFFORT', null),
    force_majors: inherited(registry?.forceMajors, 'workspaces.json', false),
  };
}

export interface RevisionPolicy {
  enabled: boolean;
  rounds: number | undefined;
  forceMajors: boolean;
  model: string | undefined;
  effort: CodexEffort | undefined;
  // Codex returns edits tied to findings. The Workflow page shows it in its YAML alone.
  targeted: boolean;
  skills?: SkillList;
  // The sensitive patterns of the workspace's default workflow, also for a Task that names another one.
  sensitivePaths?: readonly string[];
}

export function revisionPolicy(patch: PlanRevisionPatch | undefined, registry: Workspace['planRevision']): RevisionPolicy {
  const sourced = sourcedRevisionPolicy(patch ?? {}, registry, { model: undefined, effort: undefined });
  return { enabled: sourced.enabled.value, rounds: sourced.rounds.value ?? undefined, forceMajors: sourced.force_majors.value, model: patch?.model, effort: patch?.effort, targeted: patch?.targeted === true };
}

// Use the revision's own skills and discard the plan check's overlay metadata. The workspace's list of
// sensitive paths, also an empty one, takes the place of the factory's list in base.
export function revisionCodexSettings(base: CodexCheckSettings, policy: Pick<RevisionPolicy, 'model' | 'effort' | 'skills' | 'sensitivePaths'>): CodexCheckSettings {
  const { overlay: _overlay, skills: _skills, ...rest } = base;
  return {
    ...rest, model: policy.model ?? base.model, effort: policy.effort ?? base.effort, ...(policy.skills !== undefined ? { skills: policy.skills } : {}),
    ...(policy.sensitivePaths !== undefined ? { sensitivePaths: policy.sensitivePaths } : {}),
  };
}

export interface RevisionStance {
  checks: 'on' | 'off' | 'invalid';
  policy: RevisionPolicy | undefined;
  acts: boolean;
}

// Automatic checks must be enabled before plan revisions can act.
export function revisionStance(enabled: boolean, gate: CheckGate, workspace: Pick<Workspace, 'planRevision'>): RevisionStance {
  if (gate.kind === 'invalid') {
    return { checks: 'invalid', policy: undefined, acts: false };
  }
  const { revisionPatch, revisionSkills, sensitivePaths } = gate.policy;
  const policy: RevisionPolicy = {
    ...revisionPolicy(revisionPatch, workspace.planRevision), ...(revisionSkills !== undefined ? { skills: revisionSkills } : {}), ...(sensitivePaths !== undefined ? { sensitivePaths } : {}),
  };
  const checks = enabled && gate.kind === 'on' ? 'on' : 'off';
  return { checks, policy, acts: checks === 'on' && policy.enabled && policy.rounds !== undefined };
}

export const belowCap = (stance: RevisionStance, rounds: number): boolean => stance.acts && rounds < stance.policy!.rounds!;
