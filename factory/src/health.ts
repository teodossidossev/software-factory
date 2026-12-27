// Health checks for sf health and sf serve. The monitor treats off as healthy.
// The timeout lets a pass finish even if a check is still pending.
// Keep tokens and raw host response bodies out of health details.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { DigestStore } from './digest-run.js';
import { digestFollowed, dueSlot } from './digest-schedule.js';
import { type ForgeChoice, withoutHostTokens } from './forge.js';
import { type Job, type JobStore, runningJobs, statesWith } from './jobs.js';
import { localTime } from './local-time.js';
import type { FreeSpace } from './machine-resources.js';
import { healthNotification, type Notification } from './notify.js';
import type { QueueView } from './queue.js';
import { digestSettings, loadRegistry, type Registry } from './registry.js';
import { mcpUrl, type ProbeOutcome } from './server.js';
import { dependencyWord } from './setup-dependencies.js';
import { durationText } from './test-command.js';

export const HEALTH_STATUSES = ['ok', 'recovering', 'down', 'off'] as const;
export type HealthStatus = (typeof HEALTH_STATUSES)[number];

// In the monitor, since changes only with status. In sf health it marks the pass start.
export interface HealthCheck {
  id: HealthId;
  label: string;
  status: HealthStatus;
  detail: string;
  since: string;
}

export interface CheckOutcome {
  status: HealthStatus;
  detail: string;
}

export const HEALTH_CHECKS = [
  { id: 'mcp', label: 'MCP endpoint' },
  { id: 'tunnel', label: 'ChatGPT tunnel' },
  { id: 'tunnel-cli', label: "Tunnel's sf build" },
  { id: 'jobs', label: 'Jobs' },
  { id: 'queue', label: 'Run queue' },
  { id: 'remote', label: 'Remote dashboard' },
  { id: 'logins', label: 'Logins' },
  { id: 'disk', label: 'Disk space' },
  { id: 'sandboxes', label: 'Sandbox leftovers' },
  { id: 'digest', label: 'Morning digest' },
] as const;
export type HealthId = (typeof HEALTH_CHECKS)[number]['id'];

export const CHECK_EVERY_MS = 30_000;
export const LOGINS_EVERY_MS = 60 * 60_000;
export const NOTIFY_AFTER_MS = 3 * 60_000;
export const CHECK_TIMEOUT_MS = 20_000;
export const REQUEST_TIMEOUT_MS = 3_000;
export const COMMAND_TIMEOUT_MS = 10_000;
export const TUNNEL_POLL_MAX_AGE_S = 120;
export const TUNNEL_POLL_METRIC = 'commands_poll_last_successful_timestamp_seconds';
// Allow extra time past SF_TEST_TIMEOUT_MS before reporting a hung test run.
export const TEST_RUN_GRACE_MS = 5 * 60_000;
export const RUNNER_GRACE_MS = 60_000;
export const RUNNER_STATES = statesWith('sandboxed');
// Allow time to create the worktree and collect rules before the runner starts.
export const STARTING_GRACE_MS = 10 * 60_000;
// A parked job needs a runner only after its reset and this grace period.
// With reset_seen, the job is waiting for the user.
export const PARKED_GRACE_MS = 10 * 60_000;
export const EVENTS_TAIL_BYTES = 256 * 1024;
export const QUEUE_STUCK_MS = 10 * 60_000;
export const DISK_MIN_FREE_RATIO = 0.1;
export const DISK_MIN_FREE_BYTES = 5 * 1024 ** 3;
export const DIGEST_GRACE_MS = 30 * 60_000;

const ok = (detail: string): CheckOutcome => ({ status: 'ok', detail });
const down = (detail: string): CheckOutcome => ({ status: 'down', detail });
const off = (detail: string): CheckOutcome => ({ status: 'off', detail });
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// ---------- mcp ----------

