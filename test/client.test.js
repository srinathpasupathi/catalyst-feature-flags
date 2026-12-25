'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startService, FakeCatalyst, CLIENT } = require('./helpers');

const answer = (flags) => ({ ok: true, json: async () => ({ flags }) });
const user = { key: 'u1', attributes: { plan: 'pro' } };

async function make(options = {}) {
  const { createFlagsClient } = await import('../client/flags-client.mjs');
  const world = { clock: 0, calls: 0, errors: [], respond: async () => answer({ f: { on: true } }) };
  world.client = createFlagsClient({
    url: 'https://example.test/server/feature_flags/', clientKey: 'k', defaults: { 'on-by-default': true },
    fetch: async (...args) => { world.calls++; world.last = args; return world.respond(...args); },
    now: () => world.clock, onError: (e) => world.errors.push(e.message), ...options,
  });
  return world;
}

test('asks once per ttl, and once for parallel calls', async () => {
  const w = await make();
  assert.deepEqual(await Promise.all([w.client.isOn('f', user), w.client.isOn('f', user)]), [true, true]);
  assert.equal(w.calls, 1);
  assert.equal(w.last[0], 'https://example.test/server/feature_flags/evaluate');
  w.clock = 14_999;
  await w.client.isOn('f', user);
  assert.equal(w.calls, 1);
  w.clock = 15_000;
  await w.client.isOn('f', user);
  assert.equal(w.calls, 2);
});

test('each user gets their own answer', async () => {
  const w = await make();
  w.respond = async (_, { body }) => answer({ f: { on: JSON.parse(body).key === 'a' } });
  assert.equal(await w.client.isOn('f', { key: 'a' }), true);
  assert.equal(await w.client.isOn('f', { key: 'b' }), false);
});

test('service down from the start: defaults, no exception, no hammering', async () => {
  const w = await make();
  w.respond = async () => { throw new Error('down'); };
  assert.equal(await w.client.isOn('f', user), false);
  assert.equal(await w.client.isOn('on-by-default', user), true);
  assert.equal(w.calls, 1);
  assert.deepEqual(w.errors, ['down']);
  w.clock = 5_000;
  w.respond = async () => answer({ f: { on: true } });
  assert.equal(await w.client.isOn('f', user), true);
});

test('service goes down later: last answer for 60 seconds, then the default', async () => {
  const w = await make();
  await w.client.isOn('f', user);
  w.respond = async () => ({ ok: false, status: 503 });
  w.clock = 59_999;
  assert.equal(await w.client.isOn('f', user), true);
  w.clock = 60_000;
  assert.equal(await w.client.isOn('f', user), false);
});

test('odd answers and odd input fall back to the default', async () => {
  for (const body of [{}, null, { flags: null }]) {
    const w = await make();
    w.respond = async () => ({ ok: true, json: async () => body });
    assert.equal(await w.client.isOn('on-by-default', user), true);
  }
  const w = await make({ onError: () => { throw new Error('logger broke'); } });
  w.respond = async () => answer({ 'on-by-default': { on: 'no' } });
  assert.equal(await w.client.isOn('on-by-default', user), true);
  assert.equal(await w.client.isOn('constructor', user), false);
  assert.equal(await w.client.isOn('f', { key: 'x', attributes: { big: 1n } }), false);
  assert.equal(await w.client.isOn('f'), false);
});

test('a service that hangs is given up on after timeoutMs', async () => {
  const w = await make({ timeoutMs: 30 });
  w.respond = (_, { signal }) => new Promise((_resolve, reject) => {
    const keepAlive = setTimeout(() => {}, 2_000);
    signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason); });
  });
  assert.equal(await w.client.isOn('on-by-default', user), true);
  assert.equal(w.errors.length, 1);
});

test('settings that would break the staleness rule are refused', async () => {
  await assert.rejects(make({ timeoutMs: 20_000 }));
  await assert.rejects(make({ staleIfErrorMs: 1_000 }));
});

test('the client talks to the real function', async (t) => {
  const { url, call } = await startService(t);
  await call('POST', '/admin/flags', { key: 'f', enabled: true });
  const withGateway = (u, init) => fetch(u, { ...init, headers: { ...FakeCatalyst.headers, ...init.headers } });
  const { createFlagsClient } = await import('../client/flags-client.mjs');
  assert.equal(await createFlagsClient({ url, clientKey: CLIENT, fetch: withGateway }).isOn('f', user), true);
  const errors = [];
  const wrongKey = createFlagsClient({ url, clientKey: 'wrong', fetch: withGateway, onError: (e) => errors.push(e.message) });
  assert.equal(await wrongKey.isOn('f', user), false);
  assert.deepEqual(errors, ['Flag service answered 401']);
});
