// Launch the preview in a read-only checkout with its own loopback.
// Reuse the test sandbox's mount rules and the job's read denials. Bind protected folders
// before hiding denied files inside them so a rebind cannot expose an .env file.
import { type ChildProcess, spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { GuardRefusal, protectedPaths } from './protected-paths.js';
import { HOME_CREDENTIALS, mountPoint, pathDenials } from './sandbox-denials.js';
import { skillsSource } from './skills.js';
import { testEnvironment } from './test-command.js';
import { bwrapArgs, hiddenMounts, RUNTIME_DIRS } from './test-sandbox-args.js';

export const PREVIEW_SCRATCH = '/tmp/.sf-preview';
export const BRIDGE_PATH = `${PREVIEW_SCRATCH}/bridge.mjs`;
export const NODE_PATH = `${PREVIEW_SCRATCH}/node`;
const BRIDGE_SOURCE = fileURLToPath(new URL('./preview-bridge.js', import.meta.url));

// Save the relay input on fd 4 because the shell can redirect a background job's stdin.
// Keep the preview command off the relay's pipes, and give fd 3 only to the start script.
const LAUNCH_SCRIPT = 'node=$1 bridge=$2 port=$3; shift 3; exec 4<&0; "$node" "$bridge" "$port" <&4 4<&- 3>&- 2>/dev/null & exec 4<&-; exec "$@" </dev/null >/dev/null 2>&1';

export interface PreviewLaunchInput {
  workspace: string;
  checkout: string;
  jobDir: string;
  command: string;
  port: number;
  configDir: string;
  stateDir: string;
  worktreeRoot: string;
  home: string;
  env: NodeJS.ProcessEnv;
}

// The pipes carry bridge frames. Startup requires an acknowledgement on fd 3.
export interface PreviewProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly started: Promise<boolean>;
  readonly exited: Promise<void>;
  kill(): Promise<void>;
}

export type PreviewLauncher = (input: PreviewLaunchInput) => Promise<PreviewProcess>;

export async function previewArgs(input: PreviewLaunchInput, node: string = process.execPath, bridge: string = BRIDGE_SOURCE): Promise<string[]> {
  const checkout = await realpath(input.checkout);
  const policy = await protectedPaths({
    workspace: input.workspace, worktree: checkout, jobDir: input.jobDir, stateDir: input.stateDir, configDir: input.configDir, home: input.home, env: input.env,
    role: 'review', restore: [], skillSources: [skillsSource(input.env).dir], scratch: PREVIEW_SCRATCH,
  });
  const credentials = HOME_CREDENTIALS.flatMap((path) => [join(input.home, path), mountPoint(join(input.home, path))]);
  const denials = await pathDenials({
    session: 'job', workspace: input.workspace, checkout, worktree: checkout, stateDir: input.stateDir, worktreeRoot: input.worktreeRoot, configDir: input.configDir,
    env: { ...input.env, HOME: input.home },
  }).catch((error: unknown) => {
    throw new GuardRefusal('mount_unsafe', `The preview's path denials could not be built: ${(error as Error).message}`);
  });
  const hidden = await hiddenMounts([...RUNTIME_DIRS, ...policy.hidden, ...credentials, ...denials.sandbox.denyRead], checkout);
  // Bubblewrap takes bind sources from the host, even if their directories are hidden inside.
  const mounts = ['--ro-bind', await realpath(bridge), BRIDGE_PATH, '--ro-bind', await realpath(node), NODE_PATH];
  const wrapper = ['/bin/sh', '-c', LAUNCH_SCRIPT, 'sh', NODE_PATH, BRIDGE_PATH, String(input.port)];
  return bwrapArgs({ command: input.command, cwd: checkout, hidden, rebinds: policy.protectedInWorktree, mounts, wrapper, readOnly: true });
}

export function previewEnvironment(env: NodeJS.ProcessEnv, port: number): NodeJS.ProcessEnv {
  return { ...testEnvironment(env), HOST: '127.0.0.1', PORT: String(port) };
}

export function bwrapLauncher(bwrap: string): PreviewLauncher {
  return async (input) => {
    const args = await previewArgs(input);
    const child = spawn(bwrap, args, { cwd: '/', env: previewEnvironment(input.env, input.port), stdio: ['pipe', 'pipe', 'ignore', 'pipe'], detached: true });
    return processOf(child);
  };
}

// The child must lead its own process group. Kill signals the group and waits for the child.
// Factory exit also signals the group. A spawn error settles exited before close.
export function processOf(child: ChildProcess): PreviewProcess {
  const exited = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
    child.once('error', () => resolve());
  });
  const killGroup = (): void => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch { // The group may have already exited. The child's close event settles exited.
    }
  };
  process.once('exit', killGroup);
  void exited.then(() => process.off('exit', killGroup));
  const started = new Promise<boolean>((resolve) => {
    const ack = child.stdio[3] as Readable | null | undefined;
    ack?.once('data', () => resolve(true));
    void exited.then(() => resolve(false));
  });
  // Handle pipe errors even when the relay has not attached or has already closed.
  child.stdin?.on('error', () => undefined);
  child.stdout?.on('error', () => undefined);
  return {
    stdin: child.stdin!,
    stdout: child.stdout!,
    started,
    exited,
    async kill() {
      killGroup();
      child.stdin?.destroy();
      child.stdout?.destroy();
      await exited;
    },
  };
}
