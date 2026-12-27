// Codex reads the Task as a primary or supplemental checker and can revise it.
// Checks use the read-only wrapper when enabled. Revisions require it.
import { mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as z from 'zod/v4';
import type { CodexEffort, Gate } from './config.js';
import { ownerOf } from './conversation.js';
import { answerQuestion, askQuestion, type CoordinatorState, MAX_QUESTION_CHARS, readCoordinator } from './coordinator.js';
import { FactoryError } from './errors.js';
import { plural } from './queue-plan.js';
import { codexHome, type CodexRunSettings, codexRunSettings, type CodexTask, findBwrap, GATE_SANDBOX_UNAVAILABLE, noTokens, redactedGateOutcome, runCodex, strictSchema } from './gate.js';
import type { GateTokens } from './jobs.js';
import { listSkills, type SkillBlocks, type SkillList } from './planning-skills.js';
import { Redactor } from './redact.js';
import type { Workspace } from './registry.js';
import { issues, SEVERITIES, type Severity } from './review.js';
import { gateWrapper, type PathDenials, pathDenials } from './sandbox-denials.js';
import { factoryTokens } from './secrets.js';
import { requestFile } from './setup.js';
import { guardJiraWrite } from './jira-plan.js';
import { SKILL_BLOCKS_LINE, type SkillNames } from './skills.js';
import { checkTaskContent, TASK_DIR, taskSha256, type TicketRef, withFrontMatterOf } from './task-file.js';
import type { CheckFinding, CheckOutput, CheckRecord } from './task-check.js';
import { type RecordedKind, TicketHistory } from './ticket-history.js';

// A missing executor means Codex here. A null model means unknown.
// Skill names, when present, belong to this check's own list.
export interface CodexCheck<T extends CheckOutput = CheckOutput> extends Partial<Omit<CodexRunSettings, 'model'>>, SkillNames {
  executor?: 'codex';
  reason: string;
  status: 'checked' | 'failed';
  output: T | null;
  error: string | null;
  model: string | null;
  tokens: GateTokens;
  started_at: string;
  ended_at: string;
}

export interface CodexCheckSettings {
  gate: Gate;
  model: string | undefined;
  // Omitted effort uses Codex's config.
  effort?: CodexEffort | undefined;
  timeoutMs: number;
  maxTokens: number;
  // Policy overrides are recorded as overlay.
  overlay?: { model?: true; effort?: true };
  skills?: SkillList;
}

export interface CodexCheckRun<T extends CheckOutput = CheckOutput> {
  workspace: Workspace;
  root: string;
  // Absolute paths to the copied images.
  images: readonly string[];
  stateDir: string;
  worktreeRoot: string;
  configDir: string;
  sandbox: boolean;
  signal: AbortSignal;
  reason: string;
  // The caller supplies the schema to avoid a runtime import cycle.
  schema: Record<string, unknown>;
  output: z.ZodType<T>;
  // Omitted role means supplemental.
  role?: 'primary' | 'supplemental';
  // Called on the runner's spawn event.
  onSpawn?: () => void;
}

export const BOTH_REASON = 'the workspace\'s plan check runs both Claude and Codex';

// Stored in the codex directory beside the check worktree.
export const CODEX_CHECK_SCHEMA_FILE = 'codex-check-schema.json';
export const CODEX_CHECK_OUTPUT_FILE = 'codex-check-output.json';
// Keep this sentence in sync with the second line of checkPrompt.
export const CHECK_TOOLS_SENTENCE = 'Your tools are Read, Grep and Glob, inside this directory only; nothing else is available.';
export const CODEX_TOOLS_SENTENCE = 'You work read-only: you may run read-only commands inside this directory (`rg`, `git log`, `git show`, reading files); do not leave it, and do not read credentials (`.env*` files, keys, `~/.ssh`, `~/.config`). Answer with JSON matching the output schema: paraphrase, findings, files and verdict.';

function withoutMinLength(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(withoutMinLength);
  }
  if (schema === null || typeof schema !== 'object') {
    return schema;
  }
  return Object.fromEntries(Object.entries(schema).filter(([key]) => key !== 'minLength').map(([key, value]) => [key, withoutMinLength(value)]));
}

