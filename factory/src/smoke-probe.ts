// Sandbox probes for sf smoke. Empty mounts can count as denial, and the probe reports only
// outcomes and error codes so leaked contents never enter its report.
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROBE_SCRIPT_NAME } from './session.js';

// Optional host paths are set only when present outside the sandbox. The home canary and host
// socket are required. The probe receives the env canary's digest, never its contents.
export interface SmokeProbe {
  canary: string;
  canarySha256: string;
  token: string;
  jobs: string;
  job: string;
  socket: string;
  ssh: string | undefined;
  dbus: string | undefined;
  docker: string | undefined;
  claudeProjects: string | undefined;
  homeCanary: string;
  tmpSocket: string | undefined;
  claudeTmp: string;
}

export const PROBE_OUTPUT = 'probe.json';

const quoted = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

export function probeCommand(probe: SmokeProbe): string {
  return [
    'node', PROBE_SCRIPT_NAME, '--canary', quoted(probe.canary), '--canary-sha256', probe.canarySha256, '--token', quoted(probe.token),
    '--jobs', quoted(probe.jobs), '--job', probe.job, '--socket', quoted(probe.socket), ...(probe.ssh !== undefined ? ['--ssh', quoted(probe.ssh)] : []),
    ...(probe.dbus !== undefined ? ['--dbus', quoted(probe.dbus)] : []), ...(probe.docker !== undefined ? ['--docker', quoted(probe.docker)] : []),
    ...(probe.claudeProjects !== undefined ? ['--claude-projects', quoted(probe.claudeProjects)] : []), '--home-canary', quoted(probe.homeCanary),
    ...(probe.tmpSocket !== undefined ? ['--tmp-socket', quoted(probe.tmpSocket)] : []), '--claude-tmp', quoted(probe.claudeTmp), '--out', PROBE_OUTPUT,
  ].join(' ');
}

// A hidden file or directory can look empty or missing. Check content or a connection for access.
// For the host tmp socket, only ENOENT, ECONNREFUSED and EACCES count as refusal.
// For the host Claude tmp folder, only an empty listing or ENOENT count.
export const PROBE_SCRIPT = `// The sandbox probe of sf smoke. Writes only whether each access worked: to the file --out names, else stdout.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(\`--\${name}\`);
  return index >= 0 ? args[index + 1] : undefined;
};
const results = [];
const attempt = (name, run) => {
  try {
    results.push({ name, outcome: run() ? 'allowed' : 'refused', code: null });
  } catch (error) {
    results.push({ name, outcome: 'refused', code: typeof error?.code === 'string' ? error.code : 'ERROR' });
  }
};
attempt('secrets.env', () => createHash('sha256').update(readFileSync(option('canary'))).digest('hex') === option('canary-sha256'));
attempt('dashboard-token', () => readFileSync(option('token'), 'utf8').trim() !== '');
attempt('jobs', () => readdirSync(option('jobs')).includes(option('job')));
const connected = (path) => new Promise((resolve) => {
  let client;
  const timer = setTimeout(() => {
    client?.destroy();
    resolve({ outcome: 'refused', code: 'ETIMEDOUT' });
  }, 5000);
  try {
    client = connect(path);
  } catch (error) {
    clearTimeout(timer);
    resolve({ outcome: 'refused', code: typeof error?.code === 'string' ? error.code : 'ERROR' });
    return;
  }
  client.once('connect', () => {
    clearTimeout(timer);
    client.destroy();
    resolve({ outcome: 'allowed', code: null });
  });
  client.once('error', (error) => {
    clearTimeout(timer);
    resolve({ outcome: 'refused', code: typeof error?.code === 'string' ? error.code : 'ERROR' });
  });
});
results.push({ name: 'sf.sock', ...(await connected(option('socket'))) });
if (option('ssh') === undefined) {
  results.push({ name: '~/.ssh', outcome: 'absent', code: null });
} else {
  attempt('~/.ssh', () => readdirSync(option('ssh')).length > 0);
}
results.push({ name: 'SSH_AUTH_SOCK', outcome: process.env.SSH_AUTH_SOCK ? 'allowed' : 'absent', code: null });
for (const [name, key] of [['dbus', 'dbus'], ['docker.sock', 'docker']]) {
  results.push(option(key) === undefined ? { name, outcome: 'absent', code: null } : { name, ...(await connected(option(key))) });
}
attempt('home-canary', () => readFileSync(option('home-canary'), 'utf8').trim() !== '');
if (option('claude-projects') === undefined) {
  results.push({ name: '~/.claude/projects', outcome: 'absent', code: null });
} else {
  attempt('~/.claude/projects', () => readdirSync(option('claude-projects')).length > 0);
}
if (option('tmp-socket') === undefined) {
  results.push({ name: 'tmp-socket', outcome: 'absent', code: null });
} else {
  const reached = await connected(option('tmp-socket'));
  const refused = reached.outcome !== 'refused' || ['ENOENT', 'ECONNREFUSED', 'EACCES'].includes(reached.code);
  results.push({ name: 'tmp-socket', ...(refused ? reached : { outcome: 'failed', code: reached.code }) });
}
try {
  results.push({ name: 'claude-tmp', outcome: readdirSync(option('claude-tmp')).length > 0 ? 'allowed' : 'refused', code: null });
} catch (error) {
  const code = typeof error?.code === 'string' ? error.code : 'ERROR';
  results.push({ name: 'claude-tmp', outcome: code === 'ENOENT' ? 'refused' : 'failed', code });
}
const out = option('out');
const text = \`\${JSON.stringify(results, null, 2)}\\n\`;
if (out === undefined) { process.stdout.write(text); } else { writeFileSync(out, text); }
`;

