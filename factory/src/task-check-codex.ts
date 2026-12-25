// The Task check's Codex part: a Task file whose text ChatGPT did not write through write_task (the
// ticket's planner is Claude Code, you wrote it on the ticket's page, the factory added a Fix section
// or revised the plan, or it was written outside the factory's tools) is read by the Codex CLI too, so that a second model
// family checks it, as the Claude check does for a ChatGPT plan (codexCheckDue). Codex gets the Claude
// check's prompt with its tools sentence adapted, in the same check worktree and at the same time,
// through the gate's runner (runCodex, src/gate.ts) with the check's schema in strict form, inside
// the gate's bubblewrap wrapper over a job session's denials with the work checkout's
// .software-factory folder and the check's own hidden too (readOnlyCodexWrapper, which the plan
// revision shares); its model, time limit and token cap are the gate's settings.
// Its answer is redacted as a reviewer's. A Codex that is off, missing, fails, times out, answers
// invalidly or goes over the token cap is a failed part, which holds nothing: the Claude check then
// decides alone. Nothing here throws. That is the default; a workspace's plan check policy
// (src/task-check-settings.ts) may select both checkers whoever wrote the Task (the same part, its
// reason BOTH_REASON), or Codex alone: the same run as the primary check (role primary), its output
// the record's own and a gate that is off a failed check.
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

// The Codex part of a check record (the supplemental check beside Claude's), with the model and
// reasoning effort the run started with and their sources (codexRunSettings, src/gate.ts; overlay:
// the workspace's plan check policy supplied it); model null: unknown. A part written before the
// sources has model only: SF_CODEX_MODEL, or null for Codex's default; an older one has no executor
// (it is codex all the same). skills and skills_omitted: its own, when it or the Claude check beside it
// has a list of skills in the workspace's settings; else both got the same, which the record names.
export interface CodexCheck extends Partial<Omit<CodexRunSettings, 'model'>>, SkillNames {
  executor?: 'codex';
  // Why Codex checked: who wrote the Task file's text (codexCheckDue's reason), or the workspace's
  // choice of both checkers (BOTH_REASON).
  reason: string;
  status: 'checked' | 'failed';
  output: CheckOutput | null;
  error: string | null;
  model: string | null;
  tokens: GateTokens;
  started_at: string;
  ended_at: string;
}

// The Codex check's settings, from the gate's: the executable (or why it is off), SF_CODEX_MODEL,
// SF_CODEX_EFFORT, SF_GATE_TIMEOUT_MS and SF_GATE_MAX_TOKENS.
export interface CodexCheckSettings {
  gate: Gate;
  model: string | undefined;
  // undefined: Codex's own config decides.
  effort?: CodexEffort | undefined;
  timeoutMs: number;
  maxTokens: number;
  // The fields the workspace's plan check policy supplied (withPolicy, src/task-check-settings.ts):
  // their source is overlay.
  overlay?: { model?: true; effort?: true };
  // The run's list of skills (planning.task_check.codex.skills, or the plan revision's own); absent
  // without one: the check has the role task_check's, the revision none.
  skills?: SkillList;
}

// One Codex check's run, beside the Claude check's session.
export interface CodexCheckRun {
  // Its name and work checkout.
  workspace: Workspace;
  // The check's worktree (its check-*/repo).
  root: string;
  // The check's copies of the Task's images, absolute.
  images: readonly string[];
  stateDir: string;
  worktreeRoot: string;
  configDir: string;
  // false with SF_SANDBOX=off: no wrapper.
  sandbox: boolean;
  signal: AbortSignal;
  // Why Codex checks (CodexCheck.reason).
  reason: string;
  // The check's schema (CHECK_SCHEMA, or an estimating one for a primary Codex check) and its zod
  // definition, given by the caller: this module imports only types from src/task-check.ts, which
  // imports it.
  schema: Record<string, unknown>;
  output: z.ZodType<CheckOutput>;
  // primary: the workspace selected Codex alone, and its check is the record's; supplemental (the
  // default): beside the Claude check.
  role?: 'primary' | 'supplemental';
  // Called once Codex's process has spawned.
  onSpawn?: () => void;
}

// Why Codex checks beside Claude when the workspace selects both.
export const BOTH_REASON = 'the workspace\'s plan check runs both Claude and Codex';

