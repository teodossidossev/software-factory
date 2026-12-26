// Ticket images live at .software-factory/<ticket>/<name> in the work checkout.
// Changes require an active Task file. A nonterminal job must be paused.
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.js';
import { FactoryError } from './errors.js';
import type { JobStore } from './jobs.js';
import type { Workspace } from './registry.js';
import { ARCHIVE_DIR, refuseWhileJobRunning, TASK_DIR, TICKET_DESCRIPTION, TICKET_PATTERN } from './task-file.js';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
export const ATTACHMENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(png|jpg|webp|gif)$/;
export const ATTACHMENT_TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' } as const;
export type AttachmentExtension = keyof typeof ATTACHMENT_TYPES;
export type AttachmentType = (typeof ATTACHMENT_TYPES)[AttachmentExtension];

export interface Attachment {
  name: string;
  bytes: number;
  type: AttachmentType;
}

// Read enough bytes for the longest supported signature.
const HEAD_BYTES = 12;
const NUMBERED = /^(\d+)\.(png|jpg|webp|gif)$/;

const startsWith = (data: Uint8Array, bytes: number[], at = 0): boolean => data.length >= at + bytes.length && bytes.every((byte, index) => data[at + index] === byte);
const ascii = (text: string): number[] => [...text].map((char) => char.charCodeAt(0));

export function sniffExtension(data: Uint8Array): AttachmentExtension | undefined {
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'png';
  }
  if (startsWith(data, [0xff, 0xd8, 0xff])) {
    return 'jpg';
  }
  if (startsWith(data, ascii('GIF87a')) || startsWith(data, ascii('GIF89a'))) {
    return 'gif';
  }
  if (startsWith(data, ascii('RIFF')) && startsWith(data, ascii('WEBP'), 8)) {
    return 'webp';
  }
  return undefined;
}

// A folder ending in .md would look like a Task file.
export function canHaveAttachments(ticket: string): boolean {
  return TICKET_PATTERN.test(ticket) && ticket !== ARCHIVE_DIR && !ticket.endsWith('.md');
}

