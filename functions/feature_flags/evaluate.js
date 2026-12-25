'use strict';
// Decides whether a flag is on. No Catalyst code here, so it is easy to test.
const crypto = require('node:crypto');

const BUCKETS = 10000; // 1 bucket = 0.01 percent

// The same flag and user always land in the same bucket. The flag key is part of
// the hash, so the first 10 percent of one flag are not the first 10 percent of all.
function bucketFor(flagKey, userKey) {
  const hash = crypto.createHash('sha256').update(`${flagKey}:${userKey}`).digest();
  return hash.readUInt32BE(0) % BUCKETS;
}

const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);

function matches({ attribute, op, value }, attributes) {
  // A missing attribute never matches, not even for not_in.
  if (!Object.hasOwn(attributes, attribute)) return false;
  const actual = attributes[attribute];
  switch (op) {
    case 'in': return value.includes(actual);
    case 'not_in': return !value.includes(actual);
    case 'starts_with': return typeof actual === 'string' && actual.startsWith(value);
    case 'ends_with': return typeof actual === 'string' && actual.endsWith(value);
    case 'gt': return isNumber(actual) && actual > value;
    case 'gte': return isNumber(actual) && actual >= value;
    case 'lt': return isNumber(actual) && actual < value;
    case 'lte': return isNumber(actual) && actual <= value;
    default: return false;
  }
}

// flag: { key, enabled, rollout, rules }, rollout in percent.
// The first rule whose conditions all match decides. If none does, the flag's own rollout decides.
function evaluate(flag, context) {
  if (!flag.enabled) return { on: false, reason: 'off' };
  const bucket = bucketFor(flag.key, context.key);
  const inRollout = (percent) => bucket < Math.round(percent * (BUCKETS / 100));
  const index = flag.rules.findIndex((rule) => rule.if.every((c) => matches(c, context.attributes)));
  if (index !== -1) return { on: inRollout(flag.rules[index].rollout), reason: `rule:${index}` };
  return { on: inRollout(flag.rollout), reason: 'rollout' };
}

module.exports = { evaluate, bucketFor, BUCKETS };