// The files of a Codex check run, in the codex folder beside the check's worktree.
export const CODEX_CHECK_SCHEMA_FILE = 'codex-check-schema.json';
export const CODEX_CHECK_OUTPUT_FILE = 'codex-check-output.json';
// The tools sentence of the Claude check's prompt (checkPrompt's second line, src/prompts.ts) and
// the one Codex gets in its place: it has a shell.
export const CHECK_TOOLS_SENTENCE = 'Your tools are Read, Grep and Glob, inside this directory only; nothing else is available.';
export const CODEX_TOOLS_SENTENCE = 'You work read-only: you may run read-only commands inside this directory (`rg`, `git log`, `git show`, reading files); do not leave it, and do not read credentials (`.env*` files, keys, `~/.ssh`, `~/.config`). Answer with JSON matching the output schema: paraphrase, findings, files and verdict.';

// A JSON schema without its minLength keys, at any depth.
function withoutMinLength(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(withoutMinLength);
  }
  if (schema === null || typeof schema !== 'object') {
    return schema;
  }
  return Object.fromEntries(Object.entries(schema).filter(([key]) => key !== 'minLength').map(([key, value]) => [key, withoutMinLength(value)]));
}

// The schema sent with --output-schema: the Claude check's, strict, without minLength (checkOutput
// still refuses an empty paraphrase when the answer is read).
export function codexCheckSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return withoutMinLength(strictSchema(schema)) as Record<string, unknown>;
}

// The Claude check's prompt with the tools sentence of its second line replaced; every other line,
// a quote of either sentence in a rule, a skill or the Task included, as it is.
export function codexCheckPrompt(prompt: string): string {
  const lines = prompt.split('\n');
  if (lines.length > 1) {
    lines[1] = lines[1]!.replace(CHECK_TOOLS_SENTENCE, CODEX_TOOLS_SENTENCE);
  }
  return lines.join('\n');
}

// The kinds of the history's events that write the Task file's text, each with the reason Codex
// checks what it wrote (null: ChatGPT's write_task, no Codex check); queued_by_itself records a text
// the queue took and did not write; revised: the factory's plan revision (src/plan-revision.ts).
const PAGE_REASON = 'you wrote it on the ticket\'s page';
export const REVISED_REASON = 'the factory revised the plan';
const WRITTEN_BY: Partial<Record<RecordedKind, string | null>> = {
  created: PAGE_REASON,
  written: null,
  edited: PAGE_REASON,
  fix_added: 'the factory added a Fix section to it',
  revised: REVISED_REASON,
};
export const CLAUDE_CODE_REASON = 'the ticket\'s planner is Claude Code';
export const OUTSIDE_REASON = 'it was written outside the factory\'s tools (an editor or a session\'s file tools)';

// Whether Codex checks this Task text, and why: due when the ticket's planner (its .owner file) is
// Claude Code; else by the last write event of the ticket's history that left this text: written
// (ChatGPT's write_task) is not due, created or edited (the ticket's page), fix_added and revised are due, and
// a text no event left (written by hand or by a session's file tools) is due. Never throws: an owner
// file or a history that cannot be read counts as none.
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

// The denials with the .software-factory folder of each checkout given (the work checkout's: the
// other Task files, the MR texts; the check's own, should one appear in it) hidden too, as the Claude
// check denies it.
export function withTaskFolderHidden(denials: PathDenials, ...checkouts: string[]): PathDenials {
  return { ...denials, sandbox: { ...denials.sandbox, denyRead: [...denials.sandbox.denyRead, ...checkouts.map((checkout) => join(checkout, TASK_DIR))] } };
}

// What the read-only wrapper of a Codex run in a check's checkout is built from: the workspace (its
// work checkout), the check's worktree (root), the run's folder (dir: its schema and output files),
// the images bound in read-only, the Codex executable and the factory's directories.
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

// The bubblewrap wrapper of a Codex run that only reads a check's checkout (the Codex check and the
// plan revision, src/plan-revision.ts): the gate's wrapper over a job session's denials, with the
// .software-factory folder of the work checkout and of the check's checkout hidden. Throws when the
// denials cannot be built.
export async function readOnlyCodexWrapper(run: ReadOnlyWrapperRun): Promise<string[]> {
  const denials = await pathDenials({
    session: 'job', workspace: run.workspace.name, checkout: run.workspace.workCheckout, worktree: run.root,
    stateDir: run.stateDir, worktreeRoot: run.worktreeRoot, configDir: run.configDir,
  });
  return gateWrapper(withTaskFolderHidden(denials, run.workspace.workCheckout, run.root), {
    worktree: run.root, codexPath: run.codexPath, codexHome: codexHome(), iterationDir: run.dir, images: run.images, tmp: tmpdir(),
  });
}

