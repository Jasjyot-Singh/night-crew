Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–14 are done. This is step 15: **redesign the dashboard**
(`src/dashboard/page.html`, plus data in `src/dashboard/data.ts`) into a clean, spacious, modern
admin-dashboard look. Keep the server, routes, export and all existing behaviour. No new
dependencies, no CDN, no external fonts: hand-written inline SVG charts and vanilla JS. Every string
from data goes in with `textContent` (never `innerHTML` with data). Plan briefly, then build.

## Look (light theme, navy + orange)
- Page background `#f4f5fa`; cards white, radius 16px, padding 24px, soft shadow
  `0 1px 2px rgba(16,24,40,.04), 0 4px 16px rgba(16,24,40,.06)`, 24px gaps. Generous whitespace.
- **Left sidebar** 232px, navy `#1c1f4a`, white/`#a9acd6` text: logo "🌙 Night Crew" with an orange
  square badge; nav links that scroll to sections (Overview, Activity, Pull requests, Memory,
  Timeline) with the active one highlighted (orange left bar, lighter background); at the bottom a
  small "Shift" card (status dot + Running/Paused/Ended, ends at) and links to the target repo and
  its SonarQube project.
- Brand accent orange `#f47230` (buttons, active nav, highlights). Text `#1d2033`, secondary
  `#6b7085`, borders `#eceef5`. Font: `Inter, "Segoe UI", system-ui, sans-serif`; numbers use
  `font-variant-numeric: tabular-nums`. Title 24px/600, card titles 15px/600, KPI numbers 28px/700.
- **Chart colours** (validated categorical slots, use in this fixed order, never cycled):
  1 `#257de0` blue, 2 `#f47230` orange, 3 `#00b894` aqua, 4 `#f2a600` yellow, 5 `#ee7fac`
  magenta. Status colours only for state, always with a label: good `#12b76a`, warning `#f79009`,
  critical `#f04438`. Text never takes a series colour.
- Responsive: 2-column card rows collapse to one column under 1100px; sidebar becomes a top bar
  under 800px. Must look good at 1440×900 and 1280×720 (page may scroll vertically).

## Layout (top to bottom)
1. **Top bar**: "Night shift" title + subtitle ("Fixing SonarQube issues with Tirion while you
   sleep"), right side: status pill (Running green / Paused amber / Ended grey / Stopped red), "last
   updated hh:mm:ss", heartbeat dot (green alive, red stale = older than 2× interval).
2. **KPI row** (4 cards, icon in a tinted circle, small trend line under the number):
   PRs ready (sub: "+N in the last hour"), Hours unattended (sub: "of H planned", with a thin
   progress meter), First-attempt gate pass rate % (sub: "N retries fixed by Tirion"), Average
   Trust Score (sub: "N high · N medium · N low").
3. **Row (2/3 + 1/3)**:
   - **"PRs ready over the shift"**: line chart (2px line, slot 1, light area fill at 10% opacity)
     of the cumulative number of ready PRs over time, x = shift time (hour ticks), y = count. Thin
     recessive grid, axis labels in secondary text. **Restart markers**: dashed vertical lines with a
     small "restart" label at each `restart_detected`/`shift_resumed`. **Hover**: a crosshair and a
     tooltip (time, ready count, the PR that became ready). Hit area larger than the line.
   - **"Now working on"**: the item in progress (rule name, file) and a vertical 6-step stepper
     (select → prepare → fix → test → gate → handover): done steps with a check in orange, the
     current one pulsing, later ones grey; attempt number; time in the current step. When idle:
     "Waiting for the next cycle at hh:mm" and items left in the queue.
4. **Row (2/3 + 1/3)**:
   - **"Night activity"**: stacked bars per hour of the shift: passed attempts (slot 1) and failed
     attempts (slot 2), 4px rounded top, 2px white gap between segments, legend above + direct
     labels on the latest bar; tooltip per segment (hour, passed, failed).
   - **"Budgets & status"**: meter list (name, bar, figure): Tirion calls `n / budget`, PRs opened
     `n / budget`, Hours `n / planned`; under it a **segmented bar** of item status (ready, merged,
     gave up, rejected, queued in slots 1–5) with a legend listing each part's count.
5. **Pull requests** card (full width), like an order table: filter chips (All, Ready, Merged,
   Rejected, Gave up) in one row above; columns PR #, Rule (name + key), File, Attempts, Trust
   (badge: ≥80 green "high", ≥60 amber "medium", else red "low", "—" when none), Status pill, Gate
   (OK / ERROR text), and a "Review →" link to the PR. Sorted by trust score, highest first. Row hover
   highlight, 56px rows, sticky header, scrolls inside the card after 8 rows.
6. **Row (1/2 + 1/2)**:
   - **Heartbeat & restarts**: one tick per heartbeat over the shift (gaps stand out), "longest gap
     N min", and the list of restarts/resumes ("resumed at step 3/6 (fix)").
   - **Shift Memory**: per rule, a meter list with a small stacked bar of successes (slot 1) /
     failures (slot 2) / rejections (slot 5) and the counts; a one-line note "Rules with 2+
     failures go to the back of the queue; rejected rules are skipped".
7. **Timeline** (full width): newest first, an icon per kind (✅ ready, 🔁 retry/attempt_failed,
   ⚡ restart/resume, 🤖 Tirion done, ⚠️ warn/error coloured), time, short human sentence, item.
   Scrolls inside its card; max 60 entries.
Every chart has a "Table" toggle that shows its numbers as a small table (accessibility), and an
`aria-label`. Empty states are friendly ("No PRs yet - the first cycle starts at hh:mm").

## Data (`data.ts`)
Add what the charts need, computed from all events of the shift (not only the last 200):
`readySeries` (time + cumulative count + item + pr for each `item_ready`), `activityByHour`
(passed/failed attempts per shift hour from `item_ready`/`attempt_failed`), `restarts` (times),
`kpis` (ready in last hour, first-attempt pass rate, retries fixed, average trust, trust counts),
`current` (item, step index, step start time, attempt), `nextCycleAt` and `queued` from the last
heartbeat. Test the new fields with fixtures; keep existing tests passing; add a test that the
page script renders the PR table and the line chart into a stand-in DOM without throwing.

Update `docs/SPEC.md`. Then run `npm test` and `npm run typecheck`, fix everything, and finish with a
short summary.
