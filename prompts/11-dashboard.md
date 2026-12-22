Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–10 are done. This is step 11: a live dashboard for the
night shift (judges see it in the demo). Plan briefly, then build. No new dependencies: use
`node:http` and one self-contained HTML page (inline CSS and JS, no CDN, no external fonts).

1. **`src/dashboard/data.ts`**: `dashboardData({ ledger, events, shift, memoryStats, now })` returns
   one JSON object: shift (started, ends, hours unattended so far, paused/stopped), counters
   (Tirion calls vs budget, PRs vs budget), status counts, the item and step in progress, items
   (rule, file, status, attempts, trust score/level, PR number and url, last reason), the last 200
   non-heartbeat events (time, agent, event, item, step, message), heartbeats as a list of times,
   restarts/resumes, and per-rule memory stats. Reuse `readEvents` from the reporter. Pure and
   tested with fixtures.
2. **`src/dashboard/server.ts`** + CLI `dashboard [--port 4321]`: serves `GET /` (the page) and
   `GET /api/state` (the JSON, read fresh from `state/` and `runs/` on every request, no caching).
   Bind to `127.0.0.1` only. Unknown paths → 404. Never crash on a half-written file: fall back to
   the last good read. `dashboard --export <file>` writes a static snapshot (page with the JSON
   embedded) for the README and the demo.
3. **The page** (`src/dashboard/page.html`, loaded at start): dark "night shift" look, clean and
   readable at 1280×720 for a screen recording. Polls `/api/state` every 5 s. Sections:
   - header: "🌙 Night Crew" + shift clock (hours unattended, ends at), a green/red heartbeat dot
     (red if the last heartbeat is older than 2× the heartbeat interval), paused badge;
   - counters as tiles (ready, in progress, gave up, merged/rejected, Tirion calls/budget);
   - "Now": the item in progress with a 6-step progress bar (select → prepare → fix → test → gate →
     handover), the current step highlighted;
   - PR cards: rule, file, trust score badge coloured by level, attempts, link to the PR;
   - a heartbeat strip (one tick per heartbeat over the shift; gaps stand out) and the restarts;
   - the event timeline (newest first, warn/error coloured);
   - Shift Memory: per rule successes / failures / rejections.
   Escape every string that comes from data before putting it in the DOM (use `textContent`).
4. Test the data shaping, the server routes (start on port 0, fetch `/`, `/api/state`, a 404, and a
   half-written ledger) and the export.

Update `docs/SPEC.md` and the CLI usage text. Then run `npm test` and `npm run typecheck`, fix
everything, and finish with a short summary.
