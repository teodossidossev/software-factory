// Connect the relay's streams to the preview's loopback over stdin and stdout.
// Use only Node built-ins because the sandbox gets just this compiled file.
// Each frame starts with a type byte, a uint32 stream ID and a uint32 payload length.
// Both integers are big-endian. Only data frames carry a payload.
// End signals EOF in one direction. Cancel drops the stream.
import { connect, type Socket } from 'node:net';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

export const FRAME_TYPES = { open: 1, data: 2, end: 3, cancel: 4 } as const;
export type FrameType = keyof typeof FRAME_TYPES;
export const FRAME_HEADER_BYTES = 9;
export const MAX_FRAME_PAYLOAD = 64 * 1024;
export const MAX_STREAMS = 64;
export const MAX_BUFFERED_BYTES = 1024 * 1024;
const TYPE_NAMES = new Map<number, FrameType>(Object.entries(FRAME_TYPES).map(([name, code]) => [code, name as FrameType]));

export interface Frame {
  type: FrameType;
  id: number;
  payload: Buffer;
}

export function encodeFrame(type: FrameType, id: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (payload.length > MAX_FRAME_PAYLOAD) {
    throw new RangeError('A frame\'s payload is too long.');
  }
  const header = Buffer.alloc(FRAME_HEADER_BYTES);
  header.writeUInt8(FRAME_TYPES[type], 0);
  header.writeUInt32BE(id >>> 0, 1);
  header.writeUInt32BE(payload.length, 5);
  return Buffer.concat([header, payload]);
}

export function dataFrames(id: number, data: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  for (let offset = 0; offset < data.length; offset += MAX_FRAME_PAYLOAD) {
    frames.push(encodeFrame('data', id, data.subarray(offset, offset + MAX_FRAME_PAYLOAD)));
  }
  return frames;
}

// Keep at most one incomplete frame between chunks.
export class FrameDecoder {
  #pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Frame[] {
    this.#pending = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
    const frames: Frame[] = [];
    while (this.#pending.length >= FRAME_HEADER_BYTES) {
      const type = TYPE_NAMES.get(this.#pending.readUInt8(0));
      const length = this.#pending.readUInt32BE(5);
      if (type === undefined || length > MAX_FRAME_PAYLOAD || (type !== 'data' && length > 0)) {
        throw new Error('Malformed preview frame.');
      }
      if (this.#pending.length < FRAME_HEADER_BYTES + length) {
        break;
      }
      frames.push({ type, id: this.#pending.readUInt32BE(1), payload: Buffer.from(this.#pending.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length)) });
      this.#pending = this.#pending.subarray(FRAME_HEADER_BYTES + length);
    }
    return frames;
  }
}

// On EOF, malformed input or a pipe error, destroy all sockets before resolving.
export function runBridge(input: Readable, output: Writable, port: number): Promise<void> {
  const sockets = new Map<number, Socket>();
  const decoder = new FrameDecoder();
  let blocked = 0;
  let outputFull = false;
  let finished = false;
  const send = (frame: Buffer): void => {
    if (finished) {
      return;
    }
    if (!output.write(frame) && !outputFull) {
      outputFull = true;
      sockets.forEach((socket) => socket.pause());
      output.once('drain', () => {
        outputFull = false;
        sockets.forEach((socket) => socket.resume());
      });
    }
  };
  const cancel = (id: number, notify: boolean): void => {
    const socket = sockets.get(id);
    sockets.delete(id);
    socket?.destroy();
    if (notify) {
      send(encodeFrame('cancel', id));
    }
  };
  const open = (id: number): void => {
    if (sockets.has(id) || sockets.size >= MAX_STREAMS) {
      send(encodeFrame('cancel', id));
      return;
    }
    const socket = connect({ host: '127.0.0.1', port });
    sockets.set(id, socket);
    if (outputFull) {
      socket.pause();
    }
    socket.on('data', (chunk: Buffer) => dataFrames(id, chunk).forEach(send));
    socket.on('end', () => {
      if (sockets.get(id) === socket) {
        send(encodeFrame('end', id));
      }
    });
    socket.on('error', () => {
      if (sockets.get(id) === socket) {
        cancel(id, true);
      }
    });
    socket.on('close', () => {
      if (sockets.get(id) === socket && socket.readableEnded && socket.writableFinished) {
        sockets.delete(id);
      }
    });
  };
  const write = (id: number, payload: Buffer): void => {
    const socket = sockets.get(id);
    if (socket === undefined) {
      return;
    }
    if (socket.writableLength + payload.length > MAX_BUFFERED_BYTES) {
      cancel(id, true);
      return;
    }
    if (!socket.write(payload)) {
      blocked += 1;
      input.pause();
      socket.once('drain', () => {
        blocked -= 1;
        if (blocked === 0) {
          input.resume();
        }
      });
      // A closed socket cannot drain. Release the input pause anyway.
      socket.once('close', () => socket.emit('drain'));
    }
  };
  return new Promise((resolve) => {
    const finish = (): void => {
      if (finished) {
        return;
      }
      finished = true;
      sockets.forEach((socket) => socket.destroy());
      sockets.clear();
      input.destroy();
      resolve();
    };
    input.on('data', (chunk: Buffer) => {
      let frames: Frame[];
      try {
        frames = decoder.push(chunk);
      } catch { // A malformed frame closes the bridge and all its sockets.
        finish();
        return;
      }
      for (const frame of frames) {
        if (frame.type === 'open') {
          open(frame.id);
        } else if (frame.type === 'data') {
          write(frame.id, frame.payload);
        } else if (frame.type === 'end') {
          sockets.get(frame.id)?.end();
        } else {
          cancel(frame.id, false);
        }
      }
    });
    input.once('end', finish);
    input.once('error', finish);
    output.once('error', finish);
  });
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.argv[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    process.exit(2);
  }
  void runBridge(process.stdin, process.stdout, port).then(() => process.exit(0));
}