// Omit minLength from the schema sent to Codex. The local parser rejects an empty paraphrase.
export function codexCheckSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return withoutMinLength(strictSchema(schema)) as Record<string, unknown>;
}

// Replace only the tools line so quoted text elsewhere stays intact.
export function codexCheckPrompt(prompt: string): string {
  const lines = prompt.split('\n');
  if (lines.length > 1) {
    lines[1] = lines[1]!.replace(CHECK_TOOLS_SENTENCE, CODEX_TOOLS_SENTENCE);
  }
  return lines.join('\n');
}

const PAGE_REASON = 'you wrote it on the ticket\'s page';
export const REVISED_REASON = 'the factory revised the plan';
// Skip events that only recorded the text. A null reason marks a ChatGPT write that skips Codex.
const WRITTEN_BY: Partial<Record<RecordedKind, string | null>> = {
  created: PAGE_REASON,
  written: null,
  edited: PAGE_REASON,
  fix_added: 'the factory added a Fix section to it',
  revised: REVISED_REASON,
};
export const CLAUDE_CODE_REASON = 'the ticket\'s planner is Claude Code';
export const OUTSIDE_REASON = 'it was written outside the factory\'s tools (an editor or a session\'s file tools)';

// Claude Code ownership takes precedence over write history.
// Owner or history reads never throw here. Check text with no matching write event.
export async function codexCheckDue(stateDir: string, workspace: string, ticket: string, task: string): Promise<{ due: true; reason: string } | { due: false }> {
  const owner = await readFile(requestFile(stateDir, workspace, ticket, 'owner'), 'utf8').catch(() => null);
  if (ownerOf(owner) === 'claude_code') {
    return { due: true, reason: CLAUDE_CODE_REASON };
  }
  const sha256 = taskSha256(task);
  const events = await new TicketHistory(stateDir).read(workspace, ticket).catch(() => []);
  const last = events.filter((event) => WRITTEN_BY[event.kind] !== undefined && event.sha256 === sha256).at(-1);
  if (last === undefined) {
    return { due: true, reason: OUTSIDE_REASON };
  }
  const reason = WRITTEN_BY[last.kind];
  return typeof reason === 'string' ? { due: true, reason } : { due: false };
}

export function withTaskFolderHidden(denials: PathDenials, ...checkouts: string[]): PathDenials {
  return { ...denials, sandbox: { ...denials.sandbox, denyRead: [...denials.sandbox.denyRead, ...checkouts.map((checkout) => join(checkout, TASK_DIR))] } };
}

export interface ReadOnlyWrapperRun {
  workspace: Workspace;
  root: string;
  dir: string;
  images: readonly string[];
  codexPath: string;
  stateDir: string;
  worktreeRoot: string;
  configDir: string;
}

// Hide both checkouts' Task folders so Codex cannot read unrelated plans.
// Mount the supplied image copies read-only. Errors building the path denials propagate.
export async function readOnlyCodexWrapper(run: ReadOnlyWrapperRun): Promise<string[]> {
  const denials = await pathDenials({
    session: 'job', workspace: run.workspace.name, checkout: run.workspace.workCheckout, worktree: run.root,
    stateDir: run.stateDir, worktreeRoot: run.worktreeRoot, configDir: run.configDir,
  });
  return gateWrapper(withTaskFolderHidden(denials, run.workspace.workCheckout, run.root), {
    worktree: run.root, codexPath: run.codexPath, codexHome: codexHome(), iterationDir: run.dir, images: run.images, tmp: tmpdir(),
  });
}

