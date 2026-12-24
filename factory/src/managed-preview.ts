// The managed preview (ADR 0006): sf serve's owner of the preview of each handed-over workflow job
// whose frozen workflow (workflow.snapshot.json) gives its builtin handover step a preview. It runs
// the workspace's preview command in the handed-over checkout, in a sandbox without network
// (src/preview-launch.ts), and relays 127.0.0.1:<port> to it (src/preview-relay.ts). The preview is
// advisory: delivery, the checklist, the quality floor and the approval never wait for it or read it.
//
// Reconciled at start and every RECONCILE_MS: a job is eligible while its stored engine is workflow,
// it is handed_over and its hand-over finished (src/preview-checkout.ts previewEligible); a hand-over
// is its run's created_at with its at and saved. Each hand-over gets one attempt for the lifetime of
// this service: the snapshot read (snapshot_unavailable when it cannot be), the checkout verified
// against the hand-over's receipt (checkout_unverified), then the port reserved (port_busy), the
// sandbox started (sandbox_unavailable when isolation is off, missing or refused; startup_failed),
// and the readiness path probed through the relay until a direct 2xx answer or the timeout
// (readiness_timeout); ownership is checked again before ready is published. While it runs, each
// pass verifies the checkout again: a branch switch, a lost receipt or anything else unverified
// stops it with checkout_unverified; an exit of the process or of its bridge is process_exited. A
// launch that ends after the timeout is killed, and its attempt ends only then. Every failure is
// latched for that hand-over until sf serve restarts or a new hand-over comes, a snapshot_unavailable
// too, even when the job leaves its hand-over and comes back to it. A job that is no longer eligible
// (Take back, Ask for changes once transferred, push, abort, removal) loses its preview and shows
// none; a refused action that leaves the hand-over as it was changes nothing. An Ask for changes under
// way (handover.step asking, the same hand-over) shows none but keeps the preview while each pass
// still verifies the checkout as that hand-over's (once the branch or any other proof no longer
// matches, checkout_unverified stops it), and a readiness reached meanwhile waits for its outcome
// before ownership is checked again. One refused with the job left as it was never comes to that step:
// such a refusal comes before its record is written, so none restores the hand-over. The command's output
// and the probe's answers are never kept.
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

// A hand-over's preview: its identity and its status (the port while ready).
export type PreviewView = { created_at: string; at: string; saved: string } & (
  | { status: 'starting' }
  | { status: 'ready'; port: number; url: string }
  | { status: 'unavailable'; reason: PreviewReason }
);

// What the owner needs: the jobs, each workspace's checkout now, the launcher (undefined: no isolation
// on this host, SF_SANDBOX=off or no bwrap), the sandbox's folders and environment, who hears of a
// change (the dashboard's refreshJob) and the pass interval.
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
  // The attempt's own work (#launch), settled once whatever it acquired after a stop is released.
  done?: Promise<void>;
}
interface Entry {
  workspace: string;
  ticket: string;
  identity: Identity;
  status: Status;
  run?: Run;
  // The attempt's own work (Run.done), kept after its run stopped: a late launch it still kills.
  done?: Promise<void>;
  // The stop of its run (#stop), kept after the run is cleared: every later stop awaits it too.
  stopping?: Promise<void>;
}

const keyOf = (job: Pick<Job, 'workspace' | 'ticket'>): string => `${job.workspace}/${job.ticket}`;
const identityOf = (job: Job & { handover: NonNullable<Job['handover']> }): Identity => ({ created_at: job.created_at, at: job.handover.at, saved: job.handover.saved });
const same = (a: Identity, b: Identity): boolean => a.created_at === b.created_at && a.at === b.at && a.saved === b.saved;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const TIMED_OUT = Symbol('timed out');
// Whether the job is that hand-over's, with its Ask for changes under way: it may still be refused
// and give the hand-over back as it was.
const asking = (job: Job, identity: Identity): boolean => job.engine === 'workflow' && job.state === 'handed_over' && job.handover?.step === 'asking'
  && same(identityOf(job as Job & { handover: NonNullable<Job['handover']> }), identity);

// sf serve's owner: bwrap's launcher when isolation is on (sandboxOn: SF_SANDBOX is not off) on Linux
// and bwrap is on PATH, else none (every attempt sandbox_unavailable); each workspace's checkout as
// the registry in configDir resolves it now.
export function servePreview(options: { jobs: JobStore; stateDir: string; worktreeRoot: string; configDir: string; sandboxOn: boolean; onChange: ManagedPreviewDeps['onChange']; env?: NodeJS.ProcessEnv }): ManagedPreview {
  const env = options.env ?? process.env;
  const bwrap = options.sandboxOn && process.platform === 'linux' ? findBwrap(env) : undefined;
  return new ManagedPreview({
    jobs: options.jobs, checkout: async (workspace) => (await resolveWorkspace(workspace, options.configDir)).workCheckout, launch: bwrap === undefined ? undefined : bwrapLauncher(bwrap),
    sandbox: { configDir: options.configDir, stateDir: options.stateDir, worktreeRoot: options.worktreeRoot, home: env.HOME || homedir(), env }, onChange: options.onChange,
  });
}

