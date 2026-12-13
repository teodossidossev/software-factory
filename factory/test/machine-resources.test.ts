// The run queue's resource sampler (src/machine-resources.ts): the production readers with injected
// inputs, the comparison with the thresholds, the reasons, the unreadable metrics and the free space
// of a path's nearest existing parent.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createQueueResourceCheck, type FreeSpace, freeSpace, GB, type ResourceInputs } from '../src/machine-resources.js';

const STATE = '/srv/sf state/state';
const calm: ResourceInputs = {
  platform: 'linux',
  readMeminfo: async () => 'MemTotal:       32000000 kB\nMemFree:         1000000 kB\nMemAvailable:   20971520 kB\n',
  loadavg: () => [0.5, 0.5, 0.5],
  freeSpace: async () => ({ device: 1, free: 100 * GB, total: 200 * GB }),
};
const thresholds = { stateDir: STATE, maxLoad: 4, minMemoryGb: 6, minDiskGb: 15 };

test('the readers: Linux MemAvailable in kB, freemem elsewhere, the 5-minute load, the available bytes of the state directory only', async () => {
  // MemAvailable: 6291456 kB is 6 GB: equal to the threshold starts, one more GB does not.
  const linux = { ...calm, readMeminfo: async () => 'MemTotal: 16000000 kB\nMemFree: 100 kB\nMemAvailable:    6291456 kB\n' };
  assert.deepEqual(await createQueueResourceCheck({ ...thresholds, minMemoryGb: 6 }, linux)(), { breach: null, unreadable: [] });
  assert.deepEqual(await createQueueResourceCheck({ ...thresholds, minMemoryGb: 7 }, linux)(), { breach: 'memory 6.0 GB under 7', unreadable: [] });
  // Only MemFree: memory unreadable, never a breach.
  const noAvailable = { ...calm, readMeminfo: async () => 'MemTotal: 16000000 kB\nMemFree: 100 kB\n', freemem: () => 0 };
  assert.deepEqual(await createQueueResourceCheck(thresholds, noAvailable)(), { breach: null, unreadable: ['memory'] });
  // Elsewhere os.freemem in bytes: 7516192768 is 7 GB; /proc/meminfo is not read.
  let meminfoRead = false;
  const mac: ResourceInputs = { ...calm, platform: 'darwin', freemem: () => 7516192768, readMeminfo: async () => {
    meminfoRead = true;
    return '';
  } };
  assert.deepEqual(await createQueueResourceCheck({ ...thresholds, minMemoryGb: 7 }, mac)(), { breach: null, unreadable: [] });
  assert.deepEqual(await createQueueResourceCheck({ ...thresholds, minMemoryGb: 7.5 }, mac)(), { breach: 'memory 7.0 GB under 7.5', unreadable: [] });
  assert.equal(meminfoRead, false);
  // The load is loadavg()[1]: [40, 2.5, 50] gives 2.5.
  const load = { ...calm, loadavg: () => [40, 2.5, 50] };
  assert.deepEqual(await createQueueResourceCheck({ ...thresholds, maxLoad: 2.5 }, load)(), { breach: null, unreadable: [] });
  assert.deepEqual(await createQueueResourceCheck({ ...thresholds, maxLoad: 2 }, load)(), { breach: 'load 2.5 over 2', unreadable: [] });
  // FreeSpace gets the state directory only; 9663676416 available bytes are 9 GB.
  const asked: string[] = [];
  const space: FreeSpace = async (path) => {
    asked.push(path);
    return { device: 7, free: 9663676416, total: 500 * GB };
  };
  assert.deepEqual(await createQueueResourceCheck({ ...thresholds, minDiskGb: 9 }, { ...calm, freeSpace: space })(), { breach: null, unreadable: [] });
  assert.deepEqual(await createQueueResourceCheck({ ...thresholds, minDiskGb: 15 }, { ...calm, freeSpace: space })(), { breach: 'disk 9.0 GB under 15 GB', unreadable: [] });
  assert.deepEqual(asked, [STATE, STATE]);
});