function checkTicket(ticket: string): void {
  if (!canHaveAttachments(ticket)) {
    throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}, not "${ARCHIVE_DIR}" and not ending in ".md".`);
  }
}

function checkName(name: string, ext?: AttachmentExtension): void {
  const match = ATTACHMENT_NAME_PATTERN.exec(name);
  if (match === null) {
    throw new FactoryError('invalid_name', 'An attachment name is 1-64 characters of A-Z, a-z, 0-9, ".", "_" and "-", starting with a letter or digit, then .png, .jpg, .webp or .gif.');
  }
  if (ext !== undefined && match[1] !== ext) {
    throw new FactoryError('invalid_name', `The image is ${ATTACHMENT_TYPES[ext]}: its name must end in .${ext}.`);
  }
}

export function checkSize(bytes: number): void {
  if (bytes > MAX_ATTACHMENT_BYTES) {
    throw new FactoryError('attachment_too_large', `An image must be at most ${MAX_ATTACHMENT_BYTES} bytes (5 MB).`);
  }
}

async function lstatOrMissing(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

const folderPath = (ticket: string): string => `${TASK_DIR}/${ticket}`;

async function requireTask(workspace: Workspace, ticket: string): Promise<void> {
  const dir = await lstatOrMissing(join(workspace.workCheckout, TASK_DIR));
  const file = dir?.isDirectory() === true ? await lstatOrMissing(join(workspace.workCheckout, TASK_DIR, `${ticket}.md`)) : undefined;
  if (file?.isFile() !== true) {
    throw new FactoryError('task_not_found', `${TASK_DIR}/${ticket}.md does not exist in the work checkout of "${workspace.name}".`);
  }
}

async function folderOf(workspace: Workspace, ticket: string): Promise<string | undefined> {
  const dir = join(workspace.workCheckout, TASK_DIR, ticket);
  const stats = await lstatOrMissing(dir);
  if (stats === undefined) {
    return undefined;
  }
  if (!stats.isDirectory()) {
    throw new FactoryError('forbidden_path', `${folderPath(ticket)} is not a plain directory.`);
  }
  return dir;
}

async function headOf(path: string): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

// Keep every directory entry name so an unusable image can still reserve its name and number.
async function scan(dir: string | undefined): Promise<{ attachments: Attachment[]; names: string[] }> {
  if (dir === undefined) {
    return { attachments: [], names: [] };
  }
  const entries = await readdir(dir, { withFileTypes: true });
  const attachments: Attachment[] = [];
  for (const entry of entries) {
    const match = ATTACHMENT_NAME_PATTERN.exec(entry.name);
    if (match === null || !entry.isFile()) {
      continue;
    }
    try {
      const path = join(dir, entry.name);
      const ext = sniffExtension(await headOf(path));
      const stats = await lstat(path);
      if (ext !== undefined && ext === match[1] && stats.isFile()) {
        attachments.push({ name: entry.name, bytes: stats.size, type: ATTACHMENT_TYPES[ext] });
      }
    } catch { // A file can vanish or become unreadable. Skip it.
    }
  }
  attachments.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  return { attachments, names: entries.map((entry) => entry.name) };
}

// Use BigInt so numbering is exact even for a 64-digit name.
function nextName(names: string[], ext: AttachmentExtension): string {
  let highest = 0n;
  for (const name of names) {
    const match = NUMBERED.exec(name);
    if (match !== null && ATTACHMENT_NAME_PATTERN.test(name)) {
      const number = BigInt(match[1]!);
      highest = number > highest ? number : highest;
    }
  }
  const next = `${highest + 1n}.${ext}`;
  if (!ATTACHMENT_NAME_PATTERN.test(next)) {
    throw new FactoryError('invalid_name', `The next number after ${highest} is too long for a name; give the image a name.`);
  }
  return next;
}

// Serialize writes in this process so two adds cannot both pass the count limit.
let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.catch(() => undefined).then(work);
  queue = next;
  return next;
}

export async function listAttachments(workspace: Workspace, ticket: string): Promise<Attachment[]> {
  checkTicket(ticket);
  await requireTask(workspace, ticket);
  return (await scan(await folderOf(workspace, ticket))).attachments;
}

export function addAttachment(workspace: Workspace, ticket: string, data: Uint8Array, jobs: JobStore, name?: string): Promise<Attachment> {
  return serialized(async () => {
    checkTicket(ticket);
    await requireTask(workspace, ticket);
    await refuseWhileJobRunning(workspace, ticket, jobs, 'its images cannot be changed now');
    checkSize(data.byteLength);
    const ext = sniffExtension(data);
    if (ext === undefined) {
      throw new FactoryError('attachment_type', 'Only PNG, JPEG, WebP and GIF images can be attached (told by their first bytes, not their name).');
    }
    if (name !== undefined) {
      checkName(name, ext);
    }
    let dir = await folderOf(workspace, ticket);
    if (dir === undefined) {
      dir = join(workspace.workCheckout, TASK_DIR, ticket);
      await mkdir(dir, { mode: 0o700 });
    }
    const { attachments, names } = await scan(dir);
    if (attachments.length >= MAX_ATTACHMENTS) {
      throw new FactoryError('attachment_limit', `A ticket has at most ${MAX_ATTACHMENTS} images; remove one first.`);
    }
    const chosen = name ?? nextName(names, ext);
    if (names.includes(chosen)) {
      throw new FactoryError('invalid_name', `${folderPath(ticket)}/${chosen} already exists; remove it first or choose another name.`);
    }
    await writeFileAtomic(join(dir, chosen), Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    return { name: chosen, bytes: data.byteLength, type: ATTACHMENT_TYPES[ext] };
  });
}

// A regular file with a valid attachment name can be removed even if its image is invalid.
export function removeAttachment(workspace: Workspace, ticket: string, name: string, jobs: JobStore): Promise<{ name: string }> {
  return serialized(async () => {
    checkTicket(ticket);
    await requireTask(workspace, ticket);
    await refuseWhileJobRunning(workspace, ticket, jobs, 'its images cannot be changed now');
    checkName(name);
    const dir = await folderOf(workspace, ticket);
    const stats = dir === undefined ? undefined : await lstatOrMissing(join(dir, name));
    if (dir === undefined || stats === undefined) {
      throw new FactoryError('attachment_missing', `${folderPath(ticket)}/${name} does not exist.`);
    }
    if (!stats.isFile()) {
      throw new FactoryError('forbidden_path', `${folderPath(ticket)}/${name} is not a regular file.`);
    }
    await rm(join(dir, name));
    return { name };
  });
}

export async function readAttachment(workspace: Workspace, ticket: string, name: string): Promise<Attachment & { data: Buffer }> {
  checkTicket(ticket);
  await requireTask(workspace, ticket);
  checkName(name);
  const dir = await folderOf(workspace, ticket);
  const missing = new FactoryError('attachment_missing', `${folderPath(ticket)}/${name} does not exist.`);
  if (dir === undefined) {
    throw missing;
  }
  let handle;
  try {
    handle = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw missing;
    }
    if (code === 'ELOOP') {
      throw new FactoryError('forbidden_path', `${folderPath(ticket)}/${name} is not a regular file.`);
    }
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new FactoryError('forbidden_path', `${folderPath(ticket)}/${name} is not a regular file.`);
    }
    checkSize(stats.size);
    const data = await handle.readFile();
    checkSize(data.byteLength);
    const ext = sniffExtension(data);
    if (ext === undefined || ext !== ATTACHMENT_NAME_PATTERN.exec(name)![1]) {
      throw new FactoryError('attachment_type', `${folderPath(ticket)}/${name} is not the image its name says.`);
    }
    return { name, bytes: data.byteLength, type: ATTACHMENT_TYPES[ext], data };
  } finally {
    await handle.close();
  }
}

export function imageTargets(content: string): string[] {
  return imageReferences(content).map((reference) => reference.target);
}

export async function missingAttachments(workspace: Workspace, ticket: string, content: string): Promise<string[]> {
  const wanted = attachmentReferences(ticket, content).map((reference) => reference.name);
  if (wanted.length === 0) {
    return [];
  }
  const present = canHaveAttachments(ticket) ? (await scan(await folderOf(workspace, ticket))).attachments.map((attachment) => attachment.name) : [];
  return wanted.filter((name) => !present.includes(name));
}

export interface AttachmentReference {
  name: string;
  alt: string;
}

// Read image targets outside fences up to whitespace or a closing parenthesis.
function imageReferences(content: string): Array<{ alt: string; target: string }> {
  const references: Array<{ alt: string; target: string }> = [];
  let fence: { char: string; length: number } | undefined;
  for (const line of content.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (marker !== null) {
      const char = marker[1]![0]!;
      const length = marker[1]!.length;
      if (fence === undefined) {
        // A backtick in the info string invalidates a backtick fence opener.
        if (char === '~' || !line.slice(marker[0].length).includes('`')) {
          fence = { char, length };
        }
        continue;
      }
      if (char === fence.char && length >= fence.length && line.slice(marker[0].length).trim() === '') {
        fence = undefined;
      }
      continue;
    }
    if (fence !== undefined) {
      continue;
    }
    for (const match of line.matchAll(/!\[([^\]]*)\]\(([^\s)]*)/g)) {
      references.push({ alt: match[1]!, target: match[2]! });
    }
  }
  return references;
}

