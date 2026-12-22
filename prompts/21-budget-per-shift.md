# Session 21: budgets belong to the shift, not the calendar day

## Bug
`src/state/ledger.ts` (around line 94) resets `counters` (`tirionCalls`, `prsOpened`) when `localDate(now)` changes.
A shift runs overnight (e.g. 21:10 to 05:10), so the counters reset at local midnight in the middle of the shift
and the crew could open up to twice its `prsOpened` budget in one night. Seen in a real run: the dashboard showed
"PRs opened 4 / 25" at 00:53 after 22 PRs had been opened since 21:10.

## Fix
- Key the counters by the shift, not the date: use the current shift's start time (from `state/shift.json`,
  whatever field holds the start) as the counter key (keep the field name `night` for compatibility, or rename
  it carefully everywhere including the dashboard and tests).
- When no shift is running (e.g. `once`, `scout`), fall back to the local date as today.
- A restart/resume inside the same shift must keep the counters (crash-safe resume must not refill the budget).
- A new shift resets them.

## Tests (vitest)
- Counters survive crossing local midnight within one shift.
- A new shift start resets the counters.
- A resume (same shift start) keeps the counters.
- No shift: date-keyed behaviour unchanged.

Then run `npm run typecheck` and `npm test` and make both pass. Update `docs/SPEC.md` where budgets are described.
Do not push, open pull requests, or call GitHub.
