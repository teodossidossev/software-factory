// The output evidence of the command steps' results (src/review-results.ts: the workspace's tests,
// the merge check's rounds, the e2e command): the command's combined stdout and stderr as it comes,
// bounded to its last MAX_EVIDENCE_BYTES (OutputTail), cut to its first whole line, cleaned as the
// classic records clean output, redacted as reviewer output is (Redactor.freeText) and kept as
// evidence/<step>/<attempt>/output.log of the job's directory, mode 0600, beside the attempt's
// result. Unless the output would be withheld (Redactor.withholds), the redaction cannot be built
// or the file cannot be written: then the result says so in omissions, with a fixed reason. The
// write, for every attempt, a log or not: the attempt's id first, claimed by an exclusive mkdir of
// its own folder (a taken id tries a fresh one), the log through a temp file and a rename, then the
// result under that same id (writeResultAt), which never retries under another; a result that
// cannot be written takes its folder with it. An attempt whose folder cannot be claimed (a linked
// or unwritable evidence folder, every try taken) records no result. Nothing here throws to the
// classic code: any failure is logged as one fixed line.
// The dashboard reads a file back only through evidenceBytes: one its result lists, a regular file
// of at most MAX_EVIDENCE_BYTES in the attempt's own folder, no link on the way.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ownDir } from './decision-settings.js';
import { Redactor } from './redact.js';
import { commandClassic, resultGapLine, type ResultSite, writeResultAt } from './review-result-store.js';
import { attemptId, type CommandStep, evidenceFolder, type ResultEvidence, type ResultOmission, type ReviewResult, type Scrub } from './review-results.js';
import { factoryTokens } from './secrets.js';
import { cleanOutput } from './test-command.js';

// The most of an output a log keeps, and the largest evidence file the dashboard serves, in bytes.
export const MAX_EVIDENCE_BYTES = 256 * 1024;
// The name of an attempt's output log in its folder.
export const EVIDENCE_LOG = 'output.log';
// How many fresh ids a claim tries when an attempt's folder is taken already.
const CLAIM_TRIES = 3;

// The BEGIN and END markers of a private key block: the redaction matches a key from its BEGIN
// marker on (to its END marker, or the text's end), so the lines of a key whose BEGIN marker was
// cut off would pass it. They are read on bytes decoded as latin1 (one character per byte; the
// markers are ASCII) and normalized as cleanOutput normalizes output before the redaction sees it:
// its escape sequences removed, then its NULs (cleanOutput's patterns, in its order).
const KEY_MARKER = /-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----/gu;
const KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/u;
// eslint-disable-next-line no-control-regex
const NORMALIZED_OUT = [/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, /\0/gu];
// The raw bytes before each new chunk read again with it: enough for an escape sequence left
// unfinished at a chunk's end and the longest marker (with sequences inside it) that runs on into
// the next chunk.
const MARKER_CARRY = 256;

// Raw text (latin1) as the markers are read: normalized, and where each normalized character stands
// in the raw text, so a match can be placed among the raw bytes.
function normalized(raw: string): { text: string; rawEnd: (end: number) => number } {
  let text = raw;
  // at[i]: the raw index of the i-th character of text.
  let at = Array.from({ length: raw.length }, (_, index) => index);
  for (const pattern of NORMALIZED_OUT) {
    let kept = '';
    const keptAt: number[] = [];
    let from = 0;
    const keep = (to: number): void => {
      kept += text.slice(from, to);
      for (let index = from; index < to; index += 1) {
        keptAt.push(at[index]!);
      }
    };
    for (const match of text.matchAll(pattern)) {
      keep(match.index);
      from = match.index + match[0].length;
    }
    keep(text.length);
    text = kept;
    at = keptAt;
  }
  // The raw index just after the normalized character before end.
  return { text, rawEnd: (end) => (end === 0 ? 0 : at[end - 1]! + 1) };
}

