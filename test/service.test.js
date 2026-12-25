'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startService, ADMIN } = require('./helpers');
const { createService } = require('../functions/feature_flags/service');

const quiet = (t) => t.mock.method(console, 'error', () => {});
const isUpdate = (table) => (r) => r.path === '/query' && r.body.query.startsWith(`UPDATE ${table} `);

test('create, evaluate, change, audit', async (t) => {
  const { call, evaluate, catalyst } = await startService(t);
  const description = `It's "new" \\ caf\u00e9 \u{1F680}`;
  const created = await call('POST', '/admin/flags', {
    key: 'new-checkout', enabled: true, rollout: 0, description,
    rules: [{ if: [{ attribute: 'email', op: 'ends_with', value: "o'brien@example.com" }], rollout: 100 }],
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.cache_refreshed, true);

  const hit = await evaluate({ key: 'u1', attributes: { email: "o'brien@example.com" } });
  assert.deepEqual(hit.body.flags, { 'new-checkout': { on: true, reason: 'rule:0' } });
  assert.equal(hit.body.max_age_seconds, 30);
  assert.equal((await evaluate({ key: 'u1' })).body.flags['new-checkout'].on, false);

  // A change goes through ZCQL, and the quotes in it survive.
  const changed = await call('PATCH', '/admin/flags/new-checkout', { rollout: 100, version: 1 });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.flag.version, 2);
  const read = await call('GET', '/admin/flags/new-checkout');
  assert.equal(read.body.flag.description, description);
  assert.equal(read.body.flag.rules[0].if[0].value, "o'brien@example.com");
  assert.equal((await evaluate({ key: 'u1' })).body.flags['new-checkout'].on, true); // the change refreshed the cache

  const { entries } = (await call('GET', '/admin/flags/new-checkout/audit')).body;
  assert.equal(entries.length, 2);
  assert.ok(entries.every((e) => e.actor === 'alice' && e.outcome === 'applied'));
  const second = entries.find((e) => e.base_version === 1);
  assert.equal(second.before.rollout, 0);
  assert.equal(second.after.rollout, 100);
  assert.equal([...catalyst.cache.values()][0].hours, 1);
});

test('keys: wrong, missing and swapped keys are refused before Catalyst is called', async (t) => {
  const { call, catalyst } = await startService(t);
  assert.equal((await call('GET', '/admin/flags', undefined, {})).status, 401);
  assert.equal((await call('GET', '/admin/flags', undefined, { 'x-flags-admin-key': 'client-key-for-tests' })).status, 401);
  assert.equal((await call('POST', '/evaluate', { key: 'u' }, { 'x-flags-client-key': 'admin-key-for-tests' })).status, 401);
  assert.equal((await call('POST', '/evaluate', { key: 'u' }, {})).status, 401);
  // Not set up yet: nobody gets in, and the log says why.
  const log = quiet(t);
  for (const hashes of ['', 'web:replace-with-sha256-of-the-client-key']) {
    process.env.CLIENT_KEY_HASHES = process.env.ADMIN_KEY_HASHES = hashes;
    assert.equal((await call('POST', '/evaluate', { key: 'u' }, { 'x-flags-client-key': '' })).status, 503);
    assert.match(log.mock.calls.at(-1).arguments[0], /CLIENT_KEY_HASHES has no valid/);
    assert.equal((await call('GET', '/admin/flags')).status, 503);
    assert.match(log.mock.calls.at(-1).arguments[0], /ADMIN_KEY_HASHES has no valid/);
  }
  assert.equal(catalyst.requests.length, 0);
});

