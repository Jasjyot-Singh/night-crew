Step 11 is built: `node src/cli.ts dashboard [--port 4321]` serves the live page on `127.0.0.1`, and `--export <file>` writes a static snapshot. `npm run typecheck` passes and `npm test` passes (339 of 339).

**Added**
- `src/dashboard/data.ts`, `server.ts` and `page.html`, with no new dependencies.
- The CLI command, usage text and an `npm run dashboard` script.
- A new section 13 in `docs/SPEC.md`.
- Tests for the data shaping, server routes, half-written files, export and port option.

**Not checked visually:** I haven't seen the page at 1280×720, because the run's permissions refused the headless Edge screenshot. The tests run the page script against a stand-in DOM, which doesn't check layout, so open it once before recording. An export from your current state succeeded and is at `workspace/dashboard-check/snap.html`.

**Test run:** inside the sandbox, the 9 tests in `test/git.test.ts` failed. The whole suite passed when run outside it.

**Choices I made where the spec was open**
- `dashboardData` also takes `budgets`, `heartbeatMinutes`, `paused` and `stopped`, because the listed inputs can't supply them.
- Events are read from the start of the shift in `state/shift.json`. Without one, it uses the same window as the morning report.
- The heartbeat dot is red when there is no heartbeat yet, such as in the first 5 minutes of a shift.
- Shift Memory lists the rules in the ledger, plus allowed rules that already have a record.
- I exported `levelOf` from `trust.ts` so the trust badge colours use the same thresholds as the PR receipts.

`docs/tirion-sessions/11-dashboard.log` shows as untracked; I didn't write it.