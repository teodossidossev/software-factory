// Reads Cypress run-mode spec headers from stdout and stderr independently.
// Only complete lines count. The first header for each spec number wins across both streams.
// Drop long lines without the header prefix to limit memory use.
import { StringDecoder } from 'node:string_decoder';

export interface CypressSpec {
  n: number;
  m: number;
  spec: string;
}

const ESCAPE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[()][0-~]|[@-Z\\^_])/gu;
const HEADER = /^\s*Running:\s+(\S.*?)\s+\((\d+) of (\d+)\)\s*$/u;
const PREFIX = 'Running:';
const CHECK_CHARS = 4096;

const strip = (text: string): string => text.replace(ESCAPE, '');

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

  // Strip complete escapes and fold leading whitespace before deciding whether to drop a long line.
  // Once the prefix is known, keep the full header even past the threshold.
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

function lineEnd(text: string, start: number): number {
  const lf = text.indexOf('\n', start);
  const cr = text.indexOf('\r', start);
  return lf === -1 ? cr : cr === -1 ? lf : Math.min(lf, cr);
}