// Show the placeholder URL so the probe token stays out of the result.
export async function checkMcp(port: number | undefined, token: string | undefined, probe: (port: number, token: string) => Promise<ProbeOutcome>): Promise<CheckOutcome> {
  if (port === undefined) {
    return down('the MCP port is unknown: SF_PORT is 0 and no sf serve answers on the state directory');
  }
  if (token === undefined) {
    return down('no MCP token yet: start sf serve');
  }
  const outcome = await probe(port, token);
  switch (outcome.result) {
    case 'answers':
      return ok(`answers at ${mcpUrl(port)}`);
    case 'refused':
      return down(`refused the token at ${mcpUrl(port)}`);
    case 'unreachable':
      return down(`does not answer at ${mcpUrl(port)}`);
    case 'unexpected':
      return down(`answered HTTP ${outcome.status} without an MCP result at ${mcpUrl(port)}`);
  }
}

// ---------- tunnel ----------

export type Fetcher = (url: string, timeoutMs: number) => Promise<{ status: number; text: string }>;

export const fetchText: Fetcher = async (url, timeoutMs) => {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  return { status: response.status, text: await response.text() };
};

export function metricValue(text: string, name: string): number | undefined {
  for (const line of text.split('\n')) {
    const match = new RegExp(`^${name}(?:\\{[^}]*\\})?\\s+(\\S+)`).exec(line.trim());
    if (match !== null) {
      const value = Number(match[1]);
      return Number.isFinite(value) ? value : undefined;
    }
  }
  return undefined;
}

// A ready client can have a dead connection to OpenAI. Check its last successful poll too.
export async function checkTunnel(profile: string, address: string, fetcher: Fetcher, nowMs: number): Promise<CheckOutcome> {
  if (!existsSync(profile)) {
    return off(`no tunnel profile (${profile})`);
  }
  const base = `http://${address}`;
  let ready: number;
  try {
    ready = (await fetcher(`${base}/readyz`, REQUEST_TIMEOUT_MS)).status;
  } catch { // If the request fails, report the client down.
    return down(`the tunnel client does not answer at ${base}/readyz, so the age of its last poll of OpenAI is unknown: start it (sf serve starts it with SF_TUNNEL=auto; or npm run tunnel)`);
  }
  let age: number | undefined;
  try {
    const metrics = await fetcher(`${base}/metrics`, REQUEST_TIMEOUT_MS);
    const last = metrics.status === 200 ? metricValue(metrics.text, TUNNEL_POLL_METRIC) : undefined;
    age = last === undefined || last <= 0 ? undefined : Math.max(0, Math.round(nowMs / 1000 - last));
  } catch { // If metrics fail, the age of the last poll is unknown.
    age = undefined;
  }
  const poll = age === undefined ? 'no successful poll of OpenAI reported' : `last poll of OpenAI ${durationText(age * 1000)} ago`;
  if (ready !== 200) {
    return down(`/readyz answers ${ready}; ${poll}: restart the tunnel`);
  }
  if (age === undefined || age > TUNNEL_POLL_MAX_AGE_S) {
    return down(`${poll} (more than ${TUNNEL_POLL_MAX_AGE_S} s): the connection to OpenAI is dead; restart the tunnel, then refresh the plugin in ChatGPT and start a new chat`);
  }
  return ok(`ready; ${poll}`);
}

// ---------- tunnel-cli ----------

async function newestSource(dir: string): Promise<{ path: string; mtimeMs: number } | undefined> {
  let newest: { path: string; mtimeMs: number } | undefined;
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) {
      continue;
    }
    const path = join(entry.parentPath, entry.name);
    const { mtimeMs } = await stat(path);
    if (newest === undefined || mtimeMs > newest.mtimeMs) {
      newest = { path, mtimeMs };
    }
  }
  return newest;
}

// Use dist/src/cli.js as the build marker for the tunnel script's default CLI.
export async function checkTunnelCli(packageRoot: string, script: string): Promise<CheckOutcome> {
  if (!existsSync(script)) {
    return off(`no tunnel script (${script})`);
  }
  const built = join(packageRoot, 'dist', 'src', 'cli.js');
  let builtAt: number;
  try {
    builtAt = (await stat(built)).mtimeMs;
  } catch { // If the build output cannot be read, report it down.
    return down(`${built} is missing: run npm run build in ${packageRoot}`);
  }
  const newest = await newestSource(join(packageRoot, 'src'));
  if (newest !== undefined && newest.mtimeMs > builtAt) {
    return down(`${relative(packageRoot, newest.path)} is newer than dist/src/cli.js: run npm run build in ${packageRoot}`);
  }
  return ok('built from its sources');
}

