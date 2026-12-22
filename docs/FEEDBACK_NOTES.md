# Feedback notes: Omega, Tirion and SonarQube Cloud

These notes come from building Night Crew. Each item says what happened and what would have helped. They are the raw material for the Night Shift feedback form.

## Omega (`@future-agi/omega-core`, `-sdk`, `-memory` 1.9.0)

**What worked well**
- Checkpointed workflows (`defineWorkflow` + `toolStep` + `AgentWorkflowRunner`) were the backbone of crash safety. We killed the process inside each of the 6 steps (and once for real during the official run, mid-fix). `runner.resume` picked up at the right step every time, with no repeated Tirion call and no duplicate PR. Evidence is in [M3-DRILLS.md](M3-DRILLS.md).
- Superstep checkpoints with `phase: after_superstep` / `finished` made the run log easy to reason about.

**Friction**
- **`FileMemoryStore` fails on Windows without Developer Mode.** It creates symlinks, and Windows returns `EPERM` unless Developer Mode is on or the process is elevated. We fell back to a JSON file (`state/memory.fallback.json`) that migrates into the real store once symlinks work. *Suggestion:* fall back to a copy or junction on Windows, or document the requirement and throw a clear error.
- **Memory scopes are only listed in the source.** The valid scopes are global, org, workspace, agent, user and session, and we found them by trial and error. Search also needs an explicit `scopes` array; without one it quietly returns nothing. *Suggestion:* a short scopes table in the README, and an error or warning for a search with no scopes.
- A complete small example that resumes a workflow after a hard kill would save new users time. We had to build our own drill harness (`NIGHTCREW_DRILL_HOLD`).

## Tirion (Sonar's coding agent)

**What worked well**
- Headless mode with the `claude_code` provider let us drive Tirion from a script on an existing Claude Pro plan. It wrote all of Night Crew's product code across 19 prompted sessions ([prompts/](../prompts)).
- It fixes a single SonarQube issue well from a short, scoped prompt. When the gate failed, it used the findings we fed back to fix the issue on the second attempt (PR #7 on the target repo).

**Friction**
- One run ended with `provider stream failed: Claude Code stopped before it answered`, and the same prompt worked on retry. A built-in retry, or an exit code that separates transient failures from real ones, would help unattended use.
- A telemetry sender process (`__tirion_telemetry_sender`) outlives the session. Our leftover-process check flagged it as an orphan until we added it to an allowlist. Naming it in the docs would help.

## SonarQube Cloud

**What worked well**
- The quality gate on new code is an excellent "is this fix safe?" oracle for an agent: a pass with 0 new issues is a clear, objective handover rule.
- `api/issues/search` with `additionalFields=_all` returns taint flows, which made security findings easy to hand to an agent.

**Friction**
- **Rule S8707 (path traversal) does not count custom containment checks as sanitizers.** A `within(root, path)` check using `path.resolve` plus a prefix test still left three vulnerabilities open. We fixed it by accepting only a plain file name, matched against an allowlist pattern. *Suggestion:* document which sanitizers the taint engine recognises.
- Switching from automatic analysis to CI-based analysis (needed for coverage) means turning off autoscan first. The error message when both are on could point to that setting.
