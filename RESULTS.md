# Test results

Measured on 25 December 2026 against a real Catalyst project, with Claude Code driving the tests. They are observations from one morning, not a documented guarantee.

## Setup

| | |
|---|---|
| Catalyst environment | Development, India data centre |
| Function | Advanced I/O, stack `node24`, 256 MB |
| Packages | `@zcatalyst/auth` 1.0.1, `@zcatalyst/datastore` 1.0.0, `@zcatalyst/cache` 1.0.0 |
| Settings | `FLAG_MAX_AGE_SECONDS` 30, client defaults unless noted |
| Tables | As in the README, including the three unique columns |
| Data | Made-up flags, function deleted afterwards |

## How old a flag was

| Test | Result |
|---|---|
| Three evaluations at once right after a change was answered, 30 changes | 90 of 90 had the new state |
| Change while four evaluations rebuild an empty cache, 15 rounds | the new state every time. The old copy never won |
| Refresh skipped (row changed directly in the table) 0, 5, 10 and 15 seconds after the last refresh | seen after 30.2, 25.1, 19.9 and 14.9 seconds |
| Through the client, normal change just after it had asked | seen after 14.9 and 14.9 seconds |
| Through the client, refresh skipped 14 seconds after the last one | seen after 16.1 and 16.1 seconds |

The numbers include polling every 0.1 to 0.25 seconds and the network. They fit the table in the README: 30 seconds for the API, and less than 45 through the client. The 45 and 90 second cases were not provoked live. For these client tests, `timeoutMs` was 3000.

## Two admins, one flag

An insert into the unique column `claim` decides who may change a version of a flag. A conditional UPDATE is not a lock.

| Test | Result |
|---|---|
| Two admins at once, 20 rounds | 19 times one 200 and one 409. Once both got 200, one after the other, and both changes were kept |
| Ten changes at once, 5 rounds | one winner in 4 rounds, two in 1 round. No version was given out twice |
| Audit log afterwards | 92 rows, 29 `applied` and 63 `rejected`, no version missing or repeated |
| The same flag created 8 times at once | one 201, seven 409 |

Two winners in one round are correct: the second one read the flag after the first had finished.

## The rest

| Test | Result |
|---|---|
| Evaluate with no flags and an empty cache | 200, empty list |
| Rule on an email address with a quote in it | matched |
| Description with quotes, a backslash, an accent and an emoji | came back unchanged after a change |
| Rollout 50 percent, 60 users | on for 28 |
| Flag with 6 KB of rules, created and changed | 201, 200 |
| More than 16,000 characters of flags | saved, `"cache_refreshed": false` |
| Archived flag | gone from evaluations, its key cannot be used again |
| Duplicate key, wrong version, unknown flag | 409, 409, 404 |
| Bad JSON, unknown field, quote in a key, 70 KB body | 400, 400, 400, 413 |
| No key on any route, client key on admin, admin key on evaluate | 401 |
| `ADMIN_KEY_HASHES` missing, `CLIENT_KEY_HASHES` left on the placeholder | 503 on their routes, with or without a key |
| Client with a wrong key | returned the default, `onError` got the 401 |

## In a browser

From a page on another origin that is not an authorized domain, the browser blocked the call: the preflight answer had no `Access-Control-Allow-Origin` header. Catalyst answers the preflight itself, it does not reach the function. The client returned the default.

## Not tested live

- A browser on a domain that is under Authorized Domains.
- Lost connections, a change that stops half way, and a table without the unique columns. Local tests cover them.
- The client while the service is down.
- Production, paid plans and other data centres.
