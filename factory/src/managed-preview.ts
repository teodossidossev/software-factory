// Run the optional hand-over preview in a network-isolated sandbox with a loopback relay.
// Delivery, the checklist, the quality floor and approval never depend on the preview.
// Each hand-over gets one attempt per service lifetime.
// Check the checkout receipt during reconciliation and again before publishing readiness.
// Preview output and readiness response bodies are never kept.
// See ADR 0006, Last-review triage, screenshots and hand-over.
import { homedir } from 'node:os';
import { findBwrap } from './gate.js';
import { previewEligible, verifyPreviewCheckout } from './preview-checkout.js';
import { bwrapLauncher, type PreviewLauncher, type PreviewProcess } from './preview-launch.js';
import { resolveWorkspace } from './registry.js';
import { BridgeMux, probe, type PreviewRelay, reserveRelay } from './preview-relay.js';
import type { Job, JobStore } from './jobs.js';
import { GuardRefusal } from './protected-paths.js';
import { type PreviewPolicy, isBuiltinHandover, isGroup, type Node, previewCommand, type Step } from './workflow-schema.js';
import { readWorkflowSnapshot } from './workflow-snapshot.js';

export const RECONCILE_MS = 1000;
const PROBE_EVERY_MS = 250;

export const PREVIEW_REASONS = ['snapshot_unavailable', 'checkout_unverified', 'port_busy', 'sandbox_unavailable', 'startup_failed', 'readiness_timeout', 'process_exited'] as const;
export type PreviewReason = (typeof PREVIEW_REASONS)[number];

export type PreviewView = { created_at: string; at: string; saved: string } & (
  | { status: 'starting' }
  | { status: 'ready'; port: number; url: string }
  | { status: 'unavailable'; reason: PreviewReason }
);

export interface ManagedPreviewDeps {
  jobs: JobStore;
  checkout: (workspace: string) => Promise<string>;
  launch: PreviewLauncher | undefined;
  sandbox: { configDir: string; stateDir: string; worktreeRoot: string; home: string; env: NodeJS.ProcessEnv };
  onChange: (workspace: string, ticket: string) => void;
  intervalMs?: number;
}

type Status = { status: 'starting' } | { status: 'ready'; port: number } | { status: 'unavailable'; reason: PreviewReason } | { status: 'not_configured' };
type Identity = { created_at: string; at: string; saved: string };
interface Run {
  relay?: PreviewRelay;
  process?: PreviewProcess;
  stopped: boolean;
  done?: Promise<void>;
}
interface Entry {
  workspace: string;
  ticket: string;
  identity: Identity;
  status: Status;
  run?: Run;
  // Keep the launch promise after clearing run so shutdown can await a late process's exit.
  done?: Promise<void>;
  // Later stops share the same cleanup promise.
  stopping?: Promise<void>;
}

const keyOf = (job: Pick<Job, 'workspace' | 'ticket'>): string => `${job.workspace}/${job.ticket}`;
const identityOf = (job: Job & { handover: NonNullable<Job['handover']> }): Identity => ({ created_at: job.created_at, at: job.handover.at, saved: job.handover.saved });
const same = (a: Identity, b: Identity): boolean => a.created_at === b.created_at && a.at === b.at && a.saved === b.saved;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const TIMED_OUT = Symbol('timed out');
const asking = (job: Job, identity: Identity): boolean => job.engine === 'workflow' && job.state === 'handed_over' && job.handover?.step === 'asking'
  && same(identityOf(job as Job & { handover: NonNullable<Job['handover']> }), identity);

