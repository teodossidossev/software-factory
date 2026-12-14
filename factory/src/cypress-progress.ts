// The spec headers of Cypress's run mode in an e2e command's output, read as the output comes: each
// stream (stdout, stderr) decoded as UTF-8 across its chunks and cut into lines on its own at LF and
// at CR; each whole line, its ANSI escape sequences removed (CSI, OSC and the two-character ones),
// matched against "Running:  <spec>  (N of M)". A header counts when N and M are positive integers
// with N ≤ M; the first header of each N goes to the caller's onSpec, a repeated N nowhere. A last
// line without its end is not matched until its end comes: Cypress ends every header. A line that
// can no longer be a header is not kept, so a long line of other output costs no memory.
import { StringDecoder } from 'node:string_decoder';

// One spec header: the spec's position N of M and its path as Cypress printed it.
export interface CypressSpec {
  n: number;
  m: number;
  spec: string;
}

// A whole escape sequence: CSI (ESC [ parameters intermediates final), OSC (ESC ] text BEL or ST),
// or ESC and one character (a character set's ESC ( B too).
const ESCAPE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[()][0-~]|[@-Z\\^_])/gu;
const HEADER = /^\s*Running:\s+(\S.*?)\s+\((\d+) of (\d+)\)\s*$/u;
const PREFIX = 'Running:';
// How long a line's text grows before it is checked for whether it can still be a header.
const CHECK_CHARS = 4096;

const strip = (text: string): string => text.replace(ESCAPE, '');

// The line of one stream read so far: its text, whether it is known to begin as a header (header:
// kept whole, not checked again) or known not to be one (skip: its rest is not kept).
interface StreamLine {
  text: string;
  header: boolean;
  skip: boolean;
}

export class CypressProgress {
  readonly #onSpec: (spec: CypressSpec) => void;
  readonly #decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  readonly #lines: Record<'stdout' | 'stderr', StreamLine> = { stdout: { text: '', header: false, skip: false }, stderr: { text: '', header: false, skip: false } };
  readonly #seen = new Set<number>();

  constructor(onSpec: (spec: CypressSpec) => void) {
    this.#onSpec = onSpec;
  }

  // Takes a chunk of one stream, matching each line it completes.
  push(chunk: Buffer, stream: 'stdout' | 'stderr'): void {
    const line = this.#lines[stream];
    const text = this.#decoders[stream].write(chunk);
    let start = 0;
    for (let end = lineEnd(text, start); end !== -1; end = lineEnd(text, start)) {
      this.#add(line, text.slice(start, end));
      this.#end(line);
      start = end + 1;
    }
    this.#add(line, text.slice(start));
  }

  // More text of the line. Past CHECK_CHARS its whole escape sequences go and its leading white
  // space shrinks to one (neither changes the match); then a line whose text before any cut
  // sequence cannot begin "Running:", or that stays that long without beginning so, is skipped.
  #add(line: StreamLine, text: string): void {
    if (line.skip || text === '') {
      return;
    }
    line.text += text;
    if (line.header || line.text.length <= CHECK_CHARS) {
      return;
    }
    line.text = strip(line.text).replace(/^\s+/u, ' ');
    const head = line.text.trimStart().split('\u001b')[0]!;
    line.header = head.startsWith(PREFIX);
    if (!line.header && (line.text.length > CHECK_CHARS || !PREFIX.startsWith(head))) {
      Object.assign(line, { text: '', skip: true });
    }
  }

  // Ends a line: a header whose N is new goes to onSpec; the next line starts afresh.
  #end(line: StreamLine): void {
    const match = line.skip ? null : HEADER.exec(strip(line.text));
    Object.assign(line, { text: '', header: false, skip: false });
    if (match === null) {
      return;
    }
    const [n, m] = [Number(match[2]), Number(match[3])];
    if (!Number.isSafeInteger(n) || !Number.isSafeInteger(m) || n < 1 || n > m || this.#seen.has(n)) {
      return;
    }
    this.#seen.add(n);
    this.#onSpec({ n, m, spec: match[1]! });
  }
}

// The index of the first LF or CR of text from start, or -1.
function lineEnd(text: string, start: number): number {
  const lf = text.indexOf('\n', start);
  const cr = text.indexOf('\r', start);
  return lf === -1 ? cr : cr === -1 ? lf : Math.min(lf, cr);
}
