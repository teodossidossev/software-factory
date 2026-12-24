// An agent step's session and effort as its launch applies them (WorkflowSteps.override and
// WorkflowSteps.freshAt, src/execution/workflow-dispatch-steps.ts, whose dispatch also stops a step
// whose launch cannot take them): the session from
// src/workflow-agent.ts (the step, its executor and action, the job's frozen fix_session, the
// sessions the checkpoint recorded oldest first; for a Fix or an MR text turn that resumes implement,
// the latest one of any implement or fix step, whatever its ID); the effort from the classic base,
// SF_REVIEW_EFFORT or SF_CODEX_EFFORT, raised by escalate after a failed attempt of its own. A review
// session's effort; a Fix round fresh or resuming the job's session. An Implementer step's effort is
// always undefined here: turnModel (src/execution/workflow-step-model.ts) alone carries it to the
// step's turns. unsupported: why a launch cannot take it (a resume of another session than the job's,
// a fresh MR text turn, a review session that resumes or whose effort its agent does not know);
// undefined for a step that is no agent's.
import type { Config } from '../config.js';
import type { Job } from '../jobs.js';
import { resolveWorkflowEffort, resolveWorkflowSession } from '../workflow-agent.js';
import { PROVIDERS, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { place } from '../workflow-graph.js';
import { CLAUDE_EFFORTS, CODEX_EFFORTS, isGroup } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { stepHandler } from './workflow-dispatch-adapters.js';

// The action handlers of the Implementer's turns (its session).
const IMPLEMENTER_HANDLERS: readonly string[] = ['implement', 'fix', 'mr_text'];

// The failed attempts of the step that escalate counts: its completed ones while its last result is a
// failure or findings, else 0. An active attempt does not count, nor an interrupted one.
export function failedAttempts(checkpoint: Pick<WorkflowCheckpointV1, 'attempts' | 'results'>, stepId: string): number {
  return ['fail', 'findings'].includes(checkpoint.results[stepId]?.status ?? '')
    ? Object.values(checkpoint.attempts).filter((attempt) => attempt.stepId === stepId && attempt.disposition === 'completed').length : 0;
}

// The step's session and effort (the header). owned: the Implementer session this run's scratch owns
// (null: none), whose reference alone is available; undefined: not asked.
export function resolveAgent(config: Pick<Config, 'reviewEffort' | 'codexEffort'>, job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, stepId: string, owned?: string | null): { effort: string | undefined; fresh: boolean; unsupported?: string } | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const executors = workflow.bindings.executors ?? {};
  const actions = workflow.bindings.actions ?? {};
  if (node === undefined || isGroup(node) || !Object.hasOwn(executors, node.executor) || !Object.hasOwn(actions, node.action)) {
    return undefined;
  }
  const executor = executors[node.executor]!;
  const action = actions[node.action]!;
  const executorOf = (id: string): string => {
    const source = place(workflow.flow).find((placed) => placed.node.id === id)?.node;
    return source === undefined || isGroup(source) ? '' : source.executor;
  };
  // The Implementer's turns share the job's session: for one that resumes implement, what any implement or fix step left counts as implement's.
  const shared = ['fix', 'mr_text'].includes(action.handler) && typeof node.session === 'object' && node.session.resume === 'implement';
  const sourceOf = (id: string): string => (shared && ['implement', 'fix'].includes(stepHandler(workflow, id) ?? '') ? 'implement' : id);
  const references = PROVIDERS.flatMap((provider) => Object.entries(checkpoint.sessions[provider] ?? {}).map(([id, saved]) => [sourceOf(id), saved, provider] as const))
    .sort(([, a], [, b]) => a.attempt.localeCompare(b.attempt))
    .map(([sourceStepId, saved, provider]) => ({ sourceStepId, executorId: executorOf(sourceStepId), reference: saved.reference, available: owned === undefined || (provider === 'claude' && saved.reference === owned) }));
  const session = resolveWorkflowSession(node, executor, action, job.fix_session, references);
  if (session === undefined) {
    return undefined;
  }
  const resolvedSession = session.kind === 'resume' ? session.reference : undefined;
  if (IMPLEMENTER_HANDLERS.includes(action.handler)) {
    // An Implementer turn resumes the job's own session, or (a Fix) starts fresh; its effort is turnModel's (the header).
    if (resolvedSession !== undefined && resolvedSession !== job.session_id) {
      return { effort: undefined, fresh: false, unsupported: `the step ${stepId} resumes another session than the job's own` };
    }
    if (resolvedSession === undefined && action.handler === 'mr_text') {
      return { effort: undefined, fresh: false, unsupported: `the step ${stepId} starts a fresh session, which the MR text turn does not take` };
    }
    return { effort: undefined, fresh: resolvedSession === undefined && action.handler === 'fix' };
  }
  // A review session (the review, the gate, the simplification pass, the last review) always starts
  // fresh and takes its effort.
  if (resolvedSession !== undefined) {
    return { effort: undefined, fresh: true, unsupported: `the step ${stepId} resumes a session, which a review session does not take` };
  }
  const codex = action.handler === 'codex_gate';
  const effort = resolveWorkflowEffort(node, executor, codex ? config.codexEffort : config.reviewEffort, failedAttempts(checkpoint, stepId));
  if (effort !== undefined && !(codex ? CODEX_EFFORTS : CLAUDE_EFFORTS).some((known) => known === effort)) {
    return { effort: undefined, fresh: true, unsupported: `the step ${stepId} sets the effort ${effort}, which its review session does not take` };
  }
  return { effort, fresh: true };
}
