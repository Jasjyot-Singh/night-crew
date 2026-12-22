Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–13 are done and a 30-minute live dry run passed (4 PRs,
a real gate failure fixed on retry, a hard kill resumed by `scripts/night.ps1`). This is step 14, one
fix found in review:

With `loop.itemsPerCycle` = 2, the "3 Tirion-unavailable failures in a row" rule in
`src/loop/nightly.ts` can never fire, because the counter starts again in every cycle. Make the
count carry across cycles for the whole process (keep it in the night's state, passed through
`CycleDeps`, not a module global): a successful Tirion run resets it; at 3 in a row log
`tirion_unavailable` (and the alert goes out) once, then stay quiet until a run succeeds again,
while every cycle keeps trying (a Claude subscription limit or outage usually clears by itself).
Add `consecutiveUnavailable` to the heartbeat data while it is above 0. Test across two and three
cycles, the reset, and that the alert is logged once.

Then run `npm test` and `npm run typecheck`, fix everything, and finish with a short summary.
