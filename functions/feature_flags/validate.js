'use strict';
// Checks everything that comes in from outside. Throws an error with a status for the caller.

const FLAG_KEY = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ATTRIBUTE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const LIST_OPS = ['in', 'not_in'];
const TEXT_OPS = ['starts_with', 'ends_with'];
const NUMBER_OPS = ['gt', 'gte', 'lt', 'lte'];
// Data Store text columns hold 10,000 characters. This leaves room for base64 and for the audit copy.
const MAX_CONFIG_CHARS = 6000;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}
const bad = (message) => httpError(400, message);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isScalar = (v) => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

function onlyFields(object, allowed, where) {
  const extra = Object.keys(object).find((k) => !allowed.includes(k));
  if (extra !== undefined) throw bad(`Unknown field "${extra.slice(0, 40)}" in ${where}`);
}

function flagKey(value) {
  if (typeof value !== 'string' || !FLAG_KEY.test(value)) {
    throw bad('A flag key is 1 to 64 characters: lower case letters, digits, dot, underscore, hyphen');
  }
  return value;
}

function percent(value, where) {
  const ok = typeof value === 'number' && value >= 0 && value <= 100 && Number(value.toFixed(2)) === value;
  if (!ok) throw bad(`${where} must be a number from 0 to 100 with at most 2 decimals`);
  return value;
}

function condition(c, where) {
  if (!isObject(c)) throw bad(`${where} must be an object`);
  onlyFields(c, ['attribute', 'op', 'value'], where);
  if (typeof c.attribute !== 'string' || !ATTRIBUTE.test(c.attribute)) throw bad(`${where}.attribute is not valid`);
  if (LIST_OPS.includes(c.op)) {
    if (!Array.isArray(c.value) || c.value.length < 1 || c.value.length > 100 || !c.value.every(isScalar)) {
      throw bad(`${where}.value must be a list of 1 to 100 strings, numbers or booleans`);
    }
  } else if (TEXT_OPS.includes(c.op)) {
    if (typeof c.value !== 'string' || c.value === '') throw bad(`${where}.value must be a non-empty string`);
  } else if (NUMBER_OPS.includes(c.op)) {
    if (typeof c.value !== 'number' || !Number.isFinite(c.value)) throw bad(`${where}.value must be a number`);
  } else {
    throw bad(`${where}.op must be one of ${[...LIST_OPS, ...TEXT_OPS, ...NUMBER_OPS].join(', ')}`);
  }
  return { attribute: c.attribute, op: c.op, value: c.value };
}

function rules(value) {
  if (!Array.isArray(value) || value.length > 20) throw bad('rules must be a list of at most 20 rules');
  return value.map((rule, i) => {
    const where = `rules[${i}]`;
    if (!isObject(rule)) throw bad(`${where} must be an object`);
    onlyFields(rule, ['if', 'rollout'], where);
    // An empty "if" would match everyone and hide the rules after it. Use the flag's rollout for that.
    if (!Array.isArray(rule.if) || rule.if.length < 1 || rule.if.length > 10) {
      throw bad(`${where}.if must be a list of 1 to 10 conditions`);
    }
    return {
      if: rule.if.map((c, j) => condition(c, `${where}.if[${j}]`)),
      rollout: percent(rule.rollout, `${where}.rollout`),
    };
  });
}

function settings(body) {
  const out = {};
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw bad('enabled must be true or false');
    out.enabled = body.enabled;
  }
  if (body.rollout !== undefined) out.rollout = percent(body.rollout, 'rollout');
  if (body.rules !== undefined) out.rules = rules(body.rules);
  if (body.description !== undefined) {
    if (typeof body.description !== 'string' || body.description.length > 500) {
      throw bad('description must be a string of at most 500 characters');
    }
    out.description = body.description;
  }
  return out;
}

function newFlag(body) {
  if (!isObject(body)) throw bad('Send a JSON object');
  onlyFields(body, ['key', 'enabled', 'rollout', 'rules', 'description'], 'the flag');
  // A new flag is off until somebody turns it on.
  const flag = { enabled: false, rollout: 100, rules: [], description: '', archived: false, ...settings(body) };
  return checkSize({ key: flagKey(body.key), ...flag });
}

function flagPatch(body) {
  if (!isObject(body)) throw bad('Send a JSON object');
  onlyFields(body, ['enabled', 'rollout', 'rules', 'description', 'archived', 'version'], 'the change');
  const patch = settings(body);
  if (body.archived !== undefined) {
    if (typeof body.archived !== 'boolean') throw bad('archived must be true or false');
    patch.archived = body.archived;
  }
  if (Object.keys(patch).length === 0) throw bad('Nothing to change');
  if (body.version !== undefined && !(Number.isInteger(body.version) && body.version > 0)) {
    throw bad('version must be a positive whole number');
  }
  return { patch, expectedVersion: body.version };
}

// Non-ASCII characters are written as \uXXXX, so what is stored is plain ASCII JSON.
function asciiJson(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function checkSize(flag) {
  if (asciiJson({ rules: flag.rules, description: flag.description }).length > MAX_CONFIG_CHARS) {
    throw bad(`rules and description together must stay under ${MAX_CONFIG_CHARS} characters of JSON`);
  }
  return flag;
}

function evaluateRequest(body) {
  if (!isObject(body)) throw bad('Send a JSON object');
  onlyFields(body, ['key', 'attributes', 'flags'], 'the request');
  if (typeof body.key !== 'string' || body.key.length < 1 || body.key.length > 200) {
    throw bad('key must be a string of 1 to 200 characters that stays the same for one user');
  }
  const attributes = body.attributes === undefined ? {} : body.attributes;
  if (!isObject(attributes) || !Object.values(attributes).every(isScalar)) {
    throw bad('attributes must be an object with string, number or boolean values');
  }
  if (body.flags !== undefined && (!Array.isArray(body.flags) || body.flags.length < 1 || body.flags.length > 100)) {
    throw bad('flags must be a list of 1 to 100 flag keys');
  }
  return { key: body.key, attributes, flags: body.flags && [...new Set(body.flags.map(flagKey))] };
}

module.exports = { httpError, flagKey, newFlag, flagPatch, checkSize, evaluateRequest, asciiJson };
