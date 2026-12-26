import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { failedAutoUpdate, installedClone, runAutoUpdate } from './auto-update.js';
import { UsageError } from './commands.js';
import { serviceMemoryMax, stateDir } from './config.js';
import { EnvFileError } from './env-file.js';
import { FactoryError } from './errors.js';
import { gitToplevel } from './git.js';
import { callSocket } from './ipc.js';
import { updateService } from './service.js';
import { type CommandResult, runUpdate, type UpdateOptions, type UpdateServer } from './update.js';

export interface UpdateCommandDeps {
  loadEnv: () => NodeJS.ProcessEnv;
  serveAnswers: () => Promise<boolean>;
  servePid: () => Promise<number | undefined>;
  packageRoot: string;
}

const print = (line: string): void => console.log(line);

export async function updateCommand(args: string[], deps: UpdateCommandDeps): Promise<void> {
  const { serveAnswers, servePid, packageRoot } = deps;
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { check: { type: 'boolean' }, abandon: { type: 'boolean' }, 'no-smoke': { type: 'boolean' }, auto: { type: 'boolean' } } });
  if (positionals.length !== 0 || (values.check === true && values.abandon === true) || (values.auto === true && (values.check === true || values.abandon === true || values['no-smoke'] === true))) {
    throw new UsageError('update takes no arguments, and --check or --abandon at most (with --no-smoke), or --auto alone.');
  }
  const server = (state: string): UpdateServer => ({ answers: serveAnswers, request: (command, commandArgs) => callSocket(state, { command, args: commandArgs }) });
  const prepare = async (): Promise<UpdateOptions> => {
    const env = deps.loadEnv();
    const mode = values.check === true ? 'check' : values.abandon === true ? 'abandon' : 'update';
    // Validate SF_SERVICE_MEMORY_MAX before a normal update can drain jobs.
    // Check and abandon skip it because they never restart the service.
    const memoryMax = mode === 'update' ? serviceMemoryMax(process.env) : undefined;
    // Auto update distinguishes Git failure from an install outside a clone.
    const install = await (values.auto === true ? installedClone : gitToplevel)(packageRoot);
    if (install === undefined) {
      throw new FactoryError('install_not_git', 'install_not_git: this factory is not in a Git clone; sf update updates a Git install only.');
    }
    const packageDir = relative(install, await realpath(packageRoot));
    const state = stateDir();
    const sf = join(install, packageDir, 'bin', 'sf');
    return {
      stateDir: state, install, packageDir,
      mode,
      smoke: values['no-smoke'] !== true,
      server: server(state),
      service: updateService({ env, serveAnswers, servePid, memoryMax }),
      npm: (npmArgs, cwd) => runCommand('npm', npmArgs, cwd),
      // Run the installed CLI in a fresh process so smoke exercises the new build.
      runSmoke: () => new Promise((resolve) => {
        const child = spawn(sf, ['smoke'], { stdio: 'inherit' });
        child.once('error', (error) => {
          console.error(`sf: sf smoke could not start: ${error.message}`);
          resolve(false);
        });
        child.once('close', (code) => resolve(code === 0));
      }),
      print,
    };
  };
  if (values.auto !== true) {
    process.exitCode = await runUpdate(await prepare());
    return;
  }
  const options = await prepare().catch((error: unknown) => failedAutoUpdate(withoutEnvLine(error), { stateDir: stateDir(), server: server(stateDir()), print }));
  process.exitCode = await runAutoUpdate(options);
}

// For auto update, report malformed settings by file and omit the line number.
function withoutEnvLine(error: unknown): unknown {
  return error instanceof EnvFileError && error.line !== undefined
    ? new FactoryError(error.code, `invalid_env_file: ${error.file} has a line that is not KEY=VALUE; correct it.`) : error;
}

// Package scripts receive no SF_* settings, including the Git host tokens.
// Keep npm's proxy and registry settings.
function runCommand(file: string, args: string[], cwd: string): Promise<CommandResult> {
  return new Promise((resolve) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SF_')));
    const child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.once('error', (error) => resolve({ code: null, output: `${output}${error.message}` }));
    child.once('close', (code) => resolve({ code, output }));
  });
}
