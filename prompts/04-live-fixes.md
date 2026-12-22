Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–3 are done. This is step 4: fixes found while testing
against the real SonarQube Cloud and GitHub. Plan briefly, then build:

1. **SonarQube Cloud does not analyse draft pull requests** (verified live: a draft PR got no
   analysis for 12 minutes; the moment it was marked ready, the `SonarCloud Code Analysis` check
   completed in 45 s). So `publish` must open a normal (non-draft) PR. While it is being verified:
   title `🌙 [verifying] Night Crew: <rule name> in <file>` and label `night-crew:verifying`.
   On a passed gate, `handover` renames the title to `🌙 Night Crew: <rule name> in <file>`, removes
   the `night-crew:verifying` label and adds `night-crew`. Add `updatePullRequest(number, { title })`
   and `removeLabel(number, label)` to the GitHub client (a 404 on removeLabel is fine). Keep
   `markReadyForReview` only as a fallback when a found PR is still a draft. Update the spec text in
   `docs/SPEC.md` sections 5.3, 6.4 and 7 to match.
2. **A gate timeout is not a failed fix.** When `awaitGate` returns `TIMEOUT`, the gate step must
   throw an error (`quality gate still pending after N min`) instead of returning a business
   failure, so the attempt is not used up: the workflow ends `failed` with a checkpoint, and the next
   `runItem` call resumes at the gate step (publish is idempotent, so it only polls again). In
   `runCycle`, catch an error from `runItem`, log it as `item_error` (warn) and continue with the next
   item; the item is resumed in a later cycle. Test both.
3. **Triage preview.** `node src/cli.ts scout` also prints the triage result: how many work items
   would be queued, the first 15 queued ids with their issue counts, and the skipped items grouped by
   reason with counts. (Use a real `isRecentlyChanged` from git only when the clone exists; otherwise
   treat nothing as recently changed and say so.)
4. **Receipt.** Make the PR receipt comment richer (SPEC section 8 of the product idea): rule key and
   name, file, each issue line + message, attempt number, test summary line, gate status with a link
   `https://sonarcloud.io/summary/new_code?id=<projectKey>&pullRequest=<n>`, number of new issues,
   diff stats (+/− lines), Tirion cost when known, and the step trail from `checkpoints.jsonl`
   (step names with times) including any `resume` events for the item. Keep the hidden marker.

Then run `npm test` and `npm run typecheck`, fix everything, and finish with a short summary.