// References use the literal <ticket>/<name> path. Keep the first alt text for each file.
export function attachmentReferences(ticket: string, content: string): AttachmentReference[] {
  const prefix = `${ticket}/`;
  const seen = new Map<string, AttachmentReference>();
  for (const { alt, target } of imageReferences(content)) {
    const name = target.slice(prefix.length);
    if (target.startsWith(prefix) && ATTACHMENT_NAME_PATTERN.test(name) && !seen.has(name)) {
      seen.set(name, { name, alt });
    }
  }
  return [...seen.values()];
}

export interface JobAttachment extends Attachment {
  sha256: string;
}

export interface ResolvedImage extends JobAttachment {
  alt: string;
  data: Buffer;
}

// The path is absolute. The prompt names the image as <ticket>/<name>.
export interface ImageRef {
  ticket: string;
  name: string;
  alt: string;
  type: AttachmentType;
  path: string;
}

// The caller must validate the image bytes and type before passing them in.
export interface VerifiedImage {
  name: string;
  alt: string;
  type: AttachmentType;
  data: Buffer;
}

export type PromptImage = ImageRef | VerifiedImage;

const sha256Of = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

async function readImage(path: string, name: string): Promise<{ data: Buffer; type: AttachmentType } | { reason: string }> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : code === 'ELOOP' ? 'not a regular file' : 'not readable' };
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return { reason: 'not a regular file' };
    }
    if (stats.size > MAX_ATTACHMENT_BYTES) {
      return { reason: `over ${MAX_ATTACHMENT_BYTES} bytes (5 MB)` };
    }
    const data = await handle.readFile();
    if (data.byteLength > MAX_ATTACHMENT_BYTES) {
      return { reason: `over ${MAX_ATTACHMENT_BYTES} bytes (5 MB)` };
    }
    const ext = sniffExtension(data);
    if (ext === undefined || ext !== ATTACHMENT_NAME_PATTERN.exec(name)![1]) {
      return { reason: 'not the image its name says (PNG, JPEG, WebP or GIF, told by its bytes)' };
    }
    return { data, type: ATTACHMENT_TYPES[ext] };
  } catch { // A stat or read error makes the image unusable.
    return { reason: 'not readable' };
  } finally {
    await handle.close();
  }
}

// Pass validated names and a trusted directory. Invalid images are reported together.
export async function resolveImages(dir: string, ticket: string, references: readonly AttachmentReference[]): Promise<ResolvedImage[]> {
  const images: ResolvedImage[] = [];
  const problems: string[] = [];
  for (const { name, alt } of references) {
    const read = await readImage(join(dir, name), name);
    if ('reason' in read) {
      problems.push(`${ticket}/${name}: ${read.reason}`);
    } else {
      images.push({ name, alt, type: read.type, bytes: read.data.byteLength, sha256: sha256Of(read.data), data: read.data });
    }
  }
  if (references.length > MAX_ATTACHMENTS) {
    problems.push(`${references.length} images are referenced; a ticket has at most ${MAX_ATTACHMENTS}`);
  }
  if (problems.length > 0) {
    throw new FactoryError('attachment_invalid', `The Task file refers to images that cannot be used: ${problems.join('; ')}.`);
  }
  return images;
}

