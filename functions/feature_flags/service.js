'use strict';
const crypto = require('node:crypto');
const { evaluate } = require('./evaluate');
const { httpError, checkSize, asciiJson } = require('./validate');

// Longer than a function can run, so a change that is still working never loses its claim.
const CLAIM_TIMEOUT_MS = 60_000;

function createService(store, { maxAgeMs, now = Date.now, log = console.error }) {
  // Only code and message: an SDK error can carry request headers, with tokens in them.
  const warn = (what, err) => log(`${what}: ${err?.code || ''} ${err?.message || 'no message'}`);

  // Reads all flags from Data Store and puts them in Cache.
  async function rebuildSnapshot() {
    // Take the time BEFORE reading. Every change saved before readAt is then in the snapshot,
    // which is what makes the age check below a real upper bound.
    const readAt = now();
    const all = await store.loadFlags();
    const flags = all.filter((f) => !f.archived)
      .map(({ key, enabled, rollout, rules }) => ({ key, enabled, rollout, rules }));
    const snapshot = { readAt, flags };
    let cached = false;
    if (maxAgeMs > 0) {
      try {
        cached = await store.writeCache(asciiJson(snapshot));
        if (!cached) log('Flags not cached: too large for one cache item, every evaluation reads Data Store');
      } catch (err) {
        warn('Flags not cached', err);
      }
    }
    return { snapshot, cached };
  }

  async function getSnapshot() {
    if (maxAgeMs > 0) {
      try {
        const text = await store.readCache();
        const snapshot = text ? JSON.parse(text) : null;
        const age = snapshot ? now() - snapshot.readAt : NaN;
        if (age >= 0 && age < maxAgeMs) return snapshot;
      } catch (err) {
        warn('Cache read failed, using Data Store', err);
      }
    }
    return (await rebuildSnapshot()).snapshot;
  }

  async function refreshAfterChange() {
    try {
      return (await rebuildSnapshot()).cached;
    } catch (err) {
      warn('Refresh after change failed', err);
      return false;
    }
  }

  // Only one change can start from a given version of a flag: the one whose audit row gets the unique claim.
  // A conditional UPDATE is not a lock, so it cannot decide this.
  async function claimVersion(entry) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (await store.insertAudit({ ...entry, outcome: 'pending' })) return true;
      const holder = await store.getClaim(entry.claim);
      if (holder?.changeId === entry.changeId) return true; // our own row, the SDK sent it twice
      // A change that stopped half way must not lock the flag for ever. Its function is long gone after a minute.
      if (holder?.outcome === 'pending' && now() - holder.at > CLAIM_TIMEOUT_MS) await store.abandonClaim(holder.changeId);
      else if (holder) break;
    }
    await store.insertAudit({ ...entry, claim: entry.changeId, outcome: 'rejected' });
    return false;
  }

  // Order matters. The audit row is written first, so no change can exist without one.
  // Data Store has no transaction across the two tables, so a crash in between leaves "pending".
  async function save({ before, after, baseVersion, actor, write }) {
    const changeId = crypto.randomUUID();
    const at = now();
    const claim = `${after.key}:${baseVersion}`;
    if (!(await claimVersion({ changeId, claim, key: after.key, actor, baseVersion, before, after, now: at }))) {
      throw httpError(409, 'Somebody else changed this flag at the same time. Read it again and retry');
    }
    // No row changed: either the SDK sent our own write twice, or the row was edited by hand.
    const applied = (await write(changeId, at)) || (await store.getFlag(after.key))?.changeId === changeId;
    const outcome = applied ? 'applied' : 'unknown';
    try {
      await store.finishAudit(changeId, outcome);
    } catch (err) {
      warn(`Audit row ${changeId} stays pending, outcome was ${outcome}`, err);
    }
    if (!applied) throw httpError(409, 'Could not tell if this change was applied. Read the flag and its audit log');
    const cacheRefreshed = await refreshAfterChange();
    return { flag: { ...after, version: baseVersion + 1, updatedAt: at }, changeId, cacheRefreshed };
  }

  const state = ({ key, enabled, rollout, rules, description, archived }) =>
    ({ key, enabled, rollout, rules, description, archived });

  return {
    async evaluate({ key, attributes, flags: wanted }) {
      const snapshot = await getSnapshot();
      const byKey = new Map(snapshot.flags.map((f) => [f.key, f]));
      const keys = wanted || [...byKey.keys()];
      const found = keys.filter((k) => byKey.has(k));
      return {
        flags: Object.fromEntries(found.map((k) => [k, evaluate(byKey.get(k), { key, attributes })])),
        missing: keys.filter((k) => !byKey.has(k)),
        as_of: new Date(snapshot.readAt).toISOString(),
      };
    },

    listFlags: () => store.loadFlags(),

    async getFlag(key) {
      const flag = await store.getFlag(key);
      if (!flag) throw httpError(404, 'No such flag');
      return flag;
    },

    async createFlag(flag, actor) {
      if (await store.getFlag(flag.key)) throw httpError(409, 'This flag key is already used');
      return save({
        before: null, after: state(flag), baseVersion: 0, actor,
        write: (changeId, at) => store.insertFlag(flag, changeId, at),
      });
    },

    async changeFlag(key, { patch, expectedVersion }, actor) {
      const current = await this.getFlag(key);
      if (expectedVersion !== undefined && expectedVersion !== current.version) {
        throw httpError(409, `The flag is at version ${current.version}, not ${expectedVersion}`);
      }
      const before = state(current);
      const after = checkSize({ ...before, ...patch });
      if (asciiJson(after) === asciiJson(before)) return { flag: current, changeId: null, cacheRefreshed: false };
      return save({
        before, after, baseVersion: current.version, actor,
        write: (changeId, at) => store.updateFlag(after, current.version, changeId, at),
      });
    },

    listAudit: (key, offset, limit) => store.listAudit(key, offset, limit),
  };
}

module.exports = { createService };
