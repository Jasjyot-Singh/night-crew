# 🌙 Night Crew

**AI agents that fix your tech debt while you sleep, and prove every fix is safe.**

Night Crew is a team of [Omega](https://github.com/future-agi/omega) agents that works through a
repository's SonarQube backlog overnight. Each night it:

1. picks the issues that are safe to fix automatically,
2. hands each one to **[Tirion](https://www.sonarsource.com/)**, Sonar's coding agent, to fix,
3. runs the tests and waits for the **SonarQube Cloud quality gate** on the pull request,
4. hands the pull request over only when the tests pass and the change adds **0 new issues**,
   with a Proof-of-Work receipt and a Trust Score attached.

If SonarQube rejects a fix, the findings go back to Tirion, which corrects its own fix on the same
pull request. If the machine crashes, Night Crew resumes at the exact step where it stopped.

> Built for the WeMakeDevs **Night Shift** hackathon (Sonar × Future AGI): Omega agents,
> Tirion-written code, a passing SonarQube gate, 6+ unattended hours and the pull-the-plug test.

| | |
|---|---|
| Target repository | [`night-crew-target`](https://github.com/Jasjyot-Singh/night-crew-target), a full-history mirror of Express with 89 SonarQube issues |
| Pull requests made by Night Crew | [night-crew-target/pulls](https://github.com/Jasjyot-Singh/night-crew-target/pulls?q=is%3Apr+label%3Anight-crew) |
| Night Crew's own quality gate | [SonarQube Cloud](https://sonarcloud.io/summary/overall?id=Jasjyot-Singh_night-crew): CI analysis with coverage |
| **Proof of the 8-hour unattended run** | [`docs/NIGHT-RUN.md`](docs/NIGHT-RUN.md): 8.0 h, 95 heartbeats (longest gap 6.6 min), 22 PRs ready, 0 errors, pull-the-plug resume |
| Proof of the crash drills | [`docs/M3-DRILLS.md`](docs/M3-DRILLS.md) |
| Overnight run logs | [`runs/night-shift/`](runs/night-shift/), [`reports/2026-12-23.md`](reports/2026-12-23.md) and the [`night-run`](https://github.com/Jasjyot-Singh/night-crew/tree/night-run/runs) branch, pushed by the crew every hour |
| How Tirion built it | [`prompts/`](prompts/): every build prompt. [`docs/tirion-sessions/`](docs/tirion-sessions/): every session log. |

![Night Crew dashboard after the night run](docs/img/dashboard-night.png)

## Why

Every codebase collects hundreds of small SonarQube issues: old `var` declarations, long null
checks, slow lookups. Each one is trivial, but together they are endless. Nobody schedules them,
and handing them to an AI blindly is risky, because the AI could break something or add new
problems. So the pile keeps growing.

Night Crew clears that pile safely. It only works on what it can verify, and it shows the proof.

## How it works

```mermaid
flowchart LR
    subgraph Omega["Omega workflow, checkpointed after every step"]
      direction LR
      S1[1 select] --> S2[2 prepare] --> S3[3 fix] --> S4[4 test] --> S5[5 gate] --> S6[6 handover]
    end
    SQ[(SonarQube Cloud)] -->|open issues| Scout
    Scout --> Triage -->|safe items| S1
    S3 -->|prompt + rule + feedback| T[Tirion<br/>headless]
    T -->|diff| S3
    S5 -->|PR + CI scan| GH[(GitHub PR)]
    GH -->|quality gate| S5
    S5 -.->|gate failed: findings| S3
    S6 -->|receipt + Trust Score| GH
    S6 --> Mem[(Shift Memory<br/>omega-memory)]
    Mem --> Triage
    Mem --> S3
    S6 --> R[Reporter]
    R --> TG[Telegram bot]
    R --> D[Dashboard]
```

| Agent | Job |
|---|---|
| **Scout** | Reads every open issue from SonarQube Cloud and groups them by rule and file. |
| **Triage** | Keeps only safe work: allowlisted rules, one file, files covered by tests, not recently changed. Shift Memory sends rules that keep failing to the back of the queue and skips rules a human rejected. |
| **Fixer** | Builds a strict prompt (the rule, the issues, the constraints, earlier accepted fixes, and on a retry the gate's findings) and runs **Tirion** headless in an isolated git worktree. A diff guard rejects changes outside the file or over the size limit. |
| **Gatekeeper** | Runs the tests, commits, pushes, opens the pull request and waits for the SonarQube check. The item passes only if the gate is OK **and** there are 0 new issues. |
| **Reporter** | Posts the receipt, sends phone alerts, writes the morning report and feeds the dashboard. |

### The 6 crash-safe steps
`select → prepare → fix → test → gate → handover` is an Omega `defineWorkflow` with an
`AgentWorkflowRunner`. A checkpoint is written to disk atomically after each step. After a crash,
`runner.resume(...)` continues at the first unfinished step, and the steps are idempotent: no
duplicate branch, commit, PR or Tirion call. This is proven live for a hard kill in **each of the 6
steps** ([drills](docs/M3-DRILLS.md)).

## Features

- **Gated hand-over**: a PR becomes ready only after the tests pass and the SonarQube quality gate
  passes with 0 new issues.
- **Self-correcting retry**: a failed gate sends the exact SonarQube findings back to Tirion, and
  attempt 2 is pushed to the same PR. Up to 3 attempts, then the crew gives up honestly and closes
  the PR.
- **Proof-of-Work receipt and Trust Score (0–100)** on every PR: tests, gate link, new issues, diff
  size, attempts, the step trail and Tirion's usage. Tests, gate and zero new issues are required;
  the score reflects rule risk, track record, diff size, attempts, code path and Tirion's effort. A `trust:high|medium|low` label tells the
  reviewer how much checking the PR needs.
- **Shift Memory** (`@future-agi/omega-memory`): remembers outcomes, human decisions and accepted
  fixes. It reorders the queue, skips rejected rules and gives Tirion earlier good fixes as examples.
- **Pull-the-plug safe**: checkpoints after every step, plus a Windows supervisor that restarts the
  crew, keeps the PC awake and continues the same shift.
- **Phone control (Telegram)**: alerts, **✅ Approve & merge** (only when every check is green) and
  **❌ Reject** buttons, and `/status /pause /resume /stop /report /forget`. Owner-only.
- **Live dashboard** (`npm run dashboard`): the shift timeline, the 6-step tracker, PRs by Trust
  Score, heartbeats and restarts, budgets, and Shift Memory.
- **Morning report**: what shipped, what failed and why, restarts, and the longest heartbeat gap.
- **Safety rails**: per-shift budgets (Tirion calls, PRs), items per cycle, one file and at most 80
  lines per fix, the change must touch the flagged line(s), a STOP file, secrets stripped from child processes, and runs on a Claude
  subscription through Tirion's `claude_code` provider (no per-call billing).

## Run it

Requirements: Node ≥ 22.18, git, the GitHub CLI (`gh auth login`), Tirion, and a SonarQube Cloud
token.

```bash
npm install
cp .env.example .env          # SONAR_TOKEN, SONAR_ORG, optional TELEGRAM_BOT_TOKEN / TELEGRAM_OWNER_CHAT_ID
# edit nightcrew.config.json: target repo, SonarQube project, allowlisted rules, budgets

npm run scout                 # what SonarQube reports and what triage would queue
npm run once -- --limit 1     # one item end to end
npm run dashboard             # http://127.0.0.1:4321

# the overnight shift (Windows supervisor: keeps the PC awake, restarts after a crash)
powershell -ExecutionPolicy Bypass -File scripts/night.ps1 -Hours 8 -New
# or anywhere:
npm start -- --hours 8
```

To stop: create a file named `STOP`, or send `/stop` to the bot. To get the report:
`npm run report -- --send`.

## Quality

- 400+ Vitest tests and ~97% line coverage. CI on every push runs a typecheck, the tests with
  coverage and a SonarQube scan.
- Night Crew's own SonarQube Cloud quality gate is enforced on `main`.
- Security: child processes never see `*_TOKEN/*_SECRET/*_KEY`, PATH entries are made absolute,
  ids are validated before they become paths, and the dashboard binds to `127.0.0.1` only.

## How it was built

All of Night Crew's code was written by **Tirion** running headless, from the prompts in
[`prompts/`](prompts/) (sessions 01–18). The logs of each session are in
[`docs/tirion-sessions/`](docs/tirion-sessions/). Claude (Claude Code) planned the work, wrote the
prompts, reviewed every session's output, ran the live tests and drills, and fed back what it found.
[`docs/SPEC.md`](docs/SPEC.md) is the engineering spec both worked from.

## Repository map

```
src/agents/        scout, triage, fixer, gatekeeper, trust, reporter
src/workflow/      issueFlow (the Omega 6-step workflow), receipt
src/loop/          nightly loop, alerts, log push
src/integrations/  sonar, github, git, tirion, telegram (+ bot), exec
src/state/         ledger, checkpoints, memory, shift, logger, safe paths
src/dashboard/     data, server, page
scripts/night.ps1  overnight supervisor
runs/  reports/    run logs and morning reports (pushed by the crew)
```

## License

MIT
