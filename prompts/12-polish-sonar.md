Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–11 are done and were checked live. This is step 12:
polish found while looking at the real dashboard, plus the two SonarQube issues in this repository.
Plan briefly, then build:

1. **SonarQube issues in this repo** (fix them properly, do not suppress):
   - `typescript:S7737` at `src/integrations/tirion.ts:56`: "Do not use an object literal as
     default for parameter `host`." Use a module-level constant (or make the parameter optional and
     default inside) instead of an object literal default.
   - `typescript:S4036` at `src/integrations/exec.ts:59`: "Make sure the PATH variable only contains
     fixed, unwriteable directories." The child environment passes PATH through. Keep behaviour
     (Tirion, git, node and npm must still be found) but make it explicit and reviewed: build the
     child's PATH from the parent's PATH with empty entries and relative entries (like `.`)
     removed, and document why in a short comment. Test it.
2. **Dashboard timeline**: leave out `checkpoint`, `heartbeat` and triage `skipped` events (show one
   line per triage run instead: `triage_done` already has the counts). Cap the timeline at 60
   entries and make it scroll inside its panel so the page fits a 1280×720 screen recording without
   page scrolling (header, tiles, Now, PR cards and Shift Memory visible at once; the PR card grid
   and the timeline each scroll inside their own panel when long). Keep the existing tests passing
   and add one for the filter.
3. **Shift Memory backfill**: at start, for every ledger entry that is `ready`/`merged` with no
   outcome record in memory yet, record a `passed` outcome (and `rejected` decisions for
   `rejected` entries), once; log `memory_backfilled` with the count. Test it.
4. **`.gitignore`**: add `state/memory*.json` coverage is already under `/state/`; check it, and
   make sure `workspace/` snapshots and `reports/` drafts are handled: `reports/` stays tracked.

Then run `npm test` and `npm run typecheck`, fix everything, and finish with a short summary.
