Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–6 are done: live runs took real SonarQube issues to
ready pull requests and survived a hard kill. This is step 7 (milestone M3, crash-safe + retry). We
must PROVE two things live, so add small drill hooks (off unless an env var is set). Plan briefly,
then build:

1. **`src/drills.ts`** reads the drills from the environment once (`readDrills(env)`), so tests can
   pass their own env. Every drill that fires logs an event with `agent: "drill"` so the run log
   shows plainly that it was a drill. Unknown or malformed values are ignored with one `warn` log.
   - `NIGHTCREW_DRILL_HOLD=<step>:<seconds>` (step is one of `select prepare fix test gate handover`):
     at the start of that step (after its `step` log line), log `drill_hold` with
     `message: "holding <seconds>s at step <n>/6 (<step>) - kill the process now"` and wait. Fires
     at most once per process. This lets a person hard-kill the crew inside any chosen step.
   - `NIGHTCREW_DRILL_GATE_FAIL=1`: on **attempt 1 only**, right after a fix that passed the diff
     guard, append this line to the end of the fixed file (keep the file's line ending style):
     `var nightCrewDrill = "deliberate SonarQube issue"; // Night Crew drill`
     and log `drill_injected` (`message: "added a deliberate issue so the quality gate fails"`).
     The diff stats must include the extra line. Do not inject when the fix step is skipped
     because the attempt's commit already exists. Tests must still pass with the line (it is
     harmless JavaScript), so the failure is caught by the SonarQube gate, and attempt 2 must get
     the gate's new-issue list as feedback and remove the line.
   Wire both into `src/workflow/issueFlow.ts` through `FlowDeps` (e.g. `drills?: Drills` plus an
   injectable `sleep`), not through globals, and into `src/cli.ts` from `process.env`.

2. **Receipt shows the history.** When the item needed more than one attempt, the receipt gets an
   `**Earlier attempts**` section listing each ended attempt before the current one:
   `- attempt 1: failed - quality gate ERROR with 1 new issue(s)` (use the ledger's attempt
   `reason`). Pass the attempts in through `ReceiptInput`. Test it.

3. **Retry reaches Tirion.** Make sure (and test end-to-end with the fakes in `test/flowFakes.ts`)
   that with the gate-fail drill: attempt 1 fails at the gate; attempt 2's Tirion prompt contains the
   new issue's message and line; attempt 2 is committed and pushed to the **same branch and same
   pull request** (no second PR, `prsOpened` counts 1); the drill does not fire on attempt 2; the
   item ends `ready`, and the receipt says attempt 2 and lists attempt 1.

4. **Resume test for every step.** Add a parameterised test: for each step N in 1..6, crash the run
   at step N (throw from that step's dependency once), run again, and assert that steps before N are
   not repeated (count calls to prepare, fix, test, publish, awaitGate, upsertComment), that a
   `resume` event says `resumed at step N/6`, the attempt number did not change, and only one pull
   request exists. Also a test that `drill_hold` waits once and logs the step.

5. Document the drills in `docs/SPEC.md` (a short "Drills" section) and in `.env.example`
   (commented out).

Then run `npm test` and `npm run typecheck`, fix everything, and finish with a short summary.
