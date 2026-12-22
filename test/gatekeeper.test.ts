import { describe, expect, it, vi } from "vitest";
import {
  awaitGate,
  feedbackFrom,
  publish,
  runTests,
  type PublishDeps,
} from "../src/agents/gatekeeper.ts";
import type { CheckRun } from "../src/integrations/github.ts";
import type { QualityGate } from "../src/integrations/sonar.ts";
import { issue, pullRequest, rule, workItem } from "./flowFakes.ts";

const target = { testCommand: "npm test", testTimeoutSec: 5 };
const finished = (code: number, timedOut = false) =>
  vi.fn(async () => ({
    code,
    timedOut,
    stdout: Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n"),
    stderr: "",
    durationMs: 1,
  }));

describe("runTests", () => {
  it("runs the command through the shell and keeps the last 60 lines", async () => {
    const run = finished(0);
    const result = await runTests({ dir: "wt" }, target, run);
    expect(run).toHaveBeenCalledWith("npm test", [], { cwd: "wt", timeoutMs: 5000, shell: true });
    expect(result).toMatchObject({ passed: true, summary: "tests passed" });
    expect(result.tail.split("\n")).toHaveLength(60);
    expect(result.tail.startsWith("line 40")).toBe(true);
  });

  it.each([
    [finished(1), "tests failed (exit 1)"],
    [finished(-1, true), "tests timed out after 5s"],
  ])("reports a failure (%#)", async (run, summary) => {
    const result = await runTests({ dir: "wt" }, target, run);
    expect(result).toMatchObject({ passed: false, summary });
    expect(feedbackFrom(result)).toContain(`${summary}. Last lines of output:`);
  });
});

describe("publish", () => {
  function deps(existing?: ReturnType<typeof pullRequest>) {
    return {
      commitAll: vi.fn(async () => "sha1"),
      push: vi.fn(async () => {}),
      headSha: vi.fn(async () => "sha1"),
      github: {
        findPullRequest: vi.fn(async () => existing),
        createPullRequest: vi.fn(async () => pullRequest()),
        updatePullRequest: vi.fn(async () => {}),
        markReadyForReview: vi.fn(async () => {}),
        addLabels: vi.fn(async () => {}),
      },
      getRule: vi.fn(async () => rule),
      baseBranch: "main",
    } satisfies PublishDeps;
  }
  const input = { item: workItem("lib/a.js"), worktree: { dir: "wt" }, attempt: 2 };

  it("commits, pushes and opens a pull request marked as verifying", async () => {
    const fake = deps();
    expect(await publish(input, fake)).toEqual({ pr: pullRequest(), sha: "sha1", created: true });
    expect(fake.commitAll).toHaveBeenCalledWith(
      "wt",
      "fix(sonar): Use let or const in lib/a.js\n\nNight Crew attempt 2. Fixes: lib/a.js:1",
    );
    expect(fake.push).toHaveBeenCalledWith("wt", input.item.branch);
    expect(fake.github.createPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "🌙 [verifying] Night Crew: Use let or const in lib/a.js",
        draft: false,
      }),
    );
    expect(fake.github.addLabels).toHaveBeenCalledWith(7, ["night-crew:verifying"]);
    expect(fake.github.markReadyForReview).not.toHaveBeenCalled();
  });

  it("reuses an open pull request, marking a draft ready", async () => {
    const fake = deps(pullRequest());
    expect(await publish(input, fake)).toMatchObject({ created: false, pr: { draft: false } });
    expect(fake.github.createPullRequest).not.toHaveBeenCalled();
    expect(fake.github.markReadyForReview).toHaveBeenCalledWith("PR_1");
    expect(fake.github.updatePullRequest).toHaveBeenCalledWith(7, {
      title: "🌙 [verifying] Night Crew: Use let or const in lib/a.js",
    });
    expect(fake.github.addLabels).toHaveBeenCalledWith(7, ["night-crew:verifying"]);
  });

  it("leaves a pull request that is not a draft as it is", async () => {
    const fake = deps({ ...pullRequest(), draft: false });
    await publish(input, fake);
    expect(fake.github.markReadyForReview).not.toHaveBeenCalled();
  });
});

describe("awaitGate", () => {
  const check = (status: string): CheckRun[] => [
    { name: "test", status: "completed", conclusion: "success" },
    { name: "SonarCloud Code Analysis", status, conclusion: null },
  ];

  function deps(gate: QualityGate, issues = [issue("n")], pending = 2) {
    const clock = { ms: 0 };
    let polls = 0;
    return {
      listCheckRuns: vi.fn(async () => check(++polls > pending ? "completed" : "in_progress")),
      sonar: {
        getQualityGate: vi.fn(async () => gate),
        searchIssues: vi.fn(async () => issues),
      },
      sleep: vi.fn(async (ms: number) => {
        clock.ms += ms;
      }),
      now: () => clock.ms,
    };
  }

  it("polls every 20 s until the check completes, then passes", async () => {
    const fake = deps({ status: "OK", conditions: [] }, []);
    expect(await awaitGate({ pr: 7, sha: "abc" }, fake)).toEqual({
      passed: true,
      status: "OK",
      newIssues: [],
      conditions: [],
      waitedMs: 40_000,
    });
    expect(fake.listCheckRuns).toHaveBeenCalledTimes(3);
    expect(fake.sonar.searchIssues).toHaveBeenCalledWith({ pullRequest: 7 });
  });

  it("fails on a gate error and describes the new issues", async () => {
    const conditions = [{ metric: "new_coverage", status: "ERROR", actual: "1", threshold: "80" }];
    const result = await awaitGate({ pr: 7, sha: "abc" }, deps({ status: "ERROR", conditions }));
    expect(result).toMatchObject({ passed: false, status: "ERROR" });
    expect(feedbackFrom(result)).toContain("new_coverage: 1 (threshold 80)");
    expect(feedbackFrom(result)).toContain("lib/a.js line 1: Unexpected var (javascript:S3504)");
  });

  it("fails on new issues even when the gate is OK", async () => {
    const result = await awaitGate({ pr: 7, sha: "abc" }, deps({ status: "OK", conditions: [] }));
    expect(result.passed).toBe(false);
  });

  it("times out after 20 minutes", async () => {
    const fake = deps({ status: "OK", conditions: [] }, [], Infinity);
    const result = await awaitGate({ pr: 7, sha: "abc" }, fake);
    expect(result).toMatchObject({ passed: false, status: "TIMEOUT", waitedMs: 20 * 60_000 });
    expect(fake.sonar.getQualityGate).not.toHaveBeenCalled();
    expect(feedbackFrom(result)).toContain("did not finish");
  });
});
