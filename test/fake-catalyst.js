'use strict';
// A small stand-in for the Catalyst REST API, so the tests run the real @zcatalyst packages
// over real HTTP. It copies the behaviour this repo relies on: rows wrapped by table name,
// ints as strings, unique columns, the 300 row limit, a LIMIT start that counts from 1,
// whole-hour cache expiry, and an UPDATE that picks its rows first and writes them later.
// It is not Catalyst. A pass here says nothing about the live service.
const http = require('node:http');

function tokenize(query) {
  const tokens = query.match(/'(?:''|[^'])*'|[A-Za-z_]\w*|\d+|<=|>=|!=|[=<>,+()*]|\S/g) || [];
  let i = 0;
  const peek = () => (tokens[i] || '').toUpperCase();
  return {
    next: () => tokens[i++],
    is: (word) => peek() === word && (i++, true),
    expect(word) { if (peek() !== word) throw new Error(`expected ${word}, got ${tokens[i]}`); i++; },
    done: () => i >= tokens.length,
  };
}

function literal(token) {
  if (/^'/.test(token)) return token.slice(1, -1).replaceAll("''", "'");
  if (/^\d+$/.test(token)) return Number(token);
  if (/^(true|false)$/i.test(token)) return token.toLowerCase() === 'true';
  throw new Error(`not a value: ${token}`);
}

const COMPARE = {
  '=': (a, b) => a === b, '!=': (a, b) => a !== b,
  '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b,
};

class FakeCatalyst {
  // tables: { Name: { unique: ['column'], columns: ['column', ...] } }
  constructor(tables) {
    this.tables = Object.fromEntries(Object.entries(tables).map(([n, t]) => [n, { ...t, rows: [] }]));
    this.cache = new Map();
    this.requests = [];
    this.nextRowId = 1;
    // Set to (request) => action. Actions: 'lose-answer' (do it, then cut the connection),
    // 'refuse' (500), or a promise to wait for before doing the work.
    this.intercept = () => {};
  }

  async start() {
    this.server = http.createServer((req, res) => this.#handle(req, res));
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    process.env.X_ZOHO_CATALYST_CONSOLE_URL = `http://127.0.0.1:${this.server.address().port}`;
  }

  async stop() {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  // What the Catalyst gateway adds to a request before your function sees it.
  static headers = {
    'x-zc-projectid': '1', 'x-zc-project-key': 'test', 'x-zc-environment': 'Development',
    'x-zc-admin-cred-type': 'token', 'x-zc-admin-cred-token': 'fake-admin-token', 'x-zc-user-type': 'admin',
  };

  async #handle(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url, 'http://x');
    const request = {
      method: req.method,
      path: url.pathname.replace('/baas/v1/project/1', ''),
      query: url.searchParams,
      auth: req.headers.authorization,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : null,
    };
    this.requests.push(request);
    const action = await this.intercept(request);
    let status = 200;
    let data;
    try {
      if (action === 'refuse') throw { status: 500, code: 'INTERNAL_SERVER_ERROR' };
      if (request.auth !== 'Zoho-oauthtoken fake-admin-token') throw { status: 401, code: 'INVALID_TOKEN' };
      data = await this.#run(request);
    } catch (err) {
      status = err.status || 400;
      data = { error_code: err.code || 'ZCQL QUERY ERROR', message: err.message || 'refused' };
    }
    if (action === 'lose-answer') return req.socket.destroy();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: status === 200 ? 'success' : 'failure', data }));
  }

  async #run({ method, path, query, body }) {
    if (path === '/query') return this.#zcql(body.query);
    const table = /^\/table\/(\w+)\/row$/.exec(path);
    if (table && method === 'POST') return body.map((row) => this.#insert(table[1], row));
    if (table && method === 'DELETE') {
      const ids = query.get('ids').split(',');
      const t = this.tables[table[1]];
      if (!t.rows.some((r) => ids.includes(r.ROWID))) throw { status: 404, code: 'INVALID_ID' };
      t.rows = t.rows.filter((r) => !ids.includes(r.ROWID));
      return ids;
    }
    if (path === '/cache') return this.#cache(method, query, body);
    throw { status: 404, code: 'INVALID_URL' };
  }

  #cache(method, query, body) {
    if (method === 'GET') return { cache_name: query.get('cacheKey'), cache_value: this.cache.get(query.get('cacheKey'))?.value ?? null };
    if (body.cache_name.length > 50 || body.cache_value.length > 16000) throw { code: 'LIMIT' };
    if (method === 'POST' && this.cache.has(body.cache_name)) throw { status: 409, code: 'DUPLICATE_VALUE' };
    this.cache.set(body.cache_name, { value: body.cache_value, hours: body.expiry_in_hours });
    return body;
  }

  #insert(name, input) {
    const t = this.tables[name];
    const unknown = Object.keys(input).find((c) => !t.columns.includes(c));
    if (unknown) throw { code: 'INVALID_COLUMN', message: unknown };
    for (const c of t.unique) {
      if (t.rows.some((r) => r[c] === input[c])) throw { status: 409, code: 'DUPLICATE_VALUE' };
    }
    const row = { ROWID: String(this.nextRowId++), ...input };
    t.rows.push(row);
    return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === null ? null : String(v)]));
  }

  async #zcql(query) {
    const q = tokenize(query);
    const verb = q.next().toUpperCase();
    const wrap = (name, rows, columns) => rows.map((row) => ({
      [name]: Object.fromEntries(columns.map((c) => [c, typeof row[c] === 'number' ? String(row[c]) : row[c] ?? null])),
    }));
    if (verb === 'SELECT') {
      const columns = [];
      do columns.push(q.next()); while (q.is(','));
      q.expect('FROM');
      const name = q.next();
      const t = this.#table(name, columns);
      let rows = t.rows.filter(this.#where(q, t));
      if (q.is('ORDER')) {
        q.expect('BY');
        const by = q.next();
        const sign = q.is('DESC') ? -1 : (q.is('ASC'), 1);
        const value = (r) => (by === 'ROWID' ? Number(r.ROWID) : r[by]);
        rows = rows.toSorted((a, b) => sign * (value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : 0));
      }
      let offset = 0;
      let count = 300;
      if (q.is('LIMIT')) {
        count = Number(q.next());
        // The first number is a position that starts at 1. 0 means the same as 1.
        if (q.is(',')) [offset, count] = [Math.max(0, count - 1), Number(q.next())];
        if (count > 300) throw { message: 'ZCQL CANNOT HAVE MORE THAN 300 ROWS in LIMIT' };
      }
      if (!q.done()) throw new Error(`left over: ${q.next()}`);
      return wrap(name, rows.slice(offset, offset + count), columns);
    }
    if (verb === 'UPDATE') {
      const name = q.next();
      q.expect('SET');
      const sets = [];
      do {
        const column = q.next();
        q.expect('=');
        const first = q.next();
        if (first === column) { q.expect('+'); const n = literal(q.next()); sets.push([column, (r) => r[column] + n]); }
        else { const v = literal(first); sets.push([column, () => v]); }
      } while (q.is(','));
      const t = this.#table(name, sets.map(([c]) => c));
      const rows = t.rows.filter(this.#where(q, t));
      if (!q.done()) throw new Error(`left over: ${q.next()}`);
      // A conditional UPDATE is not a lock. The fake is strict about that, so code that relies on one fails here.
      await new Promise(setImmediate);
      for (const row of rows) for (const [c, f] of sets) row[c] = f(row);
      return wrap(name, rows, ['ROWID', ...t.columns]);
    }
    throw new Error(`not supported: ${verb}`);
  }

  #table(name, columns) {
    const t = this.tables[name];
    if (!t) throw { status: 404, code: 'INVALID_NAME', message: name };
    const unknown = columns.find((c) => c !== 'ROWID' && !t.columns.includes(c));
    if (unknown) throw new Error(`unknown column ${unknown}`);
    return t;
  }

  #where(q, t) {
    if (!q.is('WHERE')) return () => true;
    const conditions = [];
    do {
      const column = q.next();
      if (!t.columns.includes(column)) throw new Error(`unknown column ${column}`);
      const compare = COMPARE[q.next()];
      const value = literal(q.next());
      conditions.push((row) => compare(row[column], value));
    } while (q.is('AND'));
    if (conditions.length > 5) throw new Error('more than 5 conditions');
    return (row) => conditions.every((c) => c(row));
  }
}

module.exports = { FakeCatalyst };
