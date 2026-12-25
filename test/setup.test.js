'use strict';
// Runs in its own process, so the check of the tables has not happened yet.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startService } = require('./helpers');

for (const column of ['flag_key', 'change_id', 'claim']) {
  test(`no flag can be created while ${column} is not unique`, async (t) => {
    const { call, catalyst } = await startService(t, { notUnique: column });
    const refused = await call('POST', '/admin/flags', { key: 'f' });
    assert.equal(refused.status, 500);
    assert.match(refused.body.error, new RegExp(`Not unique: \\w+\\.${column}\\.`));
    assert.equal(catalyst.tables.FeatureFlags.rows.length + catalyst.tables.FlagAudit.rows.length, 0); // nothing left behind
  });
}
