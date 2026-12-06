import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import {
  CHUNK_SLICE_CHARS,
  MAX_RAW_FRAME_BYTES,
  MAX_REASSEMBLED_BYTES,
  createChunkedReassembler,
  createNativeFrameDecoder,
  encodeNativeFrame,
  splitMessageIntoFrames,
} from '../src/ipc/native-framing.mjs';
import { createNativeTransport } from '../src/ipc/native-transport.mjs';

test('single-frame encode/decode handles partial and coalesced byte chunks', () => {
  const msgs = [
    { v: 1, kind: 'hello', extensionVersion: '0.1.0' },
    { v: 1, kind: 'hello_ack', sessionId: 'sess-1' },
    { v: 1, kind: 'rpc_req', id: 1, method: 'ping', params: {} },
    { v: 1, kind: 'rpc_res', id: 1, ok: true, result: { pong: true } },
    { v: 1, kind: 'event', event: 'tab.created', params: { tabId: 42 } },
  ];

  const wire = Buffer.concat(msgs.map((m) => encodeNativeFrame(m)));
  const received = [];
  const errors = [];
  const decoder = createNativeFrameDecoder({
    onFrame: (frame) => received.push(frame),
    onError: (err) => errors.push(err),
  });

  // Feed 1-byte and odd-sized slices across frame boundaries.
  for (let i = 0; i < wire.length; i += 7) {
    decoder.push(wire.subarray(i, Math.min(wire.length, i + 7)));
  }

  assert.deepEqual(errors, []);
  assert.deepEqual(received, msgs);
  assert.equal(decoder.getBufferedBytes(), 0);
});

test('chunked roundtrip handles >1MB ASCII and multi-byte UTF-8 payloads within MAX_RAW_FRAME_BYTES', () => {
  const largeAscii = 'A'.repeat(1_400_000);
  const largeUtf8 = '🦊'.repeat(300_000); // 1.2 MB UTF-8 across surrogate pairs
  const original = {
    v: 1,
    kind: 'rpc_res',
    id: 7,
    ok: true,
    result: { largeAscii, largeUtf8 },
  };

  const frames = splitMessageIntoFrames(original);
  assert.ok(frames.length >= 3, `expected >= 3 chunks, got ${frames.length}`);
  assert.ok(frames.every((f) => f.kind === 'chunk' && f.v === 1));

  const wireBuffers = frames.map((f) => {
    const buf = encodeNativeFrame(f);
    const bodyLen = buf.readUInt32LE(0);
    assert.ok(bodyLen <= MAX_RAW_FRAME_BYTES, `raw frame ${bodyLen} exceeded ${MAX_RAW_FRAME_BYTES}`);
    return buf;
  });

  const reassembled = [];
  const errors = [];
  const reassembler = createChunkedReassembler({
    timeoutMs: 5000,
    onMessage: (msg) => reassembled.push(msg),
    onError: (err) => errors.push(err),
  });
  const decoder = createNativeFrameDecoder({
    onFrame: (frame) => reassembler.push(frame),
    onError: (err) => errors.push(err),
  });

  // Deliver out of order (last chunk first) to prove index-based reassembly.
  const reordered = [...wireBuffers.slice(1), wireBuffers[0]];
  decoder.push(Buffer.concat(reordered));

  assert.deepEqual(errors, []);
  assert.equal(reassembled.length, 1);
  assert.deepEqual(reassembled[0], original);
  assert.equal(reassembler.getPendingCount(), 0);
  assert.equal(CHUNK_SLICE_CHARS, 512 * 1024);
  reassembler.dispose();
});

test('createChunkedReassembler evicts timed-out incomplete transfers and cleans up on dispose', async () => {
  const received = [];
  const errors = [];
  const reassembler = createChunkedReassembler({
    timeoutMs: 40,
    onMessage: (msg) => received.push(msg),
    onError: (err) => errors.push(err),
  });

  reassembler.push({ v: 1, kind: 'chunk', transferId: 'stalled-1', index: 0, total: 2, data: '{"v":1' });
  assert.equal(reassembler.getPendingCount(), 1);

  await new Promise((r) => setTimeout(r, 90));
  assert.equal(reassembler.getPendingCount(), 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /timed out/i);

  // Sending chunk 1 after eviction starts a fresh incomplete transfer (total=2) rather than completing the old one.
  reassembler.push({ v: 1, kind: 'chunk', transferId: 'stalled-1', index: 1, total: 2, data: ',"kind":"hello"}' });
  assert.equal(received.length, 0);
  assert.equal(reassembler.getPendingCount(), 1);

  reassembler.dispose();
  assert.equal(reassembler.getPendingCount(), 0);
});

