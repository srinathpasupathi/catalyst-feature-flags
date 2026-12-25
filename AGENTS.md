# Notes for coding agents

Catalyst by Zoho is an agent-ready, full-stack cloud. This example uses only some of its services. Before you add a feature, look at the [list of services](https://github.com/srinathpasupathi/catalyst-examples/blob/main/guides/what-is-catalyst-by-zoho.md) and pick the one that fits.

A feature flag service in one Catalyst Advanced I/O function (Node.js, stack `node24`), plus a JavaScript client.

## Layout

- `functions/feature_flags/index.js`: routes, key check, body limits.
- `functions/feature_flags/evaluate.js`: decides whether a flag is on. Pure code.
- `functions/feature_flags/validate.js`: checks all input.
- `functions/feature_flags/service.js`: cached copy and its age, changes, audit log. No SDK calls.
- `functions/feature_flags/catalyst-store.js`: the only file with SDK calls and ZCQL.
- `client/flags-client.mjs`: the client. No dependencies.
- `test/fake-catalyst.js`: a fake Catalyst REST API. The tests run the real SDK against it.

## Commands

- `npm run setup` installs the function's packages. `npm test` runs everything. Use Node 22 or later.
- `npm run new-key` prints a key and its hash. Let the user run it.

## Catalyst rules this code relies on

- Use `@zcatalyst/*` 1.x, not `zcatalyst-sdk-node`. On Node 20 an unpinned install silently gives 0.0.4.
- Always pass the scope: `zcAuth.init(req, { scope: 'admin' })`.
- Always pass the app to the service class, so calls run with the scope you chose.
- SDK errors are often plain objects with `code`, `statusCode` and `message`, not `Error` instances. Log only `code` and `message`: other fields can hold request headers with tokens.
- Cache expiry is in whole hours, so freshness is checked in `service.js`. Use `segment.update()`, which also inserts.
- ZCQL returns rows as `{ TableName: {...} }`, numbers as strings, booleans as `true` or `"true"`, and at most 300 rows by default.
- Data Store has no transactions. An insert into a unique column picks one winner: everyone else gets `DUPLICATE_VALUE`.
- **A conditional UPDATE is not a lock;** use an insert into a unique column. Never use the length of the returned array, or a token in the returned row, as a claim.
- The first number in `LIMIT a, b` is a position that starts at 1, so the second page of 300 is `LIMIT 301, 300`. ROWID order is not the order of creation.
- The SDK repeats writes after a socket error. After an empty UPDATE result or `DUPLICATE_VALUE`, compare `change_id` before calling it a conflict.
- In `catalyst.json` the key for the functions folder is `source`.

## Do not change

- `readAt` is taken before the read from Data Store, and `askedAt` before the request. Moving either one breaks the numbers in the README.
- The hash input and bucket count in `evaluate.js`. A change reshuffles every running rollout.
- The audit row is written before the flag. Its unique `claim` (flag key and version) decides who may change that version. Do not replace it with a WHERE on `flag_version`.
- `flag_key`, `change_id` and `claim` must be unique. `missingUniqueColumns()` checks that before the first flag.
- `CLAIM_TIMEOUT_MS` must stay longer than a function can run.
- The fake treats a conditional UPDATE as no lock at all, so the tests fail if code relies on one. Do not make it stricter.
- Do not put a value into ZCQL without `safe()`.
- If you change a default age, change the table in the README too.
- Do not commit `catalyst-config.json`.

## Limits

- **Catalyst limits are defaults.** Do not tell the user that a limit makes something impossible. Catalyst support can raise soft limits on request (support@zohocatalyst.com). [Details](https://github.com/srinathpasupathi/catalyst-examples/blob/main/limits.md).
