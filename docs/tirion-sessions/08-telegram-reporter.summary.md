Step 8 is built: Telegram sending, phone alerts, the morning report, and the `report` and `notify-test` commands, with `docs/SPEC.md` and `.env.example` updated. Typecheck passes and so do all 242 tests. The 8 git tests failed inside the sandbox and passed when run outside it.

**Before you leave it running**
- **Test your phone:** run `npm run notify-test`. I didn't, because it could send a real message, so live Telegram delivery is untested.
- **Restarts cut the report short:** as specified, the report starts at the latest `shift_start`. A restart logs a new one, so the automatic report leaves out everything before it, including PRs and a kill drill. For the full night, run `node src/cli.ts report --since <ISO time the night began> --send`.
- **Repeated budget alerts:** once the budget is used up, you may get `budget_reached` again every 20-minute cycle, because duplicates are only suppressed for 10 minutes.

**Choices I made where the spec was silent**
- **Sending:** each request times out after 15 s, and the wait after a 429 is capped at 60 s. Failed sends are logged as `telegram_failed`, with the token redacted.
- **Alert order:** alerts are sent one at a time, and they finish before the report goes out.
- **Report contents:**
  - Ready and gave-up items are only those finished within the report window.
  - The queued count is the last triage queue minus items finished since.
  - Only the last 10 errors are listed.
- **Long reports:** Telegram gets the first 4,000 characters, so a totals line sits at the top. The full report is in `reports/<date>.md`, which isn't git-ignored.

I tried `report` without `--send` on today's logs and then deleted the file it wrote. Cost showed as "unknown" for those five earlier Tirion calls, since their log entries carry no estimate.

I reran both checks on their own after the last change: `npm run typecheck` passed, and `npm test` passed all 242 tests (23 files). The test run was outside the sandbox so the git tests could run.