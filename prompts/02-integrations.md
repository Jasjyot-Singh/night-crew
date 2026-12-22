Read `docs/SPEC.md` and `AGENTS.md`. Step 1 (scaffold, types, config, state, exec) is done; reuse it.
This is step 2: the integrations. Plan briefly, then build:

1. `src/integrations/sonar.ts` (SPEC 5.2): `createSonarClient`. Paginate `/api/issues/search`
   until every page is read, map issues to `SonarIssue`, `getRule` with an in-memory cache and
   plain-text description (strip HTML tags, decode the common entities, max 1500 chars),
   `getQualityGate` (404 → status NONE). Retry 429/5xx 3 times with backoff (make the sleep
   injectable so tests are instant). Errors include HTTP status + path, never the token.
2. `src/integrations/github.ts` (SPEC 5.3): `createGitHubClient` plus `resolveGitHubToken(env, run)`
   that uses `GITHUB_TOKEN` or the trimmed stdout of `gh auth token`. Implement every method in the
   spec, including the GraphQL `markPullRequestReadyForReview` mutation and `upsertComment` with
   the hidden marker. Same retry and error rules.
3. `src/integrations/git.ts` (SPEC 5.4): every helper, built on `runCommand` from `exec.ts`.
   `prepareWorktree` must be idempotent (reuse an existing worktree on the branch; else base it on
   the remote branch when it exists; else on `origin/<baseBranch>`). Commits use the Night Crew
   author via `-c user.name=... -c user.email=...`.
4. `src/integrations/tirion.ts` (SPEC 5.5): `runTirion` built on Omega's `CommandSubagentRunner`,
   `createShellSubagentProfile` and `LocalSandbox` from `@future-agi/omega-core` (see the cookbook
   recipe 52 pattern: the task goes to the subagent's stdin). Resolve the Tirion binary from
   `TIRION_PATH`, then config `tirion.command`, then `%LOCALAPPDATA%\Programs\tirion\tirion.exe` on
   Windows, else `tirion`. Export the pure `parseTirionResult(stdout)`: Tirion's `--format result-json`
   prints one JSON object with fields such as `final_text`, `exit_code`, `outcome.status` and
   `usage.turn.estimated_usd_micros` (may be null); return `{ summary, costUsd }` and tolerate missing
   fields or non-JSON text.
5. Tests in `test/` for all four modules. Use a fake `fetchFn` with recorded-looking JSON fixtures
   in `test/fixtures/` (two pages of Sonar issues, a rule, gate OK/ERROR/404, GitHub PR list, check
   runs, comments). For git, create a real temporary repo plus a bare "origin" repo with `git init`
   in a temp dir (local only, no network). For Tirion, test `parseTirionResult` and test `runTirion`
   with an injected fake runner.

Then run `npm test` and `npm run typecheck`, fix everything, and finish with a short summary.