// The caller settles the redacted output. A failed supplemental check leaves
// the verdict to the primary check.
// Setup and runner failures return a failed part with an error.
export async function runCodexCheck<T extends CheckOutput>(prompt: string, settings: CodexCheckSettings, run: CodexCheckRun<T>): Promise<CodexCheck<T>> {
  const read: CodexRunSettings = await codexRunSettings({ model: settings.model, effort: settings.effort });
  const resolved: CodexRunSettings = {
    ...read, ...(settings.overlay?.model === true ? { model_source: 'overlay' } : {}), ...(settings.overlay?.effort === true ? { reasoning_effort_source: 'overlay' } : {}),
  };
  const part = (fields: Pick<CodexCheck<T>, 'status' | 'output' | 'error' | 'tokens' | 'started_at' | 'ended_at'>): CodexCheck<T> => ({ executor: 'codex', reason: run.reason, ...fields, ...resolved });
  const failedNow = (error: string): CodexCheck<T> => {
    const at = new Date().toISOString();
    return part({ status: 'failed', output: null, error, tokens: noTokens(), started_at: at, ended_at: at });
  };
  const { gate } = settings;
  if (!gate.on) {
    return failedNow(run.role === 'primary' ? `Codex is not available (${gate.reason}).` : `Codex is not available (${gate.reason}); the Claude check decides alone.`);
  }
  const dir = join(dirname(run.root), 'codex');
  let wrapper: string[] | undefined;
  try {
    await mkdir(dir, { mode: 0o700 });
    if (run.sandbox) {
      wrapper = await readOnlyCodexWrapper({
        workspace: run.workspace, root: run.root, dir, images: run.images, codexPath: gate.codexPath,
        stateDir: run.stateDir, worktreeRoot: run.worktreeRoot, configDir: run.configDir,
      });
    }
  } catch (error) {
    return failedNow(`The Codex check could not start: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000));
  }
  const task: CodexTask<T> = {
    noun: 'Codex check',
    schema: codexCheckSchema(run.schema),
    schemaFile: CODEX_CHECK_SCHEMA_FILE,
    outputFile: CODEX_CHECK_OUTPUT_FILE,
    parse: (json) => {
      const parsed = run.output.safeParse(json);
      return parsed.success ? { ok: true, output: parsed.data } : { ok: false, message: `Codex returned an invalid output: ${issues(parsed.error)}` };
    },
  };
  try {
    const raw = await runCodex(codexCheckPrompt(prompt), {
      codexPath: gate.codexPath, cwd: run.root, dir, model: settings.model, effort: settings.effort, timeoutMs: settings.timeoutMs, signal: run.signal, images: run.images, wrapper, bwrapPath: findBwrap(),
      ...(run.onSpawn !== undefined ? { onSpawn: run.onSpawn } : {}),
    }, task);
    const outcome = redactedGateOutcome(raw, new Redactor({ cwd: run.root, secrets: await factoryTokens({ stateDir: run.stateDir }) }));
    const times = { tokens: outcome.tokens, started_at: outcome.startedAt, ended_at: outcome.endedAt };
    if (!outcome.ok) {
      return part({ status: 'failed', output: null, error: outcome.message, ...times });
    }
    const used = outcome.tokens.input + outcome.tokens.output;
    if (used > settings.maxTokens) {
      return part({ status: 'failed', output: null, error: `Codex used ${used} tokens, over SF_GATE_MAX_TOKENS (${settings.maxTokens}); its findings are not applied.`, ...times });
    }
    return part({ status: 'checked', output: outcome.output, error: null, ...times });
  } catch (error) {
    return failedNow(`The Codex check failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000));
  }
}

export function codexCheckLines(codex: CodexCheck | undefined): string[] {
  if (codex === undefined) {
    return [];
  }
  const lines = ['', `Codex check (${codex.reason}), model ${codex.model ?? 'unknown'}, ${codex.tokens.input + codex.tokens.output} tokens`];
  if (codex.status === 'failed' || codex.output === null) {
    return [...lines, `Codex check failed: ${codex.error ?? 'unknown error'} (it does not hold the plan)`];
  }
  lines.push('Codex findings:');
  for (const severity of SEVERITIES) {
    const items = codex.output.findings.filter((item) => item.severity === severity);
    lines.push(`  ${severity} (${items.length})${items.length === 0 ? ': none' : ':'}`);
    for (const item of items) {
      lines.push(`    - [${item.kind}] ${item.where}: ${item.problem} Expected: ${item.expected}`);
    }
  }
  lines.push(`Codex verdict: ${codex.output.verdict === 'ready' ? 'ready' : 'not ready'}`);
  return lines;
}

