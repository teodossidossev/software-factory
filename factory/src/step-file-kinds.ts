// What a file that a command left is, read from its bytes. A name decides only whether a text can be
// read as one, so no name makes a page or a script of a file.
import { isUtf8 } from 'node:buffer';
import { ATTACHMENT_TYPES, MAX_ATTACHMENT_BYTES, sniffExtension } from './attachments.js';

// A file of the kind download has no preview.
export interface StepFileInfo { kind: 'picture' | 'sound' | 'text' | 'download'; type: string }

export const DOWNLOAD_TYPE = 'application/octet-stream';
export const TEXT_TYPE = 'text/plain; charset=utf-8';
const TEXT_NAME = /\.(?:md|txt|csv|json|html|svg)$/i;

const PCM = 1;
const EXTENSIBLE = 0xfffe;
// The GUID by which an extensible format says that its samples are PCM.
const PCM_SUBFORMAT = Buffer.from('0100000000001000800000aa00389b71', 'hex');

const tagAt = (data: Buffer, at: number, tag: string): boolean => data.length >= at + tag.length && data.toString('latin1', at, at + tag.length) === tag;

function pcmFormat(data: Buffer, at: number, size: number): boolean {
  if (size < 16 || at + size > data.length) {
    return false;
  }
  const format = data.readUInt16LE(at);
  const pcm = format === PCM || (format === EXTENSIBLE && size >= 40 && data.subarray(at + 24, at + 40).equals(PCM_SUBFORMAT));
  const [channels, rate, block, bits] = [data.readUInt16LE(at + 2), data.readUInt32LE(at + 4), data.readUInt16LE(at + 12), data.readUInt16LE(at + 14)];
  return pcm && channels > 0 && rate > 0 && block > 0 && bits > 0;
}

// A PCM format chunk and then the data chunk, with any others between them. The size that the data
// chunk states does not count: a program that writes to a pipe cannot know it.
function isWav(data: Buffer): boolean {
  if (!tagAt(data, 0, 'RIFF') || !tagAt(data, 8, 'WAVE')) {
    return false;
  }
  let format = false;
  for (let at = 12; at + 8 <= data.length;) {
    if (tagAt(data, at, 'data')) {
      return format;
    }
    const size = data.readUInt32LE(at + 4);
    if (tagAt(data, at, 'fmt ')) {
      if (format || !pcmFormat(data, at + 8, size)) {
        return false;
      }
      format = true;
    }
    // A chunk of an odd size has a byte of padding.
    at += 8 + size + (size % 2);
  }
  return false;
}

const MPEG1 = 3;
const RESERVED_VERSION = 1;
const LAYER_III = 1;
// In kbit/s, from the index 1 on. The index 0 states no bitrate and 15 is invalid.
const BITRATES_MPEG1 = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATES_MPEG2 = [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
// By version (2.5, reserved, 2, 1) and index.
const SAMPLE_RATES = [[11025, 12000, 8000], [], [22050, 24000, 16000], [44100, 48000, 32000]];

// A whole frame of Layer III at this place. The version and the rate stay the same in one stream.
function layer3Frame(data: Buffer, at: number): { length: number; stream: string } | undefined {
  if (at + 4 > data.length || data[at] !== 0xff || (data[at + 1]! & 0xe0) !== 0xe0) {
    return undefined;
  }
  const version = (data[at + 1]! >> 3) & 3;
  const layer = (data[at + 1]! >> 1) & 3;
  const bitrate = (version === MPEG1 ? BITRATES_MPEG1 : BITRATES_MPEG2)[(data[at + 2]! >> 4) - 1];
  const rate = SAMPLE_RATES[version]![(data[at + 2]! >> 2) & 3];
  if (version === RESERVED_VERSION || layer !== LAYER_III || bitrate === undefined || rate === undefined || (data[at + 3]! & 3) === 2) {
    return undefined;
  }
  const length = Math.floor(((version === MPEG1 ? 144_000 : 72_000) * bitrate) / rate) + ((data[at + 2]! >> 1) & 1);
  return at + length > data.length ? undefined : { length, stream: `${version} ${rate}` };
}

// The end of a leading ID3v2 tag, 0 without one. Each byte of its size has 7 bits.
function id3End(data: Buffer): number {
  if (!tagAt(data, 0, 'ID3') || data.length < 10 || data[3] === 0xff || data[4] === 0xff) {
    return 0;
  }
  const size = [...data.subarray(6, 10)];
  if (size.some((byte) => byte > 0x7f)) {
    return 0;
  }
  const footer = data[3] === 4 && (data[5]! & 0x10) !== 0 ? 10 : 0;
  return 10 + size.reduce((sum, byte) => sum * 128 + byte, 0) + footer;
}

// One frame can be chance. A second one right behind it is not.
function isMp3(data: Buffer): boolean {
  const start = id3End(data);
  const first = layer3Frame(data, start);
  return first !== undefined && layer3Frame(data, start + first.length)?.stream === first.stream;
}

// The first packet, which the first page of a stream must hold whole.
function firstOggPacket(data: Buffer): Buffer | undefined {
  // The flags say that the page begins a stream and does not go on with a packet.
  if (!tagAt(data, 0, 'OggS') || data.length < 27 || data[4] !== 0 || (data[5]! & 3) !== 2) {
    return undefined;
  }
  const body = 27 + data[26]!;
  const sizes = data.subarray(27, body);
  const last = sizes.findIndex((size) => size < 255);
  if (last === -1) {
    return undefined;
  }
  const end = body + sizes.subarray(0, last + 1).reduce((sum, size) => sum + size, 0);
  return end > data.length ? undefined : data.subarray(body, end);
}

function isOgg(data: Buffer): boolean {
  const packet = firstOggPacket(data);
  if (packet === undefined) {
    return false;
  }
  const vorbis = tagAt(packet, 0, '\x01vorbis') && packet.length >= 30 && packet.readUInt32LE(7) === 0 && packet[11]! > 0 && packet.readUInt32LE(12) > 0 && (packet[29]! & 1) === 1;
  const opus = tagAt(packet, 0, 'OpusHead') && packet.length >= 19 && packet[8]! >> 4 === 0 && packet[9]! > 0;
  return vorbis || opus;
}

function soundType(data: Buffer): string | undefined {
  return isWav(data) ? 'audio/wav' : isMp3(data) ? 'audio/mpeg' : isOgg(data) ? 'audio/ogg' : undefined;
}

export function stepFileInfo(name: string, data: Buffer): StepFileInfo {
  const picture = sniffExtension(data);
  if (picture !== undefined) {
    return data.length > MAX_ATTACHMENT_BYTES ? { kind: 'download', type: DOWNLOAD_TYPE } : { kind: 'picture', type: ATTACHMENT_TYPES[picture] };
  }
  const sound = soundType(data);
  if (sound !== undefined) {
    return { kind: 'sound', type: sound };
  }
  return TEXT_NAME.test(name) && isUtf8(data) ? { kind: 'text', type: TEXT_TYPE } : { kind: 'download', type: DOWNLOAD_TYPE };
}

// The start of a valid UTF-8 text, at most limit bytes, without half a character at its end.
export function cutUtf8(data: Buffer, limit: number): Buffer {
  let end = Math.min(limit, data.length);
  while (end < data.length && end > 0 && (data[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return data.subarray(0, end);
}