export function resolveTaskImages(workCheckout: string, ticket: string, content: string): Promise<ResolvedImage[]> {
  const references = attachmentReferences(ticket, content);
  return references.length === 0 ? Promise.resolve([]) : resolveImages(join(workCheckout, TASK_DIR, ticket), ticket, references);
}

export const jobAttachment = ({ name, type, bytes, sha256 }: JobAttachment): JobAttachment => ({ name, type, bytes, sha256 });

export function sameImages(a: readonly JobAttachment[], b: readonly JobAttachment[]): boolean {
  return a.length === b.length && a.every((image, index) => image.name === b[index]!.name && image.sha256 === b[index]!.sha256);
}

export function changedImages(before: readonly JobAttachment[], after: readonly JobAttachment[]): string[] {
  const old = new Map(before.map((image) => [image.name, image.sha256]));
  const now = new Set(after.map((image) => image.name));
  return [
    ...after.filter((image) => old.get(image.name) !== image.sha256).map((image) => image.name),
    ...before.filter((image) => !now.has(image.name)).map((image) => image.name),
  ];
}

// Use a dedicated directory. This removes its entire contents before writing.
export async function writeImages(dir: string, images: readonly ResolvedImage[]): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const image of images) {
    await writeFileAtomic(join(dir, image.name), image.data);
  }
}

// For job prompts, use the job's saved copies so checkout edits cannot change the image bytes.
export function imageRefs(ticket: string, dir: string, attachments: readonly JobAttachment[], task: string): ImageRef[] {
  const alts = new Map(attachmentReferences(ticket, task).map((reference) => [reference.name, reference.alt]));
  return attachments.map(({ name, type }) => ({ ticket, name, alt: alts.get(name) ?? '', type, path: join(dir, name) }));
}

export async function imageContent(prompt: string, images: readonly PromptImage[]): Promise<Array<Record<string, unknown>>> {
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: prompt }];
  for (const image of images) {
    const verified = 'data' in image;
    const data = verified ? image.data : await readFile(image.path);
    content.push(
      { type: 'text', text: verified ? `Image ${image.name} ("${image.alt}"):` : `Image ${image.ticket}/${image.name} ("${image.alt}"), referenced in the Task file:` },
      { type: 'image', source: { type: 'base64', media_type: image.type, data: data.toString('base64') } },
    );
  }
  return content;
}

// With images, the caller must call done at turn end to close the SDK input.
// Read the files before dispatch so a missing file fails before the SDK starts.
export async function promptInput(prompt: string, images: readonly PromptImage[] | undefined): Promise<{ prompt: string | AsyncIterable<SDKUserMessage>; done: () => void }> {
  if (images === undefined || images.length === 0) {
    return { prompt, done: () => {} };
  }
  const content = await imageContent(prompt, images);
  let done = (): void => {};
  const ended = new Promise<void>((resolve) => {
    done = resolve;
  });
  async function* messages(): AsyncIterable<SDKUserMessage> {
    yield { type: 'user', message: { role: 'user', content: content as never }, parent_tool_use_id: null } as SDKUserMessage;
    await ended;
  }
  return { prompt: messages(), done: () => done() };
}

// Keep raw image data out of events.jsonl, including image data returned by Read.
export function withoutImageData(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(withoutImageData);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const record = value as Record<string, unknown>;
  const source = record.source as Record<string, unknown> | undefined;
  if (record.type === 'image' && source !== null && typeof source === 'object' && typeof source.data === 'string') {
    return { ...record, source: { ...source, data: `[${source.data.length} base64 characters omitted]` } };
  }
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, withoutImageData(entry)]));
}

// Pass validated names and a trusted directory. Use "missing" in the Task check hash input
// when there is no readable regular file for an image.
export async function imageHashes(dir: string, references: readonly AttachmentReference[]): Promise<Array<{ name: string; sha256: string }>> {
  const hashes: Array<{ name: string; sha256: string }> = [];
  for (const { name } of references) {
    let sha256 = 'missing';
    try {
      const handle = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if ((await handle.stat()).isFile()) {
          sha256 = sha256Of(await handle.readFile());
        }
      } finally {
        await handle.close();
      }
    } catch { // A missing, linked or unreadable file keeps the missing sentinel.
    }
    hashes.push({ name, sha256 });
  }
  return hashes;
}