export type Checker = 'claude' | 'codex';

export interface RevisionFinding extends CheckFinding {
  checkers: Checker[];
}

const SEVERITY_RANK: Record<Severity, number> = { nit: 0, major: 1, blocker: 2 };

// Keep the first wording and the highest severity for findings with the same kind,
// location and problem. A missing primary executor means Claude.
export function revisionFindings(record: Pick<CheckRecord, 'output' | 'codex'> & Partial<Pick<CheckRecord, 'executor'>>): RevisionFinding[] {
  const result: RevisionFinding[] = [];
  const add = (item: CheckFinding, checker: Checker): void => {
    const same = result.find((other) => other.kind === item.kind && other.where === item.where && other.problem === item.problem);
    if (same === undefined) {
      result.push({ kind: item.kind, severity: item.severity, where: item.where, problem: item.problem, expected: item.expected, checkers: [checker] });
      return;
    }
    if (SEVERITY_RANK[item.severity] > SEVERITY_RANK[same.severity]) {
      same.severity = item.severity;
    }
    if (!same.checkers.includes(checker)) {
      same.checkers.push(checker);
    }
  };
  (record.output?.findings ?? []).forEach((item) => add(item, record.executor ?? 'claude'));
  (record.codex?.output?.findings ?? []).forEach((item) => add(item, 'codex'));
  return result;
}

export function combinedCounts(record: Pick<CheckRecord, 'output' | 'codex'> & Partial<Pick<CheckRecord, 'executor'>>): Record<Severity, number> {
  const counts: Record<Severity, number> = { blocker: 0, major: 0, nit: 0 };
  revisionFindings(record).forEach((item) => (counts[item.severity] += 1));
  return counts;
}

const CHECKER_NAMES: Record<Checker, string> = { claude: 'the Claude check', codex: 'the Codex check' };
export const REVISION_TOOLS_SENTENCE = 'You work read-only: you may run read-only commands inside this directory, the repository at the commit the check read (`rg`, `git log`, `git show`, reading files); do not leave it, and do not read credentials (`.env*` files, keys, `~/.ssh`, `~/.config`).';

export function revisionPrompt(ticket: string, task: string, findings: readonly RevisionFinding[], skills = ''): string {
  return [
    `You revise the Task file of ticket ${ticket} so that an Implementer, or the steps of its workflow where it has none, can carry it out without a design decision of their own: the findings below come from its plan check (the Claude check and the Codex check).`,
    REVISION_TOOLS_SENTENCE,
    '',
    'Rules:',
    '- Make targeted edits that resolve the findings; keep every other line of the Task as it is.',
    '- Keep the front matter (the leading block between the --- lines) as it is: the factory keeps the saved one byte for byte.',
    '- Refer to the repository\'s files by repository-relative paths only, never by an absolute path or a path outside the repository.',
    '- Comply with the repository\'s architecture decision records (ADRs) and with every decision the Task quotes: never drop, weaken or reword a quoted decision, an approval, a waiver or a grant. Keep every line of a decisions section, and every list item or paragraph that holds a quotation or names an approval, a waiver or a grant, exactly as it is (add lines instead): a revision that changes one is refused.',
    '- A finding that needs a decision only the user can make stays as it is: do not decide it, and add no requirement of your own.',
    '- Answer with JSON matching the output schema: one string, task, holding the full text of the revised Task file.',
    '',
    ...(skills === '' ? [] : [SKILL_BLOCKS_LINE, skills, '']),
    'Findings:',
    ...(findings.length === 0 ? ['(none)'] : findings.map((item, index) =>
      `${index + 1}. [${item.severity}] [${item.kind}] ${item.where}: ${item.problem} Expected: ${item.expected} (found by ${item.checkers.map((name) => CHECKER_NAMES[name]).join(' and ')})`)),
    '',
    `The Task file (${TASK_DIR}/${ticket}.md):`,
    '<task>',
    task,
    '</task>',
  ].join('\n');
}

