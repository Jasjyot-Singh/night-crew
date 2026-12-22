import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fix, type FixDeps } from "../src/agents/fixer.ts";
import { publish, type PublishDeps } from "../src/agents/gatekeeper.ts";
import { DRILL_LINE, readDrills } from "../src/drills.ts";
import { STEPS, runItem, type FlowDeps } from "../src/workflow/issueFlow.ts";
import {
  changedRanges,
  fakeFlowDeps,
  ledgerEntry,
  passingGate,
  policy,
  pullRequest,
  rule,
  tirionResult,
  workItem,
} from "./flowFakes.ts";
import { useTempCwd } from "./helpers.ts";

const temp = useTempCwd();
const item = workItem("lib/a.js");

type Fakes = ReturnType<typeof fakeFlowDeps>;
const events = (deps: Fakes) => deps.log.mock.calls.map(([e]) => e);

/** A remote that holds at most the pull requests actually opened on it. */
function fakeRemote() {
  const branches: string[] = [];
  const pushed: string[] = [];
  let commits = 0;
  const github = {
    findPullRequest: vi.fn(async (branch: string) =>
      branches.includes(branch) ? pullRequest() : undefined,
    ),
    createPullRequest: vi.fn(async ({ branch }: { branch: string }) => {
      branches.push(branch);
      return pullRequest();
    }),
    updatePullRequest: vi.fn(async () => {}),
    markReadyForReview: vi.fn(async () => {}),
    addLabels: vi.fn(async () => {}),
  };
  const deps: PublishDeps = {
    commitAll: async () => `sha${++commits}`,
    push: async (_, branch) => {
      pushed.push(branch);
    },
    headSha: async () => `sha${commits}`,
    github,
    getRule: async () => rule,
    baseBranch: "main",
  };
  return { deps, github, pushed };
}

describe("gate-fail drill", () => {
  it("fails attempt 1 at the gate and fixes it in attempt 2 on the same pull request", async () => {
    const wt = join(temp(), "wt");
    const file = join(wt, item.file);
    mkdirSync(join(wt, "lib"), { recursive: true });
    writeFileSync(file, "var a = 1;\r\n");
    const read = () => readFileSync(file, "utf8");
    const deps = fakeFlowDeps(temp());
    deps.prepare.mockResolvedValue({ dir: wt, baseSha: "base" });

    const prompts: string[] = [];
    const fixDeps: FixDeps = {
      getRule: async () => rule,
      runTirion: async (prompt) => {
        prompts.push(prompt);
        writeFileSync(file, "let a = 1;\r\n");
        return tirionResult();
      },
      diffStats: async () => ({ files: [item.file], added: 1, removed: 1 }),
      changedRanges,
      resetHard: async () => {},
      policy,
      testCommand: "npm test",
    };
    deps.fix.mockImplementation((input) => fix({ ...input, deps: fixDeps }));
    const remote = fakeRemote();
    deps.publish.mockImplementation((input) => publish(input, remote.deps));
    const gated: string[] = [];
    deps.awaitGate.mockImplementation(async () => {
      gated.push(read());
      if (!read().includes(DRILL_LINE)) return passingGate;
      const added = { ...item.issues[0], line: 2, message: "Drill smell" };
      return { ...passingGate, passed: false, status: "ERROR", newIssues: [added] };
    });
    const drills = readDrills({ NIGHTCREW_DRILL_GATE_FAIL: "1" }, deps.log);

    expect(await runItem(item, { ...deps, drills })).toEqual({ status: "ready" });

    expect(gated).toEqual([`let a = 1;\r\n${DRILL_LINE}\r\n`, "let a = 1;\r\n"]);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("lib/a.js line 2: Drill smell");
    expect(remote.pushed).toEqual([item.branch, item.branch]);
    expect(remote.github.createPullRequest).toHaveBeenCalledTimes(1);
    expect(deps.ledger.counters.prsOpened).toBe(1);
    expect(events(deps).filter((e) => e.event === "drill_injected")).toEqual([
      expect.objectContaining({ agent: "drill", attempt: 1 }),
    ]);
    expect(deps.ledger.entries[item.id].attempts).toMatchObject([
      { outcome: "failed", diff: { added: 2 } },
      { outcome: "passed", diff: { added: 1 }, commit: "sha2" },
    ]);
    const [[, , body]] = deps.github.upsertComment.mock.calls;
    expect(body).toContain("attempt 2.");
    expect(body).toContain("- attempt 1: failed - quality gate ERROR with 1 new issue(s)");
  });

  it("injects nothing when the attempt's commit already exists", async () => {
    const deps = fakeFlowDeps(temp());
    deps.hasAttemptCommit.mockResolvedValue(true);
    const drills = readDrills({ NIGHTCREW_DRILL_GATE_FAIL: "1" }, deps.log);
    expect(await runItem(item, { ...deps, drills })).toEqual({ status: "ready" });
    expect(events(deps).map((e) => e.event)).not.toContain("drill_injected");
  });
});

