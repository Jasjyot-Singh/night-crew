Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–7 are done. This is step 8 (overnight readiness): the
crew runs unattended for 6+ hours tonight, so the owner needs phone alerts and a morning report.
Plan briefly, then build. No new dependencies (use global `fetch`).

1. **`src/integrations/telegram.ts`**: `createTelegram({ token, chatId, fetch? })` returning
   `{ enabled, send(text) }`. `send` posts to `https://api.telegram.org/bot<token>/sendMessage` with
   `{ chat_id, text, disable_web_page_preview: true }` (plain text, no parse mode), trims text to
   4000 characters, retries once after `retry_after` on HTTP 429, and **never throws**: it returns
   `false` and the caller logs a `warn`. The token must never appear in a log line or error
   message (redact it). With `TELEGRAM_BOT_TOKEN` or `TELEGRAM_OWNER_CHAT_ID` unset, `enabled` is
   false and `send` is a no-op; log `telegram_disabled` once at start. Test with a fake fetch.

2. **Alerts from the log, `src/loop/alerts.ts`**: `alertFor(event: LogEvent): string | undefined`
   maps events to short phone messages starting with `🌙 Night Crew:`. Alert on `shift_start`
   (hours), `shift_end` (status counts), `restart_detected` and `resume` (item, step), `item_ready`
   (PR link), `gave_up` (item, reason), `budget_reached`, `tirion_unavailable`, `cycle_failed`,
   `stop_requested`. Never on `heartbeat`, `step`, `debug`. Add `withListener(log, listener)` in
   `src/state/logger.ts` that tees every event to a listener and swallows listener errors. Suppress
   an identical alert text sent in the last 10 minutes. Add an `item_ready` log event in
   `issueFlow.ts` handover with `data: { pr, url }`. Wire it all in `src/cli.ts` for `run` and
   `once`. Test the mapping, the dedupe and that a throwing listener does not break logging.

3. **Reporter v1, `src/agents/reporter.ts`**: `buildReport({ ledger, events, now })` returns a plain
   text/markdown morning report from the ledger and the night's log events:
   - shift window (first `shift_start` to last event), hours unattended, heartbeat count and the
     longest gap between consecutive heartbeats (proves the loop never stalled);
   - restarts/resumes (with the step they resumed at), drills that fired;
   - ready PRs (rule, file, PR link, attempts), gave-up items with reasons, items still queued;
   - Tirion calls, summed estimated usage with the subscription wording from `costLine`, errors.
   `readEvents(dir, since)` reads every `runs/*.jsonl` (a night spans two dates) and keeps events at
   or after `since`; skip malformed lines. Default `since`: the latest `shift_start` in the last 24h,
   else 24h ago. Test with fixtures.

4. **CLI**: `report [--since ISO] [--send]` writes `reports/<local date>.md` (atomic write) and with
   `--send` sends it via Telegram; `notify-test` sends `🌙 Night Crew: test message` and prints
   whether it was delivered. `runNight` writes and sends the report at shift end (also when stopped
   by STOP or a signal). Update `npm` usage text, `docs/SPEC.md` and `.env.example`.

Then run `npm test` and `npm run typecheck`, fix everything, and finish with a short summary.