test('bad input is a 400 and writes nothing', async (t) => {
  const { call, evaluate, catalyst } = await startService(t);
  const cond = { attribute: 'a', op: 'in', value: ['x'] };
  const bad = [
    'not json', '[]', { key: "a' OR '1'='1" }, { key: 'A' }, { key: 'f', rollout: 101 }, { key: 'f', rollout: 1.234 },
    { key: 'f', rollout: '50' }, { key: 'f', enabled: 'true' }, { key: 'f', enable: true },
    { key: 'f', rules: [{ if: [], rollout: 100 }] }, { key: 'f', rules: [{ if: [cond] }] },
    { key: 'f', rules: [{ if: [{ ...cond, op: 'regex' }], rollout: 1 }] }, { key: 'f', rules: [{ if: [{ ...cond, value: 'x' }], rollout: 1 }] },
    { key: 'f', rules: Array(5).fill({ if: [{ ...cond, value: Array(100).fill('0123456789012345') }], rollout: 1 }) },
  ];
  for (const body of bad) assert.equal((await call('POST', '/admin/flags', body)).status, 400, JSON.stringify(body).slice(0, 80));
  assert.equal((await call('PATCH', "/admin/flags/a'b", { enabled: true })).status, 400);
  assert.equal((await call('PATCH', '/admin/flags/f', {})).status, 400);
  for (const body of [{}, { key: '' }, { key: 'u', attributes: { a: {} } }, { key: 'u', flags: ["x'"] }]) {
    assert.equal((await evaluate(body)).status, 400);
  }
  assert.equal((await call('POST', '/admin/flags', 'x'.repeat(70 * 1024))).status, 413);
  assert.equal(catalyst.requests.length, 0);
});

test('unknown flags, duplicate keys, wrong version, unknown route', async (t) => {
  const { call, evaluate } = await startService(t);
  assert.equal((await call('POST', '/admin/flags', { key: 'f' })).status, 201);
  assert.equal((await call('POST', '/admin/flags', { key: 'f' })).status, 409);
  assert.equal((await call('PATCH', '/admin/flags/f', { enabled: true, version: 9 })).status, 409);
  assert.equal((await call('PATCH', '/admin/flags/nope', { enabled: true })).status, 404);
  assert.equal((await call('DELETE', '/admin/flags/f')).status, 404);
  const same = await call('PATCH', '/admin/flags/f', { enabled: false });
  assert.equal(same.body.flag.version, 1); // nothing changed, so no new version
  const result = (await evaluate({ key: 'u', flags: ['f', 'nope'] })).body;
  assert.deepEqual(Object.keys(result.flags), ['f']);
  assert.deepEqual(result.missing, ['nope']);
  await call('PATCH', '/admin/flags/f', { archived: true });
  assert.deepEqual((await evaluate({ key: 'u', flags: ['f'] })).body.missing, ['f']);
});

