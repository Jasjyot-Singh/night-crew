Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–12 are done. Tonight's run starts soon. This is step 13:
pacing and push robustness for the 8-hour run. Plan briefly, then build:

1. **Items per cycle**: add `loop.itemsPerCycle` to the config (default 2, must be ≥ 1) and pass it
   as the cycle's `limit` in `runNight`, so the work is spread over the night instead of all
   happening in the first hour (kinder to the Claude subscription's usage windows too). A resumed
   (unfinished) item always counts inside the limit and runs first. Set it to 2 in
   `nightcrew.config.json`. Test it.
2. **Log push robustness**: if `git push` is rejected because the remote moved on
   (non-fast-forward), run `git pull --rebase --autostash` once and push again; if that fails, run
   `git rebase --abort` when a rebase is in progress, log `log_push_failed`, and leave the commit
   for the next push. Test with a fake runner.
3. **Heartbeat detail**: heartbeats include `nextCycleAt` and `queued` (items left) so the log
   shows the crew waiting on purpose between cycles.

Then run `npm test` and `npm run typecheck`, fix everything, and finish with a short summary.
