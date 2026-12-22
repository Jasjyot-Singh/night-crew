# Night Crew — engineering spec

Night Crew is a team of agents, running on **Omega** (`@future-agi/omega-core`), that fixes safe
SonarQube issues in a target GitHub repository overnight. Every code change is written by **Tirion**
(Sonar's coding agent, run headlessly), checked by the target's tests, and only becomes a
ready-for-review pull request after the **SonarQube quality gate** passes on that PR.

This file is the source of truth for the implementation. Build exactly this.

## 0. Ground rules for the code

- Node.js 22.18+ running TypeScript **directly** (`node src/cli.ts`): use only erasable TypeScript
  syntax (no `enum`, no `namespace`, no parameter properties). `tsconfig.json` sets
  `"erasableSyntaxOnly": true, "allowImportingTsExtensions": true, "noEmit": true, "strict": true,
  "module": "nodenext", "target": "es2023"`. Import local files with the `.ts` extension.
- ESM only (`"type": "module"`).
- No runtime dependencies beyond `@future-agi/omega-core`, `@future-agi/omega-sdk`,
  `@future-agi/omega-memory`. Use the built-in `fetch`, `node:child_process`, `node:fs`.
  Load `.env` with `process.loadEnvFile()` when the file exists. Dev dependencies: `vitest`,
  `@vitest/coverage-v8`, `typescript`, `@types/node`.
- Never install anything from the `@omega` scope.
- Keep functions small (SonarQube cognitive complexity ≤ 15), no unused code, no `any` where a type
  is easy, no swallowed errors (log them). Code must pass the SonarQube "Sonar way" quality gate.
- Every module has Vitest unit tests in `test/` using fakes or recorded JSON fixtures. No test calls
  the network, Tirion, git remotes or GitHub.
- Windows and Linux must both work: build paths with `node:path`, spawn processes with an args
  array; when a command string from config must run (e.g. `npm test`), spawn it with `shell: true`.

## 1. Layout

```
src/
  cli.ts                  # entry: `run`, `once`, `scout`, `status`, `report`, `notify-test`, `bot`, `dashboard`
  config.ts               # load + validate nightcrew.config.json and env
  types.ts                # shared types (Issue, WorkItem, LedgerEntry, StepResult, ...)
  state/logger.ts         # runs/<date>.jsonl + runs/<date>.log + heartbeat
  state/ledger.ts         # state/ledger.json, atomic writes
  state/checkpoints.ts    # Omega checkpoint saver + loader per work item
  integrations/exec.ts    # runCommand(cmd, args, opts) -> {code, stdout, stderr, durationMs}
  integrations/sonar.ts   # SonarQube Cloud Web API client
  integrations/github.ts  # GitHub REST/GraphQL client
  integrations/git.ts     # git worktree/branch/commit/push/diff helpers
  integrations/tirion.ts  # Tirion headless runner (Omega CommandSubagentRunner)
  integrations/telegram.ts # phone messages through the Telegram Bot API
  integrations/telegramBot.ts # the owner's buttons and commands
  state/shift.ts          # state/shift.json
  loop/logPush.ts         # commit and push runs/ and reports/
  agents/scout.ts         # fetch + normalise + group issues
  agents/triage.ts        # safety policy -> work queue + skipped list
  agents/fixer.ts         # prompt building + Tirion call + diff guard
  agents/gatekeeper.ts    # tests, push, PR, gate polling, verdict
  agents/reporter.ts      # morning report
  dashboard/data.ts       # the dashboard's JSON (pure)
  dashboard/server.ts     # local HTTP server and snapshot export
  dashboard/page.html     # the self-contained page
  workflow/issueFlow.ts   # the 6-step Omega workflow for one work item
  workflow/receipt.ts     # the PR receipt comment
  agents/trust.ts         # the Trust Score
  agents/rescore.ts       # recomputes stored Trust Scores
  loop/nightly.ts         # cycles, budgets, STOP file, heartbeat
  loop/alerts.ts          # log events -> phone alerts
test/                     # vitest
runs/                     # logs (committed)
state/                    # ledger + checkpoints (git-ignored)
reports/                  # morning reports, one per local date
workspace/                # target clone + worktrees (git-ignored)
scripts/night.ps1         # Windows supervisor
nightcrew.config.json
```

## 2. Configuration

`nightcrew.config.json` (validated in `config.ts`; a missing or wrong field throws a clear error
naming the field):

```json
{
  "target": {
    "repo": "OWNER/night-crew-target",
    "baseBranch": "main",
    "localPath": "workspace/target",
    "worktreesPath": "workspace/worktrees",
    "installCommand": "npm install --ignore-scripts --no-audit --no-fund",
    "testCommand": "npm test",
    "testTimeoutSec": 300
  },
  "sonar": { "baseUrl": "https://sonarcloud.io", "organization": "ORG", "projectKey": "KEY" },
  "policy": {
    "allowedRules": ["javascript:S3504"],
    "excludedPaths": ["node_modules/", "test/", "benchmarks/", ".github/"],
    "testedPaths": ["lib/", "examples/", "index.js"],
    "maxIssuesPerItem": 10,
    "maxFilesChanged": 1,
    "maxChangedLines": 80,
    "recentChangeHours": 24,
    "ruleRisk": { "javascript:S3504": "medium" },
    "lowRiskPaths": ["examples/"]
  },
  "budgets": { "tirionCallsPerNight": 60, "prsPerNight": 15, "maxAttempts": 3 },
  "loop": { "cycleMinutes": 20, "heartbeatMinutes": 5, "hours": 8, "pushLogsMinutes": 60, "itemsPerCycle": 2 },
  "tirion": { "command": "tirion", "timeoutSec": 900, "extraArgs": [],
    "env": { "TIRION_BUILD_PROVIDER_PROFILE": "claude_code", "TIRION_BUILD_BASE_MODEL": "claude-sonnet-5-6" } }
}
```

`policy.ruleRisk` is optional (default `{}`): a map from rule key to `low`, `medium` or `high`; a
rule not in the map counts as `medium`. `policy.lowRiskPaths` is optional (default
`["examples/"]`): path prefixes of examples and demos. Both are used by the Trust Score only.

`loop.pushLogsMinutes` is optional (default 60; 0 turns log pushes off, see 8.2).

`loop.itemsPerCycle` is optional (default 2, at least 1): the `limit` of each cycle of `run`, so
that the work is spread over the night.

`tirion.env` is optional (default `{}`): an object of string values added to Tirion's environment
(see 5.5), for example its provider settings.

Env (`.env`, never committed): `SONAR_TOKEN`, `SONAR_ORG` (overrides `sonar.organization` when
set), `GITHUB_TOKEN` (optional: when absent, `github.ts` gets a token by running `gh auth token`),
`GH_PATH` (optional path to the `gh` executable),
`TIRION_PATH` (optional override for `tirion.command`),
`TELEGRAM_BOT_TOKEN` and `TELEGRAM_OWNER_CHAT_ID` (optional, see section 10).

## 3. Core types (`src/types.ts`)

```ts
export interface SonarIssue { key: string; rule: string; severity: string; type: string;
  file: string; line?: number; message: string; effort?: string; }   // file = path inside repo
export interface WorkItem { id: string; rule: string; file: string; issues: SonarIssue[];
  branch: string; }  // one item = one rule in one file
export type ItemStatus = "queued" | "in_progress" | "ready" | "merged" | "rejected" | "gave_up" | "skipped";
export interface Attempt { n: number; startedAt: string; endedAt?: string; outcome?: string;
  reason?: string; commit?: string; tirionCostUsd?: number; modelSteps?: number; diff?: DiffStats; }
export interface DiffStats { files: string[]; added: number; removed: number; }
export interface LedgerEntry { id: string; rule: string; file: string; issueKeys: string[];
  status: ItemStatus; branch: string; pr?: number; prUrl?: string; attempts: Attempt[];
  reason?: string; trustScore?: number; trustLevel?: "high" | "medium" | "low"; trustReasons?: string[];
  prDiff?: DiffStats; updatedAt: string; }
```

- `WorkItem.id` = `${ruleSlug}--${fileSlug}` where `ruleSlug` is the rule with `:` replaced by `-`
  (e.g. `javascript-S3504`) and `fileSlug` is the file path with every char outside `[A-Za-z0-9]`
  replaced by `-`, lower-cased, collapsed, max 60 chars. Deterministic: the same rule + file always
  gives the same id.
- `WorkItem.branch` = `nightshift/${id}`.

## 4. State

### 4.1 Logger (`state/logger.ts`)
- `createLogger({ dir = "runs", now = () => new Date() })` returns `log(event)` where `event` is
  `{ agent, event, level?, item?, step?, attempt?, data?, message? }` (`message` is printed as it is
  at the end of the readable line).
- Each call appends one JSON line `{ ts, level, agent, event, item, step, attempt, data, message }` to
  `runs/<YYYY-MM-DD>.jsonl` and one readable line to `runs/<YYYY-MM-DD>.log`, e.g.
  `[2026-12-23 03:12:07] fixer      tirion_done  item=javascript-S3504--lib-router-js step=3/6 attempt=1  Tirion usage: est. $0.04 (subscription, not billed)`.
  The date in the filename is the local date when the process **started** (so a night stays in one
  file).
- `withListener(log, listener)` passes every event on to `listener` after logging it and swallows
  the listener's errors (printing them).
- `startHeartbeat(log, everyMs, statusFn)` logs `heartbeat` with `statusFn()` data on an interval;
  returns a stop function. The interval is `unref()`'d.
- Also echo the readable line to stdout.

### 4.2 Ledger (`state/ledger.ts`)
- `loadLedger(path = "state/ledger.json")` → `{ entries: Record<string, LedgerEntry>, counters:
  { tirionCalls: number, prsOpened: number, night: string } }` (empty when missing).
- `saveLedger(ledger, path)`: write `path.tmp` then `renameSync` (atomic). Create the dir.
- Helpers: `upsertEntry`, `setStatus(ledger, id, status, reason?)`, `startAttempt`, `endAttempt`.
- `resetNightCountersIfNewNight(ledger, now, shiftStart?)`: the counters belong to a shift, and
  `counters.night` holds its key: the shift's `startedAt` (8.1), or the local date when no shift is
  running. They reset only when the key changes, so they survive local midnight and a resume of the
  same shift, and a new shift starts from zero.

### 4.3 Checkpoints (`state/checkpoints.ts`)
- Directory per item: `state/checkpoints/<itemId>/`.
- `checkpointSaver(dir, log)` returns an Omega `onEvent` handler exactly like cookbook 39: on
  `workflow.checkpointed`, write `checkpoint.json` via tmp+rename and append
  `{ phase, superstep, completed, next, at }` to `checkpoints.jsonl`; also `log` a `checkpoint`
  event with the step name of the last completed node.
- `loadCheckpoint(dir)` → saved `{ workflowRunId, checkpoint }` or `undefined`.
- `clearCheckpoint(dir)` removes the directory (called after an item finishes).

## 5. Integrations

### 5.1 exec (`integrations/exec.ts`)
`runCommand(command, args, { cwd, timeoutMs, shell?, input?, env? })` → Promise of
`{ code, stdout, stderr, durationMs, timedOut }`. Never throws on non-zero exit. Kills the process
tree on timeout. Output capped at 1 MB per stream.

### 5.2 SonarQube Cloud (`integrations/sonar.ts`)
`createSonarClient({ baseUrl, token, organization, projectKey, fetchFn = fetch })` with:
- `searchIssues({ pullRequest?, rules?, statuses? })`: GET `/api/issues/search` with
  `componentKeys=<projectKey>`, `organization`, `resolved=false`, `ps=500`, page `p` until all
  pages are read (`paging.total`). Map each issue to `SonarIssue` (`file` = `component` with the
  `"<projectKey>:"` prefix removed). Pass `pullRequest` when given.
- `getRule(key)`: GET `/api/rules/show?key=..&organization=..` → `{ key, name, description }` where
  description is the rule's markdown/HTML stripped to plain text, max 1500 chars. Cache in memory.
- `getQualityGate({ pullRequest })`: GET `/api/qualitygates/project_status?projectKey=..&pullRequest=..`
  → `{ status: "OK" | "ERROR" | "NONE", conditions: [{ metric, status, actual, threshold }] }`.
  A 404 returns `{ status: "NONE", conditions: [] }`.
- Auth header `Authorization: Bearer <token>`. Non-2xx (other than the 404 above) throws an error
  that includes the status and path but never the token. Retry 429/5xx up to 3 times with backoff.

### 5.3 GitHub (`integrations/github.ts`)
`createGitHubClient({ repo: "owner/name", token, fetchFn = fetch })`. Token: `GITHUB_TOKEN` or the
output of `gh auth token`. `resolveGhPath(env, exists)` finds `gh`: `GH_PATH`, then `PATH`, then on
Windows `C:\Program Files\GitHub CLI\gh.exe` and `%LOCALAPPDATA%\Programs\GitHub CLI\gh.exe`; when
none exists it throws `GitHub CLI not found: install it or set GH_PATH / GITHUB_TOKEN`. Methods:
- `findPullRequest(branch)`: GET `/repos/{repo}/pulls?head={owner}:{branch}&state=all` → first PR
  `{ number, url, state, draft, nodeId, headSha, merged }` or `undefined`.
- `createPullRequest({ branch, base, title, body, draft })` (Night Crew passes `draft: false`:
  SonarQube Cloud does not analyse draft pull requests).
- `updatePullRequest(number, { title })`: PATCH `/repos/{repo}/pulls/{number}`.
- `markReadyForReview(nodeId)`: GraphQL `markPullRequestReadyForReview`; only a fallback for a
  found pull request that is still a draft.
- `upsertComment(number, marker, body)`: find an issue comment whose body contains the marker
  (`<!-- nightcrew:<itemId> -->`); PATCH it, else POST a new one. Body always contains the marker.
- `addLabels(number, labels)`, `closePullRequest(number, comment?)`.
- `removeLabel(number, label)`: DELETE `/repos/{repo}/issues/{number}/labels/{label}`; a 404 is fine.
- `listCheckRuns(sha)`: GET `/repos/{repo}/commits/{sha}/check-runs` →
  `[{ name, status, conclusion }]`.
- Base `https://api.github.com`, headers `Authorization: Bearer`, `Accept:
  application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: night-crew`.
  Same error/retry rules as Sonar.

### 5.4 git (`integrations/git.ts`) — all via `runCommand("git", [...])`
- `ensureClone({ repo, localPath, baseBranch })`: clone `https://github.com/{repo}.git` if missing,
  else `git fetch origin` and hard-reset the clone's `baseBranch` to `origin/<baseBranch>`.
- `remoteBranchExists(localPath, branch)`: `git ls-remote --heads origin <branch>`.
- `prepareWorktree({ localPath, worktreesPath, itemId, branch, baseBranch })`: if the worktree dir
  exists and is a valid worktree on `branch`, reuse it. Else if the remote branch exists, create the
  worktree from `origin/<branch>`; else create the branch from `origin/<baseBranch>`. Returns
  `{ dir, baseSha, reused }`.
- `diffStats(dir, baseRef)`: `git diff --numstat <baseRef>` + untracked files → `DiffStats`.
- `changedRanges(dir, baseRef, file)`: the old-side line ranges `{ start, end }` of the hunk headers
  of `git diff -U0 <baseRef> -- <file>`. A pure insertion (`-12,0`) is the line it follows. Output
  without a hunk header gives no range.
- `commitAll(dir, message)`: `git add -A` then `git commit -m` (returns new sha; returns
  `undefined` when nothing to commit).
- `push(dir, branch)`: `git push -u origin <branch>` (never force).
- `headSha(dir)`, `resetHard(dir, ref)`, `removeWorktree(localPath, dir)`.
- `recentlyChanged(localPath, file, hours)`: `git log --since=<hours>.hours -- <file>` non-empty.
- Commits use author `Night Crew <night-crew@users.noreply.github.com>` via `-c user.name -c user.email`.

### 5.5 Tirion (`integrations/tirion.ts`)
Run Tirion as an Omega CLI subagent (cookbook 52 pattern) using `CommandSubagentRunner`,
`createShellSubagentProfile` and `LocalSandbox` from `@future-agi/omega-core`.
- `runTirion({ prompt, cwd, timeoutSec, command, extraArgs, env?, runner? })`:
  profile command = resolved Tirion path; args = `["--prompt", "-", "--format", "result-json",
  "--access", "workspace", "--prompt-permission-mode", "auto-approve-ask", "--timeout",
  String(timeoutSec), "--quiet", ...extraArgs]`; the task (prompt) is written to stdin.
  The sandbox is `new LocalSandbox({ mode: "local", root: cwd, inheritEnv: true })` (Tirion needs
  the user's profile env to find its credentials). Variables that `childEnv` withholds are blanked, its `PATH` (absolute entries only; empty and
  relative ones such as `.` are removed, for every child process) replaces the host's,
  then `env` (config `tirion.env`) is added on top.
- Parse stdout as the `result-json` aggregate when possible; return
  `{ ok, exitCode, summary, costUsd?, error?, modelSteps?, timedOut?, raw, durationMs }`. `ok` =
  exit code 0. `error` and `modelSteps` are the result's `error` and `model_steps`. `timedOut` is set
  when the run was killed or lasted at least `timeoutSec`. Never throw on a failed run; throw
  `TirionStartError` only when the binary cannot be started.
- Exported pure helper `parseTirionResult(stdout)` (unit-tested with fixtures) that tolerates
  unknown shapes: looks for a final answer text and a total cost number if present.

## 6. Agents

### 6.1 Scout (`agents/scout.ts`)
`scout({ sonar, log })` → `SonarIssue[]` of open issues for the project's main branch;
`groupIssues(issues, maxPerItem)` → `WorkItem[]` (group by rule + file; split groups larger than
`maxPerItem` into chunks; chunk ids get `--part2`, `--part3`…). Logs `scout_done` with counts by rule.

### 6.2 Triage (`agents/triage.ts`)
`triage({ items, policy, ledger, isRecentlyChanged, memoryAdvice? })` → `{ queue: WorkItem[],
skipped: { item, reason }[] }`. Pure apart from the injected `isRecentlyChanged(file)`.
Rules, in order (first failing rule is the reason):
1. ledger entry already `ready`, `merged`, `rejected` or `gave_up` → not queued and not reported
   (done before).
2. rule not in `allowedRules` → `rule not on the safe allowlist`.
3. file under an `excludedPaths` prefix → `excluded path`.
4. file not under any `testedPaths` prefix → `no tests cover this file`.
5. `isRecentlyChanged(file)` → `changed in the last N hours`.
6. `memoryAdvice?.(item)` returns `{ skip }` → that reason (see section 12).
Queue order: items with an `in_progress` ledger entry first (resume), then items the advice did not
`downgrade`, then fewer issues first, then by file path. Logs `triage_done` with queued/skipped counts.

### 6.3 Fixer (`agents/fixer.ts`)
- `buildFixPrompt({ item, rule, attempt, feedback? })` returns the Tirion task text:
  - Role line: you are fixing SonarQube issues in this repository.
  - The rule key, name and plain-text description.
  - The file and each issue: `line N: message`.
  - Up to 2 earlier successful fixes of the rule from Shift Memory, newest first, under
    "Earlier accepted fixes of this rule:".
  - Hard constraints: change ONLY `<file>`; make the smallest change that resolves exactly these
    issues; keep behaviour identical; do not reformat unrelated lines; do not add dependencies; do
    not run git commands (no commit/push/branch); you may run the test command `<testCommand>` to
    check your change.
  - On attempt > 1: "Your previous attempt failed:" followed by `feedback` (test failure tail or
    the new SonarQube issues with line + message), and an instruction to fix the original issues
    without causing that failure.
  - End with: "When done, reply with one short sentence describing the change."
- `fix({ item, worktree, attempt, feedback, deps })`: calls `runTirion`, then `diffStats` against
  the attempt's start commit. Diff guard (pure, exported `checkDiff(diff, item, policy)`):
  fail when no file changed (`no change made`), when a file other than `item.file` changed
  (`changed files outside scope: …`), or when added+removed > `maxChangedLines`
  (`diff too large`), or when an issue with a line number has no changed range within 3 lines of it
  (`change does not touch flagged line(s): <lines>`; issues without a line number are skipped). The
  ranges come from `changedRanges` against the merge base with `origin/<baseBranch>`, whose line
  numbers are the ones SonarQube reported, so that a retry on top of an earlier commit counts that
  commit's changes too. On guard failure, `resetHard` the worktree to the start commit.
  Returns `{ ok, reason?, diff, tirion }`. A Tirion failure reason carries the first 300 chars of
  Tirion's `error` when there is one, else its summary.

### 6.4 Gatekeeper (`agents/gatekeeper.ts`)
- `runTests(worktree, target)` → `{ passed, summary, tail }` (`tail` = last 60 lines of output).
- `publish({ item, worktree, attempt })`: commit (message
  `fix(sonar): <rule name> in <file>` + blank line + `Night Crew attempt <n>. Fixes: <issue keys>`),
  push, then find-or-create the PR (**not** a draft: SonarQube Cloud does not analyse drafts) with
  title `🌙 [verifying] Night Crew: <rule name> in <file>`, a short body and the label
  `night-crew:verifying`. A found open PR gets the same title and label, and is marked ready if it
  is still a draft. Idempotent: if the commit already exists on the remote branch and the PR exists,
  reuse them.
- `awaitGate({ pr, sha })`: poll every 20 s (max `gateTimeoutMin` = 20 min) until a check run whose
  name matches `/sonar/i` on `sha` is `completed`; then read `getQualityGate({ pullRequest })` and
  `searchIssues({ pullRequest })` (these are the NEW issues the PR introduced). Verdict:
  `passed` = gate status `OK` and zero new issues. Returns `{ passed, status, newIssues,
  conditions, waitedMs }`. On timeout returns `{ passed: false, status: "TIMEOUT" }` (the gate
  step turns this into an error, see section 7).
- `feedbackFrom(result)`: builds the retry feedback text from test tail or new issues.

## 7. The workflow (`workflow/issueFlow.ts`)

One Omega workflow per work-item attempt, built with `defineWorkflow`, `inputStep`, `toolStep`,
`outputStep` and run by `AgentWorkflowRunner` with the checkpoint saver (cookbook 39). Steps
(tool names are registered in a `ToolRegistry`):

| # | step id | tool | does |
|---|---------|------|------|
| 1 | `select` | `nc_select` | mark ledger `in_progress`, start attempt n, log |
| 2 | `prepare` | `nc_prepare` | worktree + branch (idempotent), record start sha |
| 3 | `fix` | `nc_fix` | Fixer: Tirion + diff guard (skip Tirion if this attempt's commit already exists) |
| 4 | `test` | `nc_test` | Gatekeeper.runTests |
| 5 | `gate` | `nc_gate` | Gatekeeper.publish + awaitGate |
| 6 | `handover` | `nc_handover` | on pass: upsert receipt comment, rename the PR to `🌙 Night Crew: <rule name> in <file>`, remove label `night-crew:verifying`, add `night-crew`, ledger `ready`; on fail: record reason |

- Each tool returns `{ ok: true, ... }` for success. A business failure (Tirion made no change,
  tests failed, gate failed) is NOT a thrown error: the tool returns `{ ok: true, failed: true,
  reason, feedback }` and the later steps see `nodes.<step>.content.failed` and pass straight
  through without doing work (`{ ok: true, skipped: true }`), so the workflow always reaches
  `handover`, which records the attempt outcome. Use `failOnError: false` nowhere; real errors
  (network down) throw and fail the run, leaving a `failed` checkpoint to resume from.
- An infrastructure failure is not a failed fix. When Tirion failed and `modelSteps` is 0, or it
  timed out with no diff, or it could not be started, the `fix` step throws
  `Tirion could not run: <error>`: the attempt is not used up, `counters.tirionCalls` is not
  increased, and the next `runItem` call resumes at the fix step. A run that did work (model steps
  > 0) without an acceptable change is a normal failed attempt.
- `tirion_done` logs `ok`, `modelSteps`, `durationMs` and, when present, `error` (first 300
  chars), with the cost line as its message. The cost is Tirion's estimate: when
  `tirion.env.TIRION_BUILD_PROVIDER_PROFILE` is `claude_code` the line reads
  `Tirion usage: est. $0.04 (subscription, not billed)`, otherwise `Tirion cost: est. $0.04`; an
  unknown cost shows `unknown` in place of `est. $0.04`.
- A gate timeout is not a failed fix: the `gate` step throws `quality gate still pending after N
  min`, so the attempt is not used up. The next `runItem` call resumes at the gate step (publish is
  idempotent, so it only polls again).
- When an attempt ends failed, `handover` logs `attempt_failed` (warn) with `reason` and the first
  line of the feedback.
- The receipt's diff describes the whole pull request: the `gate` step compares the worktree with
  its merge base with `origin/<baseBranch>`. The ledger's attempts keep their own diffs. Its step
  trail has only the running attempt (entries after the last `final`, without `input` and `final`).
  It also shows the Trust Score (section 11); `handover` sets the label `trust:<level>` after
  removing other trust labels and stores `trustScore`, `trustLevel`, `trustReasons` and the pull
  request's diff (`prDiff`) in the ledger entry. The attempt stores Tirion's `modelSteps`.
- The receipt (`workflow/receipt.ts`) keeps the hidden marker and lists: rule key and name, file,
  each issue line and message, attempt number, test summary, gate status linking to
  `https://sonarcloud.io/summary/new_code?id=<projectKey>&pullRequest=<n>`, number of new issues,
  diff stats (+/− lines), the cost line, and the step trail from `checkpoints.jsonl`
  (step names with times, including `resume` events, which are appended to that file, and `handover`
  itself with the time the receipt is written). A new
  attempt drops the saved checkpoint but keeps the trail.
- `runItem(item, deps)`: loops attempts 1..`maxAttempts`. Before each attempt: if a saved
  checkpoint exists for the item, call `runner.resume(workflow, { input }, { checkpoint })` and log
  `resume` with the step it resumes at (e.g. `resumed at step 4/6 (test)`), else `runner.run`.
  After a failed attempt with feedback, start the next attempt with that feedback. After the last
  failed attempt: close the PR (if any) with a comment explaining why, ledger `gave_up`.
  Always clear the checkpoint when an item is finished (`ready` or `gave_up`).
- Budget check before each attempt: if `counters.tirionCalls >= tirionCallsPerNight` stop with
  `budget_reached`.
- Step numbering in logs: `step=N/6`.

## 8. The loop (`loop/nightly.ts`) and CLI (`cli.ts`)

- `runCycle(deps, { limit? })`: ensureClone → install deps once per cycle → scout → triage → for
  each queued item (up to `limit`, and while budgets allow) `runItem`. An error from `runItem` is
  logged as `item_error` (warn) and the next item runs; the failed one is resumed in a later cycle.
  Returns a summary. Items that fail with `Tirion could not run` are counted in a row across cycles
  (the night's state, in `CycleDeps`); a Tirion run that gets to work resets the count. At 3 in a
  row the cycle stops and `tirion_unavailable` (error level) is logged with the last error, once
  per streak. Later cycles still try, and stop at their first such failure without logging it again.
- `runNight(deps, { hours })`: log `shift_start`; start heartbeat; repeat `runCycle`, then sleep
  until the next cycle (`cycleMinutes`). Each cycle's `limit` is `loop.itemsPerCycle`; a resumed
  item counts inside it and runs first. Heartbeats carry `nextCycleAt` and, once a cycle has
  finished, `queued` (items left after it), and `consecutiveUnavailable` while it is above 0. Stop when `hours` elapsed, when a `STOP` file exists in
  the project root (log `stop_requested`, finish the current step), or on SIGINT/SIGTERM (finish
  current step gracefully on the first signal, exit on the second). Log `shift_end` with totals.
- On process start, if the ledger has an `in_progress` entry, log `restart_detected` with the item
  and its last checkpointed step.
- CLI:
  - `node src/cli.ts once [--limit N] [--item <id>]` — one cycle (used for M2 tests).
  - `node src/cli.ts run [--hours H] [--new]` — the night shift (see 8.1).
  - `node src/cli.ts bot` — only the Telegram bot (see 10.2.1). Not next to a `run` or `once`, which
    poll themselves (Telegram allows one poller).
  - `node src/cli.ts scout` — print open issues grouped by rule with counts, then the triage
    preview: number of items that would be queued, the first 15 ids with issue counts, and skipped
    items counted by reason (no changes; without a clone nothing counts as recently changed).
  - `node src/cli.ts status` — print ledger summary.
  - `node src/cli.ts dashboard [--port 4321] [--export <name.html>]` — the live dashboard (section 13).
  - `node src/cli.ts decide <pr> merged|rejected` — record a human decision in Shift Memory.
  - `node src/cli.ts rescore` — recompute the Trust Scores in the local ledger (section 11). Not next
    to a `run` or `once`, which write the ledger too.
- `package.json` scripts: `start` (`node src/cli.ts run`), `once`, `scout`, `status`,
  `test` (`vitest run`), `coverage` (`vitest run --coverage`), `typecheck` (`tsc --noEmit`).

### 8.1 The shift survives restarts (`state/shift.ts`)
`run --hours H` writes `state/shift.json` `{ startedAt, endsAt }`. A later `run` while `endsAt` is
in the future and `startedAt` is less than 16 h ago continues to that same `endsAt` (ignoring
`--hours`) and logs `shift_resumed` instead of `shift_start`. `run --new` forces a new shift.
The budgets (`tirionCallsPerNight`, `prsPerNight`) are counted per shift, keyed by `startedAt`
(4.2); a `once` while the shift is still running spends the same budget.

### 8.2 Logs are pushed during the night (`loop/logPush.ts`)
Proof for the 6-hour rule. Every `loop.pushLogsMinutes` and at shift end (after the report), `run`
commits only `runs/` and `reports/` of this repository (`git add -- runs reports`, then
`git commit -m "chore(runs): night log <local time>" -- runs reports`; a folder without files is
left out, and nothing changed means no commit) and runs `git push`. A push rejected because the
remote moved on is followed once by `git pull --rebase --autostash` and another push; if that
fails, a rebase in progress is aborted and the commit waits for the next push. A failure logs
`log_push_failed` (warn) and never stops the loop.

### 8.3 Windows supervisor (`scripts/night.ps1`)
Keeps the computer awake (`SetThreadExecutionState`), adds the GitHub CLI folder to PATH and runs
`node --env-file=.env src/cli.ts run --hours <H>`. A non-zero exit with no STOP file and the shift
not ended restarts it after 30 s, logged to `runs/supervisor.log`. Parameters: `-Hours`
(default 8), `-New`.

## 9. Drills (`drills.ts`)

Deliberate failures that prove crash-safety and retry on a live run. They are off unless their
environment variable is set, `readDrills(env, log)` reads them once, and every drill that fires logs
an event with `agent: "drill"`. Unknown or malformed `NIGHTCREW_DRILL_*` values are ignored with one
`warn` log.

- `NIGHTCREW_DRILL_HOLD=<step>:<seconds>` (step: `select prepare fix test gate handover`; whole
  seconds): at the start of that step, after its `step` log line, log `drill_hold`
  (`holding <seconds>s at step <n>/6 (<step>) - kill the process now`) and wait. Fires at most once
  per process, so unset it before the restart unless it should hold again.
- `NIGHTCREW_DRILL_GATE_FAIL=1`: on attempt 1 of each item, right after a fix that passed the diff
  guard, append `var nightCrewDrill = "deliberate SonarQube issue"; // Night Crew drill` to the end of
  the fixed file (keeping its line endings), count it in the diff stats and log `drill_injected`.
  Nothing is injected when the fix step is skipped because the attempt's commit already exists.
  The quality gate then fails, and attempt 2 gets the new issues as feedback.

A receipt of an item that needed more than one attempt lists the ended ones under
**Earlier attempts** (`- attempt 1: failed - <reason>`).

## 10. Phone alerts and the morning report

### 10.1 Telegram (`integrations/telegram.ts`)
`createTelegram({ token, chatId, fetch?, sleep?, onError? })` → `{ enabled, send(text, keyboard?),
getUpdates, answerCallback, editMessage }` (the last three serve 10.2.1). `send`
POSTs `{ chat_id, text, disable_web_page_preview: true }` (plain text, trimmed to 4000 characters)
to `https://api.telegram.org/bot<token>/sendMessage`, retries once after `retry_after` (at most
60 s) on HTTP 429, times out after 15 s per request and never throws: it returns `false` and tells
`onError` why, with the token redacted; the CLI logs that as `telegram_failed` (warn). Without both
`TELEGRAM_BOT_TOKEN` and `TELEGRAM_OWNER_CHAT_ID`, `enabled` is false, `send` does nothing and
`run`/`once` log `telegram_disabled` at start.

### 10.2 Alerts (`loop/alerts.ts`)
`alertFor(event)` returns a message starting with `🌙 Night Crew:` for `shift_start`, `shift_end`,
`restart_detected`, `resume`, `item_ready`, `gave_up`, `budget_reached`, `tirion_unavailable`,
`cycle_failed` and `stop_requested`, else `undefined`. `run` and `once` send these, one after the
other; an identical text is not repeated within 10 minutes, and `budget_reached` is sent at most
once per process. The `handover` step logs `item_ready`
with `data: { pr, url }` once the item is `ready`.

The `item_ready` alert has inline buttons: `✅ Approve & merge` (callback `m:<pr>`), `❌ Reject`
(`r:<pr>`) and the link `🔍 Open diff` (`<pr url>/files`). `shift_resumed` is alerted too.

### 10.2.1 Two-way bot (`integrations/telegramBot.ts`)
`run`, `once` and `bot` long-poll `getUpdates` (`timeout` 30 s, `allowed_updates` message and
callback_query) until the command ends. The next offset is saved atomically to
`state/telegram.json` before an update is handled, so nothing is handled twice. The file is read
once, when polling starts; a corrupt or unreadable one logs `bot_offset_reset` (warn) and polling
starts from 0. A failing poll logs
`bot_poll_failed` (warn) and waits 5 s, doubling to 60 s; it never stops the crew.

Only updates from the chat `TELEGRAM_OWNER_CHAT_ID` are handled; others log `bot_ignored` and get
no reply. Every handled command and button logs `bot_command`. The token is never logged.

- Approve: the pull request is in the ledger and open, the entry's status is `ready` (else the answer
  is `Pull request N is not ready (status: X)`), and there is at least one check run on its
  head commit and all of them are `completed` with `success`, `neutral` or `skipped`; else the
  answer is `checks are not green yet`. Then squash-merge that head commit, set the entry `merged`,
  record the decision (`merged`, by `owner`), add `✅ merged` to the message and delete the branch.
- Reject: close the pull request with `Rejected by the owner from Telegram.`, add the label
  `night-crew:rejected`, set the entry `rejected`, record the decision, add `❌ rejected`.
- Every button is answered (`answerCallbackQuery`); for a merged or closed pull request the answer
  says so.
- `/status` (counts by status, items in progress with their step, last heartbeat, shift end, Tirion
  calls against the budget), `/pause` and `/resume` (the file `state/PAUSE`: the item in flight is
  finished, no new one starts, heartbeats say `state=paused`), `/stop` (creates the STOP file),
  `/report` (sends the report now), `/forget <rule>`, `/help`. Unknown text gets the help.

### 10.3 Reporter (`agents/reporter.ts`)
- `readEvents(dir, since)` reads every `runs/*.jsonl` and keeps events at or after `since`;
  malformed lines are skipped. The default `since` is the earliest `shift_start` of the last 16 h,
  else 16 h ago, so a night with restarts is covered whole.
- `buildReport({ ledger, events, now })` → markdown: shift window, hours unattended, heartbeat
  count and longest gap; restarts, resumes and drills; ready PRs; gave-up items; items still queued;
  Tirion calls and summed estimated usage; errors (the last 10). Ready and gave-up items are those
  that finished inside the window.
- CLI: `report [--since ISO] [--send]` writes `reports/<local date>.md` atomically (and sends it);
  `notify-test` sends `🌙 Night Crew: test message` and prints whether it was delivered. `run`
  writes and sends the report at shift end, also after STOP or a first signal; a failure is logged
  as `report_failed` (warn).

## 11. Trust Score (`agents/trust.ts`)

A pure `trustScore(signals, policy)` returns `{ score, level, reasons[], requiredChecks }`: 0–100,
saying how much checking a pull request needs.

**Required checks** give no points: tests passed, quality gate `OK`, and 0 new issues. If one fails,
the score is 0, the level `low`, and each failed check is a reason.

The points come from what varies between pull requests. Each factor gives one reason ending in its
points, e.g. `Rule risk: medium, Number.isNaN does not coerce like isNaN (+10)`.

| factor | points | rule |
|--------|--------|------|
| behaviour risk of the rule (`policy.ruleRisk`) | 0–20 | low 20, medium 10, high 0; not in the map: medium |
| track record | 0–20 | `round(20 * (successes + 1) / (successes + failures + 2))`; 0 if a human ever rejected the rule |
| size of the whole pull request (added + removed) | 0–20 | `round(20 * exp(-lines / 25))`; unknown: 8 |
| attempt | 0–15 | first 15, second 7, later 0 |
| code path | 0–15 | under `policy.lowRiskPaths`: 15, else (production code) 5 |
| Tirion effort (model steps of the attempt) | 0–10 | ≤ 3: 10; ≤ 6: 6; more: 2; unknown: 6 |

Level: `high` ≥ 80, `medium` ≥ 60, else `low`. The receipt shows
`**Trust Score: 90/100 (high)**`, one bullet per reason and a `Required checks:` line.

Risk of each allowed rule in the shipped config:

| rule | risk | why |
|------|------|-----|
| `javascript:S7778` | low | joining consecutive calls keeps their order and arguments |
| `javascript:S6666` | low | spread passes the same arguments as `apply` |
| `javascript:S7765` | low | `includes()` asks the same question as an `indexOf()` comparison |
| `javascript:S7781` | low | `replaceAll()` does what a global `replace()` did |
| `javascript:S6535` | low | a useless escape does not change the string |
| `javascript:S6557` | low | `startsWith()`/`endsWith()` replace an equivalent comparison |
| `javascript:S7780` | low | `String.raw` spells the same characters |
| `javascript:S3504` | medium | `let` and `const` change hoisting and closures |
| `javascript:S7773` | medium | `Number.isNaN` does not coerce like `isNaN` |
| `javascript:S6582` | medium | `a?.b` differs from `a && a.b` on falsy values |
| `javascript:S4138` | medium | `for-of` treats array-likes and holes differently |

`rescore` (`agents/rescore.ts`) scores every ledger entry with a pull request again from stored data
and writes score, level and reasons to the local ledger only. It never calls GitHub (labels and
receipt comments keep the old score) and its output says so. The size is `prDiff`, else the sum of
the committed attempts' diffs (unknown when one has none). The rule track record is the one Shift
Memory has now. `ready`, `merged` and `rejected` entries passed the required checks; any other entry
with a pull request scores 0.

## 12. Shift Memory (`state/memory.ts`)

What Night Crew remembers between shifts, behind the `ShiftMemory` interface, stored with
`@future-agi/omega-memory`'s `FileMemoryStore` at `state/memory.json` (lexical recall, no embedder).
`FileMemoryStore` locks with a symlink; where the system refuses one (Windows without Developer Mode
or administrator rights), the same records go to `state/memory.fallback.json` instead, which is not
encrypted and takes no lock. At the start of a process, when symlinks work and that file exists, its
records are copied into the real store (no duplicates), the file is renamed to
`memory.fallback.migrated-<date>.json` and `memory_migrated` is logged with the count. A failed
migration keeps the fallback. `memory_backend` (`omega-file` or `fallback`) is logged once.

- `recordOutcome({ rule, file, outcome: "passed"|"failed"|"gave_up", reason?, attempt, pr? })` after
  every ended attempt and give-up.
- `recordDecision({ rule, file, pr, decision: "merged"|"rejected", by })`: human decisions.
- `recordExample({ rule, file, before, after })` on success: the first changed hunk, each side at
  most 30 lines.
- `ruleStats(rule)` → `{ successes, failures, rejections }` (`gave_up` is not counted again as a
  failure), `examples(rule, limit)`, `forget(rule?)`, `has("outcome"|"rejected", rule, file)`.
- At the start of `run` and `once` (`state/backfill.ts`): each `ready`/`merged` ledger entry without
  an outcome record gets a `passed` one, each `rejected` entry without a rejection gets a `rejected`
  decision (`by: "backfill"`); `memory_backfilled` is logged with the count.

Uses: triage queues a rule last after ≥ 2 failures with no success and skips it with
`rejected by a human before` after a rejection; the fixer prompt shows earlier fixes; the Trust
Score uses `ruleStats`. A memory error never stops a fix: it logs `memory_failed` (warn) and goes
on as if nothing were known. `decide` is the exception and reports the error.

## 13. Live dashboard (`dashboard/`)

`node src/cli.ts dashboard [--port 4321]` serves a read-only view of the shift on `127.0.0.1` only,
with `node:http` and one self-contained page (inline CSS and JS, nothing loaded from elsewhere).

- `GET /` is `dashboard/page.html` (read at start); `GET /api/state` is the JSON, read fresh from
  `state/`, `runs/` and the `STOP` file on every request. Anything else is a 404. A file that cannot
  be read (for example half-written) is answered with its last good read (empty before the first).
- `dashboard --export <name.html>` writes the page with the JSON embedded to `exports/<name>` in the
  repository (the folder is created and git-ignored); the page then does not poll. The argument is not
  a path: only its `basename` is used, which must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.html$`,
  else the CLI reports an error. It is checked where the command line is parsed.
- Writers (`writeTextAtomic`, `writeJsonAtomic`) get only constant paths, or paths built from
  constants, `safeId` values and file names checked as above.
- `dashboardData({ ledger, events, shift, memoryStats, now, budgets, heartbeatMinutes, paused,
  stopped })` (`dashboard/data.ts`, pure) returns: `shift` (started, ends, hours unattended,
  paused, stopped, ended), `heartbeat` (interval, last, alive), `counters` (Tirion calls and PRs
  with their budgets), `statusCounts`, `current` (the item in progress and its step), `items`,
  `events` (the last 60, newest first, with their level, leaving out `heartbeat`, `checkpoint`,
  `step` and triage `skipped`; `triage_done` has the counts), `skippedLines` (corrupt run-log lines,
  shown above the timeline), `nextUp` (the next 3 unfinished items
  of the `next` list in the last `triage_done`, else the ledger's queued ones), `heartbeats`,
  `restarts` (`restart_detected`, `resume`, `shift_resumed`) and `memory` (successes, failures and
  rejections per rule, for the allowed rules with a record and the rules in the ledger).
- Events are read with `readEvents` since the shift in `state/shift.json` started; without one, as
  for the report. Hours unattended end at `shift_end`, and never pass the planned end or the present
  (a log with a clock that runs ahead adds no hours).
- An item belongs to this shift when its pull request became ready (`item_ready`) at or after the
  shift's start. Items carry `thisShift` and the stored `trustReasons`.
- For the charts, computed from all events of the shift: `readySeries` (time, cumulative count, item,
  PR of each item's first `item_ready`), `activityByHour` (passed `item_ready` and failed
  `attempt_failed` per shift hour), `kpis` (ready in total and in the last hour, first-attempt pass
  rate = items whose first outcome of the shift passed, retries fixed, average Trust Score and counts
  over the items that became ready this shift, and the trend data: `hoursTrend`, `firstTries` per
  pull request and `trustScores` per pull request), `nextCycleAt` and `queued` from the
  last heartbeat (without one, `queued` is the last `cycle_done`'s queued − ready − gaveUp, and it
  is also the queued item status count), and `links` (target repository, SonarQube project). `shift` also has `until` and
  `plannedHours`; `heartbeat` has `longestGapMinutes`; `current` has the rule name, step start time
  and attempt; items have the rule name (a fixed short name per allowed rule) and gate (`OK` once
  ready, `ERROR` when the last failure was the quality gate, else unknown); events have a sentence.
- Look: light admin dashboard (navy `#1c1f4a` sidebar, orange `#f47230` accent, white cards). Chart
  colours in fixed order `#257de0`, `#f47230`, `#00b894`, `#f2a600`, `#ee7fac`; state colours good
  `#12b76a`, warning `#f79009`, critical `#f04438`, always with a label.
- Sidebar with section links (active one highlighted), shift card and repository links; top bar with
  status pill, last update and heartbeat dot; four KPI cards, each with a captioned trend (cumulative
  PRs and cumulative hours over shift time, one first-try mark per PR, one Trust Score bar per PR;
  `not enough data yet` below 2 points); line chart of ready PRs
  (restart markers, crosshair tooltip) beside the current item's 6-step stepper; stacked bars of
  attempts per hour beside budget meters and the item status bar; PR table (This shift / All time
  toggle, this shift by default; filter chips; newest PR first, `PR #` and `Trust` headers sort with
  `aria-sort`; a Trust pill with stored reasons opens a popover listing them; sticky header, scrolls after 8 rows); heartbeat strip and restarts beside Shift
  Memory; timeline (newest first, scrolls). Every chart has an `aria-label` and a "Table" toggle
  (the KPI trends list their numbers in the `aria-label`).
- Numbers are labelled with their scope: KPI cards and trust mix `this shift`, budgets `tonight` (the current shift),
  item status counts `all time`.
- Hand-written inline SVG and vanilla JS. Two-column rows collapse under 1100px; the sidebar becomes
  a top bar under 800px. The page scrolls vertically.
- The page polls every 5 s. The heartbeat dot is red when the last heartbeat is older than twice
  `loop.heartbeatMinutes`, or when there is none. Data reaches the DOM only through `textContent`.
