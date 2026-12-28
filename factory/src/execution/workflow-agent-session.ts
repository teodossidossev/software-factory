// Resolve session reuse and review effort for workflow agent steps.
// The Implementer gets its effort separately from turnModel.
import type { Config } from '../config.js';
import type { Job } from '../jobs.js';
import { codexReads, resolveWorkflowEffort, resolveWorkflowSession, stepExecutor } from '../workflow-agent.js';
import { PROVIDERS, type WorkflowCheckpointV1 } from '../workflow-checkpoint-schema.js';
import { place } from '../workflow-graph.js';
import { CLAUDE_EFFORTS, CODEX_EFFORTS, isGroup } from '../workflow-schema.js';
import type { EffectiveWorkflow } from '../workflow.js';
import { stepHandler } from './workflow-dispatch-adapters.js';

const IMPLEMENTER_HANDLERS: readonly string[] = ['implement', 'fix', 'mr_text'];

// Count completed attempts only while the latest result is a failure or findings. A visit that ended
// in a judgement did its work, so it neither counts nor raises the effort of the next one.
export function failedAttempts({ attempts, results }: Pick<WorkflowCheckpointV1, 'attempts' | 'results'>, stepId: string): number {
  const latest = results[stepId];
  if (latest === undefined || !['fail', 'findings'].includes(latest.status) || attempts[latest.attempt]?.judged === true) {
    return 0;
  }
  return Object.values(attempts).filter((attempt) => attempt.stepId === stepId && attempt.disposition === 'completed' && attempt.judged !== true).length;
}

// Omit owned to skip checking session ownership. Null means scratch owns no session.
// An unsupported launch returns its reason. A step without an agent returns undefined.
export function resolveAgent(config: Pick<Config, 'reviewEffort' | 'codexEffort'>, job: Job, workflow: EffectiveWorkflow, checkpoint: WorkflowCheckpointV1, stepId: string, owned?: string | null): { effort: string | undefined; fresh: boolean; unsupported?: string } | undefined {
  const node = place(workflow.flow).find((placed) => placed.node.id === stepId)?.node;
  const actions = workflow.bindings.actions ?? {};
  const executor = node === undefined || isGroup(node) ? undefined : stepExecutor(workflow.bindings, node);
  if (node === undefined || isGroup(node) || executor === undefined || !Object.hasOwn(actions, node.action)) {
    return undefined;
  }
  const action = actions[node.action]!;
  const executorOf = (id: string): string => {
    const source = place(workflow.flow).find((placed) => placed.node.id === id)?.node;
    return source === undefined || isGroup(source) ? '' : source.executor;
  };
  // A Fix or MR text turn resuming implement can use the latest Implement or Fix session
  // regardless of the source step ID.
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
    if (resolvedSession !== undefined && resolvedSession !== job.session_id) {
      return { effort: undefined, fresh: false, unsupported: `the step ${stepId} resumes another session than the job's own` };
    }
    if (resolvedSession === undefined && action.handler === 'mr_text') {
      return { effort: undefined, fresh: false, unsupported: `the step ${stepId} starts a fresh session, which the MR text turn does not take` };
    }
    return { effort: undefined, fresh: resolvedSession === undefined && action.handler === 'fix' };
  }
  if (resolvedSession !== undefined) {
    return { effort: undefined, fresh: true, unsupported: `the step ${stepId} resumes a session, which a review session does not take` };
  }
  const codex = action.handler === 'codex_gate' || codexReads(workflow.bindings, node);
  const effort = resolveWorkflowEffort(node, executor, codex ? config.codexEffort : config.reviewEffort, failedAttempts(checkpoint, stepId));
  if (effort !== undefined && !(codex ? CODEX_EFFORTS : CLAUDE_EFFORTS).some((known) => known === effort)) {
    return { effort: undefined, fresh: true, unsupported: `the step ${stepId} sets the effort ${effort}, which its review session does not take` };
  }
  return { effort, fresh: true };
}
