// The managed preview's sandbox (src/managed-preview.ts): the bubblewrap arguments and the process
// that runs the workspace's preview command in the handed-over checkout.
//
// The sandbox is the test command's (src/test-sandbox-args.ts bwrapArgs): the root read-only, fresh
// /dev and /proc, a private tmpfs at /tmp for scratch, no network but its own loopback
// (--unshare-net), its own PID namespace (--unshare-pid) and death with the factory
// (--die-with-parent); the runtime directories hidden. The checkout is bound read-only. The policy
// of src/protected-paths.ts decides the rest: the job's frozen snapshot must verify, the installed
// templates must be there and the overlay must not be replaced; the settings and state folders and
// the provider homes are hidden with their aliases, and so are the home's credentials
// (HOME_CREDENTIALS); after the checkout, its protected folders (its templates and the skills inside
// it) are bound read-only again, before any hidden path, so a hidden path inside one (an .env file)
// stays hidden. On top, everything a job's test command does not read is hidden:
// the job session's path denials (src/sandbox-denials.ts pathDenials, the checkout as the job's
// worktree), by each spelling: every home entry but the kept ones (HOME_KEPT, SF_SANDBOX_ALLOW_READ),
// the other workspaces' checkouts, the worktree root, the system's sockets and the checkout's .env
// files. A refusal of the policy (GuardRefusal), or denials that cannot be built (mount_unsafe), is
// the launch's.
//
// Inside, a shell starts the bridge (src/preview-bridge.ts), bound read-only at BRIDGE_PATH and run by
// the factory's Node, bound read-only at NODE_PATH (bwrap binds from the host's view, so neither may
// lie in a hidden folder), with the sandbox's stdin and stdout (the pipes to the relay), then runs the
// start script with the command in the foreground, its stdin, stdout and stderr on /dev/null; the
// start script tells the factory on fd 3 that the sandbox started. The environment is the test
// command's (testEnvironment) with HOST=127.0.0.1 and PORT=<port>. The process group is the sandbox's:
// kill ends it whole and waits for its exit.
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

// Where the bridge runs inside the sandbox: a read-only bind in the private /tmp, which is also the
// policy's scratch folder.
export const PREVIEW_SCRATCH = '/tmp/.sf-preview';
export const BRIDGE_PATH = `${PREVIEW_SCRATCH}/bridge.mjs`;
export const NODE_PATH = `${PREVIEW_SCRATCH}/node`;
// The compiled bridge beside this module.
const BRIDGE_SOURCE = fileURLToPath(new URL('./preview-bridge.js', import.meta.url));

// The shell that starts the bridge in the background on the sandbox's stdin and stdout and runs the
// start script ("$@") in the foreground with neither: $1 Node, $2 the bridge, $3 the port.
const LAUNCH_SCRIPT = 'node=$1 bridge=$2 port=$3; shift 3; exec 4<&0; "$node" "$bridge" "$port" <&4 4<&- 3>&- 2>/dev/null & exec 4<&-; exec "$@" </dev/null >/dev/null 2>&1';

// What a launch needs: the workspace and its checkout, the job's folder (its snapshot), the command
// and the port, the settings and state folders, the worktree root, the home and the factory's
// environment.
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

// A started sandbox: the pipes to and from the bridge, whether the sandbox started (fd 3's
// acknowledgement before its exit), its exit, and kill (the whole group, its exit awaited).
export interface PreviewProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly started: Promise<boolean>;
  readonly exited: Promise<void>;
  kill(): Promise<void>;
}

export type PreviewLauncher = (input: PreviewLaunchInput) => Promise<PreviewProcess>;

// The bwrap arguments of a preview (the file's header); GuardRefusal when the policy refuses or the
// path denials cannot be built.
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
  const mounts = ['--ro-bind', await realpath(bridge), BRIDGE_PATH, '--ro-bind', await realpath(node), NODE_PATH];
  const wrapper = ['/bin/sh', '-c', LAUNCH_SCRIPT, 'sh', NODE_PATH, BRIDGE_PATH, String(input.port)];
  return bwrapArgs({ command: input.command, cwd: checkout, hidden, rebinds: policy.protectedInWorktree, mounts, wrapper, readOnly: true });
}

// The sandbox's environment: testEnvironment's, with the preview's HOST and PORT.
export function previewEnvironment(env: NodeJS.ProcessEnv, port: number): NodeJS.ProcessEnv {
  return { ...testEnvironment(env), HOST: '127.0.0.1', PORT: String(port) };
}

// Starts the preview's sandbox with bwrap (the path findBwrap gave); GuardRefusal before anything
// starts when the policy refuses.
export function bwrapLauncher(bwrap: string): PreviewLauncher {
  return async (input) => {
    const args = await previewArgs(input);
    const child = spawn(bwrap, args, { cwd: '/', env: previewEnvironment(input.env, input.port), stdio: ['pipe', 'pipe', 'ignore', 'pipe'], detached: true });
    return processOf(child);
  };
}

// A spawned process as a PreviewProcess: started once fd 3 says so, exited at its close; kill sends
// SIGKILL to its group and waits for the exit. The factory's own exit kills the group too.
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
    } catch { // the group is already gone
    }
  };
  process.once('exit', killGroup);
  void exited.then(() => process.off('exit', killGroup));
  const started = new Promise<boolean>((resolve) => {
    const ack = child.stdio[3] as Readable | null | undefined;
    ack?.once('data', () => resolve(true));
    void exited.then(() => resolve(false));
  });
  // A pipe the sandbox closed: its errors end nothing of the factory's.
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