// ---------- jobs ----------

async function tailLines(path: string, bytes: number): Promise<string[]> {
  let handle;
  try {
    handle = await open(path, 'r');
  } catch { // Treat a missing or unreadable file as empty.
    return [];
  }
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    return length < size ? lines.slice(1) : lines;
  } finally {
    await handle.close();
  }
}

// The test clock starts at tests_started, after any wait for the test lane.
// Use the run ID as the start time if the event has no timestamp.
export async function openTestRun(eventsPath: string): Promise<string | undefined> {
  let started: { run: string; at: string } | undefined;
  for (const line of await tailLines(eventsPath, EVENTS_TAIL_BYTES)) {
    let record: { type?: unknown; run?: unknown; ts?: unknown };
    try {
      record = JSON.parse(line) as typeof record;
    } catch { // Skip invalid JSON, including partial writes.
      continue;
    }
    if (record.type === 'tests_started' && typeof record.run === 'string') {
      started = { run: record.run, at: typeof record.ts === 'string' ? record.ts : record.run };
    } else if (record.type === 'tests' && record.run === started?.run) {
      started = undefined;
    }
  }
  return started?.at;
}

// Undefined means a missing runner is normal for the job's state or grace period.
export function runnerDue(job: Job, nowMs: number): string | undefined {
  const since = nowMs - Date.parse(job.updated_at);
  if (RUNNER_STATES.includes(job.state)) {
    return since > RUNNER_GRACE_MS ? `${job.state} without its runner` : undefined;
  }
  if (job.state === 'starting') {
    return since > STARTING_GRACE_MS ? `starting for ${durationText(since)} without a runner` : undefined;
  }
  if (job.state === 'waiting_limit' && job.limit?.reset_seen !== true) {
    const reset = Date.parse(job.limit?.resets_at ?? job.updated_at);
    return nowMs - reset > PARKED_GRACE_MS ? `parked on a usage limit that reset ${durationText(nowMs - reset)} ago, and no runner resumed it` : undefined;
  }
  return undefined;
}

export interface JobsCheckOptions {
  jobs: Pick<JobStore, 'list' | 'eventsPath'>;
  testTimeoutMs: number;
  // Check the owner of runner.pid.
  runnerAlive(job: Job): Promise<boolean>;
  nowMs: number;
}

export async function checkJobs(options: JobsCheckOptions): Promise<CheckOutcome> {
  const problems: string[] = [];
  const jobs = await options.jobs.list();
  for (const job of jobs) {
    const name = `${job.workspace}/${job.ticket}`;
    if (job.state === 'preparing_mr') {
      const run = await openTestRun(options.jobs.eventsPath(job.workspace, job.ticket));
      const ran = run === undefined ? 0 : options.nowMs - Date.parse(run);
      if (ran > options.testTimeoutMs + TEST_RUN_GRACE_MS) {
        problems.push(`${name}: its test run has run ${durationText(ran)} (limit ${durationText(options.testTimeoutMs)})`);
      }
    }
    const due = runnerDue(job, options.nowMs);
    if (due !== undefined && !(await options.runnerAlive(job))) {
      problems.push(`${name}: ${due}`);
    }
  }
  if (problems.length > 0) {
    return down(problems.join('; '));
  }
  const running = runningJobs(jobs).length;
  return ok(running === 0 ? 'no job runs' : `${running} running, each with its runner`);
}

// ---------- queue ----------

export interface QueueFacts {
  view: Pick<QueueView, 'held' | 'limit_hold' | 'running' | 'entries' | 'resource_blocked' | 'next_text'>;
  lastStart: string | undefined;
  newestJob: string | undefined;
}

function waitReason(row: QueueView['entries'][number]): string {
  if (row.retry !== null) {
    return `start failed (${row.retry.code}); next try ${localTime(row.retry.at)?.slice(11, 16) ?? row.retry.at}`;
  }
  if (row.plan_reason !== null) {
    return row.plan_reason;
  }
  if (row.waits_for.length > 0) {
    return `waits for ${row.waits_for.map((dependency) => `${dependency.ticket} (${dependencyWord(dependency.state)})`).join(', ')}`;
  }
  return 'nothing holds it, yet it did not start';
}