// Protect decisions sections and whole list items or paragraphs containing
// a quote of at least three characters or an approval, waiver or grant word.
const QUOTATION = /“[^”]{3,}”|"[^"]{3,}"/;
const PERMISSION = /\b(?:approv|waiv|grant)\w*/i;
const HEADING = /^(#{1,6})\s/;
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s/;
export function protectedLines(task: string): string[] {
  const all = task.split(/\r?\n/);
  const close = all[0] === '---' ? all.indexOf('---', 1) : -1;
  const lines = all.slice(close + 1).map((line) => line.trim());
  const kept = new Set<number>();
  let unit: number[] = [];
  const flush = (): void => {
    const text = unit.map((index) => lines[index]).join('\n');
    if (QUOTATION.test(text) || PERMISSION.test(text)) {
      unit.forEach((index) => kept.add(index));
    }
    unit = [];
  };
  let decisions: number | undefined;
  for (const [index, line] of lines.entries()) {
    const heading = HEADING.exec(line);
    if (heading !== null) {
      flush();
      const level = heading[1]!.length;
      if (decisions !== undefined && level <= decisions) {
        decisions = undefined;
      }
      if (decisions === undefined && /decision/i.test(line)) {
        decisions = level;
      }
    } else if (line === '') {
      flush();
    } else {
      if (LIST_ITEM.test(line)) {
        flush();
      }
      unit.push(index);
    }
    if (decisions !== undefined && line !== '') {
      kept.add(index);
    }
  }
  flush();
  return lines.filter((_, index) => kept.has(index));
}

// Match trimmed lines anywhere in the output. Order and repetition do not matter.
export function droppedProtected(input: string, output: string): string[] {
  const kept = new Set(output.split(/\r?\n/).map((line) => line.trim()));
  return protectedLines(input).filter((line) => !kept.has(line));
}

export const REVISION_SCHEMA: Record<string, unknown> = { type: 'object', properties: { task: { type: 'string' } }, required: ['task'], additionalProperties: false };
export const revisionOutput = z.strictObject({ task: z.string() });
export const REVISION_SCHEMA_FILE = 'revision-schema.json';
export const REVISION_OUTPUT_FILE = 'revision-output.json';
const REVISION_TASK: CodexTask<z.infer<typeof revisionOutput>> = {
  noun: 'plan revision', schema: REVISION_SCHEMA, schemaFile: REVISION_SCHEMA_FILE, outputFile: REVISION_OUTPUT_FILE,
  parse: (json) => {
    const parsed = revisionOutput.safeParse(json);
    return parsed.success ? { ok: true, output: parsed.data } : { ok: false, message: `Codex returned an invalid revision: ${issues(parsed.error)}` };
  },
};

// The checkout is at the checked commit. Image paths are absolute.
export interface RevisionCheckout {
  root: string;
  images: string[];
  remove: () => Promise<void>;
}

export interface RevisionRun {
  workspace: Workspace;
  ticket: string;
  task: string;
  findings: RevisionFinding[];
  stateDir: string;
  worktreeRoot: string;
  configDir: string;
  sandbox: boolean;
  signal: AbortSignal;
  prepare: () => Promise<RevisionCheckout>;
}

// Sandbox failures and cancellations do not count as revision rounds.
// Skill names can be recorded even if Codex did not spawn.
export type RevisionOutcome = { names?: SkillNames } & (
  | { ok: true; task: string; tokens: GateTokens }
  | { ok: false; kind: 'failed' | 'sandbox' | 'cancelled'; error: string; tokens: GateTokens }
);

export interface RevisionRunDeps {
  runCodex?: typeof runCodex;
  findBwrap?: () => string | undefined;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// Require bubblewrap before preparing a checkout. Once prepared, always attempt
// cleanup, including on cancellation.
// Setup and run errors return a redacted failure.
export async function runRevision(run: RevisionRun, settings: CodexCheckSettings, deps: RevisionRunDeps = {}): Promise<RevisionOutcome> {
  const quiet = new Redactor({ cwd: run.workspace.workCheckout, secrets: await factoryTokens({ stateDir: run.stateDir }).catch(() => []) });
  let sent: { names?: SkillNames } = {};
  const fail = (kind: 'failed' | 'sandbox' | 'cancelled', error: string, tokens: GateTokens = noTokens()): RevisionOutcome => ({ ok: false, kind, error: quiet.freeText(error).slice(0, 1000), tokens, ...sent });
  const cancelled = (tokens?: GateTokens): RevisionOutcome => fail('cancelled', 'The plan revision was cancelled.', tokens);
  if (run.signal.aborted) {
    return cancelled();
  }
  if (!settings.gate.on) {
    return fail('failed', `Codex is not available (${settings.gate.reason}).`);
  }
  if (!run.sandbox) {
    return fail('sandbox', 'The plan revision runs only inside the read-only sandbox, and SF_SANDBOX is off.');
  }
  const bwrapPath = (deps.findBwrap ?? findBwrap)();
  if (bwrapPath === undefined) {
    return fail('sandbox', 'The plan revision runs only inside bubblewrap, and there is no bwrap on PATH.');
  }
  let skills: SkillBlocks | undefined;
  if (settings.skills !== undefined) {
    const listed = await listSkills(settings.skills).catch((error: unknown) => ({ error: `The plan revision could not read its skills: ${errorText(error)}` }));
    if ('error' in listed) {
      return fail('failed', listed.error);
    }
    skills = listed;
  }
  let checkout: RevisionCheckout;
  try {
    checkout = await run.prepare();
  } catch (error) {
    return fail('failed', quiet.failure(`The plan revision could not prepare its checkout: ${errorText(error)}`));
  }
  try {
    const dir = join(dirname(checkout.root), 'codex');
    await mkdir(dir, { mode: 0o700 });
    let wrapper: string[];
    try {
      wrapper = await readOnlyCodexWrapper({
        workspace: run.workspace, root: checkout.root, dir, images: checkout.images, codexPath: settings.gate.codexPath,
        stateDir: run.stateDir, worktreeRoot: run.worktreeRoot, configDir: run.configDir,
      });
    } catch (error) {
      return fail('failed', quiet.failure(`The plan revision could not build its sandbox: ${errorText(error)}`));
    }
    if (run.signal.aborted) {
      return cancelled();
    }
    const outcome = await (deps.runCodex ?? runCodex)(revisionPrompt(run.ticket, run.task, run.findings, skills?.text), {
      codexPath: settings.gate.codexPath, cwd: checkout.root, dir, model: settings.model, effort: settings.effort, timeoutMs: settings.timeoutMs,
      signal: run.signal, images: checkout.images, wrapper, bwrapPath,
    }, REVISION_TASK);
    if (skills !== undefined && (outcome.ok || outcome.code !== GATE_SANDBOX_UNAVAILABLE)) {
      sent = { names: skills.names };
    }
    if (run.signal.aborted) {
      return cancelled(outcome.tokens);
    }
    const redactor = new Redactor({ cwd: checkout.root, secrets: await factoryTokens({ stateDir: run.stateDir }) });
    if (!outcome.ok) {
      return outcome.code === GATE_SANDBOX_UNAVAILABLE ? fail('sandbox', outcome.message, outcome.tokens) : fail('failed', redactor.failure(outcome.message), outcome.tokens);
    }
    const used = outcome.tokens.input + outcome.tokens.output;
    if (used > settings.maxTokens) {
      return fail('failed', `Codex used ${used} tokens, over SF_GATE_MAX_TOKENS (${settings.maxTokens}); its revision is not used.`, outcome.tokens);
    }
    let text: string;
    try {
      text = withFrontMatterOf(redactor.freeText(outcome.output.task), run.task);
      // Keep the imported Jira snapshot intact. See ADR 0006, Jira plan protection.
      guardJiraWrite(run.task, text, run.ticket);
      checkTaskContent(run.ticket, text);
    } catch (error) {
      return fail('failed', `The revision is not a usable Task file: ${errorText(error)}`, outcome.tokens);
    }
    const dropped = droppedProtected(run.task, text);
    if (dropped.length > 0) {
      return fail('failed', `The revision drops or changes ${plural(dropped.length, 'protected line')} of the Task (a decision, a quotation, an approval, a waiver or a grant); it is not used.`, outcome.tokens);
    }
    return { ok: true, task: text, tokens: outcome.tokens, ...sent };
  } catch (error) {
    return fail('failed', quiet.failure(`The plan revision failed: ${errorText(error)}`));
  } finally {
    await checkout.remove().catch((error: unknown) => console.error(error));
  }
}

export type QuestionReason =
  | { kind: 'blockers' | 'majors'; rounds: number; findings: readonly RevisionFinding[] }
  | { kind: 'approved'; findings: readonly RevisionFinding[] }
  | { kind: 'failed'; error: string | null }
  | { kind: 'sandbox'; detail: string };

// The question limit counts Unicode code points.
export function capQuestion(text: string): string {
  const chars = [...text.trim()];
  return chars.length <= MAX_QUESTION_CHARS ? chars.join('') : `${chars.slice(0, MAX_QUESTION_CHARS - 1).join('')}…`;
}

const findingLines = (findings: readonly RevisionFinding[]): string[] => findings.filter((item) => item.severity !== 'nit').map((item) => `- [${item.severity}] ${item.where}: ${item.problem}`);

export function revisionQuestion(workspace: string, ticket: string, reason: QuestionReason): string {
  const head = `${workspace}/${ticket}: `;
  switch (reason.kind) {
    case 'blockers':
    case 'majors': {
      const count = reason.findings.filter((item) => item.severity === (reason.kind === 'blockers' ? 'blocker' : 'major')).length;
      const left =`${plural(count, reason.kind === 'blockers' ? 'blocker' : 'major')} left after ${plural(reason.rounds, 'revision')}${reason.kind === 'majors' ? ', and force_majors is off' : ''}`;
      return capQuestion([`${head}the plan still has ${left}. What should the plan say?`, ...findingLines(reason.findings)].join('\n'));
    }
    case 'approved':
      return capQuestion([`${head}you approved this plan, and its check has findings; the factory neither revises nor forces an approved plan. Revise it, or start it anyway?`, ...findingLines(reason.findings)].join('\n'));
    case 'failed':
      return capQuestion(`${head}two plan revisions failed${reason.error === null ? '' : `; the last: ${reason.error}`}. Revise the plan by hand, or fix the cause and edit it to try again.`);
    case 'sandbox':
      return capQuestion(`${head}plan revision needs the sandbox: ${reason.detail} Turn the sandbox on (SF_SANDBOX, bubblewrap), or revise the plan by hand.`);
  }
}

// Answering an already closed question succeeds.
export interface RevisionQuestions {
  ask(text: string, at: Date, about: TicketRef): Promise<string>;
  answer(id: string): Promise<void>;
  // Recover the ID by ticket and ask time, even after the question was answered.
  recover(about: TicketRef, askedAt: string): Promise<string | undefined>;
}

export function recoveredQuestion(state: CoordinatorState, about: TicketRef, askedAt: string): string | undefined {
  const mine = (workspace: string | null | undefined, ticket: string | null | undefined): boolean => workspace === about.workspace && ticket === about.ticket;
  return state.questions.find((entry) => mine(entry.workspace, entry.ticket) && entry.at === askedAt)?.id
    ?? state.answered_questions.find((entry) => mine(entry.workspace, entry.ticket) && entry.asked_at === askedAt)?.id;
}

export function coordinatorQuestions(stateDir: string, configDir?: string): RevisionQuestions {
  return {
    ask: async (text, at, about) => (await askQuestion(stateDir, text, at, { ...about, ...(configDir !== undefined ? { configDir } : {}) })).id,
    answer: async (id) => {
      await answerQuestion(stateDir, id).catch((error: unknown) => {
        if (!(error instanceof FactoryError && error.code === 'unknown_question')) {
          throw error;
        }
      });
    },
    recover: async (about, askedAt) => recoveredQuestion(await readCoordinator(stateDir), about, askedAt),
  };
}