export function servePreview(options: { jobs: JobStore; stateDir: string; worktreeRoot: string; configDir: string; sandboxOn: boolean; onChange: ManagedPreviewDeps['onChange']; env?: NodeJS.ProcessEnv }): ManagedPreview {
  const env = options.env ?? process.env;
  const bwrap = options.sandboxOn && process.platform === 'linux' ? findBwrap(env) : undefined;
  return new ManagedPreview({
    jobs: options.jobs, checkout: async (workspace) => (await resolveWorkspace(workspace, options.configDir)).workCheckout, launch: bwrap === undefined ? undefined : bwrapLauncher(bwrap),
    sandbox: { configDir: options.configDir, stateDir: options.stateDir, worktreeRoot: options.worktreeRoot, home: env.HOME || homedir(), env }, onChange: options.onChange,
  });
}

export function previewOf(workflow: { bindings: Parameters<typeof previewCommand>[0]; flow: Node }): { policy: PreviewPolicy; command: string } | undefined {
  const steps: Step[] = [];
  const visit = (node: Node): void => (isGroup(node) ? node.children.forEach(visit) : void steps.push(node));
  visit(workflow.flow);
  const step = steps.find((each) => each.preview !== undefined && isBuiltinHandover(workflow.bindings, each));
  const command = step === undefined ? undefined : previewCommand(workflow.bindings, step.preview!.command);
  return step === undefined || command === undefined ? undefined : { policy: step.preview!, command };
}

export class ManagedPreview {
  readonly #deps: ManagedPreviewDeps;
  readonly #entries = new Map<string, Entry>();
  // Keep attempt outcomes even after the job leaves its hand-over.
  readonly #attempted = new Map<string, PreviewReason | undefined>();
  #timer: NodeJS.Timeout | undefined;
  #pass: Promise<void> = Promise.resolve();
  #pending = 0;
  #closed = false;

  constructor(deps: ManagedPreviewDeps) {
    this.#deps = deps;
  }

