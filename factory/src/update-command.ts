// sf update [--check|--abandon] [--no-smoke]: the install is the Git top level of this package's root; npm runs in the package.
// sf update --landing <id>: the automatic landing's updater, which sf serve starts detached (runLandingUpdate). The command's
// arguments and options; the update itself is src/update.ts.
import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { UsageError } from './commands.js';
import { serviceMemoryMax, stateDir } from './config.js';
import { FactoryError } from './errors.js';
import { gitToplevel } from './git.js';
import { callSocket } from './ipc.js';
import { updateService } from './service.js';
import { runCommand, runLandingUpdate, runUpdate } from './update.js';

// What the command needs of the CLI: the shell's environment for the service, whether sf serve answers, and this package's root.
export interface UpdateCommandDeps {
  env: NodeJS.ProcessEnv;
  serveAnswers: () => Promise<boolean>;
  packageRoot: string;
}

export async function updateCommand(args: string[], deps: UpdateCommandDeps): Promise<void> {
  const { serveAnswers, packageRoot } = deps;
  const { values, positionals } = parseArgs({ args, allowPositionals: true, strict: true, options: { check: { type: 'boolean' }, abandon: { type: 'boolean' }, 'no-smoke': { type: 'boolean' }, landing: { type: 'string' } } });
  if (positionals.length !== 0 || (values.check === true && values.abandon === true) || (values.landing !== undefined && (values.check === true || values.abandon === true || values['no-smoke'] === true))) {
    throw new UsageError('update takes no arguments, and --check or --abandon at most (with --no-smoke), or --landing <id> alone.');
  }
  const mode = values.check === true ? 'check' : values.abandon === true ? 'abandon' : 'update';
  // The memory drop-in the restart or start rewrites (src/service.ts): an invalid
  // SF_SERVICE_MEMORY_MAX refuses a normal update before the install is looked up, anything is
  // written or a job is drained; --check and --abandon restart nothing and do not read it.
  const memoryMax = mode === 'update' ? serviceMemoryMax(process.env) : undefined;
  const install = await gitToplevel(packageRoot);
  if (install === undefined) {
    throw new FactoryError('install_not_git', 'install_not_git: this factory is not in a Git clone; sf update updates a Git install only.');
  }
  const packageDir = relative(install, await realpath(packageRoot));
  const state = stateDir();
  const sf = join(install, packageDir, 'bin', 'sf');
  const options: Parameters<typeof runUpdate>[0] = {
    stateDir: state, install, packageDir,
    mode,
    smoke: values['no-smoke'] !== true,
    server: { answers: serveAnswers, request: (command, commandArgs) => callSocket(state, { command, args: commandArgs }) },
    service: updateService({ env: deps.env, serveAnswers, memoryMax }),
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
    print: (line) => console.log(line),
  };
  process.exitCode = values.landing !== undefined ? await runLandingUpdate(options, values.landing) : await runUpdate(options);
}
