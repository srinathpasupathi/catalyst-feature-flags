# The prompt

Open this folder in your coding agent and paste this:

```text
Set up this repo in my Catalyst project. Read README.md and AGENTS.md first.

1. Check that I have Node 22 or later and the Catalyst CLI, and that I'm logged in. If not, tell me what to run and wait.
2. Run `npm run setup` and `npm test`. Stop if a test fails.
3. Show me my Catalyst projects and ask which one to use. Don't pick one for me.
4. Run `catalyst init` for that project. Keep the existing catalyst.json and functions folder.
5. Create the tables FeatureFlags and FlagAudit exactly as in the README, including IsUnique on flag_key, FlagAudit.change_id and FlagAudit.claim.
   If you have no tool for that, give me the steps for the console and wait until I'm done.
6. Tell me to run `npm run new-key` twice in my own terminal, once for me as admin and once for my app, and to keep the keys.
   Copy catalyst-config.example.json to catalyst-config.json in the same folder and ask me for the two hashes only, never the keys.
7. Show me what will be deployed and ask before you run `catalyst deploy --only functions:feature_flags`.
8. Give me the curl commands to create a flag, evaluate it, switch it off, evaluate it again and read its audit log.
   I run them, because they need the keys.
9. Then add client/flags-client.mjs to my app and use it for one flag. Ask me which feature, and what the safe default is.
```
