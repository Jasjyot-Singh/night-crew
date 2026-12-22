Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–8 are done. A live drill proved the retry loop: attempt 1
was spoiled on purpose, the SonarQube gate failed with the new issue, the issue went back to Tirion,
attempt 2 fixed it on the same pull request. This is step 9. Plan briefly, then build:

**A. Fixes found in the live drill and report**
1. The receipt's diff must describe the whole pull request (branch vs `origin/<baseBranch>`), not
   only the last attempt (it showed `+0 / −1` after a retry). Compute it in the gate or handover step
   with `git.diffStats(dir, "origin/<base>")` and keep the per-attempt diff in the ledger as it is.
2. The receipt's step trail shows only the current attempt (entries after the last `final`), never
   `final` itself.
3. When an attempt ends failed, log `attempt_failed` (level warn) with `reason` and the first line
   of the feedback, so the log says why a retry happened.
4. The report's default `since` must cover the whole night despite restarts: the earliest
   `shift_start` in the last 16 hours, else 16 hours ago.
5. `budget_reached` alerts at most once per night (per process is fine), not every cycle.

**B. Trust Score (`src/agents/trust.ts`)** — a 0–100 score with a breakdown, so a reviewer knows how
much checking a PR needs. Pure function `trustScore(signals)` returning `{ score, level, reasons[] }`.
Signals and weights (document them in `docs/SPEC.md`): tests passed (+25, else 0), quality gate OK
with 0 new issues (+25), changed file is covered by tests per `policy.testedPaths` (+15), diff size
(≤10 changed lines +15, ≤40 +8, else 0), first attempt (+10, second +5, else 0), rule track record
from Shift Memory (+10 if this rule has ≥1 earlier success and no human rejection, +5 when unknown,
0 when it was rejected before). Level: `high` ≥ 80, `medium` ≥ 60, else `low`. Add the score and
the reasons to the receipt (`**Trust Score: 90/100 (high)**` plus one bullet per reason), and the
label `trust:high|medium|low` on the PR (remove an old trust label first). Store the score in the
ledger entry. Test the scoring table and the receipt.

**C. Shift Memory (`src/state/memory.ts`)** using `@future-agi/omega-memory` (`FileMemoryStore` at
`state/memory.json` with lexical recall, `createMemoryRecord`-compatible records; read its `.d.ts`
to get the API right). Wrap it in a small interface so the rest of the code and the tests do not
depend on the library:
- `recordOutcome({ rule, file, outcome: "passed"|"failed"|"gave_up", reason?, attempt, pr? })`
  after every ended attempt and give-up.
- `recordDecision({ rule, file, pr, decision: "merged"|"rejected", by })` — human decisions (used by
  the phone bot next step; also add `nightcrew decide <pr> merged|rejected` to the CLI for now).
- `recordExample({ rule, file, before, after })` — on success, the changed hunk (≤ 30 lines).
- `ruleStats(rule)` → `{ successes, failures, rejections }` and `examples(rule, limit)`.
- `forget(rule?)` deletes the memories of a rule (or all).
Use it in three places: **Triage** downgrades a rule (sorts its items last) after 2 failures with
no success, and skips it with reason `rejected by a human before` after a rejection; the **Fixer**
prompt gets up to 2 earlier successful examples of the same rule ("Earlier accepted fixes of this
rule"); the **Trust Score** uses `ruleStats`. Memory errors must never stop a fix: log a warn and
go on. Test each use with an in-memory fake, plus one test against the real `FileMemoryStore` in a
temp dir (write, reopen, search, forget).

Then run `npm test` and `npm run typecheck`, fix everything, and finish with a short summary.
