All four fixes are in. Typecheck passes and all 156 tests pass. The tests had to run outside the sandbox: inside it, the 8 `test/git.test.ts` tests fail because git can't start its helper for the local test remote. I didn't run anything against real SonarQube Cloud or GitHub.

1. **Non-draft PRs:** `publish` now opens a normal PR titled `[verifying]` with the `night-crew:verifying` label. After a passed gate, `handover` renames it and swaps the label to `night-crew`. I added `updatePullRequest` and `removeLabel` (a 404 is ignored).
2. **Gate timeout:** the gate step now throws `quality gate still pending after N min`, and the next run resumes at the gate without using up the attempt. `runCycle` logs `item_error` as a warning and moves on.
3. **Triage preview:** `scout` now prints the queued count, the first 15 ids and the skip reasons with counts. Without a clone, it says nothing is treated as recently changed.
4. **Receipt:** it has all the fields you listed and now lives in `src/workflow/receipt.ts`.

I updated `docs/SPEC.md` sections 5.3, 6.4 and 7, plus small matching edits in sections 1 and 8.

Choices I made where the request left room:
- **Existing PRs:** when `publish` finds an open PR, it resets the `[verifying]` title and label. It also marks a draft ready there rather than in `handover`, because otherwise SonarQube would never analyse it.
- **Step trail:** resume events are now written to `checkpoints.jsonl`. A new attempt keeps that file, so the receipt covers all of the item's attempts.
- **Test summary:** the line is the existing one (e.g. `tests passed`), not test counts parsed from the output.
- **Receipt details:** "section 8 of the product idea" isn't in the repo (SPEC section 8 is the loop), so I followed your list.