// Skip tickets whose retry is pending. Count starts by hand as queue activity.
export function checkQueue(facts: QueueFacts, nowMs: number): CheckOutcome {
  const { view } = facts;
  if (view.entries.length === 0) {
    return ok('empty');
  }
  if (view.held || view.limit_hold !== null) {
    return ok(`held with ${view.entries.length} queued`);
  }
  if (view.running > 0) {
    return ok(`${view.entries.length} queued, ${view.running} running`);
  }
  const waiting = view.entries.filter((entry) => entry.retry === null);
  if (waiting.length === 0) {
    const first = view.entries[0]!;
    return ok(`${view.entries.length} queued, each waiting for a next try; the head ${first.workspace}/${first.ticket}: ${waitReason(first)}`);
  }
  const queuedSince = Math.min(...waiting.map((entry) => Date.parse(entry.queued_at)));
  const since = Math.max(queuedSince, ...[facts.lastStart, facts.newestJob].filter((mark): mark is string => mark !== undefined).map(Date.parse));
  const head = waiting[0]!;
  const resource = view.resource_blocked === true && view.next_text !== undefined ? view.next_text : undefined;
  if (nowMs - since > QUEUE_STUCK_MS) {
    return down(`nothing started for ${durationText(nowMs - since)} and nothing runs; ${resource ?? `the head ${head.workspace}/${head.ticket} waits: ${waitReason(head)}`}`);
  }
  return ok(`${view.entries.length} queued; ${resource ?? `the head ${head.workspace}/${head.ticket}: ${waitReason(head)}`}`);
}

// ---------- remote ----------

export interface CommandResult {
  code: number | null;
  stdout: string;
  error?: string;
}
export type CommandRunner = (command: string, args: readonly string[], timeoutMs: number) => Promise<CommandResult>;

// Keep Git host tokens out of the child environment. Report timeouts and spawn errors in `error`.
export const runCheckCommand: CommandRunner = (command, args, timeoutMs) => new Promise((resolve) => {
  let stdout = '';
  let settled = false;
  const finish = (result: CommandResult): void => {
    if (!settled) {
      settled = true;
      clearTimeout(timer);
      resolve(result);
    }
  };
  const child = spawn(command, [...args], { env: withoutHostTokens(), stdio: ['ignore', 'pipe', 'ignore'] });
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    finish({ code: null, stdout, error: `did not end within ${timeoutMs / 1000} s` });
  }, timeoutMs);
  timer.unref();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout = `${stdout}${chunk}`.slice(-64 * 1024);
  });
  child.once('error', (error) => finish({ code: null, stdout, error: error.message }));
  child.once('close', (code) => finish({ code, stdout }));
});

export type PortProbe = (port: number, timeoutMs: number) => Promise<boolean>;

// Any HTTP status shows that the port answers.
export const httpAnswers: PortProbe = async (port, timeoutMs) => {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel().catch(() => undefined);
    return true;
  } catch { // Treat request failure as an absent listener.
    return false;
  }
};

export async function checkRemote(origins: readonly string[], port: number, answers: PortProbe, run: CommandRunner): Promise<CheckOutcome> {
  if (origins.length === 0) {
    return off('no remote origins (SF_DASHBOARD_REMOTE_ORIGINS)');
  }
  if (!(await answers(port, REQUEST_TIMEOUT_MS))) {
    return down(`the remote listener does not answer on 127.0.0.1:${port}`);
  }
  const status = await run('tailscale', ['serve', 'status'], COMMAND_TIMEOUT_MS);
  if (status.error !== undefined || status.code !== 0) {
    return down(`tailscale serve status failed (${status.error ?? `exit ${status.code}`})`);
  }
  if (!new RegExp(`(?:127\\.0\\.0\\.1|localhost):${port}\\b`).test(status.stdout)) {
    return down(`tailscale serve does not proxy to 127.0.0.1:${port}: run tailscale serve --bg ${port}`);
  }
  return ok(`listening on ${port}, served by Tailscale`);
}

// ---------- logins ----------

export type ForgeTarget = Extract<ForgeChoice, { ok: true }>;

export interface LoginsCheckOptions {
  // Undefined skips this login check.
  claudePath: string | undefined;
  // Undefined skips this login check.
  codexPath: string | undefined;
  run: CommandRunner;
  // One token per API URL and variable.
  forgeTargets(): Promise<ForgeTarget[]>;
  checkToken(target: ForgeTarget): Promise<{ ok: true } | { ok: false; reason: string }>;
}

