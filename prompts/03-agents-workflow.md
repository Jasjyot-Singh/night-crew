Read `docs/SPEC.md` and `AGENTS.md`. Steps 1–2 are done (scaffold, state, integrations); reuse them.
This is step 3: the agents, the crash-safe workflow, the loop and the CLI. Plan briefly, then build:

1. `src/agents/scout.ts` (SPEC 6.1): `scout` and the pure `groupIssues` (chunking + deterministic ids).
2. `src/agents/triage.ts` (SPEC 6.2): pure `triage` with the six rules in order and the queue order.
3. `src/agents/fixer.ts` (SPEC 6.3): `buildFixPrompt`, the pure `checkDiff`, and `fix` (Tirion call,
   diff stats against the attempt start commit, reset on guard failure).
4. `src/agents/gatekeeper.ts` (SPEC 6.4): `runTests`, `publish` (idempotent commit/push/find-or-create
   draft PR), `awaitGate` (poll check runs whose name matches /sonar/i on the head sha, then gate
   status + new PR issues; injectable sleep and clock; timeout → TIMEOUT), and `feedbackFrom`.
5. `src/workflow/issueFlow.ts` (SPEC 7): the 6-step Omega workflow built with `defineWorkflow`,
   `inputStep`, `toolStep`, `outputStep`, `tool`, `ToolRegistry`, `OmegaRuntime`, `ProviderRegistry`
   and `AgentWorkflowRunner` from `@future-agi/omega-core`, saved with the checkpoint saver after every
   superstep and resumed with `runner.resume(workflow, { input }, { checkpoint })`, exactly like
   cookbook recipe 39. The workflow has no agent steps, so the ProviderRegistry can be empty. Business
   failures return `{ ok: true, failed: true, reason, feedback }` and later steps pass through.
   `runItem` handles attempts 1..maxAttempts, feedback between attempts, resume from a saved
   checkpoint (log `resume` with "resumed at step N/6 (<step>)"), budget checks, closing the draft PR
   and `gave_up` after the last failed attempt, and clearing the checkpoint when the item is finished.
   All side effects come through an injected `deps` object so the workflow is testable.
6. `src/loop/nightly.ts` and `src/cli.ts` (SPEC 8): `runCycle`, `runNight` (heartbeat, STOP file,
   SIGINT/SIGTERM handling, hours limit, `restart_detected` on start), and the CLI commands `once`,
   `run`, `scout`, `status`. `src/cli.ts` wires the real dependencies from config + env.
7. Tests: triage rules and ordering; groupIssues; buildFixPrompt (attempt 1 and retry with feedback);
   checkDiff; awaitGate (pending → completed OK, ERROR with new issues, timeout); and the workflow:
   (a) a full happy path with fake deps reaches `ready` and runs every step once;
   (b) a gate failure on attempt 1 then success on attempt 2 passes the feedback into the second
       Tirion prompt;
   (c) crash-safety: run the workflow with a fake `test` tool that throws a simulated crash after
       steps 1–3 completed, then call `runItem` again with working deps — assert it resumes at step 4,
       steps 1–3 are NOT executed again (count calls), and the item ends `ready`.

8. Two hardening changes to the existing integrations (spec updates):
   - **No secrets in child processes.** Add `childEnv(env = process.env)` to `exec.ts`: a copy of the
     environment without `SONAR_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN`, `TELEGRAM_BOT_TOKEN` or any
     variable whose name ends in `_TOKEN`, `_SECRET` or `_KEY`. `runCommand` uses it by default, and
     `runTirion` passes it to the sandbox (keep `inheritEnv: true` but set the profile/sandbox env
     from `childEnv`, so Tirion still sees USERPROFILE/LOCALAPPDATA/APPDATA/PATH but no tokens). Test it.
   - **Expiring GitHub tokens.** The `gh` CLI issues tokens that expire within hours. Make the GitHub
     client take a `getToken()` function instead of a fixed token, and cache the value for at most
     10 minutes; on a 401 response, refresh the token once and retry. Test it.

Then run `npm test` and `npm run typecheck`, fix everything, and finish with a short summary.
