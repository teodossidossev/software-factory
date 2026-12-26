// Reserve a loopback port before the sandbox starts and relay HTTP through the bridge.
// The sole Host must be 127.0.0.1:<port>. Targets start with /. Refuse CONNECT and upgrades.
// Strip hop-by-hop headers and those named by Connection. Keep the browser's Cookie and
// Authorization out of preview requests, and Set-Cookie and Clear-Site-Data out of replies.
// This prevents credential leaks and browser state changes through those headers.
import { createServer, type IncomingMessage, request, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Duplex, type Readable, type Writable } from 'node:stream';
import { dataFrames, encodeFrame, type Frame, FrameDecoder, MAX_BUFFERED_BYTES, MAX_STREAMS } from './preview-bridge.js';

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const REQUEST_DROPPED = new Set(['cookie', 'authorization']);
const RESPONSE_DROPPED = new Set(['set-cookie', 'clear-site-data']);
const PROBE_TIMEOUT_MS = 2000;

export class BridgeMux {
  readonly #input: Writable;
  readonly #output: Readable;
  readonly #streams = new Map<number, Duplex>();
  // A slow reader pauses the shared bridge output until every blocked stream reads or closes.
  readonly #behind = new Set<Duplex>();
  readonly #decoder = new FrameDecoder();
  #next = 1;
  #closed = false;
  #ended!: () => void;
  // Pipe failures and malformed frames close the mux and end all requests.
  readonly closed = new Promise<void>((resolve) => {
    this.#ended = resolve;
  });

  constructor(input: Writable, output: Readable) {
    this.#input = input;
    this.#output = output;
    output.on('data', (chunk: Buffer) => {
      let frames: Frame[];
      try {
        frames = this.#decoder.push(chunk);
      } catch { // A malformed frame closes every stream.
        this.close();
        return;
      }
      frames.forEach((frame) => this.#receive(frame));
    });
    output.once('end', () => this.close());
    output.once('error', () => this.close());
    input.once('error', () => this.close());
  }

  get size(): number {
    return this.#streams.size;
  }

  open(): Duplex | undefined {
    if (this.#closed || this.#streams.size >= MAX_STREAMS) {
      return undefined;
    }
    const id = this.#next;
    this.#next = this.#next >= 0xffff_fffe ? 1 : this.#next + 1;
    let cancelled = false;
    const mux = this;
    const stream = new Duplex({
      read() {
        mux.#caughtUp(stream);
      },
      write(chunk: Buffer, _encoding, callback) {
        mux.#send(dataFrames(id, chunk), callback);
      },
      final(callback) {
        mux.#send([encodeFrame('end', id)], callback);
      },
      destroy(error, callback) {
        mux.#caughtUp(stream);
        if (mux.#streams.get(id) === stream) {
          mux.#streams.delete(id);
          if (!cancelled) {
            mux.#send([encodeFrame('cancel', id)], () => undefined);
          }
        }
        callback(error);
      },
    });
    // A bridge cancel tells the relay to drop the stream without replying.
    stream.once('bridge-cancel', () => {
      cancelled = true;
      stream.destroy(new Error('The preview closed the connection.'));
    });
    this.#streams.set(id, stream);
    this.#send([encodeFrame('open', id)], () => undefined);
    return stream;
  }

  close(): void {
    this.#closed = true;
    this.#ended();
    for (const stream of [...this.#streams.values()]) {
      stream.emit('bridge-cancel');
    }
    this.#streams.clear();
  }

  #send(frames: Buffer[], callback: (error?: Error | null) => void): void {
    if (this.#closed || this.#input.destroyed) {
      callback(new Error('The preview\'s bridge is closed.'));
      return;
    }
    let ok = true;
    for (const frame of frames) {
      ok = this.#input.write(frame) && ok;
    }
    if (ok) {
      callback();
    } else {
      this.#input.once('drain', () => callback());
    }
  }

  #caughtUp(stream: Duplex): void {
    if (this.#behind.delete(stream) && this.#behind.size === 0 && !this.#closed) {
      this.#output.resume();
    }
  }

  #receive(frame: Frame): void {
    const stream = this.#streams.get(frame.id);
    if (stream === undefined) {
      return;
    }
    if (frame.type === 'data') {
      if (stream.readableLength + frame.payload.length > MAX_BUFFERED_BYTES) {
        stream.destroy(new Error('The preview sent more than the relay holds.'));
        return;
      }
      if (!stream.push(frame.payload)) {
        this.#behind.add(stream);
        this.#output.pause();
      }
    } else if (frame.type === 'end') {
      stream.push(null);
    } else if (frame.type === 'cancel') {
      stream.emit('bridge-cancel');
    }
  }
}

