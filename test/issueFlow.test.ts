import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { fix, type FixDeps } from "../src/agents/fixer.ts";
import { TirionStartError } from "../src/integrations/tirion.ts";
import { guardMemory } from "../src/state/memory.ts";
import { runItem, type FlowDeps } from "../src/workflow/issueFlow.ts";
import {
  changedRanges,
  fakeFlowDeps,
  passingGate,
  policy,
  rule,
  tirionResult,
  workItem,
} from "./flowFakes.ts";
import { useTempCwd } from "./helpers.ts";

const temp = useTempCwd();
const item = workItem("lib/a.js");

const failingGate = {
  ...passingGate,
  passed: false,
  status: "ERROR" as const,
  newIssues: [{ ...item.issues[0], line: 9, message: "New smell" }],
};

const events = (deps: ReturnType<typeof fakeFlowDeps>) => deps.log.mock.calls.map(([e]) => e);

describe("runItem", () => {
  it("takes a good fix to ready, running every step once", async () => {
    const deps = fakeFlowDeps(temp());
    expect(await runItem(item, deps)).toEqual({ status: "ready" });
    for (const step of [deps.prepare, deps.fix, deps.test, deps.publish, deps.awaitGate]) {
      expect(step).toHaveBeenCalledTimes(1);
    }
    expect(deps.awaitGate).toHaveBeenCalledWith({ pr: 7, sha: "sha1" });
    expect(deps.github.updatePullRequest).toHaveBeenCalledWith(7, {
      title: "🌙 Night Crew: Use let or const in lib/a.js",
    });
    expect(deps.github.removeLabel).toHaveBeenCalledWith(7, "night-crew:verifying");
    expect(deps.github.upsertComment).toHaveBeenCalledWith(
      7,
      `<!-- nightcrew:${item.id} -->`,
      expect.stringContaining("Night Crew receipt"),
    );
    const [[, , body]] = deps.github.upsertComment.mock.calls;
    const usage = "Tirion usage: est. $0.04 (subscription, not billed)";
    for (const part of ["tests passed", "+1 / −1 lines", usage, "New issues: 0", " gate\n"]) {
      expect(`${body}\n`).toContain(part);
    }
    expect(body).toMatch(/- \d{4}-\d\d-\d\dT[\d:.]+Z handover$/);
    expect(events(deps)).toContainEqual(
      expect.objectContaining({ event: "tirion_done", message: usage }),
    );
    expect(deps.github.addLabels).toHaveBeenCalledWith(7, ["night-crew", "trust:medium"]);
    expect(deps.github.removeLabel).toHaveBeenCalledWith(7, "trust:low");
    expect(deps.github.removeLabel).toHaveBeenCalledWith(7, "trust:high");
    expect(body).toContain("**Trust Score: 64/100 (medium)**\n- Rule risk: medium, ");
    expect(body).toContain("Required checks: ✅ tests passed · ✅ quality gate OK · ✅ 0 new issues");
    expect(deps.ledger.entries[item.id]).toMatchObject({
      trustScore: 64,
      trustLevel: "medium",
      prDiff: { added: 1, removed: 1 },
    });
    expect(deps.ledger.entries[item.id].trustReasons).toHaveLength(6);
    expect(deps.memory.outcomes).toEqual([
      expect.objectContaining({ outcome: "passed", attempt: 1, pr: 7 }),
    ]);
    expect(deps.memory.saved).toEqual([
      { rule: item.rule, file: item.file, before: "var a;", after: "let a;" },
    ]);
    expect(events(deps)).toContainEqual(
      expect.objectContaining({
        event: "item_ready",
        data: { pr: 7, url: "https://github.com/me/target/pull/7" },
      }),
    );
    expect(deps.ledger.entries[item.id]).toMatchObject({
      status: "ready",
      pr: 7,
      attempts: [{ n: 1, outcome: "passed", commit: "sha1", tirionCostUsd: 0.04 }],
    });
    expect(deps.ledger.counters).toMatchObject({ tirionCalls: 1, prsOpened: 1 });
    expect(existsSync(deps.checkpointDir(item.id))).toBe(false);
  });

  it("puts the gate failure of attempt 1 into the second Tirion prompt", async () => {
    const deps = fakeFlowDeps(temp());
    const prompts: string[] = [];
    const fixDeps: FixDeps = {
      getRule: async () => rule,
      runTirion: async (prompt) => {
        prompts.push(prompt);
        return tirionResult();
      },
      diffStats: async () => ({ files: [item.file], added: 1, removed: 1 }),
      changedRanges,
      resetHard: async () => {},
      policy,
      testCommand: "npm test",
    };
    deps.fix.mockImplementation((input) => fix({ ...input, deps: fixDeps }));
    deps.awaitGate.mockResolvedValueOnce(failingGate);

    expect(await runItem(item, deps)).toEqual({ status: "ready" });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).not.toContain("previous attempt");
    expect(prompts[1]).toContain("Your previous attempt failed:");
    expect(prompts[1]).toContain("line 9: New smell");
    expect(deps.ledger.entries[item.id].attempts.map((a) => a.outcome)).toEqual([
      "failed",
      "passed",
    ]);
  });

  it("resumes at the step that crashed without repeating the earlier ones", async () => {
    const deps = fakeFlowDeps(temp());
    const crashing: FlowDeps = {
      ...deps,
      test: async () => {
        throw new Error("simulated crash");
      },
    };
    await expect(runItem(item, crashing)).rejects.toThrow("at step test");
    expect(existsSync(deps.checkpointDir(item.id))).toBe(true);
    expect(events(deps)).toContainEqual(
      expect.objectContaining({
        event: "step_error",
        data: { name: "test", error: "simulated crash" },
      }),
    );

    expect(await runItem(item, deps)).toEqual({ status: "ready" });
    expect(deps.prepare).toHaveBeenCalledTimes(1);
    expect(deps.fix).toHaveBeenCalledTimes(1);
    expect(deps.test).toHaveBeenCalledTimes(1);
    expect(deps.ledger.entries[item.id].attempts).toHaveLength(1);
    expect(events(deps)).toContainEqual(
      expect.objectContaining({
        event: "resume",
        data: { message: "resumed at step 4/6 (test)" },
      }),
    );
  });

  it("does not use up the attempt on a gate timeout and resumes at the gate", async () => {
    const deps = fakeFlowDeps(temp());
    deps.awaitGate.mockResolvedValueOnce({
      ...passingGate,
      passed: false,
      status: "TIMEOUT",
      waitedMs: 20 * 60_000,
    });
    await expect(runItem(item, deps)).rejects.toThrow("at step gate");
    expect(existsSync(deps.checkpointDir(item.id))).toBe(true);
    expect(deps.ledger.entries[item.id].status).toBe("in_progress");
    expect(events(deps)).toContainEqual(
      expect.objectContaining({
        event: "step_error",
        data: { name: "gate", error: "quality gate still pending after 20 min" },
      }),
    );

    expect(await runItem(item, deps)).toEqual({ status: "ready" });
    expect(deps.fix).toHaveBeenCalledTimes(1);
    expect(deps.test).toHaveBeenCalledTimes(1);
    expect(deps.publish).toHaveBeenCalledTimes(2);
    expect(deps.ledger.entries[item.id].attempts).toHaveLength(1);
    const [[, , body]] = deps.github.upsertComment.mock.calls;
    expect(body).toContain("resume at gate");
  });

  it("stops after the current step and resumes later", async () => {
    const deps = fakeFlowDeps(temp());
    const controller = new AbortController();
    deps.prepare.mockImplementationOnce(async () => {
      controller.abort();
      return { dir: "wt", baseSha: "base" };
    });
    expect(await runItem(item, { ...deps, drain: controller.signal })).toEqual({
      status: "stopped",
    });
    expect(deps.fix).not.toHaveBeenCalled();
    expect(await runItem(item, deps)).toEqual({ status: "ready" });
    expect(deps.prepare).toHaveBeenCalledTimes(1);
  });

  it("skips the later steps, then gives up and closes the draft after the last attempt", async () => {
    const deps = fakeFlowDeps(temp());
    deps.awaitGate.mockResolvedValue(failingGate);
    deps.test.mockResolvedValueOnce({ passed: false, summary: "tests failed (exit 1)", tail: "x" });
    expect(await runItem(item, deps)).toEqual({ status: "gave_up" });
    expect(deps.fix).toHaveBeenCalledTimes(3);
    expect(deps.publish).toHaveBeenCalledTimes(2);
    expect(deps.github.closePullRequest).toHaveBeenCalledWith(
      7,
      expect.stringContaining("3 attempt(s)"),
    );
    expect(deps.github.updatePullRequest).not.toHaveBeenCalled();
    expect(deps.ledger.entries[item.id].status).toBe("gave_up");
    expect(existsSync(deps.checkpointDir(item.id))).toBe(false);
  });

  it("does not call Tirion when the attempt's commit already exists", async () => {
    const deps = fakeFlowDeps(temp());
    deps.hasAttemptCommit.mockResolvedValue(true);
    expect(await runItem(item, deps)).toEqual({ status: "ready" });
    expect(deps.fix).not.toHaveBeenCalled();
  });

  const noDiff = { files: [], added: 0, removed: 0 };
  const failedRun = (extra: object) => ({
    ok: false,
    reason: "Tirion failed (exit 1): no credentials",
    diff: noDiff,
    tirion: { ...tirionResult(false), error: "no credentials", ...extra },
  });

  it.each([
    ["no model step", { modelSteps: 0 }],
    ["a timeout without a diff", { modelSteps: 4, timedOut: true }],
  ])("keeps the attempt open after %s and resumes at the fix", async (_, extra) => {
    const deps = fakeFlowDeps(temp());
    deps.fix.mockResolvedValueOnce(failedRun(extra));
    await expect(runItem(item, deps)).rejects.toThrow("Tirion could not run: no credentials");
    expect(deps.ledger.counters.tirionCalls).toBe(0);
    expect(existsSync(deps.checkpointDir(item.id))).toBe(true);
    expect(deps.ledger.entries[item.id].status).toBe("in_progress");
    expect(events(deps)).toContainEqual(
      expect.objectContaining({
        event: "tirion_done",
        data: expect.objectContaining({
          error: "no credentials",
          modelSteps: extra.modelSteps,
          durationMs: 1,
        }),
      }),
    );

    expect(await runItem(item, deps)).toEqual({ status: "ready" });
    expect(deps.prepare).toHaveBeenCalledTimes(1);
    expect(deps.ledger.entries[item.id].attempts).toHaveLength(1);
    expect(deps.ledger.counters.tirionCalls).toBe(1);
  });

  it.each([
    ["a run that did work", { modelSteps: 3 }, true],
    ["a run that never worked", { modelSteps: 0 }, false],
  ])("reports %s to tirionRan: %j", async (_, extra, ran) => {
    const deps = fakeFlowDeps(temp());
    const tirionRan = vi.fn();
    deps.fix.mockResolvedValueOnce(failedRun(extra));
    await runItem(item, { ...deps, tirionRan }).catch(() => undefined);
    expect(tirionRan.mock.calls.length > 0).toBe(ran);
  });

  it("treats a binary that cannot start the same way", async () => {
    const deps = fakeFlowDeps(temp());
    deps.fix.mockRejectedValueOnce(new TirionStartError("Cannot start Tirion"));
    await expect(runItem(item, deps)).rejects.toThrow("Tirion could not run: Cannot start Tirion");
    expect(deps.ledger.counters.tirionCalls).toBe(0);
    expect(deps.ledger.entries[item.id].attempts).toEqual([expect.not.objectContaining({ outcome: "failed" })]);
  });

  it("counts a run that did work without a change as a failed attempt", async () => {
    const deps = fakeFlowDeps(temp());
    deps.fix.mockResolvedValueOnce(failedRun({ modelSteps: 3 }));
    expect(await runItem(item, deps)).toEqual({ status: "ready" });
    expect(deps.ledger.entries[item.id].attempts[0]).toMatchObject({
      outcome: "failed",
      reason: "Tirion failed (exit 1): no credentials",
    });
    expect(deps.ledger.counters.tirionCalls).toBe(2);
  });

  it("shows the whole pull request and only the last attempt's trail after a retry", async () => {
    const deps = fakeFlowDeps(temp());
    deps.awaitGate.mockResolvedValueOnce(failingGate);
    deps.fix.mockResolvedValue({
      ok: true,
      diff: { files: [item.file], added: 0, removed: 1 },
      tirion: tirionResult(),
    });
    deps.prDiff.mockResolvedValue({ files: [item.file], added: 4, removed: 3 });
    expect(await runItem(item, deps)).toEqual({ status: "ready" });
    const [[, , body]] = deps.github.upsertComment.mock.calls;
    expect(body).toContain("- Diff: +4 / −3 lines");
    const trail = body.split("**Step trail**\n")[1].split("\n");
    expect(trail.map((line) => line.split(" ").at(-1))).toEqual([
      "select",
      "prepare",
      "fix",
      "test",
      "gate",
      "handover",
    ]);
    expect(deps.ledger.entries[item.id].attempts[1].diff).toMatchObject({ added: 0, removed: 1 });
    expect(events(deps)).toContainEqual(
      expect.objectContaining({
        event: "attempt_failed",
        level: "warn",
        data: {
          reason: "quality gate ERROR with 1 new issue(s)",
          feedback: "SonarQube quality gate: ERROR.",
        },
      }),
    );
  });

  it("remembers every failed attempt and the give-up", async () => {
    const deps = fakeFlowDeps(temp());
    deps.awaitGate.mockResolvedValue(failingGate);
    await runItem(item, deps);
    expect(deps.memory.outcomes.map((o) => o.outcome)).toEqual([
      "failed",
      "failed",
      "failed",
      "gave_up",
    ]);
    expect(deps.memory.saved).toEqual([]);
  });

  it("goes on when memory fails", async () => {
    const deps = fakeFlowDeps(temp());
    const broken = async (): Promise<never> => {
      throw new Error("disk full");
    };
    const failing = {
      recordOutcome: broken,
      recordDecision: broken,
      recordExample: broken,
      ruleStats: broken,
      has: broken,
      examples: broken,
      forget: broken,
    };
    deps.changedHunk.mockRejectedValue(new Error("git broke"));
    const memory = guardMemory(failing, deps.log);
    expect(await runItem(item, { ...deps, memory })).toEqual({ status: "ready" });
    expect(events(deps)).toContainEqual(
      expect.objectContaining({ event: "memory_failed", level: "warn" }),
    );
  });

  it("stops before an attempt when the budget is spent", async () => {
    const deps = fakeFlowDeps(temp());
    deps.ledger.counters.tirionCalls = 10;
    expect(await runItem(item, deps)).toEqual({ status: "budget_reached" });
    expect(deps.prepare).not.toHaveBeenCalled();
  });
});
