// Manage sf serve as a systemd user service. KillMode=process lets detached job runners
// survive a stop or restart. The unit carries the install shell's PATH and directory settings.
// sf serve loads its other settings from disk.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, rm } from 'node:fs/promises';
import { availableParallelism, homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import { withoutHostTokens } from './forge.js';

export const SERVICE_NAME = 'software-factory';
export const UNIT_FILE = `${SERVICE_NAME}.service`;
export const JOURNAL_HINT = `journalctl --user -u ${SERVICE_NAME}`;
export const ALERT_UNIT = `${SERVICE_NAME}-alert.service`;
export const WATCHDOG_UNIT = `${SERVICE_NAME}-watchdog.service`;
export const WATCHDOG_TIMER = `${SERVICE_NAME}-watchdog.timer`;
export const UNIT_FILES = [UNIT_FILE, ALERT_UNIT, WATCHDOG_UNIT, WATCHDOG_TIMER] as const;
// Systemd counts starts within the interval. Hitting the limit stops restarts and runs the alert.
export const START_LIMIT_BURST = 5;
export const START_LIMIT_INTERVAL_S = 300;
const HEADER = '# Written by sf service install (Software Factory); sf service uninstall removes it.';
export const COPIED_SETTINGS = ['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'SF_CONFIG_DIR', 'SF_STATE_DIR', 'SF_ENV_FILE', 'SF_WORKTREE_ROOT'] as const;
// This setting goes in the memory drop-in and is excluded from environment warnings.
const MEMORY_MAX_SETTING = 'SF_SERVICE_MEMORY_MAX';
const DROPIN_DIR = `${UNIT_FILE}.d`;
// Install and update replace this entire file. Uninstall removes it.
const MEMORY_DROPIN = 'memory.conf';

export const INSTALLED_SF = fileURLToPath(new URL('../../bin/sf', import.meta.url));

export interface CommandOutput {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type RunCommand = (file: string, args: string[]) => Promise<CommandOutput>;

// Keep Git host tokens out of system commands. A spawn error returns a null code.
export const runCommand: RunCommand = (file, args) => new Promise((resolve) => {
  const child = spawn(file, args, { env: withoutHostTokens(), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  child.once('error', (error) => resolve({ code: null, stdout, stderr: `${stderr}${error.message}` }));
  child.once('close', (code) => resolve({ code, stdout, stderr }));
});

// A server may omit fields it does not support. Missing lists are treated as empty.
export interface ServeBusy {
  checks?: Array<{ workspace: string; ticket: string }>;
  handovers?: Array<{ workspace: string; ticket: string; step: string }>;
  revisions?: Array<{ workspace: string; ticket: string }>;
}

export function serveBusyLines({ checks = [], handovers = [], revisions = [] }: ServeBusy): string[] {
  return [
    ...checks.map(({ workspace, ticket }) => `the Task check of ${workspace}/${ticket}`),
    ...handovers.map(({ workspace, ticket, step }) => `the ${step} of ${workspace}/${ticket}`),
    ...revisions.map(({ workspace, ticket }) => `the plan revision of ${workspace}/${ticket}`),
  ];
}

export interface ServiceOptions {
  // The install shell's environment before loading settings files.
  env: NodeJS.ProcessEnv;
  // Settings loaded from files are excluded from the shell setting warnings.
  fromEnvFile?: readonly string[];
  // Absolute path to the installed sf.
  sf?: string;
  cores?: number;
  // Resolved by serviceMemoryMax. Install, restart and start require a value. Off omits MemoryMax.
  memoryMax?: string;
  run?: RunCommand;
  serveAnswers: () => Promise<boolean>;
  // PID reported by the socket. Defaults to undefined.
  servePid?: () => Promise<number | undefined>;
  // Work a restart would interrupt. Defaults to an empty list.
  serveBusy?: () => Promise<string[]>;
  print?: (line: string) => void;
  home?: string;
  user?: string;
}

export function unitDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd', 'user');
}

export const unitPath = (env: NodeJS.ProcessEnv = process.env, home = homedir()): string => join(unitDir(env, home), UNIT_FILE);

// Double percent signs so systemd does not expand them as specifiers.
function quoted(value: string): string {
  return `"${value.replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

// Percent of one core. Use half the cores rounded down, between one and eight.
export function cpuQuota(cores: number): number {
  return Math.min(800, Math.max(100, Math.floor(cores / 2) * 100));
}

function limitSettings(cores: number): string[] {
  return [`CPUQuota=${cpuQuota(cores)}%`, 'Nice=10'];
}

function environmentLines(env: NodeJS.ProcessEnv): string[] {
  const environment = [['PATH', env.PATH ?? ''] as const, ...COPIED_SETTINGS.flatMap((name) => (env[name] ? [[name, env[name]!] as const] : []))];
  return environment.map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}`);
}

export function unitText(sf: string, env: NodeJS.ProcessEnv, cores: number): string {
  return [
    HEADER,
    '[Unit]',
    'Description=Software Factory (sf serve)',
    `StartLimitIntervalSec=${START_LIMIT_INTERVAL_S}`,
    `StartLimitBurst=${START_LIMIT_BURST}`,
    `OnFailure=${ALERT_UNIT}`,
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${quoted(sf)} serve`,
    'Restart=on-failure',
    'RestartSec=5',
    // Stopping the entire control group would also kill detached job runners.
    'KillMode=process',
    `# The factory must leave the user's machine responsive; a drop-in in ${UNIT_FILE}.d/ overrides these.`,
    ...limitSettings(cores),
    ...environmentLines(env),
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

// OnFailure or the timer starts these units, so they need no Install section.
function oneshotText(description: string, sf: string, args: string, env: NodeJS.ProcessEnv): string {
  return [HEADER, '[Unit]', `Description=${description}`, '', '[Service]', 'Type=oneshot', `ExecStart=${quoted(sf)} health ${args}`, ...environmentLines(env), ''].join('\n');
}

export function alertUnitText(sf: string, env: NodeJS.ProcessEnv): string {
  return oneshotText('Software Factory alert: systemd gave up restarting sf serve', sf, '--notify --force', env);
}

export function watchdogUnitText(sf: string, env: NodeJS.ProcessEnv): string {
  return oneshotText('Software Factory watchdog (sf health --notify)', sf, '--notify', env);
}

// OnUnitActiveSec measures from the watchdog unit's last activation.
export function watchdogTimerText(): string {
  return [
    HEADER,
    '[Unit]',
    'Description=Software Factory watchdog every five minutes',
    '',
    '[Timer]',
    'OnBootSec=5min',
    'OnUnitActiveSec=5min',
    `Unit=${WATCHDOG_UNIT}`,
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');
}

// OOMPolicy=continue prevents an OOM kill of one process from stopping the entire unit.
function memoryDropinText(memoryMax: string): string {
  return [HEADER, '[Service]', 'OOMPolicy=continue', ...(memoryMax === 'off' ? [] : [`MemoryMax=${memoryMax}`]), ''].join('\n');
}

// Settings omitted from the unit go in the settings files. The memory limit has its own drop-in.
export function uncopiedSettings(env: NodeJS.ProcessEnv, fromEnvFile: readonly string[] = []): string[] {
  return Object.keys(env).filter((name) => name.startsWith('SF_') && name !== MEMORY_MAX_SETTING && env[name] !== undefined && !(COPIED_SETTINGS as readonly string[]).includes(name) && !fromEnvFile.includes(name)).sort();
}

class Service {
  readonly #o: ServiceOptions;
  readonly #run: RunCommand;
  readonly #print: (line: string) => void;
  readonly path: string;
  readonly dir: string;
  readonly memoryDropin: string;

  constructor(options: ServiceOptions) {
    this.#o = options;
    this.#run = options.run ?? runCommand;
    this.#print = options.print ?? console.log;
    this.path = unitPath(options.env, options.home ?? homedir());
    this.dir = unitDir(options.env, options.home ?? homedir());
    this.memoryDropin = join(this.dir, DROPIN_DIR, MEMORY_DROPIN);
  }

  // Fail before writing anything or invoking systemctl if the memory limit is unresolved.
  memoryMax(): string {
    if (this.#o.memoryMax === undefined) {
      throw new FactoryError('invalid_config', `invalid_config: ${MEMORY_MAX_SETTING} was not resolved, so the service's memory drop-in cannot be written; nothing was changed.`);
    }
    return this.#o.memoryMax;
  }

  // Replace only the managed drop-in. Other drop-ins can override the unit.
  async writeMemoryDropin(memoryMax: string): Promise<void> {
    await mkdir(join(this.dir, DROPIN_DIR), { recursive: true });
    await writeFileAtomic(this.memoryDropin, Buffer.from(memoryDropinText(memoryMax), 'utf8'), 0o644);
  }

  // Reload the drop-in before starting or restarting so systemd uses the resolved limit.
  async refreshMemoryDropin(memoryMax: string): Promise<void> {
    await this.writeMemoryDropin(memoryMax);
    await this.#must('daemon-reload');
  }

  systemctl(...args: string[]): Promise<CommandOutput> {
    return this.#run('systemctl', ['--user', ...args]);
  }

  async refuseWithoutSystemd(): Promise<void> {
    const answer = await this.systemctl('show-environment');
    if (answer.code !== 0) {
      throw new FactoryError(
        'systemd_unavailable',
        `systemd_unavailable: this machine has no systemd user services (systemctl --user does not answer${answer.stderr.trim() !== '' ? `: ${answer.stderr.trim().split('\n')[0]}` : ''}); run sf serve as before (sf up, or sf serve in a terminal of its own).`,
      );
    }
  }

  async #must(...args: string[]): Promise<void> {
    const result = await this.systemctl(...args);
    if (result.code !== 0) {
      throw new FactoryError('systemctl_failed', `systemctl_failed: systemctl --user ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
    }
  }

  async #mainPid(): Promise<number | undefined> {
    const shown = await this.systemctl('show', SERVICE_NAME, '--property=MainPID', '--value');
    const pid = Number(shown.stdout.trim());
    return shown.code === 0 && Number.isInteger(pid) && pid > 0 ? pid : undefined;
  }

  // Trust the socket's PID only when it matches systemd's MainPID.
  async ownPid(): Promise<number | undefined> {
    const pid = await (this.#o.servePid ?? (async () => undefined))();
    const mainPid = await this.#mainPid();
    return pid === mainPid ? pid : undefined;
  }

  // If a server answers, require systemd ownership and an idle server before rewriting the unit.
  async #ownServe(): Promise<number | undefined> {
    if (!(await this.#o.serveAnswers())) {
      return undefined;
    }
    const pid = await this.ownPid();
    if (pid === undefined) {
      throw new FactoryError(
        'serve_running',
        'serve_running: an sf serve started by hand answers on the socket, and the service would fail against it at every start. Stop that sf serve first (its jobs keep running: their runners are detached), then run sf service install again.',
      );
    }
    const busy = await (this.#o.serveBusy ?? (async () => []))();
    if (busy.length > 0) {
      throw new FactoryError('serve_busy', `serve_busy: the service's sf serve (pid ${pid}) is running ${busy.join(', ')}; a restart now would cut it off. Run sf service install again when it has ended.`);
    }
    return pid;
  }

  async install(): Promise<void> {
    const memoryMax = this.memoryMax();
    await this.refuseWithoutSystemd();
    const running = await this.#ownServe();
    const sf = this.#o.sf ?? INSTALLED_SF;
    const cores = this.#o.cores ?? availableParallelism();
    const texts: Record<(typeof UNIT_FILES)[number], string> = {
      [UNIT_FILE]: unitText(sf, this.#o.env, cores),
      [ALERT_UNIT]: alertUnitText(sf, this.#o.env),
      [WATCHDOG_UNIT]: watchdogUnitText(sf, this.#o.env),
      [WATCHDOG_TIMER]: watchdogTimerText(),
    };
    await mkdir(this.dir, { recursive: true });
    for (const name of UNIT_FILES) {
      await writeFileAtomic(join(this.dir, name), Buffer.from(texts[name], 'utf8'), 0o644);
    }
    this.#print(`Wrote ${this.path} (ExecStart=${sf} serve, KillMode=process: the job runners outlive a restart; ${limitSettings(cores).join(', ')}).`);
    this.#print(`Wrote the watchdog next to it: ${WATCHDOG_TIMER} runs sf health --notify every five minutes, and after ${START_LIMIT_BURST} failed starts in ${START_LIMIT_INTERVAL_S / 60} minutes systemd stops restarting the service and runs ${ALERT_UNIT}, which notifies you once.`);
    await this.writeMemoryDropin(memoryMax);
    this.#print(`Wrote ${this.memoryDropin} (OOMPolicy=continue, ${memoryMax === 'off' ? `no MemoryMax: ${MEMORY_MAX_SETTING}=off` : `MemoryMax=${memoryMax}`}).`);
    const uncopied = uncopiedSettings(this.#o.env, this.#o.fromEnvFile);
    if (uncopied.length > 0) {
      this.#print(`Not copied into the unit: ${uncopied.join(', ')}. Put them in secrets.env or machine.env (sf info shows where they are), which the service reads.`);
    }
    await this.#lingerWarning();
    await this.#must('daemon-reload');
    if (running === undefined) {
      await this.#must('enable', '--now', UNIT_FILE, WATCHDOG_TIMER);
      this.#print(`Enabled and started ${SERVICE_NAME} and its watchdog timer. Logs: ${JOURNAL_HINT}. sf service status shows it.`);
      return;
    }
    // Enable the unit for future logins. enable --now would leave the running process alone.
    await this.#must('enable', UNIT_FILE);
    await this.#must('enable', '--now', WATCHDOG_TIMER);
    await this.#must('restart', UNIT_FILE);
    this.#print(`Rewrote the unit and restarted ${SERVICE_NAME} (its sf serve, pid ${running}, answered on the socket); running jobs keep running (KillMode=process). Logs: ${JOURNAL_HINT}. sf service status shows it.`);
  }

  // Without lingering, logout stops the user service.
  async #lingerWarning(): Promise<void> {
    const user = this.#o.user ?? userInfo().username;
    const answer = await this.#run('loginctl', ['show-user', user, '--property=Linger']);
    if (answer.code === 0 && /^Linger=yes$/m.test(answer.stdout)) {
      return;
    }
    this.#print(`warning: user lingering is off for ${user}, so a logout stops the service. Turn it on with: loginctl enable-linger ${user}`);
  }

  async uninstall(): Promise<void> {
    await this.refuseWithoutSystemd();
    const paths = UNIT_FILES.map((name) => join(this.dir, name));
    if (!paths.some((path) => existsSync(path))) {
      // An interrupted uninstall can leave only the memory drop-in, with no unit to disable.
      if ((await lstat(this.memoryDropin).catch(() => undefined)) === undefined) {
        this.#print(`The service is not installed (${this.path} does not exist).`);
        return;
      }
      await rm(this.memoryDropin, { force: true });
      await this.#must('daemon-reload');
      this.#print(`The service is not installed (${this.path} does not exist); removed its memory drop-in ${this.memoryDropin}.`);
      return;
    }
    // Disable each unit separately on failure so a missing watchdog cannot block removal.
    if ((await this.systemctl('disable', '--now', WATCHDOG_TIMER, UNIT_FILE)).code !== 0) {
      for (const unit of [WATCHDOG_TIMER, UNIT_FILE]) {
        await this.systemctl('disable', '--now', unit);
      }
    }
    for (const path of paths) {
      await rm(path, { force: true });
    }
    // Keep the user's other drop-ins and their directory.
    await rm(this.memoryDropin, { force: true });
    await this.#must('daemon-reload');
    this.#print(`Stopped, disabled and removed ${SERVICE_NAME} and its watchdog (${UNIT_FILES.join(', ')} in ${this.dir}, and ${DROPIN_DIR}/${MEMORY_DROPIN}). Running jobs keep running; start sf serve by hand to follow them.`);
  }

  async status(): Promise<void> {
    await this.refuseWithoutSystemd();
    if (!existsSync(this.path)) {
      this.#print(`not installed (${this.path}); sf service install installs it`);
      return;
    }
    const values = await this.#shown(SERVICE_NAME, 'ActiveState,SubState,UnitFileState,MainPID');
    this.#print(`unit: ${this.path}`);
    this.#print(`state: ${values.get('ActiveState') ?? 'unknown'} (${values.get('SubState') ?? 'unknown'}), ${values.get('UnitFileState') ?? 'unknown'}`);
    const pid = values.get('MainPID');
    if (pid !== undefined && pid !== '0') {
      this.#print(`pid: ${pid}`);
    }
    this.#print(`watchdog: ${await this.#timerLine()}`);
    this.#print(`logs: ${JOURNAL_HINT}`);
  }

  async #shown(unit: string, properties: string): Promise<Map<string, string>> {
    const shown = await this.systemctl('show', unit, `--property=${properties}`);
    return new Map(shown.stdout.split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  }

  async #timerLine(): Promise<string> {
    if (!existsSync(join(this.dir, WATCHDOG_TIMER))) {
      return `not installed; run sf service install again to write ${WATCHDOG_TIMER}`;
    }
    const values = await this.#shown(WATCHDOG_TIMER, 'ActiveState,LastTriggerUSec');
    const last = values.get('LastTriggerUSec')?.trim();
    return `${WATCHDOG_TIMER} ${values.get('ActiveState') ?? 'unknown'}, last run ${last === undefined || last === '' || last === 'n/a' || last === '0' ? 'never' : last}`;
  }

  installed(): boolean {
    return existsSync(this.path);
  }

  async active(): Promise<boolean> {
    return (await this.systemctl('is-active', SERVICE_NAME)).stdout.trim() === 'active';
  }

  restart(): Promise<void> {
    return this.#must('restart', SERVICE_NAME);
  }

  start(): Promise<void> {
    return this.#must('start', SERVICE_NAME);
  }
}

export async function serviceCommand(command: string | undefined, options: ServiceOptions): Promise<void> {
  const service = new Service(options);
  if (command === 'install') {
    return service.install();
  }
  if (command === 'uninstall') {
    return service.uninstall();
  }
  if (command === 'status') {
    return service.status();
  }
  throw new FactoryError('bad_request', 'sf service needs install, uninstall or status.');
}

// Start and restart require the resolved memory setting. Rewrite its drop-in and reload first.
export function updateService(options: ServiceOptions): { installed(): Promise<boolean>; active(): Promise<boolean>; ownsServe(): Promise<boolean>; restart(): Promise<void>; start(): Promise<void> } {
  const service = new Service(options);
  const afterRefresh = (action: () => Promise<void>) => async (): Promise<void> => {
    await service.refreshMemoryDropin(service.memoryMax());
    await action();
  };
  return {
    installed: async () => service.installed(),
    active: () => service.active(),
    ownsServe: async () => service.installed() && (await service.active()) && (await service.ownPid()) !== undefined,
    restart: afterRefresh(() => service.restart()),
    start: afterRefresh(() => service.start()),
  };
}