export async function checkLogins(options: LoginsCheckOptions): Promise<CheckOutcome> {
  const cli = async (name: string, path: string | undefined, args: string[], fix: string): Promise<{ name: string; problem: string | undefined } | null> => {
    if (path === undefined) {
      return null;
    }
    const result = await options.run(path, args, COMMAND_TIMEOUT_MS);
    const problem = result.error !== undefined ? `${name}: ${path} ${args.join(' ')} ${result.error}` : result.code !== 0 ? `${name} is not logged in: run ${fix}` : undefined;
    return { name, problem };
  };
  const tokens = async (): Promise<Array<{ name: string; problem: string | undefined }>> => Promise.all((await options.forgeTargets()).map(async (target) => {
    const answer = await options.checkToken(target);
    return { name: target.tokenName, problem: answer.ok ? undefined : answer.reason };
  }));
  const [claude, codex, forges] = await Promise.all([
    cli('Claude CLI', options.claudePath, ['auth', 'status'], 'claude /login'),
    cli('Codex CLI', options.codexPath, ['login', 'status'], 'codex login'),
    tokens(),
  ]);
  const answers = [claude, codex, ...forges].filter((answer) => answer !== null);
  const problems = answers.map((answer) => answer.problem).filter((problem) => problem !== undefined);
  if (problems.length > 0) {
    return down(problems.join('; '));
  }
  return answers.length === 0 ? off('nothing to log in to') : ok(`logged in: ${answers.map((answer) => answer.name).join(', ')}`);
}

export async function forgeTargets(registry: Registry, origin: (checkout: string) => Promise<string | undefined>, choose: (origin: string | undefined) => ForgeChoice): Promise<ForgeTarget[]> {
  const targets = new Map<string, ForgeTarget>();
  for (const entry of Object.values(registry.workspaces)) {
    const choice = choose(await origin(entry.read_checkout).catch(() => undefined));
    if (choice.ok) {
      targets.set(`${choice.api} ${choice.tokenName}`, choice);
    }
  }
  return [...targets.values()];
}

// ---------- disk ----------

const gigabytes = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

export async function checkDisk(paths: readonly string[], space: FreeSpace): Promise<CheckOutcome> {
  const seen = new Set<number>();
  const low: string[] = [];
  const shown: string[] = [];
  for (const path of paths) {
    const { device, free, total } = await space(path);
    if (seen.has(device)) {
      continue;
    }
    seen.add(device);
    const ratio = total === 0 ? 1 : free / total;
    const line = `${path}: ${gigabytes(free)} free (${Math.round(ratio * 100)} %)`;
    shown.push(line);
    if (ratio < DISK_MIN_FREE_RATIO || free < DISK_MIN_FREE_BYTES) {
      low.push(line);
    }
  }
  return low.length > 0 ? down(`low on space: ${low.join('; ')}`) : ok(shown.join('; '));
}

// ---------- sandboxes ----------

// The sandbox check reports down only when two consecutive scans find the same orphan PID.
export async function checkSandboxes(scan: () => Promise<{ found: number; persisting: number[] }>): Promise<CheckOutcome> {
  const { found, persisting } = await scan();
  if (persisting.length > 0) {
    return down(`${persisting.length} orphaned sandbox process${persisting.length === 1 ? '' : 'es'} outlived the reaper`);
  }
  return ok(found === 0 ? 'no orphaned sandbox' : `${found} orphaned sandbox process${found === 1 ? '' : 'es'} found, not yet seen twice`);
}

// ---------- digest ----------

