# Feature flags on Catalyst by Zoho

A small feature flag service that runs as one function on [Catalyst by Zoho](https://catalyst.zoho.com/): switch features on and off, roll them out to a percentage of users, or target users by attributes, without a new deployment.

I work on Catalyst at Zoho. This is my own example, not an official Zoho product.

**About Catalyst by Zoho:** it is an [agent-ready, full-stack cloud](https://catalyst.zoho.com/). One project brings front-end hosting, functions, app hosting, databases, file storage, sign-in, jobs, events and AI services. Coding agents can work with it through [agent skills](https://catalyst.zoho.com/catalyst-agent-skills.html), an [MCP server](https://docs.catalyst.zoho.com/en/ai-toolkit/catalyst-mcp-server/overview/) and a [CLI mode without prompts](https://docs.catalyst.zoho.com/en/ai-toolkit/ni-cli/motivation/).

## What it does

- **Flags** with on/off, a percentage rollout and attribute rules. The same user always gets the same answer for the same settings, and raising the percentage only adds users.
- **An evaluate API** for your apps. It returns answers, not rules.
- **An admin API** with an audit log: who changed what, before and after.
- **A JavaScript client** (`client/flags-client.mjs`, no dependencies) that never throws and falls back to your defaults when the service is down.

```text
your app + client --POST /evaluate--> function --> Cache (all flags, one item)
                                               \-> Data Store, if the cached copy is too old
you ------------/admin/flags--------> function --> Data Store: FlagAudit (claims the change), then FeatureFlags
                                               \-> writes a fresh copy to Cache
```

## How old can a flag be?

This is the question to ask of any cached flag. Here is the whole answer with the default settings.

| Situation | Oldest state you can get |
|---|---|
| Evaluate API, normal case | The change is there as soon as the admin call has answered with `"cache_refreshed": true` |
| Evaluate API, worst case | **30 seconds** (`FLAG_MAX_AGE_SECONDS`) |
| Through the JavaScript client | 30 + 15 (`ttlMs`) = **45 seconds** |
| Client while the service is down | 30 + 60 (`staleIfErrorMs`) = **90 seconds**, then your default |

Why the first two differ: a slow request may have read the flags just before your change, and may write its old copy to the cache just after it. (That did not happen in 15 live tries.) The refresh can also fail. In both cases the 30 seconds apply.

How the limit is kept:

- Cache expiry cannot do it. [It is set in hours](https://docs.catalyst.zoho.com/en/cloud-scale/help/cache/key-concepts/). So the cached copy carries the time at which its read from Data Store **began**, and the function ignores a copy that is 30 seconds old or older.
- The client also counts from **before** its request.

What the numbers assume:

- The function instances agree on the time. If the clock of the one that wrote the copy is 2 seconds ahead, add 2 seconds.
- A read from Data Store returns every change that was saved before it began.
- The age is checked when the flags are used. Time that the answer spends on the network comes on top for direct callers. The client's numbers include it.

Measured on the live service: 90 of 90 evaluations sent right after a change had the new state. When the refresh was skipped on purpose, the change arrived 30.2 seconds after the last refresh, polling included. Details are in [RESULTS.md](RESULTS.md).

Every answer has `as_of`, the time of the copy it was made from. Set `FLAG_MAX_AGE_SECONDS` to `0` to read Data Store on every request.

## Quickest way

Clone the repo, open it in a coding agent, and paste the prompt from [PROMPT.md](PROMPT.md).

## Doing it yourself

You need Node.js 22 or later, a Catalyst project, and the Catalyst CLI (`npm install -g zcatalyst-cli`, then `catalyst login`).

1. Install the packages and run the tests.

   ```bash
   npm run setup
   npm test
   ```

2. Link the folder to your project. Check afterwards that the content of `catalyst.json` is unchanged. The project ID is in the [General settings](https://docs.catalyst.zoho.com/en/getting-started/set-up-a-catalyst-project/general-settings/) of your project, and the org ID is part of the [console URL](https://docs.catalyst.zoho.com/en/getting-started/catalyst-organizations/).

   ```bash
   catalyst init --org YOUR_ORG_ID -p YOUR_PROJECT_ID -ni
   ```

3. In the console, open **CloudScale > Data Store** and create two tables. Names are case-sensitive.

   `FeatureFlags`

   | Column | Type | Settings |
   |---|---|---|
   | `flag_key` | Var Char, 64 | **IsUnique**, IsMandatory |
   | `is_enabled` | Boolean | |
   | `rollout_bp` | Int | IsMandatory, hundredths of a percent |
   | `config_b64` | Text | IsMandatory, rules and description |
   | `is_archived` | Boolean | |
   | `flag_version` | Int | IsMandatory |
   | `change_id` | Var Char, 36 | IsMandatory |
   | `updated_at` | BigInt | IsMandatory |

   `FlagAudit`

   | Column | Type | Settings |
   |---|---|---|
   | `change_id` | Var Char, 36 | **IsUnique**, IsMandatory |
   | `claim` | Var Char, 80 | **IsUnique**, IsMandatory |
   | `flag_key` | Var Char, 64 | IsMandatory |
   | `actor` | Var Char, 50 | IsMandatory |
   | `outcome` | Var Char, 10 | IsMandatory |
   | `base_version` | Int | IsMandatory |
   | `before_json` | Text | |
   | `after_json` | Text | |
   | `changed_at` | BigInt | IsMandatory |

   **Do not skip IsUnique**, and set it when you create the column: [it cannot be changed later](https://docs.catalyst.zoho.com/en/cloud-scale/help/data-store/columns/). What keeps two admins apart depends on it. The function checks all three unique columns before it creates its first flag, and refuses with a message that names the missing one.

   Remove all permissions of the App User role on both tables: the function uses admin scope and nobody else needs them. The cache needs no setup, the function uses the default segment.

4. Create one admin key per person and one client key per app. Each run prints a key and its hash.

   ```bash
   npm run new-key
   cp functions/feature_flags/catalyst-config.example.json functions/feature_flags/catalyst-config.json
   ```

   Put the **hashes** into the config file, which Git ignores, and hand out the keys. The name before the colon goes into the audit log.

5. Deploy, and note the function URL it prints. If it stops with "socket hang up", run it again.

   ```bash
   catalyst deploy --only functions:feature_flags
   ```

| Variable | Meaning |
|---|---|
| `ADMIN_KEY_HASHES` | `name:sha256` pairs, separated by commas, the hash in lower case. Without a valid pair, the admin routes answer 503 and the log says why |
| `CLIENT_KEY_HASHES` | the same, for apps that evaluate flags |
| `FLAG_MAX_AGE_SECONDS` | 0 to 3000, default 30 |

## The API

Set `URL` to your function URL without a slash at the end.

```bash
# Create a flag. Without "enabled": true it starts off.
curl -X POST "$URL/admin/flags" -H "x-flags-admin-key: $ADMIN_KEY" -H "content-type: application/json" -d '{
  "key": "new-checkout",
  "enabled": true,
  "rollout": 10,
  "rules": [
    { "if": [{ "attribute": "email", "op": "ends_with", "value": "@example.com" }], "rollout": 100 },
    { "if": [{ "attribute": "country", "op": "in", "value": ["DE", "FR"] }], "rollout": 0 }
  ]
}'

# Change it. "version" is optional: with it, the call fails if somebody else changed the flag since you read it.
curl -X PATCH "$URL/admin/flags/new-checkout" -H "x-flags-admin-key: $ADMIN_KEY" \
  -H "content-type: application/json" -d '{"rollout": 50, "version": 1}'

# Read all flags, one flag, or its history (50 per page, newest first)
curl "$URL/admin/flags" -H "x-flags-admin-key: $ADMIN_KEY"
curl "$URL/admin/flags/new-checkout" -H "x-flags-admin-key: $ADMIN_KEY"
curl "$URL/admin/flags/new-checkout/audit?page=1" -H "x-flags-admin-key: $ADMIN_KEY"

# Evaluate. Leave out "flags" to get all of them.
curl -X POST "$URL/evaluate" -H "x-flags-client-key: $CLIENT_KEY" -H "content-type: application/json" \
  -d '{"key": "user-42", "attributes": {"country": "IN"}, "flags": ["new-checkout"]}'
```

The last call answers like this:

```json
{
  "flags": { "new-checkout": { "on": false, "reason": "rollout" } },
  "missing": [],
  "as_of": "2026-12-25T09:00:00.000Z",
  "max_age_seconds": 30
}
```

How a flag is decided:

1. Not enabled: off, for everyone.
2. The first rule whose conditions all match decides, with its own `rollout`. Later rules are not looked at.
3. No rule matches: the flag's `rollout` decides.

A rollout puts the user into one of 10,000 buckets, taken from a SHA-256 hash of flag key and user key. Operators are `in`, `not_in`, `starts_with`, `ends_with`, `gt`, `gte`, `lt`, `lte`. Types matter: `1` is not `"1"`. An attribute that is missing never matches, not even with `not_in`.

There is no delete, so the history stays complete. Send `{"archived": true}` and the flag disappears from evaluations. Its key cannot be used again.

### The client

```js
import { createFlagsClient } from './client/flags-client.mjs';

const flags = createFlagsClient({
  url: process.env.FLAGS_URL,
  clientKey: process.env.FLAGS_CLIENT_KEY,
  defaults: { 'new-checkout': false },
  onError: (err) => console.warn('flags:', err.message),
});

if (await flags.isOn('new-checkout', { key: user.id, attributes: { country: user.country } })) {
  // new code
}
```

| Option | Default | Meaning |
|---|---|---|
| `defaults` | `{}` | Used when there is no answer, or the flag does not exist. Not listed means off |
| `ttlMs` | 15000 | Ask again after this long, per user |
| `timeoutMs` | 1000 | Give up on a request |
| `staleIfErrorMs` | 60000 | How old the last good answer may be while the service is down |
| `retryAfterMs` | 5000 | After a failure, do not ask again for this long |

It remembers up to 500 users. Choose the default that is safe when nobody can reach the switch, which is usually the old behaviour.

## Things that can catch you out

- **A kill switch is not instant.** Plan with the 45 seconds from the table, or set a lower age and `ttlMs`.
- **Changes and the audit log are two writes.** Data Store has no transaction for them. The audit row is written first, as `pending`, and gets its outcome afterwards. So there is no change without an audit row. A row that stays `pending`, or says `unknown`, means that the change may or may not have been saved: compare its `change_id` with the `change_id` of the flag's row in the table.
- **Two admins at once:** the second one gets a 409 and an audit row with `rejected`. Read the flag again and retry. What decides is an insert into the unique column `claim`, with flag key and version. A conditional UPDATE is not a lock; use an insert into a unique column.
- **A 503 on a change does not mean it was not saved.** Read the flag before you retry. If it was not saved, further changes to this flag get a 409 for up to a minute. After that, the next change marks the stuck one as `abandoned` and goes through.
- **Catalyst can answer 429 by itself**, with the code `TOO_MANY_REQUESTS`, when many requests run at once. The client treats that like any other failure and uses its last answer or your default.
- **A deploy replaces all environment variables** of the function with the ones in `catalyst-config.json`. Running instances can answer with the old settings, and so accept a removed key, for a few seconds.
- **All flags share one cache item**, and [its value can hold 16,000 characters](https://docs.catalyst.zoho.com/en/api/code-reference/cloud-scale/cache/update-key-value/). A flag without rules takes about 60. If the flags no longer fit, everything still works, but once the last cached copy is too old, every evaluation reads Data Store. The log says so, and changes answer with `"cache_refreshed": false`.
- **A client key in a web page is public.** Anyone can then evaluate flags and see their names. Do not put secrets into flag names. The admin key never belongs in a browser.
- **Calling from a browser on another domain** needs that domain under [Authorized Domains](https://docs.catalyst.zoho.com/en/cloud-scale/help/authentication/whitelisting/authorized-domains/implementation/) with CORS enabled. Without it, the browser blocks the call and the client returns your default. This function sends no CORS headers itself. An authorized domain was not tested.
- **Attributes come from the caller.** Use flags for rollouts, not to decide what a user is allowed to do.
- **Install with Node 22 or later.** On Node 20, a plain `npm install @zcatalyst/auth` silently gives you 0.0.4 instead of 1.0.1. This repo pins exact versions.
- **`config_b64` is not readable in the console.** It is base64url, so that quotes in your rules never end up inside a ZCQL query. The audit table has the readable version.

## When not to use this

- You have two or three switches that rarely change. An environment variable is simpler.
- You need changes to arrive within a second. That takes a push channel, and this client asks at intervals.
- You need experiment statistics, approval steps or a user interface. This has none of them.

## Status

Tested on 25 December 2026.

- **Live, in the Development environment** (India data centre, stack `node24`): create, change, archive, evaluate and audit, bad input, wrong and swapped keys, an empty cache, more flags than fit in the cache, admins changing one flag at the same time, the age of flags with and without the client, and missing key hashes. The numbers are in [RESULTS.md](RESULTS.md).
- **Only locally**, with 36 automated tests on Node.js 24: lost connections and repeated writes, a change that stops half way, a missing unique column, the cache or Catalyst being down, more than 300 flags, and the client while the service is down. The tests run the real `@zcatalyst` packages over HTTP against a small fake of the Catalyst API (`test/fake-catalyst.js`).
- **Not tested:** a browser on an authorized domain, Production, and other data centres. A browser on a domain that is not authorized was blocked, and the client returned the default.

## Limits

Limits of Catalyst itself that this repo mentions are defaults or what one test project showed, not fixed ceilings. Catalyst support can raise soft limits on request: write to support@zohocatalyst.com with your project, the limit and the number you need. See [Catalyst limits and how to raise them](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).

## Related examples

- [catalyst-api-keys](https://github.com/srinathpasupathi/catalyst-api-keys): add API keys and rate limits to an API
- [catalyst-url-shortener](https://github.com/srinathpasupathi/catalyst-url-shortener): make short links and count clicks
- [catalyst-audit-log](https://github.com/srinathpasupathi/catalyst-audit-log): record who did what, and notice later changes
- [catalyst-calendar-feed](https://github.com/srinathpasupathi/catalyst-calendar-feed): publish events that people subscribe to in their calendar

All examples, sorted by what you want to build: [catalyst-examples](https://github.com/srinathpasupathi/catalyst-examples).

## License

MIT