  // Skip interval ticks while a pass is pending so slow passes cannot pile up.
  start(): void {
    if (this.#closed || this.#timer !== undefined) {
      return;
    }
    void this.reconcile();
    this.#timer = setInterval(() => {
      if (this.#pending === 0) {
        void this.reconcile();
      }
    }, this.#deps.intervalMs ?? RECONCILE_MS);
    this.#timer.unref();
  }

  reconcile(): Promise<void> {
    this.#pending += 1;
    this.#pass = this.#pass.then(() => (this.#closed ? undefined : this.#reconcile()))
      .catch((error: unknown) => console.error(`managed preview: ${(error as Error).message}`))
      .finally(() => {
        this.#pending -= 1;
      });
    return this.#pass;
  }

  statusFor(job: Job): PreviewView | undefined {
    if (!previewEligible(job)) {
      return undefined;
    }
    const entry = this.#entries.get(keyOf(job));
    if (entry === undefined || !same(entry.identity, identityOf(job)) || entry.status.status === 'not_configured') {
      return undefined;
    }
    const status = entry.status;
    return { ...entry.identity, ...(status.status === 'ready' ? { status: 'ready', port: status.port, url: `http://127.0.0.1:${status.port}/` } : status) } as PreviewView;
  }

  // Wait for in-flight work, including any late launch cleanup.
  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#timer);
    await this.#pass;
    await Promise.all([...this.#entries.values()].map((entry) => this.#halt(entry)));
    this.#entries.clear();
  }

  async #reconcile(): Promise<void> {
    const seen = new Set<string>();
    for (const job of await this.#deps.jobs.list()) {
      if (!previewEligible(job)) {
        // While Ask for changes hides the preview, keep it only while the receipt proves ownership.
        const kept = this.#entries.get(keyOf(job));
        if (kept !== undefined && asking(job, kept.identity)) {
          seen.add(keyOf(job));
          if (kept.run !== undefined && !(await this.#owned({ ...job, handover: { ...job.handover!, step: null } }))) {
            const run = kept.run;
            await this.#fail(kept, run, 'checkout_unverified');
            await run.done;
          }
        }
        continue;
      }
      const key = keyOf(job);
      const identity = identityOf(job);
      seen.add(key);
      let entry = this.#entries.get(key);
      if (entry !== undefined && !same(entry.identity, identity)) {
        // Free the previous hand-over's port before starting the next one.
        await this.#halt(entry);
        this.#entries.delete(key);
        entry = undefined;
      }
      if (entry === undefined) {
        await this.#begin(job, identity);
      } else if (entry.run !== undefined && !(await this.#owned(job))) {
        const run = entry.run;
        await this.#fail(entry, run, 'checkout_unverified');
        await run.done;
      }
    }
    for (const [key, entry] of [...this.#entries]) {
      if (!seen.has(key)) {
        this.#entries.delete(key);
        if (entry.run !== undefined && this.#attempted.get(this.#attemptKey(entry)) === undefined) {
          this.#attempted.set(this.#attemptKey(entry), 'checkout_unverified');
        }
        await this.#halt(entry);
        this.#deps.onChange(entry.workspace, entry.ticket);
      }
    }
  }

  #attemptKey(entry: Pick<Entry, 'workspace' | 'ticket' | 'identity'>): string {
    return JSON.stringify([entry.workspace, entry.ticket, entry.identity.created_at, entry.identity.at, entry.identity.saved]);
  }

  async #owned(job: Job): Promise<boolean> {
    try {
      return await verifyPreviewCheckout(job, this.#deps.jobs.dir(job.workspace, job.ticket), await this.#deps.checkout(job.workspace));
    } catch { // An unresolved workspace or failed check means ownership is unverified.
      return false;
    }
  }

  async #begin(job: Job & { handover: NonNullable<Job['handover']> }, identity: Identity): Promise<void> {
    const entry: Entry = { workspace: job.workspace, ticket: job.ticket, identity, status: { status: 'not_configured' } };
    this.#entries.set(keyOf(job), entry);
    // A failed snapshot read also consumes the hand-over's attempt.
    const attempt = this.#attemptKey(entry);
    if (this.#attempted.has(attempt)) {
      this.#latch(entry, this.#attempted.get(attempt) ?? 'checkout_unverified');
      return;
    }
    // Use the job's workflow snapshot so workspace edits cannot change its preview command.
    let preview: ReturnType<typeof previewOf>;
    try {
      const snapshot = await readWorkflowSnapshot(this.#deps.jobs.dir(job.workspace, job.ticket));
      if (snapshot === undefined) {
        throw new Error('no snapshot');
      }
      preview = previewOf(snapshot.workflow);
    } catch { // A missing or unreadable snapshot leaves the preview unavailable.
      this.#attempted.set(attempt, 'snapshot_unavailable');
      this.#latch(entry, 'snapshot_unavailable');
      return;
    }
    if (preview === undefined) {
      return;
    }
    this.#attempted.set(attempt, undefined);
    if (!(await this.#owned(job))) {
      this.#latch(entry, 'checkout_unverified');
      return;
    }
    entry.status = { status: 'starting' };
    const run: Run = { stopped: false };
    entry.run = run;
    this.#deps.onChange(entry.workspace, entry.ticket);
    run.done = this.#launch(entry, run, job, preview).catch((error: unknown) => {
      console.error(`managed preview: ${(error as Error).message}`);
      return this.#fail(entry, run, 'startup_failed');
    });
    entry.done = run.done;
  }

  // Launch and sandbox acknowledgment share the readiness deadline. Release anything
  // acquired after a stop.
  async #launch(entry: Entry, run: Run, job: Job, preview: { policy: PreviewPolicy; command: string }): Promise<void> {
    const { port, readiness_path: path, timeout_ms: timeoutMs } = preview.policy;
    const deadline = Date.now() + timeoutMs;
    const timed = <T>(work: Promise<T>): Promise<T | typeof TIMED_OUT> => {
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, deadline - Date.now()));
      });
      return Promise.race([work, limit]).finally(() => clearTimeout(timer));
    };
    if (this.#deps.launch === undefined) {
      await this.#fail(entry, run, 'sandbox_unavailable');
      return;
    }
    try {
      run.relay = await reserveRelay(port);
    } catch (error) {
      await this.#fail(entry, run, (error as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'port_busy' : 'startup_failed');
      return;
    }
    if (run.stopped) {
      await run.relay.close();
      return;
    }
    const jobDir = this.#deps.jobs.dir(job.workspace, job.ticket);
    let launching: Promise<PreviewProcess> | undefined;
    let launched: PreviewProcess | typeof TIMED_OUT;
    try {
      launching = this.#deps.launch({ workspace: job.workspace, checkout: await this.#deps.checkout(job.workspace), jobDir, command: preview.command, port, ...this.#deps.sandbox });
      launched = await timed(launching);
    } catch (error) {
      await this.#fail(entry, run, error instanceof GuardRefusal ? 'sandbox_unavailable' : 'startup_failed');
      return;
    }
    if (launched === TIMED_OUT) {
      // Publish the timeout. A replacement hand-over waits for the late process to be killed.
      await this.#fail(entry, run, 'readiness_timeout');
      await launching.then((late) => late.kill(), () => undefined);
      return;
    }
    run.process = launched;
    if (run.stopped) {
      await launched.kill();
      return;
    }
    const started = await timed(launched.started);
    if (started !== true) {
      await this.#fail(entry, run, started === TIMED_OUT ? 'readiness_timeout' : 'sandbox_unavailable');
      return;
    }
    const mux = new BridgeMux(launched.stdin, launched.stdout);
    run.relay.attach(mux);
    void Promise.race([launched.exited, mux.closed]).then(() => this.#fail(entry, run, 'process_exited'));
    while (!run.stopped) {
      if ((await probe(port, path, Math.max(1, Math.min(2000, deadline - Date.now())))) === 'ready') {
        if (run.stopped) {
          return;
        }
        let current = await this.#deps.jobs.read(job.workspace, job.ticket);
        // Wait for Ask for changes to finish before publishing readiness for this hand-over.
        while (!run.stopped && current !== undefined && asking(current, entry.identity)) {
          await sleep(PROBE_EVERY_MS);
          current = await this.#deps.jobs.read(job.workspace, job.ticket);
        }
        if (run.stopped) {
          return;
        }
        if (current === undefined || !previewEligible(current) || !same(identityOf(current), entry.identity) || !(await this.#owned(current))) {
          await this.#fail(entry, run, 'checkout_unverified');
          return;
        }
        if (!run.stopped && entry.run === run) {
          entry.status = { status: 'ready', port };
          this.#deps.onChange(entry.workspace, entry.ticket);
        }
        return;
      }
      if (Date.now() >= deadline) {
        await this.#fail(entry, run, 'readiness_timeout');
        return;
      }
      await sleep(PROBE_EVERY_MS);
    }
  }

  async #fail(entry: Entry, run: Run, reason: PreviewReason): Promise<void> {
    if (run.stopped || entry.run !== run) {
      return;
    }
    await this.#stop(entry);
    this.#latch(entry, reason);
  }

  // Stop the relay and process, then wait for the launch to clean up anything acquired late.
  async #halt(entry: Entry): Promise<void> {
    await this.#stop(entry);
    await entry.done;
  }

  #latch(entry: Entry, reason: PreviewReason): void {
    entry.status = { status: 'unavailable', reason };
    const attempt = this.#attemptKey(entry);
    if (this.#attempted.has(attempt)) {
      this.#attempted.set(attempt, reason);
    }
    this.#deps.onChange(entry.workspace, entry.ticket);
  }

  // Reuse the cleanup promise so concurrent callers wait even after run has been cleared.
  async #stop(entry: Entry): Promise<void> {
    const run = entry.run;
    if (run !== undefined) {
      entry.run = undefined;
      run.stopped = true;
      entry.stopping = Promise.all([run.relay?.close(), run.process?.kill()]).then(() => undefined);
    }
    await entry.stopping;
  }
}
