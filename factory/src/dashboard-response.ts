// Sends the dashboard's bodies, with gzip where the body is a text worth it and the request allows
// it. The event stream, answers without a body, a ticket's attachments and the pictures, sounds and
// downloads of a step's files have writers of their own.
import { isUtf8 } from 'node:buffer';
import type { IncomingMessage, ServerResponse } from 'node:http';

export type Compress = (body: Buffer) => Promise<Buffer>;
export type BodyHeaders = Record<string, string | number> & { 'content-type': string };
export type SendBody = (res: ServerResponse, status: number, headers: BodyHeaders, body: string | Buffer | DashboardAsset) => Promise<void>;
export type SendJson = (res: ServerResponse, status: number, value: unknown, headers?: Record<string, string>) => Promise<void>;

// A file that the dashboard holds from its start on. gzip is undefined for a file that is too small
// or could not be compressed.
export interface DashboardAsset {
  readonly body: Buffer;
  readonly gzip: Buffer | undefined;
}

const MIN_COMPRESSED_BYTES = 1024;
const TEXT_TYPE = /^(?:text\/[a-z-]+|application\/json|image\/svg\+xml)(?:;|$)/;
// A coding or "*", alone or with one weight of RFC 9110. Only the comma and the semicolon may have
// spaces around them.
const CODING = /^[ \t]*([\w!#$%&'*+.^`|~-]+)(?:[ \t]*;[ \t]*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?[ \t]*$/i;

// A header with a part that is no coding, or with a coding twice, allows nothing.
function allowsGzip(header: string | undefined): boolean {
  const weights = new Map<string, number>();
  for (const part of (header ?? '').split(',')) {
    const [, name, weight] = CODING.exec(part) ?? [];
    const coding = name?.toLowerCase();
    if (coding === undefined || weights.has(coding)) {
      return false;
    }
    weights.set(coding, Number(weight ?? 1));
  }
  return (weights.get('gzip') ?? weights.get('*') ?? 0) > 0;
}

// YAML has no charset in its type, so its bytes say whether it is text.
function compressible(type: string, body: Buffer): boolean {
  return body.length >= MIN_COMPRESSED_BYTES && (TEXT_TYPE.test(type) || (type === 'application/yaml' && isUtf8(body)));
}

async function compressed(body: Buffer, compress: Compress): Promise<Buffer | undefined> {
  try {
    return await compress(body);
  } catch { // The compressor failed on this body: it goes out plain.
    return undefined;
  }
}

export async function prepareDashboardAsset(body: Buffer, compress: Compress): Promise<DashboardAsset> {
  return { body, gzip: body.length < MIN_COMPRESSED_BYTES ? undefined : await compressed(body, compress) };
}

// Every caller has made its checks: this writes the status and the whole body. A Content-Length among
// the headers is replaced with the length of the bytes that go out.
export async function sendDashboardBody(
  res: ServerResponse, status: number, headers: BodyHeaders, body: string | Buffer | DashboardAsset, compress: Compress,
): Promise<void> {
  const given = typeof body === 'string' ? Buffer.from(body) : body;
  const plain = Buffer.isBuffer(given) ? given : given.body;
  const varies = compressible(headers['content-type'], plain);
  const packed = varies && requestTakesGzip(res.req) ? await (Buffer.isBuffer(given) ? compressed(given, compress) : given.gzip) : undefined;
  // The caller can leave, and the dashboard can close, while the body is compressed.
  if (res.destroyed || res.writableEnded) {
    return;
  }
  const bytes = packed ?? plain;
  res.writeHead(status, {
    ...headers,
    ...('content-length' in headers ? { 'content-length': bytes.length } : {}),
    ...(varies ? { vary: 'Accept-Encoding' } : {}),
    ...(packed === undefined ? {} : { 'content-encoding': 'gzip' }),
  }).end(bytes);
}

function requestTakesGzip({ method, headers }: IncomingMessage): boolean {
  return method !== 'HEAD' && headers.range === undefined && allowsGzip(headers['accept-encoding']?.toString());
}

export function sendDashboardJson(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> | undefined, compress: Compress): Promise<void> {
  return sendDashboardBody(res, status, { 'content-type': 'application/json; charset=utf-8', ...headers }, JSON.stringify(value), compress);
}
