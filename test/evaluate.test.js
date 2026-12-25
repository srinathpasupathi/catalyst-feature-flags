'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate, bucketFor } = require('../functions/feature_flags/evaluate');

const flag = (over) => ({ key: 'f', enabled: true, rollout: 0, rules: [], ...over });
const user = (key, attributes = {}) => ({ key, attributes });
const users = Array.from({ length: 20000 }, (_, i) => `user-${i}`);

test('the bucket of a user never changes', () => {
  // Fixed values: if these change, every running rollout is reshuffled.
  assert.equal(bucketFor('new-checkout', 'user-1'), 7683);
  assert.equal(bucketFor('new-checkout', 'user-2'), 9961);
});

test('a rollout reaches about the right share, and 0 and 100 are exact', () => {
  const share = (rollout) => users.filter((u) => evaluate(flag({ rollout }), user(u)).on).length / users.length;
  assert.equal(share(0), 0);
  assert.equal(share(100), 1);
  assert.ok(Math.abs(share(25) - 0.25) < 0.02);
  assert.ok(Math.abs(share(0.5) - 0.005) < 0.003);
});

test('raising the rollout only adds users', () => {
  for (const u of users.slice(0, 2000)) {
    if (evaluate(flag({ rollout: 10 }), user(u)).on) assert.ok(evaluate(flag({ rollout: 11 }), user(u)).on);
  }
});

test('two flags at 50 percent do not pick the same users', () => {
  const both = users.filter((u) => ['a', 'b'].every((key) => evaluate(flag({ key, rollout: 50 }), user(u)).on));
  assert.ok(Math.abs(both.length / users.length - 0.25) < 0.02);
});

test('off beats every rule', () => {
  const f = flag({ enabled: false, rollout: 100, rules: [{ if: [{ attribute: 'plan', op: 'in', value: ['pro'] }], rollout: 100 }] });
  assert.deepEqual(evaluate(f, user('u', { plan: 'pro' })), { on: false, reason: 'off' });
});

test('the first matching rule decides, even when it says no', () => {
  const f = flag({
    rollout: 100,
    rules: [
      { if: [{ attribute: 'country', op: 'in', value: ['DE'] }, { attribute: 'plan', op: 'in', value: ['free'] }], rollout: 0 },
      { if: [{ attribute: 'country', op: 'in', value: ['DE'] }], rollout: 100 },
    ],
  });
  assert.deepEqual(evaluate(f, user('u', { country: 'DE', plan: 'free' })), { on: false, reason: 'rule:0' });
  assert.deepEqual(evaluate(f, user('u', { country: 'DE', plan: 'pro' })), { on: true, reason: 'rule:1' });
  assert.deepEqual(evaluate(f, user('u', { country: 'FR' })), { on: true, reason: 'rollout' });
});

test('operators', () => {
  const on = (op, value, actual) =>
    evaluate(flag({ rules: [{ if: [{ attribute: 'x', op, value }], rollout: 100 }] }), user('u', actual === undefined ? {} : { x: actual })).on;
  assert.equal(on('in', [1, 'a'], 1), true);
  assert.equal(on('in', [1], '1'), false); // types matter
  assert.equal(on('not_in', ['a'], 'b'), true);
  assert.equal(on('not_in', ['a'], undefined), false); // a missing attribute never matches
  assert.equal(on('starts_with', 'ab', 'abc'), true);
  assert.equal(on('ends_with', '@example.com', 'x@example.com'), true);
  assert.equal(on('starts_with', '1', 12), false);
  assert.equal(on('gt', 5, 5), false);
  assert.equal(on('gte', 5, 5), true);
  assert.equal(on('lt', 5, 4), true);
  assert.equal(on('lte', 5, 6), false);
  assert.equal(on('gte', 5, '9'), false);
  assert.equal(evaluate(flag({ rules: [{ if: [{ attribute: 'constructor', op: 'not_in', value: ['a'] }], rollout: 100 }] }), user('u')).on, false);
});