test('framing rejects oversize lengths, MAX_REASSEMBLED_BYTES overflows, and invalid envelopes', () => {
  assert.throws(
    () =>
      splitMessageIntoFrames(
        { v: 1, kind: 'event', event: 'big', params: { s: 'x'.repeat(100) } },
        { maxReassembledBytes: 50 },
      ),
    /MAX_REASSEMBLED_BYTES/,
  );

  assert.throws(() => encodeNativeFrame({ v: 2, kind: 'hello' }), /Unsupported protocol version/);
  assert.throws(() => encodeNativeFrame({ v: 1, kind: 'bogus' }), /Unknown frame kind/);

  const decoderErrors = [];
  const decoder = createNativeFrameDecoder({
    onFrame: () => {},
    onError: (err) => decoderErrors.push(err),
  });
  const badHeader = Buffer.alloc(4);
  badHeader.writeUInt32LE(MAX_RAW_FRAME_BYTES + 1, 0);
  decoder.push(badHeader);
  assert.equal(decoderErrors.length, 1);
  assert.match(decoderErrors[0].message, /Invalid native frame length/);

  const reassemblerErrors = [];
  const reassembler = createChunkedReassembler({
    maxReassembledBytes: 20,
    onMessage: () => {},
    onError: (err) => reassemblerErrors.push(err),
  });
  reassembler.push({
    v: 1,
    kind: 'chunk',
    transferId: 'overflow',
    index: 0,
    total: 2,
    data: '012345678901234567890',
  });
  assert.equal(reassemblerErrors.length, 1);
  assert.match(reassemblerErrors[0].message, /MAX_REASSEMBLED_BYTES/);
  assert.equal(reassembler.getPendingCount(), 0);
  assert.equal(MAX_REASSEMBLED_BYTES, 64 * 1024 * 1024);
  reassembler.dispose();
});

test('createNativeTransport buffers early hello, dispatches RPCs & events, and rejects inflight on EOF', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const transport = createNativeTransport({ stdin, stdout });

  const sentFrames = [];
  const decoder = createNativeFrameDecoder({
    onFrame: (frame) => sentFrames.push(frame),
  });
  stdout.on('data', (chunk) => decoder.push(chunk));

  // Send hello BEFORE ensureSession() is called.
  stdin.write(encodeNativeFrame({ v: 1, kind: 'hello', sessionId: 'zen-sess-1' }));
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(transport.isConnected(), true);
  assert.equal(transport.getSessionId(), 'zen-sess-1');
  const sessionId = await transport.ensureSession();
  assert.equal(sessionId, 'zen-sess-1');
  assert.deepEqual(sentFrames[0], { v: 1, kind: 'hello_ack', sessionId: 'zen-sess-1' });

  // Event once() matching predicate.
  const evPromise = transport.once('tab.navigated', (p) => p.tabId === 9, 1000);
  stdin.write(encodeNativeFrame({ v: 1, kind: 'event', event: 'tab.navigated', params: { tabId: 3 } }));
  stdin.write(encodeNativeFrame({ v: 1, kind: 'event', event: 'tab.navigated', params: { tabId: 9, url: 'https://x' } }));
  const matchedEv = await evPromise;
  assert.equal(matchedEv.url, 'https://x');

  // RPC roundtrip.
  const rpcPromise = transport.send('ping', { echo: 123 }, 1000);
  await new Promise((r) => setTimeout(r, 10));
  const req = sentFrames.find((f) => f.kind === 'rpc_req');
  assert.ok(req);
  assert.equal(req.method, 'ping');
  stdin.write(encodeNativeFrame({ v: 1, kind: 'rpc_res', id: req.id, ok: true, result: { pong: true } }));
  const res = await rpcPromise;
  assert.deepEqual(res, { pong: true });

  // Inflight RPC rejects on stdin EOF.
  const inflightPromise = transport.send('never.returns', {}, 5000);
  await new Promise((r) => setTimeout(r, 10));
  stdin.end();
  await assert.rejects(inflightPromise, /connection-closed|EOF/i);
  assert.equal(transport.isConnected(), false);
  assert.equal(transport.getSessionId(), null);
});
