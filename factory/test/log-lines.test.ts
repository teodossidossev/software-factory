// The lines of a log that hold one of some texts (src/log-lines.ts linesWith): wherever a chunk of
// 1 MiB ends, the line ends, a line that is too long, and the size read up to.
import assert from 'node:assert/strict';
import { type FileHandle, mkdir, open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { linesWith } from '../src/log-lines.js';
import { temp } from './support/harness.js';

const CHUNK = 1024 * 1024;
const LONGEST = 64 * 1024;

// A file of the content, opened to read; the caller closes it.
async function opened(content: string): Promise<FileHandle> {
  const dir = join(temp, 'log-lines');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'events.jsonl');
  await writeFile(path, content);
  return open(path, 'r');
}

async function lines(content: string, texts: readonly string[], size = Buffer.byteLength(content)): Promise<string[]> {
  const handle = await opened(content);
  try {
    const found: string[] = [];
    for await (const line of linesWith(handle, size, texts)) {
      found.push(line);
      assert.ok(found.length <= content.length, 'more lines than the file can have');
    }
    return found;
  } finally {
    await handle.close();
  }
}

// Lines without a text, bytes long together, the last newline included.
function filler(bytes: number): string {
  const line = `${'.'.repeat(99)}\n`;
  const rest = bytes % line.length;
  return line.repeat((bytes - rest) / line.length) + (rest === 0 ? '' : `${'.'.repeat(rest - 1)}\n`);
}

test('linesWith: a text at the start, in the middle and at the end of a chunk, the lines in the file\'s order', async () => {
  const last = 'end mark';
  const content = `mark first\n${filler(CHUNK / 2)}a mark in the middle\n`;
  const first = content + filler(CHUNK - content.length - last.length - 1) + `${last}\n`;
  assert.equal(first.length, CHUNK);
  assert.deepEqual(await lines(`${first}mark of the second chunk\n${filler(500)}`, ['mark']), ['mark first', 'a mark in the middle', last, 'mark of the second chunk']);
});

test('linesWith: a text, a letter of two bytes, a \\r\\n and a line cut by a chunk\'s end are whole, wherever the cut is', async () => {
  const line = 'before é mark é after';
  const bytes = Buffer.byteLength(line);
  // The chunk ends after each byte of the line, its \r and its \n included.
  for (let cut = 0; cut <= bytes + 2; cut += 1) {
    assert.deepEqual(await lines(`${filler(CHUNK - cut)}${line}\r\nmark next\n${filler(300)}`, ['mark']), [line, 'mark next'], `cut after ${cut} bytes`);
  }
});

test('linesWith: a line with two of the texts, or one of them twice, comes once; each text counts; without one of them, none', async () => {
  assert.deepEqual(await lines('a b\nb\nnothing\na a\nb a\n', ['a', 'b']), ['a b', 'b', 'a a', 'b a']);
  assert.deepEqual(await lines('one\ntwo\n', ['three']), []);
  assert.deepEqual(await lines('one\ntwo\n', []), []);
});

test('linesWith: every line holds the empty text and comes once, an empty line too, with and without a newline at the end', async () => {
  for (const texts of [[''], ['b', ''], ['', '']]) {
    assert.deepEqual(await lines('a\n\nb b\r\n\r\nc\n', texts), ['a', '', 'b b', '', 'c']);
    assert.deepEqual(await lines('\na\nb', texts), ['', 'a', 'b']);
    assert.deepEqual(await lines('\n', texts), ['']);
    assert.deepEqual(await lines('', texts), []);
  }
  // Over chunks: a chunk's end is no line's end, and a line over 64 KiB is passed over.
  const many = `${filler(CHUNK - 50)}${'é'.repeat(50)}\n`;
  for (const end of ['', '\n']) {
    assert.deepEqual(await lines(`${many}${'x'.repeat(CHUNK)}\nlast${end}`, ['']), [...many.split('\n').slice(0, -1), 'last']);
  }
});

