(() => {
  'use strict';

  const PROTOCOL_VERSION = 1;
  const MAX_RAW_FRAME_BYTES = 768 * 1024;
  const CHUNK_SLICE_CHARS = 512 * 1024;
  const MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024;
  const VALID_KINDS = new Set(['hello', 'hello_ack', 'rpc_req', 'rpc_res', 'event', 'chunk']);

  const encoder = new TextEncoder();
  let transferSeq = 0;

  function utf8ByteLength(str) {
    return encoder.encode(str).byteLength;
  }

  function defaultCreateTransferId() {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    transferSeq += 1;
    return `xfer-${Date.now()}-${transferSeq}`;
  }

  function assertValidEnvelope(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      throw new TypeError('Native frame must be a plain object');
    }
    if (msg.v !== PROTOCOL_VERSION) {
      throw new RangeError(`Unsupported protocol version: ${String(msg.v)}`);
    }
    if (!VALID_KINDS.has(msg.kind)) {
      throw new TypeError(`Unknown frame kind: ${String(msg.kind)}`);
    }
  }

  function makeChunkEnvelope(transferId, index, total, data) {
    return {
      v: PROTOCOL_VERSION,
      kind: 'chunk',
      transferId,
      index,
      total,
      data,
    };
  }

  function sliceJsonRespectingFrameLimit(json, transferId, maxRawFrameBytes, initialSliceChars) {
    const slices = [];
    let offset = 0;
    const sliceChars = Math.max(1, initialSliceChars);

    while (offset < json.length) {
      let len = Math.min(sliceChars, json.length - offset);
      let pushed = false;
      while (len >= 1) {
        const candidate = json.slice(offset, offset + len);
        const probe = JSON.stringify(makeChunkEnvelope(transferId, 999999, 999999, candidate));
        if (utf8ByteLength(probe) <= maxRawFrameBytes) {
          slices.push(candidate);
          offset += len;
          pushed = true;
          break;
        }
        if (len === 1) break;
        len = Math.max(1, Math.floor(len / 2));
      }
      if (!pushed) {
        throw new RangeError(`Single character chunk exceeds maxRawFrameBytes (${maxRawFrameBytes})`);
      }
    }

    return slices;
  }

  /**
   * Splits a v1 frame into one frame (if serialized UTF-8 fits within maxRawFrameBytes)
   * or an ordered sequence of `kind: 'chunk'` frames whose serialized UTF-8 fits within maxRawFrameBytes.
   */
  function splitMessageIntoFrames(msg, options = {}) {
    assertValidEnvelope(msg);
    if (msg.kind === 'chunk') {
      throw new TypeError('Cannot chunk an already-chunked frame');
    }

    const maxRawFrameBytes = options.maxRawFrameBytes ?? MAX_RAW_FRAME_BYTES;
    const chunkSliceChars = options.chunkSliceChars ?? CHUNK_SLICE_CHARS;
    const maxReassembledBytes = options.maxReassembledBytes ?? MAX_REASSEMBLED_BYTES;
    const createTransferId = options.createTransferId ?? defaultCreateTransferId;

    const json = JSON.stringify(msg);
    const totalBytes = utf8ByteLength(json);
    if (totalBytes > maxReassembledBytes) {
      throw new RangeError(`Message size ${totalBytes} exceeds MAX_REASSEMBLED_BYTES (${maxReassembledBytes})`);
    }
    if (totalBytes <= maxRawFrameBytes) {
      return [msg];
    }

    const transferId = createTransferId();
    const slices = sliceJsonRespectingFrameLimit(json, transferId, maxRawFrameBytes, chunkSliceChars);
    const total = slices.length;
    return slices.map((data, index) => makeChunkEnvelope(transferId, index, total, data));
  }

  /**
   * Reassembles single and chunked v1 frames, evicting stalled transfers after timeoutMs.
   */
  function createChunkedReassembler({
    timeoutMs = 30_000,
    maxReassembledBytes = MAX_REASSEMBLED_BYTES,
    onMessage,
    onError = () => {},
  } = {}) {
    if (typeof onMessage !== 'function') {
      throw new TypeError('createChunkedReassembler requires an onMessage callback');
    }

    const pendingTransfers = new Map();
    let disposed = false;

    function dropTransfer(transferId) {
      const entry = pendingTransfers.get(transferId);
      if (!entry) return;
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
      pendingTransfers.delete(transferId);
    }

    function armTimeout(transferId, entry) {
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
      }
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        entry.timer = null;
        return;
      }
      entry.timer = setTimeout(() => {
        if (!pendingTransfers.has(transferId)) return;
        pendingTransfers.delete(transferId);
        onError(new Error(`Chunked transfer ${transferId} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      entry.timer.unref?.();
    }

    function handleChunk(msg) {
      const { transferId, index, total, data } = msg;
      if (typeof transferId !== 'string' || transferId.length === 0) {
        throw new TypeError('Chunk frame missing valid transferId');
      }
      if (!Number.isInteger(total) || total < 1) {
        throw new RangeError(`Chunk frame has invalid total: ${String(total)}`);
      }
      if (!Number.isInteger(index) || index < 0 || index >= total) {
        throw new RangeError(`Chunk frame index ${String(index)} out of bounds [0, ${total})`);
      }
      if (typeof data !== 'string') {
        throw new TypeError('Chunk frame data must be a string');
      }

      let entry = pendingTransfers.get(transferId);
      if (!entry) {
        entry = {
          total,
          chunks: new Array(total),
          received: 0,
          bytes: 0,
          timer: null,
        };
        pendingTransfers.set(transferId, entry);
      } else if (entry.total !== total) {
        dropTransfer(transferId);
        throw new RangeError(`Mismatched chunk total for transfer ${transferId}: ${total} !== ${entry.total}`);
      }

      if (entry.chunks[index] === undefined) {
        const chunkBytes = utf8ByteLength(data);
        if (entry.bytes + chunkBytes > maxReassembledBytes) {
          dropTransfer(transferId);
          throw new RangeError(
            `Chunked transfer ${transferId} exceeds MAX_REASSEMBLED_BYTES (${maxReassembledBytes})`,
          );
        }
        entry.chunks[index] = data;
        entry.received += 1;
        entry.bytes += chunkBytes;
      }

      if (entry.received === entry.total) {
        dropTransfer(transferId);
        const assembledJson = entry.chunks.join('');
        const parsed = JSON.parse(assembledJson);
        assertValidEnvelope(parsed);
        if (parsed.kind === 'chunk') {
          throw new TypeError('Nested chunk frames are not allowed');
        }
        onMessage(parsed);
        return;
      }

      armTimeout(transferId, entry);
    }

    function push(msg) {
      if (disposed) return;
      try {
        assertValidEnvelope(msg);
        if (msg.kind === 'chunk') {
          handleChunk(msg);
        } else {
          onMessage(msg);
        }
      } catch (err) {
        onError(err instanceof Error ? err : new Error(String(err)));
      }
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      for (const transferId of [...pendingTransfers.keys()]) {
        dropTransfer(transferId);
      }
    }

    return {
      push,
      dispose,
      getPendingCount: () => pendingTransfers.size,
    };
  }

  globalThis.NativeFraming = Object.freeze({
    PROTOCOL_VERSION,
    MAX_RAW_FRAME_BYTES,
    CHUNK_SLICE_CHARS,
    MAX_REASSEMBLED_BYTES,
    assertValidEnvelope,
    splitMessageIntoFrames,
    createChunkedReassembler,
  });
})();