// The preview of a frozen workflow: the builtin handover step's policy and its command's shell text;
// undefined when it has none.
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
  // The hand-overs whose one attempt this service made, with the reason it ended on, if it did.
  readonly #attempted = new Map<string, PreviewReason | undefined>();
  #timer: NodeJS.Timeout | undefined;
  #pass: Promise<void> = Promise.resolve();
  // The passes queued or running.
  #pending = 0;
  #closed = false;

  constructor(deps: ManagedPreviewDeps) {
    this.#deps = deps;
  }

  // The first pass now, then one every interval; a tick while a pass is queued or running is skipped,
  // so slow passes never pile up.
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

  // One pass, queued after the running one; resolves when it ended.
  reconcile(): Promise<void> {
    this.#pending += 1;
    this.#pass = this.#pass.then(() => (this.#closed ? undefined : this.#reconcile()))
      .catch((error: unknown) => console.error(`managed preview: ${(error as Error).message}`))
      .finally(() => {
        this.#pending -= 1;
      });
    return this.#pass;
  }

  // The job's preview as the dashboard shows it, locally (with port and url); undefined when the job
  // has none (not eligible, not configured, not yet seen, or another hand-over's).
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

  // Every preview stopped and awaited; no pass after.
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
        // An Ask for changes under way keeps its hand-over's entry while the checkout still holds the
        // hand-over (the header): verified as the hand-over it came from.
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
        // The old hand-over's attempt ends whole (its port free) before the new one begins.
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

  // Whether the job is still the eligible owner of its checkout (preview-checkout.ts).
  async #owned(job: Job): Promise<boolean> {
    try {
      return await verifyPreviewCheckout(job, this.#deps.jobs.dir(job.workspace, job.ticket), await this.#deps.checkout(job.workspace));
    } catch { // a workspace that no longer resolves: not owned
      return false;
    }
  }

  // A hand-over seen for the first time in this pass: its policy, then its one attempt, or the
  // reason its attempt ended on.
  async #begin(job: Job & { handover: NonNullable<Job['handover']> }, identity: Identity): Promise<void> {
    const entry: Entry = { workspace: job.workspace, ticket: job.ticket, identity, status: { status: 'not_configured' } };
    this.#entries.set(keyOf(job), entry);
    // The hand-over's attempt, made in this service lifetime (a snapshot that was unavailable too):
    // its reason, never a second one.
    const attempt = this.#attemptKey(entry);
    if (this.#attempted.has(attempt)) {
      this.#latch(entry, this.#attempted.get(attempt) ?? 'checkout_unverified');
      return;
    }
    let preview: ReturnType<typeof previewOf>;
    try {
      const snapshot = await readWorkflowSnapshot(this.#deps.jobs.dir(job.workspace, job.ticket));
      if (snapshot === undefined) {
        throw new Error('no snapshot');
      }
      preview = previewOf(snapshot.workflow);
    } catch { // a snapshot that is missing or does not verify: the preview cannot be known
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

  // The attempt's sandbox and readiness (the file's header); every failure latched. The timeout
  // counts from here: a launch or a sandbox that never acknowledges ends at it too. What it acquires
  // after a stop it releases itself.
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
      // Latched now; the launch that ends after the timeout is killed as it ends, and the attempt
      // (run.done, which a stop, a new hand-over and close() await) ends only after that kill.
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
    // The process's exit, or the bridge's (its pipes ended or failed, a malformed frame): either way
    // no request reaches the preview again.
    const mux = new BridgeMux(launched.stdin, launched.stdout);
    run.relay.attach(mux);
    void Promise.race([launched.exited, mux.closed]).then(() => this.#fail(entry, run, 'process_exited'));
    while (!run.stopped) {
      if ((await probe(port, path, Math.max(1, Math.min(2000, deadline - Date.now())))) === 'ready') {
        if (run.stopped) {
          return;
        }
        let current = await this.#deps.jobs.read(job.workspace, job.ticket);
        // An Ask for changes under way: its outcome first (a transfer stops this run).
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

  // The attempt run ended on reason: stopped, latched for its hand-over, published. Nothing when the
  // run was already stopped (a stop, a replaced hand-over or an earlier failure decided its end).
  async #fail(entry: Entry, run: Run, reason: PreviewReason): Promise<void> {
    if (run.stopped || entry.run !== run) {
      return;
    }
    await this.#stop(entry);
    this.#latch(entry, reason);
  }

  // #stop, then the attempt's own work awaited, a stopped one's too (a late launch it still kills):
  // nothing of it is left once this resolves.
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

  // The entry's sandbox and relay ended: listeners, pipes and connections closed, the process group
  // killed and its exit awaited. A stop already under way (a failure's, a close's) is awaited, not
  // skipped: whoever stops the entry returns only once that cleanup is over.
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
