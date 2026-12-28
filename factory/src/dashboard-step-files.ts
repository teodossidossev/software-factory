// The files that the commands and the steps with skills of a workflow left, for the job page: which
// visit's files each step shows, and the bytes of one file. A file is read only through the saved
// result of its visit, with the same checks as for the steps that run later.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, dirname } from 'node:path';
import type { DashboardContext } from './dashboard-context.js';
import { boundResult } from './execution/earlier-results.js';
import { type Declaration, markedAnswer, ownEndFits } from './execution/workflow-gate-reads.js';
import { stepHandler } from './execution/workflow-dispatch-adapters.js';
import { stepOf } from './execution/workflow-hooks.js';
import { FactoryError } from './errors.js';
import { type Job, type JobStore, oldRun } from './jobs.js';
import { type OwnFile, ownPath, readKeptFile } from './own-files.js';
import { ATTEMPT_ID } from './review-results.js';
import { cutUtf8, DOWNLOAD_TYPE, stepFileInfo, TEXT_TYPE } from './step-file-kinds.js';
import { WorkflowCheckpointStore } from './workflow-checkpoint.js';
import { READ_ONLY_SCRUB } from './workflow-checkpoint-budget.js';
import { activeAttempts, type AttemptRecord, type WorkflowCheckpointV1 } from './workflow-checkpoint-schema.js';
import { place } from './workflow-graph.js';
import { isGroup, OWN_COMMAND_HANDLER, OWN_STEP_HANDLER } from './workflow-schema.js';
import { readVerifiedSnapshot, type VerifiedSnapshot } from './workflow-snapshot.js';

const MAX_TEXT_PREVIEW_BYTES = 16 * 1024;
// A file is what a command or a session wrote, so none may run a script or stand in a frame. The styles are the
// browser's own around a picture in a tab of its own.
const FILE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox";
const VIEWS = ['info', 'preview', 'download'] as const;
type View = (typeof VIEWS)[number];

export interface StepFilesView {
  // From a step's ID to the session of its last visit, for the visits that left files.
  latest: Record<string, string>;
}

const boardFolder = (jobs: JobStore, job: Job): string => jobs.dir(job.workspace, job.ticket);

// The folder is where the run's files are: the job's own on the Board, or an archived one. The job
// says whose they are, also in an archive.
export async function verifiedSnapshot(jobs: JobStore, job: Job, folder: string = boardFolder(jobs, job)): Promise<VerifiedSnapshot | undefined> {
  return oldRun(job) ? undefined : readVerifiedSnapshot(folder, job.engine);
}

export async function verifiedCheckpoint(jobs: JobStore, job: Job, snapshot: VerifiedSnapshot, folder: string = boardFolder(jobs, job)): Promise<WorkflowCheckpointV1 | undefined> {
  const checkpoint = await new WorkflowCheckpointStore(folder, job, READ_ONLY_SCRUB).load();
  return checkpoint?.snapshot_digest === snapshot.digest ? checkpoint : undefined;
}

type Left = { folder: string; session: string; files: readonly OwnFile[] };
// A step that names files, and the handler that says how it leaves them.
type Declared = { handler: string; step: Declaration };

// What a visit left, by its bound result. On the Board a visit in place can have ended without a
// binding yet: then the answer of its own launch counts. In an archive nothing binds it later, so
// there it does not count. An interrupted visit left nothing, whatever stands beside it.
async function leftBy(jobs: JobStore, job: Job, checkpoint: WorkflowCheckpointV1, visit: string, attempt: AttemptRecord, { handler, step }: Declared, archive?: string): Promise<Left | undefined> {
  if (attempt.disposition === 'interrupted') {
    return undefined;
  }
  const bound = attempt.adapterAttempt !== undefined || attempt.resultRef !== undefined;
  const waiting = archive === undefined && !bound && attempt.disposition === 'active' && activeAttempts(checkpoint).has(visit);
  const marked = waiting ? await markedAnswer(boardFolder(jobs, job), attempt, visit) : undefined;
  const result = bound ? await boundResult(jobs, job, visit, attempt, archive) : marked?.result;
  const path = bound ? attempt.resultRef?.path : marked?.resultRef.path;
  const end = result?.own;
  return result === undefined || path === undefined || end?.files === undefined || !ownEndFits(handler, step, end) ? undefined
    : { folder: dirname(path), session: result.attempt, files: end.files };
}

