// sf update [--check|--abandon] [--no-smoke]: the install is the Git top level of this package's root; npm runs in the package.
// sf update --auto: the update that sf serve starts by itself, detached, for what it has landed (runAutoUpdate). The command's
// arguments and options; the update itself is src/update.ts.
import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { failedAutoUpdate, installedClone, runAutoUpdate } from './auto-update.js';
import { UsageError } from './commands.js';
import { envFilePath, serviceMemoryMax, stateDir } from './config.js';
import { FactoryError } from './errors.js';
import { gitToplevel } from './git.js';
import { callSocket } from './ipc.js';
import { updateService } from './service.js';
import { type CommandResult, runUpdate, type UpdateOptions, type UpdateServer } from './update.js';

// What the command needs of the CLI: the settings of auth.env loaded, which gives the shell's environment for the service, whether sf serve
// answers and the pid it reports, and this package's root.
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
  // What can fail before the update itself begins.
  const prepare = async (): Promise<UpdateOptions> => {
    const env = deps.loadEnv();
    const mode = values.check === true ? 'check' : values.abandon === true ? 'abandon' : 'update';
    // The memory drop-in the restart or start rewrites (src/service.ts): an invalid
    // SF_SERVICE_MEMORY_MAX refuses a normal update before the install is looked up, anything is
    // written or a job is drained; --check and --abandon restart nothing and do not read it.
    const memoryMax = mode === 'update' ? serviceMemoryMax(process.env) : undefined;
    const install = await (values.auto === true ? installedClone : gitToplevel)(packageRoot); // by itself, a Git that does not start is told as that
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
      // The new code's smoke, in a process of its own.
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
  // By itself, a failure before the update begins is told like one of the update.
  const options = await prepare().catch((error: unknown) => failedAutoUpdate(withoutEnvLine(error), { stateDir: stateDir(), server: server(stateDir()), print }));
  process.exitCode = await runAutoUpdate(options);
}

// The failure as sf update --auto tells it: the file by its name, without the line's number that parseEnvFile's message gives.
function withoutEnvLine(error: unknown): unknown {
  return error instanceof FactoryError && error.code === 'invalid_env_file'
    ? new FactoryError(error.code, `invalid_env_file: ${basename(envFilePath() ?? 'auth.env')} has a line that is not KEY=VALUE; correct it.`) : error;
}

// npm with stdout and stderr together. It runs code of other people's packages, so it gets none of the
// factory's settings (SF_*, the Git host tokens too); the rest stays, as npm may need it (a proxy, a registry's token).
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
