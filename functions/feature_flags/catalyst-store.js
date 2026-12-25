'use strict';
// The only file that talks to Catalyst.
const crypto = require('node:crypto');
const { zcAuth } = require('@zcatalyst/auth');
const { Datastore } = require('@zcatalyst/datastore');
const { Cache } = require('@zcatalyst/cache');
const { asciiJson } = require('./validate');

const FLAG_COLUMNS = 'flag_key, is_enabled, rollout_bp, config_b64, is_archived, flag_version, change_id, updated_at';
const PAGE = 300; // ZCQL refuses a larger LIMIT, and without a LIMIT it silently stops at 300 rows
const CACHE_KEY = 'feature_flags_snapshot_v1';
const CACHE_HOURS = 1; // the unit is hours, so 1 is the shortest. Freshness is checked in service.js instead.
const CACHE_MAX_CHARS = 16000;

const isTrue = (v) => v === true || v === 'true';

function toFlag(row) {
  const config = JSON.parse(Buffer.from(row.config_b64, 'base64url').toString('utf8'));
  return {
    key: row.flag_key,
    enabled: isTrue(row.is_enabled),
    rollout: Number(row.rollout_bp) / 100,
    rules: config.rules,
    description: config.description,
    archived: isTrue(row.is_archived),
    version: Number(row.flag_version),
    changeId: row.change_id,
    updatedAt: Number(row.updated_at),
  };
}

// base64url keeps quotes and backslashes in rules and descriptions out of ZCQL strings.
const configOf = (flag) =>
  Buffer.from(asciiJson({ rules: flag.rules, description: flag.description })).toString('base64url');

// Last check before a value is placed in a query. validate.js has already refused bad input with a 400.
function safe(value, pattern) {
  if (!pattern.test(String(value))) throw new Error('Refusing to put an unexpected value into ZCQL');
  return value;
}
const KEY = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ID = /^[0-9a-f-]{36}$/;
const INT = /^\d{1,16}$/;
const B64 = /^[A-Za-z0-9_-]*$/;
const WORD = /^[a-z]+$/;
const CLAIM = /^[a-z0-9][a-z0-9._-]{0,63}:\d{1,16}$/;