test('the first breach in load, memory, disk order is the reason, readings to one decimal and thresholds as given; the unreadable ones follow in the same order', async () => {
  const busy: ResourceInputs = {
    platform: 'linux',
    readMeminfo: async () => `MemAvailable: ${Math.round(3.2 * 1024 * 1024)} kB\n`,
    loadavg: () => [1, 31.24, 1],
    freeSpace: async () => ({ device: 1, free: 9.8 * GB, total: 100 * GB }),
  };
  const all = { stateDir: STATE, maxLoad: 30, minMemoryGb: 6, minDiskGb: 15 };
  assert.deepEqual(await createQueueResourceCheck(all, busy)(), { breach: 'load 31.2 over 30', unreadable: [] });
  assert.deepEqual(await createQueueResourceCheck({ ...all, maxLoad: 0 }, busy)(), { breach: 'memory 3.2 GB under 6', unreadable: [] });
  assert.deepEqual(await createQueueResourceCheck({ ...all, maxLoad: 0, minMemoryGb: 0 }, busy)(), { breach: 'disk 9.8 GB under 15 GB', unreadable: [] });
  // A reading just past the threshold breaches though it shows as the threshold.
  const edge = { ...busy, loadavg: () => [0, 30.01, 0] };
  assert.deepEqual(await createQueueResourceCheck(all, edge)(), { breach: 'load 30.0 over 30', unreadable: [] });
  // Load and disk unreadable, memory breached: the breach and both unreadable ones.
  const broken = { ...busy, loadavg: () => [1], freeSpace: () => Promise.reject(new Error('EACCES')) };
  assert.deepEqual(await createQueueResourceCheck(all, broken)(), { breach: 'memory 3.2 GB under 6', unreadable: ['load', 'disk'] });
});

test('a read that fails, throws at once or gives a negative, NaN or infinite reading is unreadable; every metric unreadable lets a start go', async () => {
  const failing: ResourceInputs = {
    platform: 'linux',
    readMeminfo: () => Promise.reject(new Error('ENOENT')),
    loadavg: () => {
      throw new Error('no loadavg');
    },
    freeSpace: () => {
      throw new Error('statfs');
    },
  };
  assert.deepEqual(await createQueueResourceCheck(thresholds, failing)(), { breach: null, unreadable: ['load', 'memory', 'disk'] });
  const odd: ResourceInputs = {
    platform: 'freebsd',
    freemem: () => -1,
    loadavg: () => [0, Number.NaN, 0],
    freeSpace: async () => ({ device: 1, free: Number.POSITIVE_INFINITY, total: 0 }),
  };
  assert.deepEqual(await createQueueResourceCheck(thresholds, odd)(), { breach: null, unreadable: ['load', 'memory', 'disk'] });
  const meminfo = (text: string): ResourceInputs => ({ ...calm, readMeminfo: async () => text });
  for (const text of ['MemAvailable: -5 kB\n', 'MemAvailable: lots kB\n', `MemAvailable: 1${'0'.repeat(400)} kB\n`, 'MemAvailable: 6291456\n', '']) {
    assert.deepEqual(await createQueueResourceCheck(thresholds, meminfo(text))(), { breach: null, unreadable: ['memory'] }, text);
  }
});

test('a threshold of 0 turns its metric off, its reading too', async () => {
  const called: string[] = [];
  const watched: ResourceInputs = {
    platform: 'linux',
    readMeminfo: async () => {
      called.push('memory');
      return 'MemAvailable: 1 kB\n';
    },
    loadavg: () => {
      called.push('load');
      return [99, 99, 99];
    },
    freeSpace: async () => {
      called.push('disk');
      return { device: 1, free: 0, total: 1 };
    },
  };
  assert.deepEqual(await createQueueResourceCheck({ stateDir: STATE, maxLoad: 0, minMemoryGb: 6, minDiskGb: 15 }, watched)(), { breach: 'memory 0.0 GB under 6', unreadable: [] });
  assert.deepEqual(called.sort(), ['disk', 'memory']);
  called.length = 0;
  assert.deepEqual(await createQueueResourceCheck({ stateDir: STATE, maxLoad: 4, minMemoryGb: 0, minDiskGb: 15 }, watched)(), { breach: 'load 99.0 over 4', unreadable: [] });
  assert.deepEqual(called.sort(), ['disk', 'load']);
  called.length = 0;
  assert.deepEqual(await createQueueResourceCheck({ stateDir: STATE, maxLoad: 4, minMemoryGb: 6, minDiskGb: 0 }, watched)(), { breach: 'load 99.0 over 4', unreadable: [] });
  assert.deepEqual(called.sort(), ['load', 'memory']);
  called.length = 0;
  assert.deepEqual(await createQueueResourceCheck({ stateDir: STATE, maxLoad: 0, minMemoryGb: 0, minDiskGb: 0 }, watched)(), { breach: null, unreadable: [] });
  assert.deepEqual(called, []);
});

test('freeSpace: a path that does not exist yet is measured on its nearest existing parent, with the bytes available to the user', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sf machine resources '));
  try {
    const here = await freeSpace(root);
    const deeper = await freeSpace(join(root, 'not yet', 'a\nb', 'state'));
    assert.equal(deeper.device, here.device);
    assert.equal(deeper.total, here.total);
    assert.ok(here.free >= 0 && here.free <= here.total);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
