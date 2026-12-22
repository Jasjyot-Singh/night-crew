Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–9 are done. Tonight the crew runs 6+ hours unattended.
This is step 10: the two-way phone bot and overnight safety. Plan briefly, then build. No new
dependencies.

**A. Two-way Telegram bot (`src/integrations/telegramBot.ts`, extend `telegram.ts`)**
1. Long-poll `getUpdates` (`timeout` 30 s, `allowed_updates` message + callback_query) inside `run`
   and `once` (stop polling when the command ends), and as a standalone `bot` CLI command. Persist
   the update offset in `state/telegram.json` (atomic write) so nothing is handled twice after a
   restart. Network errors back off (5 s, doubling to 60 s) and never crash the crew.
2. **Owner only**: handle an update only if its chat id equals `TELEGRAM_OWNER_CHAT_ID`; otherwise
   log `bot_ignored` (no reply). The token never appears in logs.
3. The `item_ready` alert gets inline buttons: `✅ Approve & merge` (callback `m:<pr>`),
   `❌ Reject` (`r:<pr>`) and a URL button `🔍 Open diff` (`<pr url>/files`).
   - Approve: the PR must be open and every check run on its head commit completed with
     `success`/`neutral`/`skipped`; otherwise answer "checks are not green yet" and do nothing.
     Then squash-merge it through the GitHub REST API, delete its branch, mark the ledger entry
     `merged`, record the decision in Shift Memory (`merged`, by `owner`), and edit the message to
     add `✅ merged`.
   - Reject: close the PR with the comment `Rejected by the owner from Telegram.`, add the label
     `night-crew:rejected`, mark the entry `rejected`, record the decision (`rejected`), edit the
     message to add `❌ rejected`.
   - Always `answerCallbackQuery`. A button for a PR that is already merged/closed says so.
4. Commands: `/status` (counts by status, item and step in progress, last heartbeat, shift ends at,
   Tirion calls vs budget), `/pause` and `/resume` (file `state/PAUSE`: the loop finishes the item in
   flight, then starts no new item while paused; heartbeats go on and say `paused`), `/stop` (creates
   the STOP file), `/report` (sends the report now), `/forget <rule>` (Shift Memory), `/help`.
   Unknown text gets the help. Log every handled command as `bot_command`.
Test it all with a fake fetch and fake GitHub client (owner check, offset persistence, approve with
red and green checks, reject, each command, back-off).

**B. Overnight safety**
1. **The shift survives restarts**: `run --hours H` writes `state/shift.json` `{ startedAt, endsAt }`.
   A later `run` while `endsAt` is in the future (and `startedAt` is < 16 h ago) continues to that
   same `endsAt` and logs `shift_resumed` instead of starting a new shift. `run --new` forces a new
   shift.
2. **Logs are pushed during the night** (proof for the 6-hour rule): every `loop.pushLogsMinutes`
   (config, default 60; 0 turns it off) and at shift end, commit only `runs/` and `reports/` in this
   repository (`git add -- runs reports` then `git commit -m "chore(runs): night log <local time>"
   -- runs reports`, skip when nothing changed) and `git push`. Failures log `log_push_failed`
   (warn) and never stop the loop. Test with a fake runner.
3. **`scripts/night.ps1`** (Windows supervisor, documented in README-style comments at its top):
   keeps the computer awake while it runs (`SetThreadExecutionState` with
   `ES_CONTINUOUS | ES_SYSTEM_REQUIRED` via `Add-Type`, released at the end), adds the GitHub CLI
   folder to PATH, then loops: `node --env-file=.env src/cli.ts run --hours <H>`; when it exits
   non-zero and there is no STOP file and the shift has not ended, wait 30 s and start it again
   (log the restart to `runs/supervisor.log`). Parameters: `-Hours` (default 8), `-New`.

Update `docs/SPEC.md`, `.env.example` and the CLI usage text. Then run `npm test` and
`npm run typecheck`, fix everything, and finish with a short summary.

**C. Shift Memory on Windows.** `FileMemoryStore` needs symlinks, which Windows only allows with
Developer Mode, so step 9 added `state/memory.fallback.json`. Change the rule "once the fallback
file exists it stays in use": at start, when symlinks work and a fallback file exists, copy its
records into the real `FileMemoryStore` (same rule/file/outcome data, no duplicates), rename the
fallback to `memory.fallback.migrated-<date>.json`, and log `memory_migrated` with the count. Log
`memory_backend` (`omega-file` or `fallback`) once at start so the run log shows which one is used.
Test both paths.