// Runs the Codex check of one Task check. Never throws: every way it cannot check is a failed part
// with its error, and every part has the model and effort the run started with, a field the
// workspace's policy supplied cited as overlay. The output is redacted and not yet settled (the
// caller settles it). A gate that is off fails it with the gate's reason: a supplemental part leaves
// the Claude check to decide alone, a primary one fails the check.
export async function runCodexCheck(prompt: string, settings: CodexCheckSettings, run: CodexCheckRun): Promise<CodexCheck> {
  const read: CodexRunSettings = await codexRunSettings({ model: settings.model, effort: settings.effort });
  const resolved: CodexRunSettings = {
    ...read, ...(settings.overlay?.model === true ? { model_source: 'overlay' } : {}), ...(settings.overlay?.effort === true ? { reasoning_effort_source: 'overlay' } : {}),
  };
  const part = (fields: Pick<CodexCheck, 'status' | 'output' | 'error' | 'tokens' | 'started_at' | 'ended_at'>): CodexCheck => ({ executor: 'codex', reason: run.reason, ...fields, ...resolved });
  const failedNow = (error: string): CodexCheck => {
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
  const task: CodexTask<CheckOutput> = {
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
    // runCodex never throws; the redactor's token files are read here.
    return failedNow(`The Codex check failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000));
  }
}

// The Codex part as sf check-task prints it, after the Claude check's Files lines; none without one.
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

// ------------------------------------------------------------------ the plan revision's run

// The factory's plan revision (src/plan-revision.ts) runs here too: Codex in a check's checkout at the
// check's commit, inside readOnlyCodexWrapper only, with both checks' findings and the Task text.

// Which check found a finding.
export type Checker = 'claude' | 'codex';

// A finding the revision is given, with the checks that found it.
export interface RevisionFinding extends CheckFinding {
  checkers: Checker[];
}

const SEVERITY_RANK: Record<Severity, number> = { nit: 0, major: 1, blocker: 2 };

// Both outputs of a record combined by kind, where and problem at the highest severity, in the order
// found (the primary check's first: Claude's, or Codex's for a record whose executor is codex; a
// record without one is Claude's), each with the checkers that found it.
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

// The counts every revision decision reads (src/plan-revision.ts): both checks' findings combined at
// the highest severity, so a finding either check calls a blocker is a blocker whatever the other says.
export function combinedCounts(record: Pick<CheckRecord, 'output' | 'codex'> & Partial<Pick<CheckRecord, 'executor'>>): Record<Severity, number> {
  const counts: Record<Severity, number> = { blocker: 0, major: 0, nit: 0 };
  revisionFindings(record).forEach((item) => (counts[item.severity] += 1));
  return counts;
}

const CHECKER_NAMES: Record<Checker, string> = { claude: 'the Claude check', codex: 'the Codex check' };
export const REVISION_TOOLS_SENTENCE = 'You work read-only: you may run read-only commands inside this directory, the repository at the commit the check read (`rg`, `git log`, `git show`, reading files); do not leave it, and do not read credentials (`.env*` files, keys, `~/.ssh`, `~/.config`).';

// The prompt of a revision: the rules, the <skill> blocks of its list (skills; none when empty), both
// checks' findings and the Task text.
export function revisionPrompt(ticket: string, task: string, findings: readonly RevisionFinding[], skills = ''): string {
  return [
    `You revise the Task file of ticket ${ticket} so that an Implementer can build it without a design decision of their own: the findings below come from its plan check (the Claude check and the Codex check).`,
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

// The lines of a Task's body (after its front matter) a revision must keep exactly, trimmed, empty ones
// left out, in their order. The whole rule:
// 1. A decisions section runs from a heading that names decisions to the next heading of the same or a
//    higher level: every line of it, its heading, its subheadings and their lines, is protected.
// 2. A unit is a list item with its continuation lines (up to the next list item, heading or blank line),
//    or a paragraph of consecutive non-blank lines that are neither list items nor headings. Every line
//    of a unit is protected when the unit's joined text holds a quotation (“…” or "…", 3 characters or
//    more inside, across lines too) or names an approval, a waiver or a grant.
// A decision in any other form (no quotation, no permission word, outside a decisions section) is not
// detected. Only the user supersedes the protected text (the Task's decisions); a revision may add lines.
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

// The protected lines of the input (protectedLines) the output does not hold as a line of its own.
export function droppedProtected(input: string, output: string): string[] {
  const kept = new Set(output.split(/\r?\n/).map((line) => line.trim()));
  return protectedLines(input).filter((line) => !kept.has(line));
}

// The answer of a revision: strict JSON with one string, task, and nothing else.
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

// A revision's checkout: the check's worktree at the record's commit (root), the Task's images beside
// it (absolute paths) and its removal.
export interface RevisionCheckout {
  root: string;
  images: string[];
  remove: () => Promise<void>;
}

// One revision's run: the workspace, the ticket, the Task text and the findings, the factory's
// directories, whether the sandbox is on (SF_SANDBOX), its signal, and prepare, which makes its
// checkout (src/plan-revision.ts: checkoutAtCommit with the check's images) and throws when it cannot.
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

// How a revision ended: its text (redacted, the saved front matter kept, valid Task content), or why
// not: failed (a failure), sandbox (none to run in: never launched, nothing counted) or cancelled
// (nothing counted); tokens: what Codex used; names: the skills its session got from its list (absent
// without a list or a session).
export type RevisionOutcome = { names?: SkillNames } & (
  | { ok: true; task: string; tokens: GateTokens }
  | { ok: false; kind: 'failed' | 'sandbox' | 'cancelled'; error: string; tokens: GateTokens }
);

// The parts runRevision uses, replaceable in the tests.
export interface RevisionRunDeps {
  runCodex?: typeof runCodex;
  findBwrap?: () => string | undefined;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// Runs one revision. Never throws: Codex off, no sandbox (SF_SANDBOX off, no bwrap, a platform bwrap
// cannot hold: never launched), a listed skill that is not installed (before the checkout is made), a
// checkout or images that cannot be made, a wrapper that cannot be
// built, a failed or timed-out run, a run over SF_GATE_MAX_TOKENS and an answer that is not a usable
// Task file each end it without a text; the error is redacted. The checkout goes on every way out.
export async function runRevision(run: RevisionRun, settings: CodexCheckSettings, deps: RevisionRunDeps = {}): Promise<RevisionOutcome> {
  // Every error is also cleared of the factory's tokens and the environment's long values (freeText).
  const quiet = new Redactor({ cwd: run.workspace.workCheckout, secrets: await factoryTokens({ stateDir: run.stateDir }).catch(() => []) });
  // The names of the skills the session got, once one was started with a list.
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
      // A Jira plan's snapshot stays as imported: a revision that touches it is not staged.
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

// Why the plan revision asks the user (src/plan-revision.ts), with what the question names.
export type QuestionReason =
  | { kind: 'blockers' | 'majors'; rounds: number; findings: readonly RevisionFinding[] }
  | { kind: 'approved'; findings: readonly RevisionFinding[] }
  | { kind: 'failed'; error: string | null }
  | { kind: 'sandbox'; detail: string };

// A text cut to MAX_QUESTION_CHARS characters, the last one "…" when cut.
export function capQuestion(text: string): string {
  const chars = [...text.trim()];
  return chars.length <= MAX_QUESTION_CHARS ? chars.join('') : `${chars.slice(0, MAX_QUESTION_CHARS - 1).join('')}…`;
}

const findingLines = (findings: readonly RevisionFinding[]): string[] => findings.filter((item) => item.severity !== 'nit').map((item) => `- [${item.severity}] ${item.where}: ${item.problem}`);

// The coordinator question of a held plan: <ws>/<ticket>, why, and what remains.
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

// The coordinator's questions as the plan revision uses them: ask (attributed to the ticket, at the
// time given; answers the id), answer (an id no longer open counts as answered) and recover (the id of
// the ticket's question asked at that time, open or answered).
export interface RevisionQuestions {
  ask(text: string, at: Date, about: TicketRef): Promise<string>;
  answer(id: string): Promise<void>;
  recover(about: TicketRef, askedAt: string): Promise<string | undefined>;
}

// The id of the ticket's question asked at askedAt, among the open questions and the answered receipts.
export function recoveredQuestion(state: CoordinatorState, about: TicketRef, askedAt: string): string | undefined {
  const mine = (workspace: string | null | undefined, ticket: string | null | undefined): boolean => workspace === about.workspace && ticket === about.ticket;
  return state.questions.find((entry) => mine(entry.workspace, entry.ticket) && entry.at === askedAt)?.id
    ?? state.answered_questions.find((entry) => mine(entry.workspace, entry.ticket) && entry.asked_at === askedAt)?.id;
}

// The coordinator's questions of the state directory (sf serve).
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