// A manual digest run does not count as evidence that the scheduler ran.
export async function checkDigest(registry: Registry, digests: Pick<DigestStore, 'list'>, now: Date): Promise<CheckOutcome> {
  if (!digestFollowed(registry)) {
    return off('no digest scheduled (no workspace follows)');
  }
  const scheduled = (await digests.list()).filter((summary) => summary.trigger === 'scheduled');
  const last = scheduled[0];
  const slot = dueSlot(registry, now);
  if (slot !== null && !scheduled.some((summary) => Date.parse(summary.started_at) >= slot.getTime()) && now.getTime() - slot.getTime() > DIGEST_GRACE_MS) {
    return down(`the digest due at ${slot.toTimeString().slice(0, 5)} did not start`);
  }
  if (last?.error !== null && last?.error !== undefined) {
    return down(`the last scheduled digest failed: ${last.error.replace(/\s+/g, ' ').slice(0, 200)}`);
  }
  const times = `scheduled at ${digestSettings(registry).times.join(', ')}`;
  return ok(last === undefined ? times : `${times}; last scheduled digest ${last.started_at}`);
}

// ---------- the list ----------

export interface HealthDeps {
  now(): Date;
  mcp(): Promise<{ port: number | undefined; token: string | undefined }>;
  probe(port: number, token: string): Promise<ProbeOutcome>;
  tunnelProfile: string;
  tunnelAddress: string;
  fetch: Fetcher;
  packageRoot: string;
  tunnelScript: string;
  jobs: Omit<JobsCheckOptions, 'nowMs'>;
  queue(): Promise<QueueFacts>;
  // Read settings on each check so an invalid setting marks the check down.
  remote(): { origins: readonly string[]; port: number };
  answers: PortProbe;
  run: CommandRunner;
  logins: Omit<LoginsCheckOptions, 'run'>;
  diskPaths: readonly string[];
  freeSpace: FreeSpace;
  sandboxes(): Promise<{ found: number; persisting: number[] }>;
  configDir: string;
  digests: Pick<DigestStore, 'list'>;
}

function runners(deps: HealthDeps): Record<HealthId, () => Promise<CheckOutcome>> {
  return {
    mcp: async () => {
      const { port, token } = await deps.mcp();
      return checkMcp(port, token, deps.probe);
    },
    tunnel: () => checkTunnel(deps.tunnelProfile, deps.tunnelAddress, deps.fetch, deps.now().getTime()),
    'tunnel-cli': () => checkTunnelCli(deps.packageRoot, deps.tunnelScript),
    jobs: () => checkJobs({ ...deps.jobs, nowMs: deps.now().getTime() }),
    queue: async () => checkQueue(await deps.queue(), deps.now().getTime()),
    remote: () => {
      const { origins, port } = deps.remote();
      return checkRemote(origins, port, deps.answers, deps.run);
    },
    logins: () => checkLogins({ ...deps.logins, run: deps.run }),
    disk: () => checkDisk(deps.diskPaths, deps.freeSpace),
    sandboxes: () => checkSandboxes(deps.sandboxes),
    digest: async () => checkDigest(await loadRegistry(deps.configDir), deps.digests, deps.now()),
  };
}

