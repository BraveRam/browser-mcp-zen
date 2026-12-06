(() => {
  'use strict';

  const NATIVE_HOST_NAME = 'com.braveram.browser_mcp_zen';
  const MIN_BACKOFF_MS = 250;
  const MAX_BACKOFF_MS = 5000;

  const {
    PROTOCOL_VERSION,
    splitMessageIntoFrames,
    createChunkedReassembler,
  } = globalThis.NativeFraming;

  let port = null;
  let reassembler = null;
  let reconnectTimer = null;
  let backoffMs = MIN_BACKOFF_MS;
  let stopping = false;

  function postEnvelope(msg) {
    if (!port) return;
    const frames = splitMessageIntoFrames(msg);
    for (const frame of frames) {
      port.postMessage(frame);
    }
  }

  async function resolveTargetTabId(requestedTabId) {
    if (Number.isInteger(requestedTabId)) {
      return requestedTabId;
    }
    const active = await browser.tabs.query({ active: true, currentWindow: true });
    if (active.length > 0 && Number.isInteger(active[0].id)) {
      return active[0].id;
    }
    const all = await browser.tabs.query({});
    if (all.length > 0 && Number.isInteger(all[0].id)) {
      return all[0].id;
    }
    const created = await browser.tabs.create({ url: 'about:blank' });
    return created.id;
  }

  async function handleRpc(msg) {
    const { id, method, params } = msg;
    try {
      if (method === 'ping') {
        const result = await browser.zenMcpInput.ping();
        postEnvelope({ v: PROTOCOL_VERSION, kind: 'rpc_res', id, ok: true, result });
        return;
      }

      if (method === 'script.eval') {
        const code = params?.code;
        if (typeof code !== 'string' || !code.trim()) {
          postEnvelope({
            v: PROTOCOL_VERSION,
            kind: 'rpc_res',
            id,
            ok: false,
            error: { name: 'TypeError', message: 'script.eval requires a non-empty string code' },
          });
          return;
        }
        const tabId = await resolveTargetTabId(params?.tabId);
        const evalRes = await browser.zenMcpInput.evalInTab({ tabId, code });
        if (!evalRes?.ok) {
          postEnvelope({
            v: PROTOCOL_VERSION,
            kind: 'rpc_res',
            id,
            ok: false,
            error: { name: 'Error', message: evalRes?.error || 'evalInTab failed' },
          });
          return;
        }
        postEnvelope({
          v: PROTOCOL_VERSION,
          kind: 'rpc_res',
          id,
          ok: true,
          result: { tabId, frameId: evalRes.frameId ?? 0, result: evalRes.result },
        });
        return;
      }

      postEnvelope({
        v: PROTOCOL_VERSION,
        kind: 'rpc_res',
        id,
        ok: false,
        error: { name: 'Error', message: `Unknown method: ${String(method)}` },
      });
    } catch (err) {
      postEnvelope({
        v: PROTOCOL_VERSION,
        kind: 'rpc_res',
        id,
        ok: false,
        error: {
          name: err?.name || 'Error',
          message: err?.message || String(err),
        },
      });
    }
  }

  function handleNativeMessage(msg) {
    if (msg.kind === 'hello_ack') {
      backoffMs = MIN_BACKOFF_MS;
      return;
    }
    if (msg.kind === 'rpc_req') {
      void handleRpc(msg);
    }
  }

  function scheduleReconnect() {
    if (stopping || reconnectTimer !== null) return;
    const delay = backoffMs;
    backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectNative();
    }, delay);
  }

  function connectNative() {
    if (stopping || port) return;
    try {
      port = browser.runtime.connectNative(NATIVE_HOST_NAME);
    } catch (err) {
      console.error('[browser-mcp-zen] connectNative failed:', err);
      port = null;
      scheduleReconnect();
      return;
    }

    reassembler = createChunkedReassembler({
      timeoutMs: 30_000,
      onMessage: handleNativeMessage,
      onError: (err) => console.error('[browser-mcp-zen] framing error:', err),
    });

    port.onMessage.addListener((frame) => {
      reassembler?.push(frame);
    });

    port.onDisconnect.addListener(() => {
      reassembler?.dispose();
      reassembler = null;
      port = null;
      if (!stopping) {
        scheduleReconnect();
      }
    });

    const manifest = browser.runtime.getManifest();
    postEnvelope({
      v: PROTOCOL_VERSION,
      kind: 'hello',
      extensionId: browser.runtime.id,
      extensionVersion: manifest.version,
      capabilities: ['ping', 'script.eval'],
    });
  }

  browser.runtime.onSuspend?.addListener(() => {
    stopping = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    reassembler?.dispose();
    reassembler = null;
    port?.disconnect();
    port = null;
  });

  connectNative();
})();
