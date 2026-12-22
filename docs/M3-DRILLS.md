# M3 drills: crash safety and retry, proven live (22 Dec 2026)

The raw logs are in [`runs/drills/2026-12-22-m3-drills.log`](../runs/drills/2026-12-22-m3-drills.log)
and the matching `.jsonl`. Both drills ran against the real target repository, the real SonarQube
Cloud project and real Tirion runs on the Claude subscription.

## Retry drill: a failed quality gate goes back to Tirion

Set `NIGHTCREW_DRILL_GATE_FAIL=1` for item `javascript-S3504--examples-route-separation-post-js`.

| Time | What happened |
|---|---|
| 18:00:44 | Attempt 1: Tirion fixed the `var` (3 model steps, 18 s). The drill then added a deliberate `var` line. |
| 18:01:57 | The SonarQube gate returned **ERROR**: `new_maintainability_rating 2 (threshold 1)`, plus 1 new issue at line 14. |
| 18:01:57 | Attempt 2 started, with the gate's findings in Tirion's prompt. |
| 18:02:24 | Tirion removed the line it was told about (4 model steps, 27 s). |
| 18:03:36 | The gate returned **OK** with 0 new issues. The item became ready. |

The result was [PR #4](https://github.com/Jasjyot-Singh/night-crew-target/pull/4): one pull request, two
commits, `prsOpened = 1`. The receipt lists the failed attempt 1, and the final diff is exactly
`var posts` → `const posts`.

## Kill drills: a hard kill inside each of the 6 steps

For item `javascript-S3504--examples-view-locals-user-js`, each drill set
`NIGHTCREW_DRILL_HOLD=<step>:120`, waited for the `drill_hold` log line, and then ran
`Stop-Process -Force` on the crew. That is a hard kill, so no cleanup code runs. A final run
without a hold then had to finish the item.

| Drill | Killed in | On restart |
|---|---|---|
| 1 | select | Started again from step 1. Nothing had been saved yet, so nothing was repeated. |
| 2 | prepare | `restart_detected`, then `resumed at step 2/6 (prepare)` |
| 3 | fix | `resumed at step 3/6 (fix)` |
| 4 | test | `resumed at step 4/6 (test)`. Tirion did **not** run again. |
| 5 | gate | `resumed at step 5/6 (gate)` |
| 6 | handover | `resumed at step 6/6 (handover)`, then ready |

The end state was 1 attempt, 1 Tirion call and 1 pull request
([PR #5](https://github.com/Jasjyot-Singh/night-crew-target/pull/5)), with no duplicate branch or PR. No
crew process or Tirion fix process was left behind. The only Tirion process still running was
its own detached telemetry sender (`__tirion_telemetry_sender`).

Unit tests cover the same promise for every step:
`test/drillFlow.test.ts` ("restart at step N does not repeat steps < N").
