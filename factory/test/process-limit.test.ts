// The memory limit of each single process (SF_PROCESS_MEMORY_MAX, src/process-limit.ts): the values of
// the setting, the exact prlimit command with a fake runner, its failures as one warning, and a real
// sf serve whose own limits the kernel shows and that an invalid value does not start.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { processMemoryMax } from '../src/config.js';
import { limitProcesses } from '../src/process-limit.js';
import { type CommandOutput, runCommand } from '../src/service.js';
import { newEnv, runCli, serve, stop } from './support/harness.js';

const DEFAULT_BYTES = 16_106_127_360;
const refusal = (value: string): string =>
  `SF_PROCESS_MEMORY_MAX must be off, or a number of bytes from 1G up, with an optional suffix K, M, G or T (at most 9007199254740991 bytes), got "${value}".`;
const warning = (reason: string): string =>
  `warning: the memory limit of each process (SF_PROCESS_MEMORY_MAX) could not be set in full: ${reason}; sf serve goes on.`;

const prlimitSkip = spawnSync('prlimit', ['--version']).status === 0 ? false : 'prlimit (util-linux) is not installed';

// limitProcesses for pid 4711 with a runner that records each command and answers with output.
async function limited(env: NodeJS.ProcessEnv, output: Partial<CommandOutput> = {}): Promise<{ commands: string[][]; lines: string[] }> {
  const commands: string[][] = [];
  const lines: string[] = [];
  await limitProcesses({
    env, pid: 4711, log: (line) => lines.push(line),
    run: async (file, args) => {
      commands.push([file, ...args]);
      return { code: 0, stdout: '', stderr: '', ...output };
    },
  });
  return { commands, lines };
}

test('SF_PROCESS_MEMORY_MAX: 15G when unset or empty; off, and a size from 1G up, in bytes; anything else is invalid_config', () => {
  assert.equal(processMemoryMax({}), DEFAULT_BYTES);
  assert.equal(processMemoryMax({ SF_PROCESS_MEMORY_MAX: '' }), DEFAULT_BYTES);
  for (const [value, expected] of [
    ['off', 'off'], ['1G', 2 ** 30], ['8G', 8 * 2 ** 30], ['16106127360', DEFAULT_BYTES], ['1048576K', 2 ** 30], ['1024M', 2 ** 30], ['1T', 2 ** 40],
    ['9007199254740991', Number.MAX_SAFE_INTEGER],
  ] as const) {
    assert.equal(processMemoryMax({ SF_PROCESS_MEMORY_MAX: value }), expected, value);
  }
  for (const value of ['0', '15', '900M', '1073741823', '15g', '15GB', '50%', '1.5G', '8192T', '9007199254740992', 'on', '-1G', ' 15G']) {
    assert.throws(() => processMemoryMax({ SF_PROCESS_MEMORY_MAX: value }), { code: 'invalid_config', message: refusal(value) }, value);
  }
});

test('limitProcesses runs one prlimit, the memory limit before the core limit, and prints nothing; off runs nothing', async () => {
  assert.deepEqual(await limited({}), { commands: [['prlimit', '--pid', '4711', '--data=16106127360', '--core=1']], lines: [] });
  assert.deepEqual(await limited({ SF_PROCESS_MEMORY_MAX: '4G' }), { commands: [['prlimit', '--pid', '4711', '--data=4294967296', '--core=1']], lines: [] });
  assert.deepEqual(await limited({ SF_PROCESS_MEMORY_MAX: 'off' }), { commands: [], lines: [] });
});

test('a prlimit that fails or cannot be started is one warning, not an error', async () => {
  assert.deepEqual((await limited({}, { code: 1, stderr: 'prlimit: failed to set the CORE resource limit: Operation not permitted\n' })).lines, [
    warning('prlimit: failed to set the CORE resource limit: Operation not permitted'),
  ]);
  assert.deepEqual((await limited({}, { code: 1 })).lines, [warning('prlimit ended with 1')]);
  // A program that is not there, through the real runCommand.
  const lines: string[] = [];
  await limitProcesses({ env: {}, log: (line) => lines.push(line), run: (_file, args) => runCommand('/nowhere/prlimit', args) });
  assert.deepEqual(lines, [warning('spawn /nowhere/prlimit ENOENT')]);
});

test('a prlimit run that rejects is the same one warning, not an error', async () => {
  const lines: string[] = [];
  const log = (line: string): number => lines.push(line);
  await limitProcesses({ env: {}, log, run: () => Promise.reject(new Error('spawn EPERM')) });
  // The real runCommand rejects where spawn itself throws, here for an argument that is too long.
  await limitProcesses({ env: {}, log, run: (file, args) => runCommand(file, [...args, 'x'.repeat(2 ** 20)]) });
  assert.deepEqual(lines, [warning('spawn EPERM'), warning('spawn E2BIG')]);
});

test('an invalid value throws before anything runs or is logged', async () => {
  const seen: string[] = [];
  await assert.rejects(limitProcesses({
    env: { SF_PROCESS_MEMORY_MAX: '15' }, log: (line) => seen.push(line),
    run: async (file) => {
      seen.push(file);
      return { code: 0, stdout: '', stderr: '' };
    },
  }), { code: 'invalid_config', message: refusal('15') });
  assert.deepEqual(seen, []);
});

test('sf serve with SF_PROCESS_MEMORY_MAX=4G has the memory limit and the core limit of 1 itself, soft and hard, and says nothing of it', { skip: prlimitSkip, timeout: 120_000 }, async () => {
  const served = await serve(await newEnv('process-limit', { SF_PROCESS_MEMORY_MAX: '4G' }));
  try {
    const limits = await readFile(`/proc/${served.child.pid}/limits`, 'utf8');
    assert.match(limits, /^Max data size +4294967296 +4294967296 +bytes/m);
    assert.match(limits, /^Max core file size +1 +1 +bytes/m);
  } finally {
    await stop(served);
  }
  assert.doesNotMatch(served.output, /SF_PROCESS_MEMORY_MAX/);
});

test('SF_PROCESS_MEMORY_MAX=15 stops the start of sf serve', { timeout: 120_000 }, async () => {
  const refused = await runCli(await newEnv('process-limit-invalid', { SF_PROCESS_MEMORY_MAX: '15' }), ['serve']);
  assert.equal(refused.code, 1);
  assert.ok(refused.stderr.includes(refusal('15')), refused.stderr);
});
