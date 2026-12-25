'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const { FakeCatalyst } = require('./fake-catalyst');

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const ADMIN = 'admin-key-for-tests';
const CLIENT = 'client-key-for-tests';

// Starts the fake Catalyst and the real function behind a real HTTP server.
let warm = false; // the function checks its tables once per process, before the first flag

async function startService(t, { maxAge = '30', notUnique } = {}) {
  const catalyst = new FakeCatalyst({
    FeatureFlags: {
      unique: ['flag_key'],
      columns: ['flag_key', 'is_enabled', 'rollout_bp', 'config_b64', 'is_archived', 'flag_version', 'change_id', 'updated_at'],
    },
    FlagAudit: {
      unique: ['change_id', 'claim'],
      columns: ['change_id', 'claim', 'flag_key', 'actor', 'outcome', 'base_version', 'before_json', 'after_json', 'changed_at'],
    },
  });
  for (const table of Object.values(catalyst.tables)) table.unique = table.unique.filter((c) => c !== notUnique);
  await catalyst.start();
  process.env.ADMIN_KEY_HASHES = `alice:${sha(ADMIN)},bob:${sha('bobs-key')}`;
  process.env.CLIENT_KEY_HASHES = `web:${sha(CLIENT)}`;
  process.env.FLAG_MAX_AGE_SECONDS = maxAge;
  const handler = require('../functions/feature_flags');
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await catalyst.stop();
  });

  async function call(method, path, body, headers = { 'x-flags-admin-key': ADMIN }) {
    const response = await fetch(url + path, {
      method,
      headers: { ...FakeCatalyst.headers, ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  if (!warm && !notUnique) {
    await call('POST', '/admin/flags', { key: 'warm-up' });
    for (const table of Object.values(catalyst.tables)) table.rows.length = 0;
    catalyst.cache.clear();
    catalyst.requests.length = 0;
    warm = true;
  }
  const evaluate = (body) => call('POST', '/evaluate', body, { 'x-flags-client-key': CLIENT });
  return { catalyst, call, evaluate, url };
}

module.exports = { startService, ADMIN, CLIENT, FakeCatalyst };
