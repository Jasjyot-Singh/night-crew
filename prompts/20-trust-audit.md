Read `docs/SPEC.md` and `AGENTS.md`. This is step 20, the fixes from an audit of the overnight run. Every PR tonight scored 95 or 100, so the Trust Score tells a reviewer nothing. The audit also found gaps in the fix check, the dashboard and the Telegram bot. Fix all of it with tests: no suppressions, no `NOSONAR`, and keep coverage where it is (about 97.6% lines).

## 1. Trust Score that actually varies (`src/agents/trust.ts`)

Problem: a PR is only opened after the tests pass and the gate is clean, so those 50 points are always given. The other checks are yes/no checks that safe fixes almost always pass. Redesign it:

- **Tests passed, gate OK and 0 new issues become required checks, not points.** If any of them fails, `trustScore` returns score 0, level `low`, with a reason saying which check failed. The receipt lists them under a "Required checks" line.
- **The score (0–100) comes from what actually varies between PRs:**
  | Factor | Points | Rule |
  |---|---|---|
  | Behaviour risk of the rule | 0–20 | low 20, medium 10, high 0. New config `policy.ruleRisk`, a map from rule key to `low`, `medium` or `high`; a rule not in the map counts as `medium`. |
  | Track record | 0–20 | `round(20 * (successes + 1) / (successes + failures + 2))`; 0 if a human ever rejected this rule. |
  | Diff size | 0–20 | `round(20 * exp(-changedLines / 25))`; 8 points if the size is unknown. |
  | Attempts | 0–15 | first 15, second 7, third or later 0. |
  | Code path | 0–15 | 15 if the file is under new config `policy.lowRiskPaths` (examples and demos), else 5 (code that runs in production). |
  | Tirion effort | 0–10 | model steps ≤ 3 → 10, ≤ 6 → 6, otherwise 2; 6 if unknown. Take it from the attempt's Tirion result. |
- Keep the levels: high ≥ 80, medium ≥ 60, low below. Each reason line shows its points, e.g. `Rule risk: medium, Number.isNaN does not coerce like isNaN (+10)`.
- Default `ruleRisk` in `nightcrew.config.json` (add a one-line note in SPEC on why each rule has its risk):
  - low: S7778, S6666, S7765, S7781, S6535, S6557, S7780
  - medium: S3504 (hoisting and closures), S7773 (`Number.isNaN` vs `isNaN` coercion), S6582 (`a && a.b` vs `a?.b` on falsy values), S4138 (array-likes and holes)
  - all rule keys with the `javascript:` prefix
- Default `lowRiskPaths`: `["examples/"]`.
- Add a CLI command `rescore` that recomputes the Trust Score of every ledger entry with a PR from the data already stored (attempts, diff, rule stats, Tirion model steps when stored) and writes the new score, level and reasons to the **local ledger only**. It must not call GitHub (no label or comment changes) and must say so in its output. Test it.

## 2. A fix must touch the flagged lines (`src/agents/fixer.ts`, `src/integrations/git.ts`)

Problem: `checkDiff` checks the file, the size and that something changed, but not **where**. A small edit elsewhere in the file passes the gate with 0 new issues, so the PR would claim a fix that never happened.

- Add `changedRanges(dir, baseRef, file)`: parse `git diff -U0 <base> -- <file>` hunk headers into the old-side line ranges.
- In `checkDiff`, fail with `change does not touch flagged line(s): <lines>` unless **every** issue with a line number has a changed range within 3 lines of it. Issues without a line number are skipped.
- Tests:
  - every issue touched
  - one issue missed
  - only an issue without a line number
  - a pure insertion hunk (`-12,0`)
  - several hunks
  - malformed or empty diff output

## 3. Dashboard (`src/dashboard/data.ts`, `page.html`)

1. **Trend lines must not mislead.** Each KPI trend gets a small visible caption.
   - PRs ready: the cumulative count over shift time, with real timestamps.
   - Hours unattended: cumulative hours over time, which only goes up. It currently plots attempts per hour, which dips.
   - First-attempt pass rate: one mark per PR (passed first time or not), not a running mean.
   - Trust: the Trust Score of each PR in order, as small bars, so different scores are visible.
   - With fewer than 2 points, show "not enough data yet" instead of a fake straight line.
2. **PR table.**
   - Default sort is newest first (PR number descending). The PR # and Trust headers are buttons that sort, with `aria-sort`.
   - Add a "This shift / All time" toggle, defaulting to this shift. An item belongs to this shift when its PR became ready at or after `shift.startedAt`.
   - The Budgets & status counts and the KPI cards must say which scope they show, so the two numbers never contradict each other unlabelled.
   - Each row's Trust pill opens a small popover listing the score's reasons when they're stored.
3. **Edge cases**, each with a test:
   - no `shift.json`
   - an empty ledger and log
   - a corrupt JSONL line (skipped and counted, not fatal)
   - an item with `pr: null` or `trustScore: null`
   - a rule or file name containing `<img src=x onerror=alert(1)>`, which must render as text
   - 500 items, which must still render
   - a shift that has ended
   - event timestamps in the future (clock skew)

## 4. Telegram bot (`src/integrations/telegramBot.ts`)

- "Approve & merge" only works when the ledger entry's status is `ready`; otherwise the reply is `Pull request N is not ready (status: X)`.
- A corrupt or unreadable offset file must not crash the bot: log `bot_offset_reset` and start from 0.
- Add tests for both.

## 5. Finish

Run the full test suite, the typecheck and coverage. Update `docs/SPEC.md` for every behaviour change, then finish with a short summary of what changed.
