// AWS event-stream framing (`application/vnd.amazon.eventstream`), as Bedrock streams replies.

import { TokenfoldError } from '@tokenfold/util';

export interface EventStreamMessage {
  readonly headers: Readonly<Record<string, string | number | boolean>>;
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

/**
 * Decodes an AWS event stream into messages. Each frame is a 12-byte prelude (total length, headers
 * length, the prelude's CRC32), typed headers, a payload and the frame's CRC32. Both checksums are
 * verified, and frames larger than `maxFrameBytes` are refused.
 */
export class EventStreamDecoder {
  readonly maxFrameBytes: number;

  constructor(options: { maxFrameBytes?: number } = {}) {
    const max = options.maxFrameBytes ?? 16 * 1024 * 1024;
    if (!Number.isInteger(max) || max < 16)
      throw new RangeError('maxFrameBytes must be an integer of at least 16.');
    this.maxFrameBytes = max;
  }

  async *decode(
    body: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): AsyncGenerator<EventStreamMessage> {
    const reader = body.getReader();
    let buffer = new Uint8Array(0);
    let finished = false;
    try {
      while (true) {
        while (buffer.length >= 12) {
          const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
          const total = view.getUint32(0);
          const headersLength = view.getUint32(4);
          if (crc32(buffer.subarray(0, 8)) !== view.getUint32(8))
            throw invalid('prelude checksum mismatch');
          if (total < 16 || total > this.maxFrameBytes || headersLength > total - 16)
            throw invalid('bad frame length');
          if (buffer.length < total) break;
          const frame = buffer.subarray(0, total);
          if (crc32(frame.subarray(0, total - 4)) !== view.getUint32(total - 4))
            throw invalid('frame checksum mismatch');
          yield {
            headers: readHeaders(frame.subarray(12, 12 + headersLength)),
            payload: frame.slice(12 + headersLength, total - 4),
          };
          buffer = buffer.slice(total);
        }
        signal?.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) {
          finished = true;
          if (buffer.length > 0) throw invalid('the stream ended inside a frame');
          return;
        }
        const joined = new Uint8Array(buffer.length + chunk.value.length);
        joined.set(buffer);
        joined.set(chunk.value, buffer.length);
        buffer = joined;
      }
    } finally {
      if (!finished) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}

function readHeaders(bytes: Uint8Array): Record<string, string | number | boolean> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const headers: Record<string, string | number | boolean> = {};
  let at = 0;
  const need = (n: number): void => {
    if (at + n > bytes.length) throw invalid('truncated headers');
  };
  while (at < bytes.length) {
    need(1);
    const nameLength = view.getUint8(at);
    at += 1;
    need(nameLength + 1);
    const name = decoder.decode(bytes.subarray(at, at + nameLength));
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
      case 8:
        need(8);
        headers[name] = Number(view.getBigInt64(at));
        at += 8;
        break;
      case 6:
      case 7: {
        need(2);
        const length = view.getUint16(at);
        at += 2;
        need(length);
        const value = bytes.subarray(at, at + length);
        headers[name] = type === 7 ? decoder.decode(value) : length;
        at += length;
        break;
      }
      case 9:
        need(16);
        at += 16;
        break;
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
  const parts: number[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const n = encoder.encode(name);
    const v = encoder.encode(value);
    parts.push(n.length, ...n, 7, v.length >> 8, v.length & 0xff, ...v);
  }
  const head = Uint8Array.from(parts);
  const total = 12 + head.length + payload.length + 4;
  const frame = new Uint8Array(total);
  const view = new DataView(frame.buffer);
  view.setUint32(0, total);
  view.setUint32(4, head.length);
  view.setUint32(8, crc32(frame.subarray(0, 8)));
  frame.set(head, 12);
  frame.set(payload, 12 + head.length);
  view.setUint32(total - 4, crc32(frame.subarray(0, total - 4)));
  return frame;
}
