// While jobs hold running slots, sf serve inhibits idle and lid-switch actions. Manual suspend
// remains available. The child's stdin closes when sf serve exits, even on SIGKILL, so `read _`
// ends and releases the inhibitor.
import { type ChildProcess, spawn } from 'node:child_process';
import { withoutHostTokens } from './forge.js';
import { type Job, runningJobs } from './jobs.js';

export const KEEP_AWAKE_EVERY_MS = 30_000;
export const KEEP_AWAKE_COMMAND = 'systemd-inhibit';

export interface KeepAwakeOptions {
  intervalMs: number;
  // Include jobs from every workspace.
  jobs(): Promise<Job[]>;
  command: string;
  log?: (line: string) => void;
}

const jobsRunning = (count: number): string => `${count} ${count === 1 ? 'job' : 'jobs'} running`;
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// Call start once and stop at service shutdown.
export class KeepAwake {
  readonly #options: KeepAwakeOptions;
  readonly #log: (line: string) => void;
  // Keep the child until it exits so inhibitors never overlap.
  #child: ChildProcess | undefined;
  // Mark children we stop so their SIGTERM does not disable future checks.
  readonly #ending = new WeakSet<ChildProcess>();
  #timer: NodeJS.Timeout | undefined;
  #checking = false;
  #stopped = false;
  // A failed start or unexpected error exit disables checks until sf serve restarts.
  #disabled = false;

  constructor(options: KeepAwakeOptions) {
    this.#options = options;
    this.#log = options.log ?? ((line) => console.log(line));
  }

  start(): void {
    void this.check();
    this.#timer = setInterval(() => void this.check(), this.#options.intervalMs);
    this.#timer.unref();
  }

  // Release the inhibitor if listing jobs fails. Otherwise it could outlast the last running job.
  async check(): Promise<void> {
    if (this.#checking || this.#stopped || this.#disabled) {
      return;
    }
    this.#checking = true;
    try {
      let running: number;
      try {
        running = runningJobs(await this.#options.jobs()).length;
      } catch (error) {
        this.#log(`keep-awake: the jobs could not be listed: ${message(error)}`);
        running = 0;
      }
      if (this.#stopped || this.#disabled) {
        return;
      }
      if (running > 0 && this.#child === undefined) {
        this.#begin(running);
      } else if (running === 0 && this.#child !== undefined) {
        this.#end(this.#child, 'no job running');
      }
    } finally {
      this.#checking = false;
    }
  }

  get holding(): boolean {
    return this.#child !== undefined;
  }

  stop(): void {
    this.#stopped = true;
    clearInterval(this.#timer);
    if (this.#child !== undefined) {
      this.#end(this.#child, 'sf serve stops');
    }
  }

  #begin(running: number): void {
    // The --why count is a snapshot. Changes in the count do not restart the inhibitor.
    const why = jobsRunning(running);
    const child = spawn(this.#options.command, ['--what=idle:handle-lid-switch', '--who=Software Factory', `--why=${why}`, '--mode=block', 'sh', '-c', 'read _'], {
      // Give the child its own process group so sf serve handles Ctrl+C and releases the inhibitor.
      env: withoutHostTokens(), stdio: ['pipe', 'ignore', 'inherit'], detached: true,
    });
    this.#child = child;
    child.once('spawn', () => this.#log(`keeping the laptop awake: ${why}`));
    // Stdin can fail if the child exits before the pipe closes.
    child.stdin?.on('error', () => undefined);
    child.on('error', (error: NodeJS.ErrnoException) => {
      // A failed spawn has no pid and emits no exit event.
      if (child.pid === undefined) {
        this.#release(child);
        this.#disable(error.code === 'ENOENT' ? `${this.#options.command} not found` : `${this.#options.command} did not start: ${error.message}`);
      } else {
        this.#log(`keep-awake: ${error.message}`);
      }
    });
    child.once('exit', (code, signal) => {
      this.#release(child);
      if (this.#ending.has(child)) {
        return;
      }
      if (code !== 0 || signal !== null) {
        this.#disable(`${this.#options.command} exited with ${signal ?? `code ${code}`}`);
      } else {
        this.#log(`letting the laptop sleep: ${this.#options.command} ended`);
      }
    });
  }

  #release(child: ChildProcess): void {
    if (this.#child === child) {
      this.#child = undefined;
    }
  }

  #disable(reason: string): void {
    if (!this.#disabled) {
      this.#disabled = true;
      this.#log(`keep-awake: off until sf serve restarts (${reason})`);
    }
  }

  #end(child: ChildProcess, reason: string): void {
    if (this.#ending.has(child)) {
      return;
    }
    this.#ending.add(child);
    this.#log(`letting the laptop sleep: ${reason}`);
    // Close the pipe to end `read _`. Send SIGTERM in case the child is stuck.
    child.stdin?.end();
    child.kill('SIGTERM');
  }
}
