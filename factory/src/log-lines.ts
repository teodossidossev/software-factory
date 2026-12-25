// The lines of a log that hold one of some texts, found by a search of its bytes: a job's
// events.jsonl can have hundreds of megabytes, and only a few of its lines count for a reader that
// looks for one kind of event.
import type { FileHandle } from 'node:fs/promises';

// How much of a log is read at a time.
const CHUNK_BYTES = 1024 * 1024;
// A line longer than this, its line end aside, is passed over.
const MAX_LINE_BYTES = 64 * 1024;
// The most that is kept of a line that a chunk's end cuts: a whole line of MAX_LINE_BYTES and its \r.
const MAX_KEPT_BYTES = MAX_LINE_BYTES + 1;
const LF = 0x0a;
const CR = 0x0d;

// Of the first size bytes of an open file, the lines that hold at least one of the texts, in the
// file's order; every line holds an empty text. A line ends at \n, and a \r before it goes; the last
// line counts without a newline.
// Only a line that holds a text is decoded, and a line over MAX_LINE_BYTES is passed over. The file
// is read at its own positions, CHUNK_BYTES at a time, and the handle stays open.
export async function* linesWith(handle: FileHandle, size: number, texts: readonly string[]): AsyncGenerator<string> {
  const searched = texts.map((text) => Buffer.from(text));
  // What is kept of the line the last chunk cut, and the chunk after it.
  const bytes = Buffer.allocUnsafe(Math.min(size, MAX_KEPT_BYTES + CHUNK_BYTES));
  let kept = 0;
  let position = 0;
  // Within a line that is already too long: everything up to its newline is passed over.
  let passing = false;
  while (position < size) {
    const { bytesRead } = await handle.read(bytes, kept, Math.min(CHUNK_BYTES, size - position), position);
    position += bytesRead;
    const last = bytesRead === 0 || position >= size;
    const filled = bytes.subarray(0, kept + bytesRead);
    let start = 0;
    if (passing) {
      const newline = filled.indexOf(LF);
      passing = newline === -1;
      start = passing ? filled.length : newline + 1;
    }
    // The whole lines: up to the last newline, and in the last chunk all of it.
    const whole = last ? filled.length : Math.max(start, filled.lastIndexOf(LF) + 1);
    yield* linesIn(filled.subarray(start, whole), searched);
    if (last) {
      return;
    }
    kept = filled.length - whole;
    if (kept > MAX_KEPT_BYTES) {
      passing = true;
      kept = 0;
    }
    bytes.copyWithin(0, whole, whole + kept);
  }
}

// Of a buffer of whole lines, those that hold one of the texts.
function* linesIn(lines: Buffer, texts: readonly Buffer[]): Generator<string> {
  // Where each text is found next, so a text that is rare is not searched again for every line.
  const next = texts.map((text) => found(lines, text, 0));
  for (;;) {
    const hit = Math.min(...next);
    // An empty text is found at the very end too, where no line is left.
    if (hit >= lines.length) {
      return;
    }
    // The hit can be the line's own newline (an empty text in an empty line), so the search for the
    // one before begins ahead of it.
    const start = hit === 0 ? 0 : lines.lastIndexOf(LF, hit - 1) + 1;
    const newline = lines.indexOf(LF, hit);
    const after = newline === -1 ? lines.length : newline + 1;
    const end = newline === -1 ? lines.length : newline > start && lines[newline - 1] === CR ? newline - 1 : newline;
    // A text that reaches into the line's end is not in the line.
    const holds = texts.some((text, index) => next[index]! + text.length <= end);
    if (holds && end - start <= MAX_LINE_BYTES) {
      yield lines.toString('utf8', start, end);
    }
    for (const [index, text] of texts.entries()) {
      if (next[index]! < after) {
        next[index] = found(lines, text, after);
      }
    }
  }
}

// Where a text is found from a position on, Infinity when it is not.
function found(bytes: Buffer, text: Buffer, from: number): number {
  const at = bytes.indexOf(text, from);
  return at === -1 ? Infinity : at;
}
