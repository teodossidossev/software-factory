// Read UTF-8 files from a verified checkout. Apply read restrictions to symlink targets too.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { runGit } from './git.js';
import { TASK_DIR } from './task-file.js';

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_PAGE_BYTES = 16384;
export const MIN_PAGE_BYTES = 4;
export const MAX_PAGE_BYTES = 32768;
export const MAX_PATH_LENGTH = 4096;
const READ_CHUNK_BYTES = 65536;
const CHECK_IGNORE_TIMEOUT_MS = 10_000;
const CHECK_IGNORE_MAX_BYTES = 4096;

export type RepoReadErrorCode =
  | 'invalid_path'
  | 'forbidden_path'
  | 'not_found'
  | 'unsupported_type'
  | 'unsupported_content'
  | 'too_large'
  | 'invalid_range'
  | 'read_failed';

// Keep absolute host paths out of read errors. Use the caller's relative path.
export class RepoReadError extends Error {
  readonly code: RepoReadErrorCode;

  constructor(code: RepoReadErrorCode, message: string) {
    super(message);
    this.name = 'RepoReadError';
    this.code = code;
  }
}

export interface ReadFileRequest {
  path: string;
  offset?: number;
  max_bytes?: number;
}

export interface ReadFileResult {
  path: string;
  encoding: 'utf-8';
  bytes: number;
  sha256: string;
  offset: number;
  returned_bytes: number;
  text: string;
  next_offset: number | null;
}

const ALLOWED_ENV_NAMES = new Set(['.env.example', '.env.sample', '.env.template']);
const FORBIDDEN_NAMES = new Set(['.npmrc', '.netrc', '.git-credentials', '.envrc']);
const FORBIDDEN_EXTENSIONS = ['.key', '.p12', '.pfx', '.pem', '.tfvars'];

// This only checks names. Tracked files are subject to the same deny list.
export function isForbidden(relativePath: string): boolean {
  const segments = relativePath.split('/');
  if (segments.includes('.git')) {
    return true;
  }
  const name = segments[segments.length - 1] ?? '';
  if (name === '.env' || (name.startsWith('.env.') && !ALLOWED_ENV_NAMES.has(name))) {
    return true;
  }
  if (FORBIDDEN_NAMES.has(name)) {
    return true;
  }
  if (name.startsWith('id_') && !name.endsWith('.pub')) {
    return true;
  }
  const lowerName = name.toLowerCase();
  if (lowerName.startsWith('credentials') && lowerName.endsWith('.json')) {
    return true;
  }
  return FORBIDDEN_EXTENSIONS.some((extension) => lowerName.endsWith(extension));
}

// Treat request paths literally. Do not expand shell syntax or decode URL escapes.
export function normalizeRequestPath(path: string): string {
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) {
    throw new RepoReadError('invalid_path', `path must be 1 to ${MAX_PATH_LENGTH} characters long.`);
  }
  if (path.includes('\0') || path.includes('\\') || path.startsWith('/')) {
    throw new RepoReadError('invalid_path', 'path must be a relative path using "/" without NUL or backslash.');
  }
  const segments = path.split('/');
  if (segments.includes('..')) {
    throw new RepoReadError('invalid_path', 'path must not contain ".." segments.');
  }
  const normalized = segments.filter((segment) => segment !== '' && segment !== '.').join('/');
  if (normalized === '') {
    throw new RepoReadError('invalid_path', 'path must name a file inside the repository.');
  }
  return normalized;
}

