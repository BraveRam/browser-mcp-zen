import '../../extension/framing.js';

const {
  PROTOCOL_VERSION,
  MAX_RAW_FRAME_BYTES,
  CHUNK_SLICE_CHARS,
  MAX_REASSEMBLED_BYTES,
  assertValidEnvelope,
  splitMessageIntoFrames,
  createChunkedReassembler,
} = globalThis.NativeFraming;

export {
  PROTOCOL_VERSION,
  MAX_RAW_FRAME_BYTES,
  CHUNK_SLICE_CHARS,
  MAX_REASSEMBLED_BYTES,
  assertValidEnvelope,
  splitMessageIntoFrames,
  createChunkedReassembler,
};

/**
 * Encodes a single JS frame into a 4-byte UInt32LE length-prefixed UTF-8 JSON Buffer.
 */
export function encodeNativeFrame(msg, { maxRawFrameBytes = MAX_RAW_FRAME_BYTES } = {}) {
  assertValidEnvelope(msg);
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  if (body.byteLength === 0 || body.byteLength > maxRawFrameBytes) {
    throw new RangeError(
      `Native frame byte length ${body.byteLength} exceeds limit (1..${maxRawFrameBytes})`,
    );
  }
  const frame = Buffer.allocUnsafe(4 + body.byteLength);
  frame.writeUInt32LE(body.byteLength, 0);
  body.copy(frame, 4);
  return frame;
}

/**
 * Stateful decoder for 4-byte UInt32LE length-prefixed Native Messaging byte streams.
 */
export function createNativeFrameDecoder({
  maxRawFrameBytes = MAX_RAW_FRAME_BYTES,
  onFrame,
  onError = () => {},
} = {}) {
  if (typeof onFrame !== 'function') {
    throw new TypeError('createNativeFrameDecoder requires an onFrame callback');
  }

  let buffer = Buffer.alloc(0);

  function push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.byteLength === 0) return;
    buffer = buffer.byteLength === 0 ? buf : Buffer.concat([buffer, buf]);

    while (buffer.byteLength >= 4) {
      const length = buffer.readUInt32LE(0);
      if (length === 0 || length > maxRawFrameBytes) {
        buffer = Buffer.alloc(0);
        onError(new RangeError(`Invalid native frame length: ${length} (max ${maxRawFrameBytes})`));
        return;
      }
      if (buffer.byteLength < 4 + length) {
        return;
      }

      const payload = buffer.subarray(4, 4 + length).toString('utf8');
      buffer = buffer.byteLength === 4 + length ? Buffer.alloc(0) : buffer.subarray(4 + length);

      let parsed;
      try {
        parsed = JSON.parse(payload);
      } catch (err) {
        onError(new SyntaxError(`Malformed JSON in native frame: ${err?.message || err}`));
        continue;
      }
      onFrame(parsed);
    }
  }

  function reset() {
    buffer = Buffer.alloc(0);
  }

  return {
    push,
    reset,
    getBufferedBytes: () => buffer.byteLength,
  };
}
