Step 15 is built: the dashboard now has the light navy and orange layout you described, with the sidebar, four KPI cards, hand-written SVG charts, the PR table, heartbeat strip, Shift Memory and timeline. `docs/SPEC.md` is updated, and the server routes and export work as before.

**Checks:** `npm run typecheck` passes. All 366 tests passed in a full run, with the 9 `git.test.ts` tests run outside the sandbox because it blocks Git's `sh.exe`. After a final two-line click fix, I reran typecheck and the two dashboard test files (19 passed).

**Not checked visually:** the screenshot needed to run outside the sandbox and was refused. I haven't seen the layout at 1440×900 or 1280×720, or tried the responsive widths and hover tooltips. Please run `npm run dashboard` and look before relying on it.

**Changes beyond the two dashboard files:**
- `server.ts` now passes the target repo and SonarQube project links to the page.
- The page test's stand-in DOM moved to `test/fakeDom.ts`, and it now records child elements.

**Choices I made where the spec left room:**
- **Rule names:** Night Crew doesn't store SonarQube's rule titles, so `data.ts` has a short name of my own for each allowed rule. Other rules show their key.
- **Gate column:** it shows `OK` once a PR is ready, `ERROR` if the last failure was the quality gate, and `—` otherwise.
- **KPIs:** pass rate and average Trust Score cover only this shift's items.
- **Trend lines:** the Hours card shows attempts per hour. The small trend lines have no Table toggle; their numbers are in the `aria-label`.
- **Old "PR cards":** the table replaces them and still shows each item's last failure reason under the file name.
- **Page height:** the page now scrolls vertically, so I removed the old "fits 1280×720 without scrolling" line from the spec.

Run on their own, both checks pass: `npm run typecheck` exits 0, and the two dashboard test files pass 19 of 19. The summary above is unchanged, including that the layout still hasn't been checked visually.