All seven review fixes are in. `npm test` passes (385/385) and `npm run typecheck` is clean. I ran the final tests outside the sandbox, because inside it Git's `sh.exe` can't start and the `git.test.ts` tests fail. I haven't looked at the page in a real browser, so the spacing and card heights still need a screenshot check.

1. **Queued count:** it now comes from the last heartbeat, else from the last `cycle_done`.
2. **Idle "Now working on":** it shows the grey stepper, the next cycle time or "The shift is over", items left, next up and last finished.
3. **Timeline:** events read as plain sentences with your icons, and `step` and `checkpoint` are gone. The sentences live in a new file, `src/dashboard/sentences.ts`.
4. **Restart list:** same sentences, with local `hh:mm:ss` times.
5. **Line chart:** the axis runs from shift start to now, or to the shift's end once it's over, so the line reaches the right edge.
6. **Spacing:** KPI cards are about 170px with a shaded sparkline; budgets have the two-column legend and the Trust mix bar.
7. **Table buttons:** small, secondary style, top-right.

Choices I made where the request left room:
- **Next up:** the old logs only hold queue counts, so `triage.ts` now also logs the first 10 queued items. On your current dry-run data the list stays hidden until a new triage runs, unless the ledger has queued items.
- **Failed attempts:** the last allowed attempt says "no attempts left" instead of "sent back to Tirion".
- **Chart ticks:** they count from the shift start, not from round clock times.
- **Trust mix:** it counts the PRs that became ready this shift, like the KPI card.

I updated a few existing test assertions and `docs/SPEC.md` where your changes altered behaviour: the hidden `step` events, the new wording and the extra triage field.