async function createStore(req) {
  // Admin scope: callers are not Catalyst users. index.js checks their key first.
  // Always pass the app to the service class, so calls run with the scope you chose.
  const app = await zcAuth.init(req, { scope: 'admin' });
  const datastore = new Datastore(app);
  const segment = new Cache(app).segment(); // the default segment

  async function select(table, rest) {
    const rows = await datastore.executeZCQLQuery(rest);
    return rows.map((row) => row[table]);
  }

  // Inserts the same value twice. true means the second insert was refused.
  async function isUnique(name, column, makeRow) {
    const table = datastore.table(name);
    const first = makeRow();
    const second = { ...makeRow(), [column]: first[column] };
    const added = [];
    try {
      for (const row of [first, second]) added.push((await table.insertRow(row)).ROWID);
      return false;
    } catch (err) {
      if (err?.code === 'DUPLICATE_VALUE') return true;
      throw err;
    } finally {
      if (added.length) await table.deleteRows(added);
    }
  }

  return {
    // Returns the columns that should be unique and are not. What keeps two admins apart depends on them.
    async missingUniqueColumns() {
      const flagRow = () => ({
        flag_key: `check-${crypto.randomUUID()}`, is_enabled: false, rollout_bp: 0, config_b64: configOf({ rules: [], description: '' }),
        is_archived: true, flag_version: 1, change_id: crypto.randomUUID(), updated_at: 1,
      });
      const auditRow = () => ({
        change_id: crypto.randomUUID(), claim: crypto.randomUUID(), flag_key: 'check', actor: 'check', outcome: 'check',
        base_version: 0, before_json: 'null', after_json: 'null', changed_at: 1,
      });
      const missing = [];
      for (const [table, column, makeRow] of [['FeatureFlags', 'flag_key', flagRow], ['FlagAudit', 'change_id', auditRow], ['FlagAudit', 'claim', auditRow]]) {
        if (!(await isUnique(table, column, makeRow))) missing.push(`${table}.${column}`);
      }
      return missing;
    },

    async getFlag(key) {
      const rows = await select('FeatureFlags', `SELECT ${FLAG_COLUMNS} FROM FeatureFlags WHERE flag_key = '${safe(key, KEY)}' LIMIT 1`);
      return rows.length ? toFlag(rows[0]) : null;
    },

    async loadFlags() {
      const flags = new Map();
      // The first number in LIMIT is a position that starts at 1.
      for (let offset = 0; ; offset += PAGE) {
        const rows = await select('FeatureFlags', `SELECT ${FLAG_COLUMNS} FROM FeatureFlags ORDER BY ROWID ASC LIMIT ${offset + 1}, ${PAGE}`);
        for (const row of rows) flags.set(row.flag_key, toFlag(row));
        if (rows.length < PAGE) return [...flags.values()];
      }
    },

    // Returns false if the key is already taken.
    async insertFlag(flag, changeId, now) {
      return insertOnce(datastore.table('FeatureFlags'), {
        flag_key: flag.key,
        is_enabled: flag.enabled,
        rollout_bp: Math.round(flag.rollout * 100),
        config_b64: configOf(flag),
        is_archived: flag.archived,
        flag_version: 1,
        change_id: changeId,
        updated_at: now,
      });
    },

    // Only call this while holding the claim for baseVersion. A conditional UPDATE is not a lock.
    // The WHERE only stops a change on top of a row edited by hand.
    async updateFlag(flag, baseVersion, changeId, now) {
      const changed = await datastore.executeZCQLQuery(
        'UPDATE FeatureFlags SET ' +
        `is_enabled = ${flag.enabled === true}, ` +
        `rollout_bp = ${safe(Math.round(flag.rollout * 100), INT)}, ` +
        `config_b64 = '${safe(configOf(flag), B64)}', ` +
        `is_archived = ${flag.archived === true}, ` +
        `flag_version = ${safe(baseVersion + 1, INT)}, ` +
        `change_id = '${safe(changeId, ID)}', ` +
        `updated_at = ${safe(now, INT)} ` +
        `WHERE flag_key = '${safe(flag.key, KEY)}' AND flag_version = ${safe(baseVersion, INT)}`
      );
      return changed.length > 0;
    },

    // Returns false if the claim is taken. claim is unique, and that is what lets only one change per version through.
    async insertAudit(entry) {
      return insertOnce(datastore.table('FlagAudit'), {
        change_id: entry.changeId,
        claim: entry.claim,
        flag_key: entry.key,
        actor: entry.actor,
        outcome: entry.outcome,
        base_version: entry.baseVersion,
        before_json: asciiJson(entry.before),
        after_json: asciiJson(entry.after),
        changed_at: entry.now,
      });
    },

    async getClaim(claim) {
      const rows = await select('FlagAudit', `SELECT change_id, outcome, changed_at FROM FlagAudit WHERE claim = '${safe(claim, CLAIM)}' LIMIT 1`);
      return rows.length ? { changeId: rows[0].change_id, outcome: rows[0].outcome, at: Number(rows[0].changed_at) } : null;
    },

    // Frees the claim of a change that never finished. Harmless if two callers do it.
    async abandonClaim(changeId) {
      const id = safe(changeId, ID);
      await datastore.executeZCQLQuery(`UPDATE FlagAudit SET claim = '${id}', outcome = 'abandoned' WHERE change_id = '${id}'`);
    },

    async finishAudit(changeId, outcome) {
      await datastore.executeZCQLQuery(
        `UPDATE FlagAudit SET outcome = '${safe(outcome, WORD)}' WHERE change_id = '${safe(changeId, ID)}'`
      );
    },

    async listAudit(key, offset, limit) {
      const rows = await select('FlagAudit',
        'SELECT change_id, flag_key, actor, outcome, base_version, before_json, after_json, changed_at ' +
        `FROM FlagAudit WHERE flag_key = '${safe(key, KEY)}' ORDER BY changed_at DESC LIMIT ${safe(offset + 1, INT)}, ${safe(limit, INT)}`);
      return rows.map((row) => ({
        change_id: row.change_id,
        actor: row.actor,
        outcome: row.outcome,
        base_version: Number(row.base_version),
        before: JSON.parse(row.before_json),
        after: JSON.parse(row.after_json),
        changed_at: new Date(Number(row.changed_at)).toISOString(),
      }));
    },

    readCache: () => segment.getValue(CACHE_KEY),

    // Returns false if the snapshot does not fit in one cache item.
    async writeCache(text) {
      if (text.length > CACHE_MAX_CHARS) return false;
      // update() also inserts. put() only inserts, and is meant for new keys.
      await segment.update(CACHE_KEY, text, CACHE_HOURS);
      return true;
    },
  };
}

async function insertOnce(table, row) {
  try {
    await table.insertRow(row);
    return true;
  } catch (err) {
    if (err && err.code === 'DUPLICATE_VALUE') return false;
    throw err;
  }
}

module.exports = { createStore };
