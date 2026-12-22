Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–4 are done. This is step 5: fixes from the first live
run. In that run Tirion exited 1 in under a second on every attempt with
`{"outcome":{"status":"failed"},"model_steps":0,"error":"Choose primary credentials in this Provider profile's Authentication settings"}`
because the child process did not get the provider settings. The crew counted that as three failed
fixes and gave the item up, and the log only said `Tirion failed (exit 1): outcome: failed`.
Plan briefly, then build:

1. **`tirion.env` in config.** `nightcrew.config.json` now has
   `"tirion": { ..., "env": { "TIRION_BUILD_PROVIDER_PROFILE": "claude_code", "TIRION_BUILD_BASE_MODEL": "claude-sonnet-5-6" } }`.
   Validate it in `config.ts` (optional object of string values, default `{}`) and merge it into the
   environment `runTirion` gives Tirion (on top of `childEnv`). Update SPEC section 2 and 5.5.
2. **Infrastructure failures are not failed fixes.** Extend `parseTirionResult` to return
   `error` (the result's `error` string) and `modelSteps` (`model_steps`). In the fix step, when Tirion
   failed AND (`modelSteps === 0` OR the process could not start OR it timed out with no diff), throw
   an error `Tirion could not run: <error>` instead of returning a business failure. The attempt is
   not used up, the checkpoint stays, the cycle logs `item_error` and moves on, and the item resumes
   later. Do not increment `counters.tirionCalls` for such a run (decrement if already counted).
   A Tirion run that did work (model steps > 0) but made no acceptable change is still a normal
   failed attempt.
3. **Say why.** Every Tirion failure reason and log line includes the Tirion `error` text (first 300
   chars) when there is one. `tirion_done` logs `modelSteps` and `durationMs` too.
4. **Stop early on a broken setup.** If three items in a row fail with "Tirion could not run" in the
   same cycle, `runCycle` stops the cycle and logs `tirion_unavailable` (error level) with the last
   error, instead of trying every item.

Tests for all four. Then run `npm test` and `npm run typecheck`, fix everything, and finish with a
short summary.