function declaredFiles({ payload: { workflow } }: VerifiedSnapshot, stepId: string): Declared | undefined {
  const handler = stepHandler(workflow, stepId);
  if (handler !== OWN_COMMAND_HANDLER && handler !== OWN_STEP_HANDLER) {
    return undefined;
  }
  const step = stepOf(workflow, stepId);
  return step?.files === undefined ? undefined : { handler, step };
}

// Never throws. Undefined is for every job whose saved workflow does not say that a step leaves
// files. A step whose last visit has no result with files is left out, also when an earlier one had.
export async function stepFiles(jobs: JobStore, job: Job): Promise<StepFilesView | undefined> {
  let snapshot: VerifiedSnapshot | undefined;
  try {
    snapshot = await verifiedSnapshot(jobs, job);
  } catch { // The saved workflow cannot be read or is invalid: nothing says that a step leaves files.
    return undefined;
  }
  const steps = snapshot === undefined ? [] : place(snapshot.payload.workflow.flow).flatMap(({ node }) => (isGroup(node) || declaredFiles(snapshot, node.id) === undefined ? [] : [node.id]));
  if (snapshot === undefined || steps.length === 0) {
    return undefined;
  }
  const latest: Record<string, string> = {};
  try {
    const checkpoint = await verifiedCheckpoint(jobs, job, snapshot);
    for (const step of steps) {
      const [visit, attempt] = Object.entries(checkpoint?.attempts ?? {}).findLast(([, { stepId }]) => stepId === step) ?? [];
      const bound = visit === undefined || attempt?.resultRef === undefined ? undefined : await leftBy(jobs, job, checkpoint!, visit, attempt, declaredFiles(snapshot, step)!);
      if (bound !== undefined) {
        latest[step] = bound.session;
      }
    }
  } catch { // The checkpoint cannot be read or is invalid: no visit is known to have left files.
    return { latest: {} };
  }
  return { latest };
}

interface Address { attempt: string; iteration: number; path: string; view: View }

// Each key exactly once and no other.
function addressOf(query: URLSearchParams, job: Job): Address | undefined {
  const keys = [...query.keys()].sort();
  const [run, attempt, iteration, path] = ['run', 'attempt', 'iteration', 'path'].map((key) => query.get(key) ?? '');
  const view = VIEWS.find((name) => name === query.get('view'));
  return keys.join() === 'attempt,iteration,path,run,view' && run === job.created_at && ATTEMPT_ID.test(attempt!) && /^(?:0|[1-9]\d*)$/.test(iteration!) && ownPath(path) && view !== undefined
    ? { attempt: attempt!, iteration: Number(iteration), path, view } : undefined;
}

// The entry of a visit's manifest, with where its bytes are. Undefined for anything that the verified
// workflow, its checkpoint and the result do not name.
async function listedFile(jobs: JobStore, job: Job, { attempt: session, iteration, path }: Address, archive: string | undefined): Promise<{ left: Left; file: OwnFile } | undefined> {
  try {
    const snapshot = await verifiedSnapshot(jobs, job, archive);
    const checkpoint = snapshot === undefined ? undefined : await verifiedCheckpoint(jobs, job, snapshot, archive);
    const visits = Object.entries(checkpoint?.attempts ?? {}).filter(([, { own_launch: launch }]) => launch?.session === session && launch.iteration === iteration);
    // The checkpoint does not promise that no two visits claim one launch. Then neither owns its files.
    const [visit, attempt] = visits.length === 1 ? visits[0]! : [];
    const declared = attempt === undefined ? undefined : declaredFiles(snapshot!, attempt.stepId);
    const left = declared === undefined ? undefined : await leftBy(jobs, job, checkpoint!, visit!, attempt!, declared, archive);
    const file = left?.files.find((entry) => entry.path === path);
    return left === undefined || file === undefined ? undefined : { left, file };
  } catch (error) {
    // The saved workflow or its checkpoint is missing its proof, so nothing is listed.
    if (error instanceof FactoryError) {
      return undefined;
    }
    throw error;
  }
}

