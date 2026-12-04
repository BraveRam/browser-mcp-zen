import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  TOOL_SPECS,
  TOOL_BY_NAME,
  BROWSER_METHOD_MAP,
  resolveToolTimeout,
} from '../src/mcp/tools.mjs';
import {
  resolveConstrainedReadFiles,
  resolveConstrainedWritePath,
} from '../src/security/path-confinement.mjs';
import {
  normalizeDomain,
  findAuthorizedTabsForRead,
  findAuthorizedTabForWrite,
  toBiDiSameSite,
} from '../src/security/cookie-policy.mjs';
import { isPidDead, buildAncestorChain } from '../src/mcp/vagt.mjs';
import { createBiDiTransport } from '../src/bidi/transport.mjs';
import { BiDiSessionError, PathConfinementError } from '../src/domain/types.mjs';

test('TOOL_SPECS derives all 40 tools cleanly', () => {
  assert.equal(TOOL_SPECS.length, 40);
  assert.equal(Object.keys(BROWSER_METHOD_MAP).length, 37);
  assert.equal(TOOL_BY_NAME.get('browser_about').kind, 'local');
  assert.equal(resolveToolTimeout(TOOL_BY_NAME.get('browser_ask_user'), { timeout: 10_000 }), 15_000);
  assert.equal(resolveToolTimeout(TOOL_BY_NAME.get('browser_extract_list')), 180_000);
});

test('path confinement blocks symlinks, escapes, dirs, and hardlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'bmcp-sec-'));
  const outside = mkdtempSync(join(tmpdir(), 'bmcp-out-'));
  try {
    const insideFile = join(root, 'ok.txt');
    const outsideFile = join(outside, 'secret.txt');
    writeFileSync(insideFile, 'hello');
    writeFileSync(outsideFile, 'secret');
    symlinkSync(outsideFile, join(root, 'link.txt'));
    const sub = join(root, 'sub');
    mkdirSync(sub);

    assert.deepEqual(resolveConstrainedReadFiles({ file: 'ok.txt' }, root), [insideFile]);
    assert.throws(() => resolveConstrainedReadFiles({ file: 'link.txt' }, root), PathConfinementError);
    assert.throws(() => resolveConstrainedReadFiles({ file: '../' + outsideFile }, root), PathConfinementError);
    assert.throws(() => resolveConstrainedReadFiles({ file: 'sub' }, root), PathConfinementError);

    const hl = join(root, 'hard.txt');
    linkSync(insideFile, hl);
    assert.throws(() => resolveConstrainedReadFiles({ file: 'hard.txt' }, root), PathConfinementError);

    const shot = resolveConstrainedWritePath('shots/out.png', root);
    assert.equal(shot, join(root, 'shots/out.png'));
    assert.throws(() => resolveConstrainedWritePath('../escape.png', root), PathConfinementError);
    assert.throws(() => resolveConstrainedWritePath('link.txt', root), PathConfinementError);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('cookie policy isolates open domains and maps sameSite strictly', () => {
  const tabs = [{ url: 'https://app.stripe.com/dashboard', userContext: 'default' }];
  assert.equal(normalizeDomain('.Stripe.com'), 'stripe.com');
  assert.equal(findAuthorizedTabsForRead(tabs, '.stripe.com').ok, true);
  assert.equal(findAuthorizedTabsForRead(tabs, 'evil.com').ok, false);
  assert.equal(findAuthorizedTabForWrite(tabs, { domain: '.stripe.com' }).ok, true);
  assert.equal(findAuthorizedTabForWrite(tabs, { domain: 'github.com' }).ok, false);
  assert.equal(toBiDiSameSite('no_restriction'), 'none');
  assert.equal(toBiDiSameSite('strict'), 'strict');
  assert.equal(toBiDiSameSite('bogus'), 'lax');
});

test('vagt treats only ESRCH as dead and walks ancestor chain up to pid > 1', () => {
  assert.equal(isPidDead(1, () => { const e = new Error('eperm'); e.code = 'EPERM'; throw e; }), false);
  assert.equal(isPidDead(99999, () => { const e = new Error('esrch'); e.code = 'ESRCH'; throw e; }), true);
  const parents = new Map([[100, 50], [50, 10], [10, 1]]);
  assert.deepEqual(buildAncestorChain(100, (p) => parents.get(p) ?? null), [100, 50, 10]);
});

test('BiDiTransport sends unhandledPromptBehavior ignore and calls session.end on close', async () => {
  const sent = [];
  class FakeSocket extends EventEmitter {
    readyState = 0;
    constructor() {
      super();
      queueMicrotask(() => {
        this.readyState = 1;
        this.emit('open');
      });
    }
    send(payload) {
      const msg = JSON.parse(payload);
      sent.push(msg);
      if (msg.method === 'session.new') {
        this.emit('message', JSON.stringify({ id: msg.id, type: 'success', result: { sessionId: 's-1' } }));
      } else if (msg.method === 'session.end') {
        this.emit('message', JSON.stringify({ id: msg.id, type: 'success', result: {} }));
      } else if (msg.method === 'session.limit') {
        this.emit('message', JSON.stringify({ id: msg.id, type: 'error', error: 'session not created', message: 'Maximum number of active sessions' }));
      } else {
        this.emit('message', JSON.stringify({ id: msg.id, type: 'success', result: { echo: msg.method } }));
      }
    }
    close() {
      this.readyState = 3;
      this.emit('close');
    }
  }

  const transport = createBiDiTransport({ url: 'ws://127.0.0.1:9222/session', wsFactory: () => new FakeSocket() });
  const sid = await transport.ensureSession();
  assert.equal(sid, 's-1');
  assert.deepEqual(sent[0].params.capabilities.alwaysMatch.unhandledPromptBehavior, {
    alert: 'ignore',
    confirm: 'ignore',
    prompt: 'ignore',
    beforeUnload: 'ignore',
  });
  await assert.rejects(() => transport.send('session.limit'), (e) => e instanceof BiDiSessionError && e.code === 'session-limit');
  await transport.close();
  assert.equal(sent.some((m) => m.method === 'session.end'), true);
});
