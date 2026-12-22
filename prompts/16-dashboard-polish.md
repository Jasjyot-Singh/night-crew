Read `docs/SPEC.md` and `AGENTS.md`. Step 15 redesigned the dashboard; I rendered it with the real
dry-run data and reviewed the screenshot. This is step 16: fix what the review found. Keep the look,
colours, layout order and all tests; no new dependencies; data into the DOM only via `textContent`.

1. **Status bar bug**: "Queued 0" while 24 items are left. Take queued from the last heartbeat's
   `queued` (else the last `cycle_done`: queued − ready − gaveUp). Test it.
2. **"Now working on" when idle** must not be an empty card: always show the 6-step stepper (all
   grey when idle), then "Next cycle at hh:mm" (or "The shift is over"), "N items left in the
   queue", the **next up** list (the next 3 queued items: rule short name + file, from the last
   `triage_done`/queue data; add it to `data.ts` if missing) and "Last finished: PR #n, hh:mm".
3. **Timeline in plain English**: drop `step` and `checkpoint` events entirely (the Now card shows
   steps). Write a human sentence per kind: `cycle_done` → "Cycle finished: 2 ready, 0 gave up, 24
   left"; `scout_done` → "Scout found 89 open SonarQube issues"; `triage_done` → "Triage queued 26
   safe items, skipped 28"; `attempt_failed` → "Attempt 1 failed: quality gate ERROR with 1 new issue
   - sent back to Tirion"; `restart_detected` → "Restart detected - <item> was at <step>";
   `resume` → "Resumed <item> at step 3/6 (fix)"; `shift_resumed` → "Shift resumed after a restart
   (ends hh:mm)"; `tirion_done` → "Tirion finished attempt n in 24 s (3 model steps)"; `item_ready`
   → "PR #10 ready for review"; heartbeats never. Show the item as the rule short name + file, not
   the raw id. Distinct icons: ✅ ready, 🔁 retry, ⚡ restart/resume, 🤖 Tirion, 🔭 scout, 🩺 triage,
   🌙 shift start/end, ⚠️ warn/error. Test the sentences.
4. **Restart list** in the heartbeat card: same human sentences with local `hh:mm:ss` times, no
   `key=value` text, no ISO strings.
5. **Line chart axis**: the x range is exactly shift start → shift end (or now, while running);
   ticks every 15 min for shifts ≤ 1 h, every 30 min ≤ 3 h, else hourly, as local `hh:mm`; y ticks
   integers only. The line ends at the last point (now/end) instead of stopping at the last ready.
6. **Spacing**: KPI cards ~170px tall (number, sub line, sparkline - no empty band); make the
   sparkline 32px high with a faint area. Budgets & status: put the segmented bar's legend in a
   neat 2-column grid with counts right-aligned, and add below it a small "Trust mix" segmented bar
   (high / medium / low in status green / amber / red, each labelled) so the card has no dead space.
   Row 2/3 cards use the same height as their neighbour (align stretch), content top-aligned.
7. The "Table" buttons: small, secondary style, top-right of each card, consistent.

Then run `npm test` and `npm run typecheck`, fix everything, and finish with a short summary.