// A saved name is any UTF-8 text without control characters. The quoted form keeps the characters
// that every browser reads alike, and the second one the whole name.
function attachmentHeader(name: string): string {
  const plain = name.replace(/[^\x20-\x7e]|["\\%]/gu, '_');
  const whole = encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${plain}"; filename*=UTF-8''${whole}`;
}

// The part of the bytes that a Range header asks for. Undefined is for the whole, also for a header
// that is malformed or asks for more than one part; null is for a part beyond the end.
function byteRange(header: string | undefined, length: number): { start: number; end: number } | null | undefined {
  const [, from, to] = /^bytes=(\d*)-(\d*)$/i.exec(header?.trim() ?? '') ?? [];
  if (from === undefined || to === undefined || (from === '' && to === '')) {
    return undefined;
  }
  if (from === '') {
    const suffix = Math.min(Number(to), length);
    return suffix === 0 ? null : { start: length - suffix, end: length - 1 };
  }
  const start = Number(from);
  if (to !== '' && Number(to) < start) {
    return undefined;
  }
  return start >= length ? null : { start, end: to === '' ? length - 1 : Math.min(Number(to), length - 1) };
}

function sendSound(req: IncomingMessage, res: ServerResponse, type: string, data: Buffer): void {
  const range = req.headers['if-range'] === undefined ? byteRange(req.headers.range, data.length) : undefined;
  const headers = { 'content-type': type, 'accept-ranges': 'bytes' };
  if (range === null) {
    res.writeHead(416, { ...headers, 'content-length': 0, 'content-range': `bytes */${data.length}` }).end();
    return;
  }
  const part = range === undefined ? data : data.subarray(range.start, range.end + 1);
  res.writeHead(range === undefined ? 200 : 206, {
    ...headers, 'content-length': part.length, ...(range === undefined ? {} : { 'content-range': `bytes ${range.start}-${range.end}/${data.length}` }),
  }).end(part);
}

// The dashboard's own headers forbid sniffing and storing for every reply. The archive is the folder
// of an archived run, whose job.json gives the job.
export async function stepFileRead(jobs: JobStore, { req, res, query }: { req: IncomingMessage; res: ServerResponse; query: URLSearchParams }, job: Job, { sendBody, sendJson }: Pick<DashboardContext, 'sendBody' | 'sendJson'>, archive?: string): Promise<void> {
  res.setHeader('content-security-policy', FILE_CSP);
  const empty = (status: number): void => void res.writeHead(status).end();
  const address = addressOf(query, job);
  const listed = address === undefined ? undefined : await listedFile(jobs, job, address, archive);
  if (address === undefined || listed === undefined) {
    empty(404);
    return;
  }
  const data = await readKeptFile(archive ?? boardFolder(jobs, job), listed.left, listed.file);
  if (data === undefined) {
    empty(410);
    return;
  }
  const name = basename(address.path);
  if (address.view === 'download') {
    res.writeHead(200, { 'content-type': DOWNLOAD_TYPE, 'content-length': data.length, 'content-disposition': attachmentHeader(name) }).end(data);
    return;
  }
  const info = stepFileInfo(name, data);
  if (address.view === 'info') {
    await sendJson(res, 200, info);
  } else if (info.kind === 'sound') {
    sendSound(req, res, info.type, data);
  } else if (info.kind === 'picture') {
    res.writeHead(200, { 'content-type': info.type, 'content-length': data.length }).end(data);
  } else if (info.kind === 'text') {
    const text = cutUtf8(data, MAX_TEXT_PREVIEW_BYTES);
    await sendBody(res, 200, { 'content-type': TEXT_TYPE, 'content-length': text.length, ...(text.length < data.length ? { 'x-sf-truncated': '1' } : {}) }, text);
  } else {
    empty(404);
  }
}