// Whether a private key is open after carry + fresh (raw latin1), starting from open: each marker
// counts once, in the read where it ends among the fresh bytes (one that ends in the carry was
// counted with the bytes before), and the last one decides (BEGIN opens, END closes).
function keyOpenAfter(carry: string, fresh: string, open: boolean): boolean {
  const read = normalized(carry + fresh);
  let state = open;
  for (const match of read.text.matchAll(KEY_MARKER)) {
    if (read.rawEnd(match.index + match[0].length) > carry.length) {
      state = match[1] === 'BEGIN';
    }
  }
  return state;
}

// The bytes of a tail that starts inside an open key, redacted: from its start to the end of the
// next END marker as [redacted], the rest as it is; all of it when no END marker follows.
function redactOpenKey(bytes: Buffer): Buffer {
  const read = normalized(bytes.toString('latin1'));
  const end = KEY_END.exec(read.text);
  const redacted = Buffer.from('[redacted]', 'utf8');
  return end === null ? redacted : Buffer.concat([redacted, bytes.subarray(read.rawEnd(end.index + end[0].length))]);
}

// The last bytes of a command's output as they come: at most MAX_EVIDENCE_BYTES (and one chunk)
// held at a time; received counts every byte. Of the bytes let go it keeps only whether they leave
// a private key open, and their last MARKER_CARRY bytes.
export class OutputTail {
  readonly #chunks: Buffer[] = [];
  #held = 0;
  // Whether the bytes held start in the middle of a line: the last byte let go was not an LF.
  #midLine = false;
  // Whether the bytes let go end inside a private key (keyOpenAfter), and their last bytes (latin1).
  #keyOpen = false;
  #carry = '';
  received = 0;

  // Takes the next chunk; the oldest chunks go once the rest holds MAX_EVIDENCE_BYTES without them.
  push(chunk: Buffer): void {
    if (chunk.length === 0) {
      return;
    }
    this.#chunks.push(chunk);
    this.#held += chunk.length;
    this.received += chunk.length;
    while (this.#held - this.#chunks[0]!.length >= MAX_EVIDENCE_BYTES) {
      const gone = this.#chunks.shift()!;
      this.#held -= gone.length;
      this.#midLine = gone.at(-1) !== 0x0a;
      const fresh = gone.toString('latin1');
      this.#keyOpen = keyOpenAfter(this.#carry, fresh, this.#keyOpen);
      this.#carry = (this.#carry + fresh).slice(-MARKER_CARRY);
    }
  }