function relayedHeaders(raw: readonly string[], dropped: ReadonlySet<string>): Array<[string, string]> {
  const named = new Set<string>();
  for (let index = 0; index < raw.length; index += 2) {
    if (raw[index]!.toLowerCase() === 'connection') {
      raw[index + 1]!.split(',').map((token) => token.trim().toLowerCase()).filter((token) => token !== '').forEach((token) => named.add(token));
    }
  }
  const kept: Array<[string, string]> = [];
  for (let index = 0; index < raw.length; index += 2) {
    const name = raw[index]!.toLowerCase();
    if (!HOP_BY_HOP.has(name) && !named.has(name) && !dropped.has(name)) {
      kept.push([raw[index]!, raw[index + 1]!]);
    }
  }
  return kept;
}

export function refusal(req: Pick<IncomingMessage, 'method' | 'url' | 'rawHeaders'>, port: number): string | undefined {
  const raw = req.rawHeaders;
  const hosts: string[] = [];
  let upgrade = false;
  for (let index = 0; index < raw.length; index += 2) {
    const name = raw[index]!.toLowerCase();
    if (name === 'host') {
      hosts.push(raw[index + 1]!);
    } else if (name === 'upgrade' || (name === 'connection' && raw[index + 1]!.split(',').some((token) => token.trim().toLowerCase() === 'upgrade'))) {
      upgrade = true;
    }
  }
  if (req.method === 'CONNECT') {
    return 'CONNECT is not relayed.';
  }
  if (upgrade) {
    return 'Upgrades are not relayed.';
  }
  if (hosts.length !== 1 || hosts[0] !== `127.0.0.1:${port}`) {
    return 'The Host must be the preview\'s address.';
  }
  if (req.url === undefined || !req.url.startsWith('/')) {
    return 'Only origin-form targets are relayed.';
  }
  return undefined;
}

export interface PreviewRelay {
  readonly port: number;
  // Attach after startup. Requests before attachment get 503.
  attach(mux: BridgeMux): void;
  close(): Promise<void>;
}

function refuse(res: ServerResponse, status: number, text: string): void {
  if (!res.headersSent) {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
  }
  res.end(`${text}\n`);
}

// A busy port rejects with EADDRINUSE.
export async function reserveRelay(port: number): Promise<PreviewRelay> {
  let mux: BridgeMux | undefined;
  const sockets = new Set<Socket>();
  const server: Server = createServer({ requireHostHeader: false }, (req, res) => {
    const why = refusal(req, port);
    if (why !== undefined) {
      refuse(res, req.method === 'CONNECT' ? 405 : 400, why);
      return;
    }
    const stream = mux?.open();
    if (stream === undefined) {
      refuse(res, 503, 'The preview is not available.');
      return;
    }
    // Keep an error listener for a bridge cancel that arrives after the request finishes.
    stream.on('error', () => undefined);
    const headers = relayedHeaders(req.rawHeaders, REQUEST_DROPPED);
    // Use one bridge stream per request and bypass the HTTP agent.
    const upstream = request({ method: req.method, path: req.url, headers: headers.flat(), setHost: false, createConnection: () => stream as unknown as Socket });
    upstream.on('response', (answer) => {
      res.writeHead(answer.statusCode ?? 502, relayedHeaders(answer.rawHeaders, RESPONSE_DROPPED).flat());
      answer.pipe(res);
      answer.once('error', () => res.destroy());
    });
    upstream.once('error', () => (res.headersSent ? res.destroy() : refuse(res, 502, 'The preview did not answer.')));
    res.once('close', () => {
      if (!res.writableFinished) {
        upstream.destroy();
      }
      stream.destroy();
    });
    req.pipe(upstream);
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (_req: IncomingMessage, socket: Socket) => {
    socket.end('HTTP/1.1 405 Method Not Allowed\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
  });
  server.on('upgrade', (_req: IncomingMessage, socket: Socket) => {
    socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', (error) => console.error(`preview relay: ${(error as NodeJS.ErrnoException).code ?? 'error'}`));
  return {
    port,
    attach(next) {
      mux = next;
    },
    close() {
      mux?.close();
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        sockets.forEach((socket) => socket.destroy());
      });
    },
  };
}

// Read only the response headers so a streaming body cannot delay readiness.
// Require a direct 2xx. The deadline covers the whole probe, including slow headers.
export function probe(port: number, path: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<'ready' | 'pending'> {
  const target = requestTarget(path);
  return new Promise((resolve) => {
    const settle = (answer: 'ready' | 'pending'): void => {
      clearTimeout(timer);
      resolve(answer);
      req.destroy();
    };
    const req = request({ host: '127.0.0.1', port, path: target, method: 'GET', agent: false, headers: { host: `127.0.0.1:${port}`, connection: 'close' } }, (res) => {
      const status = res.statusCode ?? 0;
      res.on('error', () => undefined);
      settle(status >= 200 && status < 300 ? 'ready' : 'pending');
    });
    const timer = setTimeout(() => settle('pending'), timeoutMs);
    req.once('error', () => settle('pending'));
    req.end();
  });
}

// Encode non-ASCII path text as UTF-8 percent escapes. Preserve existing escapes.
export function requestTarget(path: string): string {
  return path.replace(/[^\x21-\x7e]+/gu, (run) => [...Buffer.from(run, 'utf8')].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join(''));
}
