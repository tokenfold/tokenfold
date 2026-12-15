// AWS event-stream framing (`application/vnd.amazon.eventstream`), as Bedrock streams replies.

import { readChunks, TokenfoldError } from '@tokenfold/util';

type HeaderValue = string | number | boolean | bigint | Uint8Array;

export interface EventStreamMessage {
  readonly headers: Readonly<Record<string, HeaderValue>>;
  readonly payload: Uint8Array;
}

const CRC_TABLE: Uint32Array = (() => {
  const rows = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    rows[n] = c >>> 0;
  }
  return rows;
})();

/** CRC-32 (IEEE), as event-stream frames use. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function invalid(message: string): TokenfoldError {
  return new TokenfoldError('invalid_event_stream', `Invalid event stream: ${message}.`);
}

export const DEFAULT_FRAME_BYTES: number = 16 * 1024 * 1024;

/**
 * Decodes an AWS event stream into messages. Each frame is a 12-byte prelude (total length, headers
 * length, the prelude's CRC32), typed headers, a payload and the frame's CRC32. Both checksums are
 * verified, and frames larger than `maxFrameBytes` are refused.
 */
export class EventStreamDecoder {
  readonly maxFrameBytes: number;

  constructor(options: { maxFrameBytes?: number } = {}) {
    const max = options.maxFrameBytes ?? DEFAULT_FRAME_BYTES;
    if (!Number.isInteger(max) || max < 16)
      throw new RangeError('maxFrameBytes must be an integer of at least 16.');
    this.maxFrameBytes = max;
  }

  async *decode(
    body: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): AsyncGenerator<EventStreamMessage> {
    yield* decodeFrames(body, this.maxFrameBytes, signal);
  }
}

export async function* decodeFrames(
  body: ReadableStream<Uint8Array>,
  maxFrameBytes: number,
  signal?: AbortSignal,
): AsyncGenerator<EventStreamMessage> {
  const prelude = new Uint8Array(12);
  let frame = prelude;
  let filled = 0;
  let headersLength = 0;
  for await (const chunk of readChunks(body, signal)) {
    let offset = 0;
    while (offset < chunk.length) {
      signal?.throwIfAborted();
      const count = Math.min(frame.length - filled, chunk.length - offset);
      frame.set(chunk.subarray(offset, offset + count), filled);
      filled += count;
      offset += count;
      if (filled !== frame.length) continue;
      const view = new DataView(frame.buffer);
      if (frame === prelude) {
        const total = view.getUint32(0);
        headersLength = view.getUint32(4);
        if (crc32(prelude.subarray(0, 8)) !== view.getUint32(8))
          throw invalid('prelude checksum mismatch');
        if (total < 16 || total > maxFrameBytes || headersLength > total - 16)
          throw invalid('bad frame length');
        frame = new Uint8Array(total);
        frame.set(prelude);
        continue;
      }
      const end = frame.length - 4;
      if (crc32(frame.subarray(0, end)) !== view.getUint32(end))
        throw invalid('frame checksum mismatch');
      yield {
        headers: readHeaders(frame.subarray(12, 12 + headersLength)),
        payload: frame.slice(12 + headersLength, end),
      };
      filled = 0;
      frame = prelude;
    }
  }
  if (filled > 0) throw invalid('the stream ended inside a frame');
}

function readHeaders(bytes: Uint8Array): Record<string, HeaderValue> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const decodeText = (value: Uint8Array): string => {
    try {
      return decoder.decode(value);
    } catch {
      throw invalid('invalid UTF-8 header');
    }
  };
  const headers: Record<string, HeaderValue> = Object.create(null);
  let at = 0;
  const need = (n: number): void => {
    if (at + n > bytes.length) throw invalid('truncated headers');
  };
  while (at < bytes.length) {
    need(1);
    const nameLength = view.getUint8(at);
    at += 1;
    need(nameLength + 1);
    if (nameLength === 0) throw invalid('empty header name');
    const name = decodeText(bytes.subarray(at, at + nameLength));
    if (Object.hasOwn(headers, name)) throw invalid('duplicate header name');
    at += nameLength;
    const type = view.getUint8(at);
    at += 1;
    switch (type) {
      case 0:
      case 1:
        headers[name] = type === 0;
        break;
      case 2:
        need(1);
        headers[name] = view.getInt8(at);
        at += 1;
        break;
      case 3:
        need(2);
        headers[name] = view.getInt16(at);
        at += 2;
        break;
      case 4:
        need(4);
        headers[name] = view.getInt32(at);
        at += 4;
        break;
      case 5:
      case 8: {
        need(8);
        const value = view.getBigInt64(at);
        const numeric = Number(value);
        headers[name] = Number.isSafeInteger(numeric) ? numeric : value;
        at += 8;
        break;
      }
      case 6:
      case 7: {
        need(2);
        const length = view.getUint16(at);
        at += 2;
        need(length);
        const value = bytes.subarray(at, at + length);
        headers[name] = type === 7 ? decodeText(value) : value.slice();
        at += length;
        break;
      }
      case 9: {
        need(16);
        const hex = Array.from(bytes.subarray(at, at + 16), (byte) =>
          byte.toString(16).padStart(2, '0'),
        ).join('');
        headers[name] = [
          hex.slice(0, 8),
          hex.slice(8, 12),
          hex.slice(12, 16),
          hex.slice(16, 20),
          hex.slice(20),
        ].join('-');
        at += 16;
        break;
      }
      default:
        throw invalid('unknown header type');
    }
  }
  return headers;
}

/** Encodes one message with string headers. For tests and fakes. */
export function encodeEventStreamMessage(
  headers: Readonly<Record<string, string>>,
  payload: Uint8Array,
): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  let headersLength = 0;
  for (const [name, value] of Object.entries(headers)) {
    const n = encoder.encode(name);
    const v = encoder.encode(value);
    if (n.length === 0 || n.length > 255 || v.length > 65535)
      throw new RangeError('Event stream header length is outside the encodable range.');
    parts.push(Uint8Array.of(n.length), n, Uint8Array.of(7, v.length >> 8, v.length & 0xff), v);
    headersLength += 4 + n.length + v.length;
  }
  const total = 16 + headersLength + payload.length;
  if (total > 0xffffffff) throw new RangeError('Event stream frame exceeds the encodable length.');
  const frame = new Uint8Array(total);
  const view = new DataView(frame.buffer);
  view.setUint32(0, total);
  view.setUint32(4, headersLength);
  view.setUint32(8, crc32(frame.subarray(0, 8)));
  let offset = 12;
  for (const part of parts) {
    frame.set(part, offset);
    offset += part.length;
  }
  frame.set(payload, offset);
  view.setUint32(total - 4, crc32(frame.subarray(0, total - 4)));
  return frame;
}