  // The bytes kept: lastBytes of what is held, then, when a private key is open where they start
  // (keyOpenAfter the bytes let go and what lastBytes left out), redacted to the key's END marker
  // (redactOpenKey). cut: when anything of the output was left out.
  bytes(): { bytes: Buffer; cut: boolean } {
    const held = Buffer.concat(this.#chunks);
    const kept = lastBytes(held, this.#midLine);
    const open = keyOpenAfter(this.#carry, held.subarray(0, held.length - kept.bytes.length).toString('latin1'), this.#keyOpen);
    return { bytes: open ? redactOpenKey(kept.bytes) : kept.bytes, cut: kept.cut || this.received > this.#held };
  }
}

// The last MAX_EVIDENCE_BYTES of bytes. When they start in the middle of a line (the bytes before
// them, or before bytes itself when midLine, do not end with an LF), that partial line goes, up to
// and with its LF, before any redaction sees it (a secret cut there would no longer match); one
// without any LF is all partial line, so nothing is kept. cut: whether anything was left out.
export function lastBytes(bytes: Buffer, midLine = false): { bytes: Buffer; cut: boolean } {
  const over = bytes.length > MAX_EVIDENCE_BYTES;
  const tail = over ? bytes.subarray(bytes.length - MAX_EVIDENCE_BYTES) : bytes;
  if (!(over ? bytes[bytes.length - MAX_EVIDENCE_BYTES - 1] !== 0x0a : midLine)) {
    return { bytes: tail, cut: over };
  }
  return { bytes: tail.subarray(tail.indexOf(0x0a) + 1 || tail.length), cut: true };
}

// The log of an output as kept: its tail cut first (OutputTail.bytes: lastBytes, and the rest of a
// private key the cut began in left out), cleaned (cleanOutput), then redacted (redactor.freeText),
// and bounded again, since a redaction may lengthen it; withheld (undefined) when the redactor would
// withhold the cut text (redactor.withholds). cut: whether anything of the output was left out.
export function logText(output: OutputTail, redactor: Pick<Redactor, 'freeText' | 'withholds'>): { text: string; cut: boolean } | undefined {
  const tail = output.bytes();
  const clean = cleanOutput(tail.bytes.toString('utf8'));
  if (redactor.withholds(clean)) {
    return undefined;
  }
  const bounded = lastBytes(Buffer.from(redactor.freeText(clean), 'utf8'));
  return { text: bounded.bytes.toString('utf8'), cut: tail.cut || bounded.cut };
}

// Claims a fresh attempt id (from startedAt) for step in the job's directory: its folder
// evidence/<step>/<attempt>/, made with an exclusive mkdir (a taken one tries a fresh id) under
// folders that are each a directory of their own. Returns the id and the folder.
async function claim(jobDir: string, step: CommandStep, startedAt: string): Promise<{ attempt: string; folder: string }> {
  await ownDir(jobDir);
  const stepDir = await ownDir(join(await ownDir(join(jobDir, 'evidence')), step));
  for (let tries = 1; ; tries += 1) {
    const attempt = attemptId(startedAt);
    const folder = join(stepDir, attempt);
    try {
      await mkdir(folder, { mode: 0o700 });
      return { attempt, folder };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || tries >= CLAIM_TRIES) {
        throw error;
      }
    }
  }
}

// Writes the log into its claimed folder: a complete temp file (0600, never an existing one), then
// renamed to EVIDENCE_LOG; the temp file goes however it ends.
async function writeLog(folder: string, text: string): Promise<void> {
  const temp = join(folder, `.${EVIDENCE_LOG}.${randomUUID()}.tmp`);
  try {
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, join(folder, EVIDENCE_LOG));
  } finally {
    await rm(temp, { force: true });
  }
}

// What a log note says it holds.
const noteOf = (cut: boolean): string => (cut
  ? `the last ${MAX_EVIDENCE_BYTES / 1024} KiB of the command's combined stdout and stderr, from its first whole line, redacted`
  : "the command's combined stdout and stderr, redacted");

// One attempt of a command step, as its hook knows it once the classic outcome is settled.
export interface CommandAttempt {
  step: CommandStep;
  // The job's directory, and the iteration whose <stem>-<N>.json the result goes beside.
  jobDir: string;
  iteration: number;
  startedAt: string;
  // The command's output as it came; undefined when no command ran (no log, and none is missing).
  output: OutputTail | undefined;
}

// What a command step's mapping is given: the redaction (undefined when it could not be built), the
// attempt's id, and its log as kept or why not.
export type CommandMapping = (scrub: Scrub | undefined, attempt: string, files: { evidence: ResultEvidence[]; omissions: ResultOmission[] }) => ReviewResult;

// The redaction of a site, as recordResult builds it: the worktree the command ran in, the factory's
// tokens as literal secrets.
const siteRedactor = async (site: ResultSite): Promise<Redactor> => new Redactor({ cwd: site.cwd, secrets: await factoryTokens({ stateDir: site.stateDir }) });

// Records one attempt of a command step: the redaction of its site (site.cwd: where the command
// ran; redactor builds it), the attempt's folder claimed, its log (when the command printed
// anything: kept, or an omission with its reason), then its result under the claimed id only.
// Never throws: a failure anywhere (a claim that cannot be made too) is logged as resultGapLine only
// (log), and a result that could not be written takes its claimed folder with it.
export async function recordCommandResult(site: ResultSite, attempt: CommandAttempt, make: CommandMapping, options: { log?: (line: string) => void; redactor?: (site: ResultSite) => Promise<Redactor> } = {}): Promise<void> {
  const { step, jobDir, iteration, startedAt, output } = attempt;
  const classic = commandClassic(jobDir, step, iteration);
  const log = options.log ?? ((line: string) => console.error(line));
  let claimed: { attempt: string; folder: string } | undefined;
  try {
    let redactor: Redactor | undefined;
    try {
      redactor = await (options.redactor ?? siteRedactor)(site);
    } catch { // no redaction: no reason and no log is kept, the omission says why
      redactor = undefined;
    }
    // The attempt's id first, claimed by its folder, whatever the attempt keeps in it; a claim that
    // cannot be made (a linked or unwritable evidence folder, every try taken) records nothing.
    const own = await claim(jobDir, step, startedAt);
    claimed = own;
    const files: { evidence: ResultEvidence[]; omissions: ResultOmission[] } = { evidence: [], omissions: [] };
    const kept = redactor === undefined || output === undefined || output.received === 0 ? undefined : logText(output, redactor);
    if (redactor === undefined) {
      files.omissions.push({ kind: 'log', reason: 'redaction unavailable' });
    } else if (output !== undefined && output.received > 0 && kept === undefined) {
      files.omissions.push({ kind: 'log', reason: 'output withheld' });
    } else if (kept !== undefined) {
      try {
        await writeLog(own.folder, kept.text);
        files.evidence.push({ kind: 'log', path: `${evidenceFolder(step, own.attempt)}${EVIDENCE_LOG}`, note: noteOf(kept.cut), producer: step, created_at: new Date().toISOString() });
      } catch { // the log could not be kept (its temp file is gone): the result says so, under the claimed id
        files.omissions.push({ kind: 'log', reason: 'write failed' });
      }
    }
    await writeResultAt(classic, make(redactor, own.attempt, files));
  } catch { // the shadow record only: its folder goes, the gap is logged, the classic outcome is untouched
    if (claimed !== undefined) {
      await rm(claimed.folder, { recursive: true, force: true }).catch(() => undefined);
    }
    log(resultGapLine(site, step));
  }
}

// Whether path is a directory of its own: not a symbolic link, a directory.
async function isOwnDirectory(path: string): Promise<boolean> {
  const found = await lstat(path).catch(() => undefined);
  return found !== undefined && !found.isSymbolicLink() && found.isDirectory();
}

// The bytes of an evidence file the result lists at path (relative to the job's directory jobDir):
// the job's directory, evidence, the step's and the attempt's folders each a directory of its own,
// the file itself a regular file of at most MAX_EVIDENCE_BYTES directly in the attempt's folder,
// opened without following a link and measured again once open. Undefined otherwise, or when it
// cannot be read.
export async function evidenceBytes(jobDir: string, result: ReviewResult, path: string): Promise<Buffer | undefined> {
  const folder = evidenceFolder(result.step, result.attempt);
  const name = path.slice(folder.length);
  if (!result.evidence.some((entry) => entry.path === path) || !path.startsWith(folder) || name === '' || name.includes('/') || name.startsWith('.')) {
    return undefined;
  }
  const dirs = [jobDir, join(jobDir, 'evidence'), join(jobDir, 'evidence', result.step), join(jobDir, 'evidence', result.step, result.attempt)];
  for (const dir of dirs) {
    if (!(await isOwnDirectory(dir))) {
      return undefined;
    }
  }
  const file = join(dirs.at(-1)!, name);
  const found = await lstat(file).catch(() => undefined);
  if (found === undefined || !found.isFile() || found.size > MAX_EVIDENCE_BYTES) {
    return undefined;
  }
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch { // gone, or a link since the lstat: nothing to serve
    return undefined;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.ino !== found.ino || opened.dev !== found.dev || opened.size > MAX_EVIDENCE_BYTES) {
      return undefined;
    }
    const buffer = Buffer.alloc(MAX_EVIDENCE_BYTES + 1);
    let read = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
      if (bytesRead === 0 || read + bytesRead >= buffer.length) {
        read += bytesRead;
        break;
      }
      read += bytesRead;
    }
    return read > MAX_EVIDENCE_BYTES ? undefined : buffer.subarray(0, read);
  } catch { // a read that failed: nothing to serve
    return undefined;
  } finally {
    await handle.close();
  }
}
