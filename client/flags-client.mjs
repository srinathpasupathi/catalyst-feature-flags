// A small client for the flag service. No dependencies: it needs only fetch.
//
//   const flags = createFlagsClient({ url, clientKey, defaults: { 'new-checkout': false } });
//   if (await flags.isOn('new-checkout', { key: user.id, attributes: { plan: 'pro' } })) { ... }
//
// isOn never throws. When the service cannot answer, it uses the last answer for the
// same user for a while, and then your default.

const MAX_USERS = 500;

export function createFlagsClient({
  url,
  clientKey,
  defaults = {},
  ttlMs = 15_000,          // ask again after this long
  staleIfErrorMs = 60_000, // how old the last good answer may be while the service is down
  timeoutMs = 1_000,
  retryAfterMs = 5_000,    // after a failure, do not ask again for this long
  onError = () => {},
  fetch = globalThis.fetch,
  now = Date.now,
}) {
  if (!url || !clientKey) throw new Error('url and clientKey are required');
  if (!(timeoutMs > 0 && timeoutMs <= ttlMs && ttlMs <= staleIfErrorMs)) {
    throw new Error('Use timeoutMs <= ttlMs <= staleIfErrorMs');
  }
  const endpoint = `${url.replace(/\/+$/, '')}/evaluate`;
  const users = new Map(); // context as JSON -> { good: { flags, askedAt }, pending }
  let downUntil = -Infinity;

  async function ask(id, entry) {
    const askedAt = now(); // before the request, so the age is never counted too low
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-flags-client-key': clientKey },
        body: id,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`Flag service answered ${response.status}`);
      const body = await response.json();
      if (!body || typeof body.flags !== 'object' || body.flags === null) throw new Error('Flag service sent an unexpected answer');
      entry.good = { flags: body.flags, askedAt };
    } catch (err) {
      downUntil = now() + retryAfterMs;
      try { onError(err); } catch { /* a broken logger must not break the caller */ }
    } finally {
      entry.pending = null;
    }
  }

  const younger = (good, limit) => good && now() - good.askedAt < limit;

  async function isOn(flag, { key, attributes = {} } = {}) {
    const fallback = Object.hasOwn(defaults, flag) ? defaults[flag] === true : false;
    try {
      const id = JSON.stringify({ key, attributes });
      let entry = users.get(id);
      if (!entry) {
        entry = { good: null, pending: null };
        users.set(id, entry);
        if (users.size > MAX_USERS) users.delete(users.keys().next().value);
      }
      if (!younger(entry.good, ttlMs) && (entry.pending || now() >= downUntil)) {
        entry.pending ??= ask(id, entry);
        await entry.pending;
      }
      if (!younger(entry.good, staleIfErrorMs)) return fallback;
      const result = Object.hasOwn(entry.good.flags, flag) ? entry.good.flags[flag] : null;
      return typeof result?.on === 'boolean' ? result.on : fallback;
    } catch {
      return fallback;
    }
  }

  return { isOn };
}