function isContinuationByte(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface Page {
  bytes: number;
  sha256: string;
  offset: number;
  returned_bytes: number;
  text: string;
  next_offset: number | null;
}

// Callers must validate the whole buffer as UTF-8. The hash and byte count cover the whole buffer.
export function pageBuffer(buffer: Buffer, offset: number, maxBytes: number, name: string): Page {
  if (offset > buffer.length || isContinuationByte(buffer[offset])) {
    throw new RepoReadError(
      'invalid_range',
      `offset ${offset} is beyond the end of ${name} (${buffer.length} bytes) or inside a UTF-8 character.`,
    );
  }
  // The four-byte minimum lets a non-EOF page advance by at least one UTF-8 character.
  let end = Math.min(offset + maxBytes, buffer.length);
  while (end < buffer.length && isContinuationByte(buffer[end])) {
    end -= 1;
  }
  return {
    bytes: buffer.length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    offset,
    returned_bytes: end - offset,
    text: strictUtf8.decode(buffer.subarray(offset, end)),
    next_offset: end < buffer.length ? end : null,
  };
}

export class RepoFiles {
  readonly #root: string;

  // Pass the real checkout root from verifyCheckout.
  constructor(root: string) {
    this.#root = root;
  }

  async read(request: ReadFileRequest): Promise<ReadFileResult> {
    const path = normalizeRequestPath(request.path);
    const offset = request.offset ?? 0;
    const maxBytes = request.max_bytes ?? DEFAULT_PAGE_BYTES;
    if (!Number.isInteger(offset) || offset < 0) {
      throw new RepoReadError('invalid_range', 'offset must be a non-negative integer.');
    }
    if (!Number.isInteger(maxBytes) || maxBytes < MIN_PAGE_BYTES || maxBytes > MAX_PAGE_BYTES) {
      throw new RepoReadError('invalid_range', `max_bytes must be an integer from ${MIN_PAGE_BYTES} to ${MAX_PAGE_BYTES}.`);
    }

    const buffer = await this.#readWhole(path);
    let content: string;
    try {
      content = strictUtf8.decode(buffer);
    } catch { // Invalid UTF-8 is reported as unsupported_content.
      throw new RepoReadError('unsupported_content', `${path} is not valid UTF-8 text.`);
    }
    if (content.includes('\0')) {
      throw new RepoReadError('unsupported_content', `${path} contains NUL bytes and is not treated as text.`);
    }

    return { path, encoding: 'utf-8', ...pageBuffer(buffer, offset, maxBytes, path) };
  }

  // Check credential names and Git ignore rules on both paths so a symlink cannot bypass them.
  async #resolve(path: string): Promise<string> {
    if (isForbidden(path)) {
      throw new RepoReadError('forbidden_path', `${path} is excluded from repository reads.`);
    }
    let real: string;
    try {
      real = await realpath(join(this.#root, path));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new RepoReadError('not_found', `${path} does not exist.`);
      }
      throw new RepoReadError('read_failed', `${path} could not be resolved (${code ?? 'unknown error'}).`);
    }
    const inside = relative(this.#root, real);
    if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw new RepoReadError('forbidden_path', `${path} resolves outside the repository.`);
    }
    const target = inside.split(sep).join('/');
    if (isForbidden(target)) {
      throw new RepoReadError('forbidden_path', `${path} resolves to a file excluded from repository reads.`);
    }
    await this.#refuseIgnored(path, path);
    if (target !== '' && target !== path) {
      await this.#refuseIgnored(path, target);
    }
    return real;
  }

  // The Task directory stays readable even when info/exclude hides it from Git.
  // Use --no-index to check ignore rules even for tracked files. Refuse on Git failure.
  async #refuseIgnored(requested: string, checked: string): Promise<void> {
    if (checked.startsWith(`${TASK_DIR}/`)) {
      return;
    }
    let code: number | null;
    try {
      // check-ignore rejects --literal-pathspecs.
      // The ./ prefix stops Git from treating a leading colon as pathspec magic.
      code = (await runGit(this.#root, ['check-ignore', '-q', '--no-index', '--', `./${checked}`], CHECK_IGNORE_MAX_BYTES, CHECK_IGNORE_TIMEOUT_MS)).code;
    } catch { // Git failed to run. Refuse the read below.
      code = null;
    }
    if (code === 0) {
      throw new RepoReadError('forbidden_path', `${requested} is excluded from repository reads (ignored by .gitignore).`);
    }
    if (code !== 1) {
      throw new RepoReadError('forbidden_path', `${requested} is excluded from repository reads (could not check .gitignore).`);
    }
  }

  // Bound the read in case the file grows.
  async #readWhole(path: string): Promise<Buffer> {
    const real = await this.#resolve(path);
    if (!(await stat(real)).isFile()) {
      throw new RepoReadError('unsupported_type', `${path} is not a regular file.`);
    }
    let handle;
    try {
      // O_NONBLOCK keeps a FIFO swapped in after stat from blocking open.
      handle = await open(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    } catch (error) {
      throw new RepoReadError('read_failed', `${path} could not be opened (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
    }
    try {
      if (!(await handle.stat()).isFile()) {
        throw new RepoReadError('unsupported_type', `${path} is not a regular file.`);
      }
      const chunks: Buffer[] = [];
      let length = 0;
      while (length <= MAX_FILE_BYTES) {
        const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, MAX_FILE_BYTES + 1 - length));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, length);
        if (bytesRead === 0) {
          break;
        }
        chunks.push(chunk.subarray(0, bytesRead));
        length += bytesRead;
      }
      if (length > MAX_FILE_BYTES) {
        throw new RepoReadError('too_large', `${path} is larger than ${MAX_FILE_BYTES} bytes.`);
      }
      return Buffer.concat(chunks, length);
    } finally {
      await handle.close();
    }
  }
}