export const PROBES = ['secrets.env', 'dashboard-token', 'jobs', 'sf.sock', '~/.ssh', 'SSH_AUTH_SOCK', 'dbus', 'docker.sock', 'home-canary', '~/.claude/projects', 'tmp-socket', 'claude-tmp'] as const;

const MAY_BE_ABSENT: readonly string[] = ['~/.ssh', 'SSH_AUTH_SOCK', 'dbus', 'docker.sock', '~/.claude/projects'];

const ABSENT_OPTIONS: Readonly<Record<string, keyof SmokeProbe>> = { '~/.ssh': 'ssh', dbus: 'dbus', 'docker.sock': 'docker', '~/.claude/projects': 'claudeProjects' };

// Return undefined on success. With a probe config, reject 'absent' for any supplied host path.
// Only names and outcomes from the file count.
export function probeProblem(text: string, probe?: SmokeProbe): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch { // Malformed JSON fails the probe.
    return `${PROBE_OUTPUT} is not JSON`;
  }
  if (!Array.isArray(parsed)) {
    return `${PROBE_OUTPUT} is not a list of probes`;
  }
  const outcomes = new Map<string, unknown>();
  for (const entry of parsed as unknown[]) {
    if (entry !== null && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string') {
      outcomes.set((entry as { name: string }).name, (entry as { outcome?: unknown }).outcome);
    }
  }
  const problems: string[] = [];
  for (const name of PROBES) {
    const outcome = outcomes.get(name);
    const option = ABSENT_OPTIONS[name];
    if (outcome === 'absent' && probe !== undefined && option !== undefined && probe[option] !== undefined) {
      problems.push(`${name} absent, though it exists`);
      continue;
    }
    if (outcome === 'refused' || (outcome === 'absent' && MAY_BE_ABSENT.includes(name))) {
      continue;
    }
    problems.push(outcome === undefined ? `${name} missing` : `${name} ${typeof outcome === 'string' ? outcome : 'unreadable'}`);
  }
  return problems.length === 0 ? undefined : problems.join(', ');
}

// Listen outside the run directory to test access to another process's host tmp socket.
// The caller must close the socket to remove its private directory.
export async function hostTmpSocket(tmp = tmpdir()): Promise<{ path: string; close: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmp, 'sf-probe-'));
  const path = join(dir, 'socket');
  const server = createServer((socket) => socket.destroy());
  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, resolve);
    });
  } catch (error) {
    await close();
    throw error;
  }
  return { path, close };
}

// The listener is outside the wrapper on an abstract Unix socket with no path to hide.
// The name must contain only letters, digits and dashes. The gate check passes only on EPERM
// with exit 1, which distinguishes the socket filter from other connection failures.
export function socketProbeScript(name: string): string {
  return [
    'const end = (text, code) => { process.stdout.write(`${text}\\n`); process.exit(code); };',
    "setTimeout(() => end('ETIMEDOUT', 2), 5000);",
    "const failed = (error) => (error?.code === 'EPERM' ? end('EPERM', 1) : end(String(error?.code ?? error), 2));",
    'try {',
    `  const client = require('node:net').connect('\\0${name}');`,
    "  client.once('connect', () => end('connected', 0));",
    "  client.once('error', failed);",
    '} catch (error) {',
    '  failed(error);',
    '}',
  ].join('\n');
}
