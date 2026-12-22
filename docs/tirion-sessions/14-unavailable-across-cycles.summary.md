The Tirion-unavailable count now carries across cycles, so the 3-in-a-row rule can fire with `itemsPerCycle` = 2. `npm test` passed (361/361) and `npm run typecheck` is clean.

**What changed**
- **Night state:** a `NightState` object is created once per process in `cli.ts` and passed through `CycleDeps`. The heartbeat gets the same object and adds `consecutiveUnavailable` while it is above 0.
- **Alert:** `tirion_unavailable` is logged once, when the count reaches 3. It can be logged again only after a Tirion run resets the count.
- **Tests and spec:** I added tests for two and three cycles, the reset, the single alert and the heartbeat field, and updated §8 of `docs/SPEC.md`.

**Choices I made**
- **What counts as a successful run:** any Tirion run that got to work, even if its fix was then rejected. Network errors, spent budgets and resumes that skip the fix step leave the count unchanged.
- **After the third failure:** each later cycle still tries, but stops at its first unavailable item instead of going through the rest.
- **Restarts:** the count is held in memory, so a restarted process starts from 0.

The first `npm test` run failed all 9 tests in `test/git.test.ts`, because Git's helper programs could not start inside the shell sandbox. I reran the suite once outside the sandbox and all tests passed. After that run I added one line to `test/overnight.test.ts` to fix a type error, then reran that file (19/19) and the typecheck.