describe("hold drill", () => {
  it("holds once, right after the step's log line", async () => {
    const deps = fakeFlowDeps(temp());
    const sleep = vi.fn(async () => {
      expect(events(deps).at(-2)).toMatchObject({ event: "step", data: { name: "test" } });
      expect(deps.test).not.toHaveBeenCalled();
    });
    const drills = readDrills({ NIGHTCREW_DRILL_HOLD: "test:5" }, deps.log);
    await runItem(item, { ...deps, drills, sleep });
    await runItem(workItem("lib/b.js"), { ...deps, drills, sleep });
    expect(sleep).toHaveBeenCalledExactlyOnceWith(5000);
    expect(events(deps).filter((e) => e.event === "drill_hold")).toHaveLength(1);
  });
});

/** Makes the dependency of one step throw the next time it is called. */
const CRASH: Record<(typeof STEPS)[number], (deps: Fakes) => void> = {
  select: (deps) => deps.save.mockImplementationOnce(crash),
  prepare: (deps) => deps.prepare.mockRejectedValueOnce(new Error("crash")),
  fix: (deps) => deps.fix.mockRejectedValueOnce(new Error("crash")),
  test: (deps) => deps.test.mockRejectedValueOnce(new Error("crash")),
  gate: (deps) => deps.awaitGate.mockRejectedValueOnce(new Error("crash")),
  handover: (deps) => deps.github.upsertComment.mockRejectedValueOnce(new Error("crash")),
};

function crash(): never {
  throw new Error("crash");
}

describe("resume after a crash", () => {
  it.each(STEPS.map((step, index) => [index + 1, step] as const))(
    "at step %i (%s) repeats no earlier step",
    async (n, step) => {
      const deps = fakeFlowDeps(temp());
      // With the entry there already, the first save is the select step's.
      deps.ledger.entries[item.id] = ledgerEntry(item, "queued");
      const remote = fakeRemote();
      const published: FlowDeps["publish"] = (input) => publish(input, remote.deps);
      deps.publish.mockImplementation(published);
      CRASH[step](deps);

      await expect(runItem(item, deps)).rejects.toThrow(`at step ${step}`);
      expect(await runItem(item, deps)).toEqual({ status: "ready" });

      const calls = [
        [2, deps.prepare],
        [3, deps.fix],
        [4, deps.test],
        [5, deps.publish],
        [5, deps.awaitGate],
        [6, deps.github.upsertComment],
      ] as const;
      for (const [at, dependency] of calls) {
        // Only the crashed step runs twice. A crash at the gate is one after its publish.
        expect(dependency).toHaveBeenCalledTimes(at === n ? 2 : 1);
      }
      expect(events(deps)).toContainEqual(
        expect.objectContaining({
          event: "resume",
          data: { message: `resumed at step ${n}/6 (${step})` },
        }),
      );
      expect(deps.ledger.entries[item.id].attempts.map((a) => a.n)).toEqual([1]);
      expect(remote.github.createPullRequest).toHaveBeenCalledTimes(1);
      expect(deps.ledger.counters.prsOpened).toBe(1);
    },
  );
});