// Throws and rejections become down. A timeout returns down without cancelling the check.
export async function guarded(work: () => Promise<CheckOutcome>, timeoutMs = CHECK_TIMEOUT_MS): Promise<CheckOutcome> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<CheckOutcome>((resolve) => {
    timer = setTimeout(() => resolve(down(`the check did not finish within ${timeoutMs / 1000} s`)), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([Promise.resolve().then(work).catch((error: unknown) => down(`the check failed: ${message(error)}`)), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const labelOf = (id: HealthId): string => HEALTH_CHECKS.find((check) => check.id === id)!.label;

export async function runChecks(deps: HealthDeps, ids: readonly HealthId[] = HEALTH_CHECKS.map((check) => check.id), timeoutMs = CHECK_TIMEOUT_MS): Promise<HealthCheck[]> {
  const run = runners(deps);
  const since = deps.now().toISOString();
  return Promise.all(ids.map(async (id) => ({ id, label: labelOf(id), ...(await guarded(run[id], timeoutMs)), since })));
}

export function overall(checks: readonly HealthCheck[]): 'red' | 'yellow' | 'green' {
  return checks.some((check) => check.status === 'down') ? 'red' : checks.some((check) => check.status === 'recovering') ? 'yellow' : 'green';
}

export function healthExitCode(checks: readonly HealthCheck[]): number {
  return { red: 1, yellow: 3, green: 0 }[overall(checks)];
}

export function healthLines(checks: readonly HealthCheck[]): string[] {
  const width = Math.max(...checks.map((check) => check.label.length));
  return checks.map((check) => `${check.status.toUpperCase().padEnd(10)} ${check.label.padEnd(width)}  ${check.detail}`);
}

// ---------- sf serve's monitor ----------

export interface HealthMonitorOptions {
  everyMs?: number;
  loginsEveryMs?: number;
  notifyAfterMs?: number;
  timeoutMs?: number;
  // Called on status changes only. Must not throw.
  onChange?: (checks: HealthCheck[]) => void;
  // Must not reject.
  notify?: (notification: Notification) => Promise<unknown>;
  // Adjusts results before display and notifications. Must not throw.
  recover?: (results: HealthCheck[]) => HealthCheck[];
}

// Reuse the in-flight check promise to prevent overlapping monitor passes.
export class HealthMonitor {
  readonly #deps: HealthDeps;
  readonly #everyMs: number;
  readonly #loginsEveryMs: number;
  readonly #notifyAfterMs: number;
  readonly #timeoutMs: number;
  readonly #onChange: (checks: HealthCheck[]) => void;
  readonly #notify: (notification: Notification) => Promise<unknown>;
  readonly #recover: (results: HealthCheck[]) => HealthCheck[];
  readonly #checks = new Map<HealthId, HealthCheck>();
  // Recovering keeps the outage clock running.
  readonly #outages = new Map<HealthId, number | 'notified'>();
  #loginsAt: number | undefined;
  #timer: NodeJS.Timeout | undefined;
  #pass: Promise<void> | undefined;

  constructor(deps: HealthDeps, options: HealthMonitorOptions = {}) {
    this.#deps = deps;
    this.#everyMs = options.everyMs ?? CHECK_EVERY_MS;
    this.#loginsEveryMs = options.loginsEveryMs ?? LOGINS_EVERY_MS;
    this.#notifyAfterMs = options.notifyAfterMs ?? NOTIFY_AFTER_MS;
    this.#timeoutMs = options.timeoutMs ?? CHECK_TIMEOUT_MS;
    this.#onChange = options.onChange ?? (() => {});
    this.#notify = options.notify ?? (() => Promise.resolve());
    this.#recover = options.recover ?? ((results) => results);
  }

  list(): HealthCheck[] {
    return HEALTH_CHECKS.map((check) => this.#checks.get(check.id)).filter((check): check is HealthCheck => check !== undefined);
  }

  check(): Promise<void> {
    this.#pass ??= this.#run().finally(() => (this.#pass = undefined));
    return this.#pass;
  }

  async #run(): Promise<void> {
    const nowMs = this.#deps.now().getTime();
    const loginsDue = this.#loginsAt === undefined || nowMs - this.#loginsAt >= this.#loginsEveryMs;
    const ids = HEALTH_CHECKS.map((check) => check.id).filter((id) => id !== 'logins' || loginsDue);
    this.#loginsAt = loginsDue ? nowMs : this.#loginsAt;
    const results = this.#recover(await runChecks(this.#deps, ids, this.#timeoutMs));
    let changed = false;
    for (const result of results) {
      const before = this.#checks.get(result.id);
      changed ||= before?.status !== result.status;
      this.#checks.set(result.id, before?.status === result.status ? { ...result, since: before.since } : result);
      this.#notifyChange(result);
    }
    if (changed) {
      try {
        this.#onChange(this.list());
      } catch (error) {
        console.error(error);
      }
    }
  }

  // Send recovery only for an outage that was reported. Off also ends the outage.
  #notifyChange(result: HealthCheck): void {
    const atMs = Date.parse(result.since);
    const outage = this.#outages.get(result.id) ?? atMs;
    let turned: 'down' | 'ok' | undefined;
    if (result.status === 'ok' || result.status === 'off') {
      turned = this.#outages.delete(result.id) && outage === 'notified' ? 'ok' : undefined;
    } else {
      turned = result.status === 'down' && outage !== 'notified' && atMs - outage >= this.#notifyAfterMs ? 'down' : undefined;
      this.#outages.set(result.id, turned === 'down' ? 'notified' : outage);
    }
    if (turned !== undefined) {
      this.#notify(healthNotification(result, turned)).catch((error: unknown) => console.error(error));
    }
  }

  start(): void {
    void this.check();
    this.#timer = setInterval(() => void this.check(), this.#everyMs).unref();
  }

  close(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
