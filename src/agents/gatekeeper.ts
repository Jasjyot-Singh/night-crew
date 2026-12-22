import type { TargetConfig } from "../config.ts";
import { runCommand } from "../integrations/exec.ts";
import type { commitAll, headSha, push } from "../integrations/git.ts";
import type { CheckRun, GitHubClient, PullRequest } from "../integrations/github.ts";
import type { GateCondition, QualityGate, SonarClient } from "../integrations/sonar.ts";
import type { SonarIssue, WorkItem } from "../types.ts";

const TAIL_LINES = 60;
const POLL_MS = 20_000;
const GATE_TIMEOUT_MS = 20 * 60_000;

export const VERIFYING_LABEL = "night-crew:verifying";

export function pullRequestTitle(ruleName: string, file: string, verifying = false): string {
  const tag = verifying ? "[verifying] " : "";
  return `🌙 ${tag}Night Crew: ${ruleName} in ${file}`;
}

export interface TestResult {
  passed: boolean;
  summary: string;
  tail: string;
}

export async function runTests(
  worktree: { dir: string },
  target: Pick<TargetConfig, "testCommand" | "testTimeoutSec">,
  run: typeof runCommand = runCommand,
): Promise<TestResult> {
  const result = await run(target.testCommand, [], {
    cwd: worktree.dir,
    timeoutMs: target.testTimeoutSec * 1000,
    shell: true,
  });
  const passed = result.code === 0 && !result.timedOut;
  const failure = result.timedOut
    ? `tests timed out after ${target.testTimeoutSec}s`
    : `tests failed (exit ${result.code})`;
  const output = `${result.stdout}\n${result.stderr}`.trim();
  return {
    passed,
    summary: passed ? "tests passed" : failure,
    tail: output.split("\n").slice(-TAIL_LINES).join("\n"),
  };
}

export interface PublishDeps {
  commitAll: typeof commitAll;
  push: typeof push;
  headSha: typeof headSha;
  github: Pick<
    GitHubClient,
    | "findPullRequest"
    | "createPullRequest"
    | "updatePullRequest"
    | "markReadyForReview"
    | "addLabels"
  >;
  getRule: SonarClient["getRule"];
  baseBranch: string;
}

export interface PublishInput {
  item: WorkItem;
  worktree: { dir: string };
  attempt: number;
}

export interface Published {
  pr: PullRequest;
  sha: string;
  created: boolean;
}

/** SonarQube Cloud does not analyse drafts, so a found draft is marked ready. */
async function reopenForVerification(
  pr: PullRequest,
  title: string,
  github: PublishDeps["github"],
): Promise<PullRequest> {
  await github.updatePullRequest(pr.number, { title });
  if (pr.draft) await github.markReadyForReview(pr.nodeId);
  return { ...pr, draft: false };
}

/** Commits, pushes and finds or opens the pull request. Safe to repeat after a crash. */
export async function publish(input: PublishInput, deps: PublishDeps): Promise<Published> {
  const { item, worktree, attempt } = input;
  const { name } = await deps.getRule(item.rule);
  const keys = item.issues.map((issue) => issue.key).join(", ");
  const message = `fix(sonar): ${name} in ${item.file}\n\nNight Crew attempt ${attempt}. Fixes: ${keys}`;
  await deps.commitAll(worktree.dir, message);
  await deps.push(worktree.dir, item.branch);
  const sha = await deps.headSha(worktree.dir);
  const title = pullRequestTitle(name, item.file, true);
  const existing = await deps.github.findPullRequest(item.branch);
  const created = existing?.state !== "open";
  const pr = created
    ? await deps.github.createPullRequest({
        branch: item.branch,
        base: deps.baseBranch,
        title,
        body: `Automated fix of ${item.issues.length} SonarQube issue(s) of rule \`${item.rule}\`.\n\nIssues: ${keys}`,
        draft: false,
      })
    : await reopenForVerification(existing, title, deps.github);
  await deps.github.addLabels(pr.number, [VERIFYING_LABEL]);
  return { pr, sha, created };
}

export interface GateDeps {
  listCheckRuns: (sha: string) => Promise<CheckRun[]>;
  sonar: Pick<SonarClient, "getQualityGate" | "searchIssues">;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface GateResult {
  passed: boolean;
  status: QualityGate["status"] | "TIMEOUT";
  newIssues: SonarIssue[];
  conditions: GateCondition[];
  waitedMs: number;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const isAnalysed = (runs: CheckRun[]): boolean =>
  runs.some((run) => /sonar/i.test(run.name) && run.status === "completed");

/** Waits for the SonarQube check on `sha`, then judges the pull request. */
export async function awaitGate(
  { pr, sha }: { pr: number; sha: string },
  deps: GateDeps,
): Promise<GateResult> {
  const { sonar, sleep = wait, now = Date.now } = deps;
  const startedAt = now();
  while (!isAnalysed(await deps.listCheckRuns(sha))) {
    const waitedMs = now() - startedAt;
    if (waitedMs >= GATE_TIMEOUT_MS) {
      return { passed: false, status: "TIMEOUT", newIssues: [], conditions: [], waitedMs };
    }
    await sleep(POLL_MS);
  }
  const { status, conditions } = await sonar.getQualityGate({ pullRequest: pr });
  const newIssues = await sonar.searchIssues({ pullRequest: pr });
  const passed = status === "OK" && newIssues.length === 0;
  return { passed, status, newIssues, conditions, waitedMs: now() - startedAt };
}

function gateFeedback({ status, newIssues, conditions }: GateResult): string {
  if (status === "TIMEOUT") return "The SonarQube analysis did not finish in time.";
  const failed = conditions
    .filter((c) => c.status === "ERROR")
    .map((c) => `- ${c.metric}: ${c.actual ?? "?"} (threshold ${c.threshold ?? "?"})`);
  const issues = newIssues.map((i) => `- ${i.file} line ${i.line ?? "?"}: ${i.message} (${i.rule})`);
  return [
    `SonarQube quality gate: ${status}.`,
    ...(failed.length > 0 ? ["Failed conditions:", ...failed] : []),
    ...(issues.length > 0 ? ["New issues introduced by your change:", ...issues] : []),
  ].join("\n");
}

/** The text a retry gets about a failed test run or quality gate. */
export function feedbackFrom(result: TestResult | GateResult): string {
  if ("tail" in result) return `${result.summary}. Last lines of output:\n${result.tail}`;
  return gateFeedback(result);
}
