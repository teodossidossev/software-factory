// The managed preview's bridge (src/managed-preview.ts): run read-only by the factory's Node inside
// the preview's sandbox, whose network namespace has only its own loopback. It carries the relay's
// connections (src/preview-relay.ts) to the preview command's port on that loopback, over its
// stdin and stdout, the pipes bwrap inherited from the factory.
//
// The protocol: length-prefixed frames, each a type byte, a stream ID (uint32, big-endian) and the
// payload's length (uint32, big-endian), then the payload (at most MAX_FRAME_PAYLOAD bytes): open
// a stream (empty), data, end (one side's half-close, empty) and cancel (the stream is gone, empty).
// The relay opens streams; the bridge connects each to 127.0.0.1:<port> and to nothing else, at most
// MAX_STREAMS at once (another open is cancelled). Backpressure: a socket that cannot take more
// pauses the input until it drains, and output that the pipe cannot take pauses every socket; a
// stream whose buffer passes MAX_BUFFERED_BYTES anyway is cancelled. A malformed frame or the
// input's end ends the bridge and every connection.
//
// This module imports Node's built-ins only: the launch binds the compiled file alone into the sandbox.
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

// One frame's bytes; a payload longer than MAX_FRAME_PAYLOAD is the caller's error (frames splits).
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

// Data as data frames of at most MAX_FRAME_PAYLOAD bytes each.
export function dataFrames(id: number, data: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  for (let offset = 0; offset < data.length; offset += MAX_FRAME_PAYLOAD) {
    frames.push(encodeFrame('data', id, data.subarray(offset, offset + MAX_FRAME_PAYLOAD)));
  }
  return frames;
}

// The frames of a byte stream as they come; at most one frame's bytes are kept between chunks. A
// frame of an unknown type, a payload past MAX_FRAME_PAYLOAD, or a payload on a frame that takes
// none throws.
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

// The bridge between input (frames from the relay) and output (frames to it), connecting streams to
// 127.0.0.1:port; resolves once the input ended or failed and every connection is closed.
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
      } catch { // a malformed frame: the bridge ends with every connection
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

// Run as a script: node <this file> <port>, input on stdin and output on stdout.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.argv[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    process.exit(2);
  }
  void runBridge(process.stdin, process.stdout, port).then(() => process.exit(0));
}
