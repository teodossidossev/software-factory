// Search event logs as bytes so sparse matches in large logs need little decoding.
import type { FileHandle } from 'node:fs/promises';

const CHUNK_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 64 * 1024;
// Keep room for the carriage return when a maximum-length line crosses a chunk boundary.
const MAX_KEPT_BYTES = MAX_LINE_BYTES + 1;
const LF = 0x0a;
const CR = 0x0d;

// Read up to size bytes by position and leave the handle open. Skip lines over MAX_LINE_BYTES.
// An empty search text matches any eligible line. The final line may have no newline.
// Strip LF or CRLF before applying the line length limit.
export async function* linesWith(handle: FileHandle, size: number, texts: readonly string[]): AsyncGenerator<string> {
  const searched = texts.map((text) => Buffer.from(text));
  const bytes = Buffer.allocUnsafe(Math.min(size, MAX_KEPT_BYTES + CHUNK_BYTES));
  let kept = 0;
  let position = 0;
  // Ignore the rest of an overlong line even when it spans more chunks.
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

function* linesIn(lines: Buffer, texts: readonly Buffer[]): Generator<string> {
  // Cache each text's next hit so rare texts need not be searched again on every line.
  const next = texts.map((text) => found(lines, text, 0));
  for (;;) {
    const hit = Math.min(...next);
    // An empty text can match at EOF, where there is no line.
    if (hit >= lines.length) {
      return;
    }
    // Search strictly before the hit because an empty line can match on its newline.
    const start = hit === 0 ? 0 : lines.lastIndexOf(LF, hit - 1) + 1;
    const newline = lines.indexOf(LF, hit);
    const after = newline === -1 ? lines.length : newline + 1;
    const end = newline === -1 ? lines.length : newline > start && lines[newline - 1] === CR ? newline - 1 : newline;
    // A match must end before the line ending.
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

function found(bytes: Buffer, text: Buffer, from: number): number {
  const at = bytes.indexOf(text, from);
  return at === -1 ? Infinity : at;
}