test('two people change a flag at the same time: one wins, the audit log shows both', async (t) => {
  const { call, catalyst } = await startService(t);
  await call('POST', '/admin/flags', { key: 'f' });
  // Hold both until each has read version 1 and wants to claim it.
  let waiting = 0;
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  catalyst.intercept = (r) => {
    if (r.path !== '/table/FlagAudit/row' || waiting >= 2) return undefined;
    if (++waiting === 2) open();
    return gate;
  };
  const results = await Promise.all([
    call('PATCH', '/admin/flags/f', { rollout: 10 }),
    call('PATCH', '/admin/flags/f', { enabled: true }, { 'x-flags-admin-key': 'bobs-key' }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const { entries } = (await call('GET', '/admin/flags/f/audit')).body;
  assert.deepEqual(entries.filter((e) => e.base_version === 1).map((e) => e.outcome).sort(), ['applied', 'rejected']);
  // The stored flag is the winner's change and nothing else.
  const { flag } = (await call('GET', '/admin/flags/f')).body;
  const winner = entries.find((e) => e.base_version === 1 && e.outcome === 'applied');
  assert.deepEqual([flag.version, flag.rollout, flag.enabled], [2, winner.after.rollout, winner.after.enabled]);
});

test('a change that stopped half way blocks the flag for a minute, not for ever', async (t) => {
  quiet(t);
  const { call, catalyst } = await startService(t);
  await call('POST', '/admin/flags', { key: 'f' });
  catalyst.intercept = (r) => (isUpdate('FeatureFlags')(r) ? 'refuse' : undefined);
  assert.equal((await call('PATCH', '/admin/flags/f', { rollout: 10 })).status, 503);
  catalyst.intercept = () => {};
  assert.equal((await call('PATCH', '/admin/flags/f', { rollout: 20 })).status, 409);
  catalyst.tables.FlagAudit.rows.find((r) => r.outcome === 'pending').changed_at -= 61_000;
  const changed = await call('PATCH', '/admin/flags/f', { rollout: 30 });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.flag.version, 2);
  const { entries } = (await call('GET', '/admin/flags/f/audit')).body;
  assert.deepEqual(entries.filter((e) => e.base_version === 1).map((e) => [e.after.rollout, e.outcome]).sort(),
    [[10, 'abandoned'], [20, 'rejected'], [30, 'applied']]);
});

test('the audit log has pages without repeats', async (t) => {
  const { call, catalyst } = await startService(t);
  await call('POST', '/admin/flags', { key: 'f' });
  const [first] = catalyst.tables.FlagAudit.rows;
  for (let i = 1; i < 60; i++) catalyst.tables.FlagAudit.rows.push({ ...first, ROWID: String(1000 + i), change_id: `id-${i}`, changed_at: first.changed_at + i });
  const pages = await Promise.all([1, 2].map(async (p) => (await call('GET', `/admin/flags/f/audit?page=${p}`)).body.entries));
  assert.deepEqual(pages.map((p) => p.length), [50, 10]);
  assert.equal(new Set(pages.flat().map((e) => e.change_id)).size, 60);
});

test('the SDK sends an update twice after a lost answer: it still counts as applied once', async (t) => {
  const { call, catalyst } = await startService(t);
  await call('POST', '/admin/flags', { key: 'f' });
  let lost = 0;
  catalyst.intercept = (r) => (isUpdate('FeatureFlags')(r) && lost++ === 0 ? 'lose-answer' : undefined);
  const changed = await call('PATCH', '/admin/flags/f', { enabled: true });
  assert.equal(lost, 2);
  assert.equal(changed.status, 200);
  assert.equal(changed.body.flag.version, 2);
});

test('the SDK sends the insert twice after a lost answer: created, not a duplicate', async (t) => {
  const { call, catalyst } = await startService(t);
  const lost = {};
  catalyst.intercept = (r) => {
    if (r.method !== 'POST' || !r.path.startsWith('/table/')) return undefined;
    lost[r.path] = (lost[r.path] || 0) + 1;
    return lost[r.path] === 1 ? 'lose-answer' : undefined;
  };
  assert.equal((await call('POST', '/admin/flags', { key: 'f' })).status, 201);
  assert.deepEqual(Object.values(lost), [2, 2]);
  assert.equal(catalyst.tables.FeatureFlags.rows.length, 1);
});

test('no audit row, no change. No change, the audit row stays pending', async (t) => {
  quiet(t);
  const { call, catalyst } = await startService(t);
  await call('POST', '/admin/flags', { key: 'f' });
  catalyst.intercept = (r) => (r.path === '/table/FlagAudit/row' ? 'refuse' : undefined);
  assert.equal((await call('PATCH', '/admin/flags/f', { enabled: true })).status, 503);
  assert.equal(catalyst.tables.FeatureFlags.rows[0].is_enabled, false);
  catalyst.intercept = (r) => (isUpdate('FeatureFlags')(r) ? 'refuse' : undefined);
  assert.equal((await call('PATCH', '/admin/flags/f', { enabled: true })).status, 503);
  catalyst.intercept = () => {};
  const { entries } = (await call('GET', '/admin/flags/f/audit')).body;
  assert.deepEqual(entries.filter((e) => e.base_version === 1).map((e) => e.outcome), ['pending']);
});

test('a second evaluation reads only the cache', async (t) => {
  const { call, evaluate, catalyst } = await startService(t);
  await call('POST', '/admin/flags', { key: 'f' });
  catalyst.requests.length = 0;
  await evaluate({ key: 'u' });
  assert.deepEqual(catalyst.requests.map((r) => `${r.method} ${r.path}`), ['GET /cache']);
});

test('cache down: answers come from Data Store. Both down: 503', async (t) => {
  quiet(t);
  const { call, evaluate, catalyst } = await startService(t);
  await call('POST', '/admin/flags', { key: 'f', enabled: true });
  catalyst.intercept = (r) => (r.path === '/cache' ? 'refuse' : undefined);
  assert.equal((await evaluate({ key: 'u' })).body.flags.f.on, true);
  const changed = await call('PATCH', '/admin/flags/f', { enabled: false });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.cache_refreshed, false);
  catalyst.intercept = () => 'refuse';
  assert.equal((await evaluate({ key: 'u' })).status, 503);
});

test('more flags than one page, and more than fit in one cache item', async (t) => {
  quiet(t);
  const { call, evaluate, catalyst } = await startService(t);
  await call('POST', '/admin/flags', { key: 'f-0', enabled: true });
  const [first] = catalyst.tables.FeatureFlags.rows;
  for (let i = 1; i < 650; i++) catalyst.tables.FeatureFlags.rows.push({ ...first, ROWID: String(i + 1), flag_key: `f-${i}` });
  catalyst.cache.clear();
  assert.equal(Object.keys((await evaluate({ key: 'u' })).body.flags).length, 650);
  assert.equal(catalyst.cache.size, 0);
  assert.equal((await evaluate({ key: 'u', flags: ['f-649'] })).body.flags['f-649'].on, true);
});

// The staleness rule from the README, with a clock we control.
function serviceWithClock() {
  const world = { clock: 1_000_000, flags: [{ key: 'f', enabled: false, rollout: 100, rules: [], archived: false }], cache: null, onLoad: null };
  const store = {
    async loadFlags() {
      const seen = structuredClone(world.flags);
      if (world.onLoad) await world.onLoad();
      return seen;
    },
    readCache: async () => world.cache,
    writeCache: async (text) => { world.cache = text; return true; },
  };
  world.service = createService(store, { maxAgeMs: 30_000, now: () => world.clock, log: () => {} });
  world.isOn = async () => (await world.service.evaluate({ key: 'u', attributes: {} })).flags.f.on;
  return world;
}

test('a change that skips the cache refresh is seen after exactly 30 seconds', async () => {
  const w = serviceWithClock();
  assert.equal(await w.isOn(), false);
  w.flags[0].enabled = true; // saved in Data Store, cache refresh failed
  w.clock += 29_999;
  assert.equal(await w.isOn(), false);
  w.clock += 1;
  assert.equal(await w.isOn(), true);
});

test('a slow reader cannot stretch the 30 seconds: age counts from before the read', async () => {
  const w = serviceWithClock();
  w.onLoad = () => { w.flags[0].enabled = true; w.clock += 20_000; w.onLoad = null; };
  assert.equal(await w.isOn(), false); // read the old value, then took 20 seconds, then cached it
  w.clock += 9_999;
  assert.equal(await w.isOn(), false);
  w.clock += 1; // 30 seconds after the read began, not after the cache write
  assert.equal(await w.isOn(), true);
});

test('a cached copy from the future or broken JSON is not used', async () => {
  const w = serviceWithClock();
  w.flags[0].enabled = true;
  const old = [{ ...w.flags[0], enabled: false }];
  w.cache = JSON.stringify({ readAt: w.clock + 1, flags: old });
  assert.equal(await w.isOn(), true);
  w.cache = '{broken';
  assert.equal(await w.isOn(), true);
});

test('FLAG_MAX_AGE_SECONDS=0 never touches the cache', async (t) => {
  const { call, evaluate, catalyst } = await startService(t, { maxAge: '0' });
  await call('POST', '/admin/flags', { key: 'f', enabled: true });
  assert.equal((await evaluate({ key: 'u' })).body.flags.f.on, true);
  assert.equal(catalyst.requests.filter((r) => r.path === '/cache').length, 0);
});

test('a failing init does not write request headers to the log', async (t) => {
  const { call } = await startService(t);
  const lines = [];
  t.mock.method(console, 'error', (...args) => lines.push(args.join(' ')));
  const response = await call('GET', '/admin/flags', undefined, {
    'x-flags-admin-key': ADMIN, 'x-zc-admin-cred-type': 'unknown', 'x-zc-user-cred-token': 'very-secret',
  });
  assert.equal(response.status, 503);
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('very-secret') && !lines[0].includes(ADMIN));
});