test('linesWith: a line\'s end is no part of it, so a text that reaches into it is in no line', async () => {
  assert.deepEqual(await lines('a\nb\r\n\nc\n', ['\n']), []);
  assert.deepEqual(await lines('a\nb\r\n\nc\n', ['a\n', '\nb', 'b\r', 'c']), ['c']);
});

test('linesWith: a line over 64 KiB is passed over, longer than a chunk too, and the next line counts; one of 64 KiB counts', async () => {
  for (const long of [LONGEST + 1, CHUNK - 10, CHUNK, 2 * CHUNK + 5]) {
    for (const lead of ['', filler(CHUNK - LONGEST - 1), filler(CHUNK - 100)]) {
      for (const line of [`mark${'x'.repeat(long - 4)}`, `${'x'.repeat(long - 4)}mark`]) {
        assert.deepEqual(await lines(`${lead}${line}\nmark next\n`, ['mark']), ['mark next'], `${long} bytes after ${lead.length}`);
        assert.deepEqual(await lines(`${lead}mark before\n${line}`, ['mark']), ['mark before'], `${long} bytes at the end after ${lead.length}`);
      }
    }
  }
  // The most a line can have, its \r\n aside, at the start and over a chunk's end.
  const most = `${'x'.repeat(LONGEST - 4)}mark`;
  for (const lead of ['', filler(CHUNK - LONGEST), filler(CHUNK - LONGEST - 1), filler(CHUNK - LONGEST - 2), filler(CHUNK - 100)]) {
    for (const end of ['\n', '\r\n']) {
      const found = await lines(`${lead}${most}${end}mark next\n`, ['mark']);
      assert.deepEqual(found.map((line) => line.length), [LONGEST, 9], `after ${lead.length}`);
      assert.equal(found[0], most);
    }
  }
});

test('linesWith: \\r\\n ends a line and a lone \\r does not; the last line counts without a newline; an empty file has none', async () => {
  assert.deepEqual(await lines('mark 1\r\n\r\nmark 2\r\nmark\r3\nmark 4', ['mark']), ['mark 1', 'mark 2', 'mark\r3', 'mark 4']);
  assert.deepEqual(await lines('', ['mark']), []);
});

test('linesWith: bytes beyond size are not read, and a log that is shorter by then ends where it ends', async () => {
  assert.deepEqual(await lines('mark 1\nmark 2\nmark 3\n', ['mark'], 11), ['mark 1', 'mark']);
  assert.deepEqual(await lines('mark 1\nmark 2', ['mark'], 5 * CHUNK), ['mark 1', 'mark 2']);
  const handle = await opened(filler(3 * CHUNK));
  try {
    const reads = mock.method(handle, 'read');
    const size = 2 * CHUNK + 7;
    for await (const line of linesWith(handle, size, ['mark'])) {
      assert.fail(line);
    }
    const asked = reads.mock.calls.map((call) => (call.arguments as unknown as [Buffer, number, number, number]).slice(2));
    assert.deepEqual(asked, [[CHUNK, 0], [CHUNK, CHUNK], [7, 2 * CHUNK]]);
  } finally {
    await handle.close();
  }
});

test('linesWith gives the lines that a split of the whole text gives, over many lengths of a line', async () => {
  // A fixed sequence of numbers, so a failure comes again.
  let seed = 567;
  const next = (below: number): number => {
    seed = (seed * 48271) % 2147483647;
    return seed % below;
  };
  const all: string[] = [];
  for (let bytes = 0; bytes < 5 * CHUNK;) {
    const length = next(8) === 0 ? next(LONGEST + LONGEST / 2) : next(400);
    const text = ['', 'mark', '"state":{', 'é'][next(4)]!;
    const at = next(length + 1);
    const line = `${'x'.repeat(at)}${text}${'y'.repeat(length - at)}`;
    all.push(line);
    bytes += Buffer.byteLength(line) + 1;
  }
  const expected = all.filter((line) => Buffer.byteLength(line) <= LONGEST && (line.includes('mark') || line.includes('"state":{')));
  assert.ok(expected.length > 100);
  const found = await lines(all.join('\n'), ['"state":{', 'mark']);
  assert.equal(found.length, expected.length);
  assert.ok(found.every((line, index) => line === expected[index]));
});
