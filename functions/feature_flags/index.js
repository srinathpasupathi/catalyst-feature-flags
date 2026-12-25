'use strict';
const crypto = require('node:crypto');
const { createStore } = require('./catalyst-store');
const { createService } = require('./service');
const { httpError, flagKey, newFlag, flagPatch, evaluateRequest } = require('./validate');

const MAX_BODY_BYTES = 64 * 1024;
const AUDIT_PAGE = 50;
let tablesChecked = false; // once per running function instance

module.exports = async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '');
    const route = `${req.method} ${path.replace(/^\/admin\/flags\/[^/]+/, '/admin/flags/:key')}`;

    if (route === 'POST /evaluate') {
      requireKey(req.headers['x-flags-client-key'], 'CLIENT_KEY_HASHES');
      const input = evaluateRequest(await readJson(req));
      const maxAgeMs = maxAge();
      const result = await service(await createStore(req), maxAgeMs).evaluate(input);
      return reply(res, 200, { ...result, max_age_seconds: maxAgeMs / 1000 });
    }

    if (!path.startsWith('/admin/')) throw httpError(404, 'No such route');
    // The name in the audit log comes from the key, never from the request.
    const actor = requireKey(req.headers['x-flags-admin-key'], 'ADMIN_KEY_HASHES');
    const open = async () => service(await createStore(req), maxAge());

    switch (route) {
      case 'GET /admin/flags':
        return reply(res, 200, { flags: (await (await open()).listFlags()).map(view) });
      case 'POST /admin/flags': {
        const flag = newFlag(await readJson(req));
        return reply(res, 201, saved(await service(await checkedStore(req), maxAge()).createFlag(flag, actor)));
      }
      case 'GET /admin/flags/:key': {
        const key = flagKey(path.split('/')[3]);
        return reply(res, 200, { flag: view(await (await open()).getFlag(key)) });
      }
      case 'PATCH /admin/flags/:key': {
        const key = flagKey(path.split('/')[3]);
        const change = flagPatch(await readJson(req));
        return reply(res, 200, saved(await (await open()).changeFlag(key, change, actor)));
      }
      case 'GET /admin/flags/:key/audit': {
        const key = flagKey(path.split('/')[3]);
        const page = url.searchParams.get('page') || '1';
        if (!/^[1-9]\d{0,5}$/.test(page)) throw httpError(400, 'page must be a positive whole number');
        const entries = await (await open()).listAudit(key, (Number(page) - 1) * AUDIT_PAGE, AUDIT_PAGE);
        return reply(res, 200, { page: Number(page), page_size: AUDIT_PAGE, entries });
      }
      default:
        throw httpError(404, 'No such route');
    }
  } catch (err) {
    if (err && err.status) return reply(res, err.status, { error: err.message });
    // The SDK rejects with plain objects ({ statusCode, code, message }), not always with an Error.
    // Log these two fields only: an SDK error can carry request headers, with tokens in them.
    console.error(`feature_flags failed: ${err?.code || ''} ${err?.message || 'no message'}`);
    return reply(res, 503, { error: 'The flag service cannot answer right now' });
  }
};

const service = (store, maxAgeMs) => createService(store, { maxAgeMs });

// No flag can be created while a unique column is missing.
async function checkedStore(req) {
  const store = await createStore(req);
  if (!tablesChecked) {
    const missing = await store.missingUniqueColumns();
    if (missing.length) throw httpError(500, `Not unique: ${missing.join(', ')}. Create the column again with IsUnique, see the README`);
    tablesChecked = true;
  }
  return store;
}

function maxAge() {
  const text = process.env.FLAG_MAX_AGE_SECONDS || '30';
  // Below the one hour that the cache item lives. 0 turns the cache off.
  if (!/^\d{1,4}$/.test(text) || Number(text) > 3000) throw new Error('FLAG_MAX_AGE_SECONDS must be 0 to 3000');
  return Number(text) * 1000;
}

const view = (f) => ({
  key: f.key, enabled: f.enabled, rollout: f.rollout, rules: f.rules, description: f.description,
  archived: f.archived, version: f.version, updated_at: new Date(f.updatedAt).toISOString(),
});
const saved = (r) => ({ flag: view(r.flag), change_id: r.changeId, cache_refreshed: r.cacheRefreshed });

// hashes looks like "alice:<sha256 hex>,bob:<sha256 hex>". Returns the name that belongs to the key.
function requireKey(given, variable) {
  const entries = (process.env[variable] || '').split(',')
    .map((entry) => /^([A-Za-z0-9._-]{1,50}):([0-9a-f]{64})$/.exec(entry.trim())).filter(Boolean);
  if (!entries.length) throw new Error(`${variable} has no valid name:sha256 pair, so nobody can use these routes`);
  let name = null;
  if (typeof given === 'string' && given !== '') {
    const hash = crypto.createHash('sha256').update(given).digest();
    for (const [, owner, expected] of entries) {
      if (crypto.timingSafeEqual(hash, Buffer.from(expected, 'hex'))) name = owner;
    }
  }
  if (!name) throw httpError(401, 'Wrong or missing key');
  return name;
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BODY_BYTES) throw httpError(413, 'Body is too large');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw httpError(400, 'Body is not valid JSON');
  }
}

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
