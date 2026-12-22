import { describe, expect, it, vi } from "vitest";
import { buildFixPrompt, checkDiff, fix, type FixDeps } from "../src/agents/fixer.ts";
import { policy, rule, tirionResult, workItem } from "./flowFakes.ts";

const item = workItem("lib/a.js", 2);
const prompt = (attempt: number, feedback?: string) =>
  buildFixPrompt({ item, rule, attempt, feedback, testCommand: "npm test" });

describe("buildFixPrompt", () => {
  it("states the rule, the issues and the constraints", () => {
    const text = prompt(1, "ignored on the first attempt");
    for (const part of [
      "fixing SonarQube issues",
      "Rule javascript:S3504: Use let or const",
      "var is function scoped.",
      "File: lib/a.js",
      "- line 1: Unexpected var 1",
      "- line 2: Unexpected var 2",
      "Change ONLY lib/a.js.",
      "`npm test`",
    ]) {
      expect(text).toContain(part);
    }
    expect(text).not.toContain("previous attempt");
    expect(text.endsWith("reply with one short sentence describing the change.")).toBe(true);
  });

  it("adds the feedback on a retry", () => {
    const text = prompt(2, "tests failed (exit 1)");
    expect(text).toContain("Your previous attempt failed:\ntests failed (exit 1)");
    expect(text).toContain("without causing that failure");
  });
});

describe("checkDiff", () => {
  const diff = (files: string[], added = 1, removed = 1) => ({ files, added, removed });

  it.each([
    [diff([]), "no change made"],
    [diff(["lib/a.js", "lib/b.js"]), "changed files outside scope: lib/b.js"],
    [diff(["lib/a.js"], 41, 40), "diff too large (81 lines)"],
  ])("rejects %j", (stats, reason) => {
    expect(checkDiff(stats, item, policy)).toEqual({ ok: false, reason });
  });

  it("accepts a change at the limit", () => {
    expect(checkDiff(diff(["lib/a.js"], 40, 40), item, policy)).toEqual({ ok: true });
  });
});

describe("fix", () => {
  function deps(files: string[], ok = true) {
    return {
      getRule: vi.fn(async () => rule),
      runTirion: vi.fn(async () => tirionResult(ok)),
      diffStats: vi.fn(async () => ({ files, added: 1, removed: 1 })),
      resetHard: vi.fn(async () => {}),
      policy,
      testCommand: "npm test",
    } satisfies FixDeps;
  }
  const input = { item, worktree: { dir: "wt", baseSha: "base" }, attempt: 1 };

  it("runs Tirion in the worktree and measures against the start commit", async () => {
    const fake = deps(["lib/a.js"]);
    expect(await fix({ ...input, deps: fake })).toMatchObject({ ok: true });
    expect(fake.runTirion).toHaveBeenCalledWith(expect.stringContaining("lib/a.js"), "wt");
    expect(fake.diffStats).toHaveBeenCalledWith("wt", "base");
    expect(fake.resetHard).not.toHaveBeenCalled();
  });

  it("gives the first 300 chars of Tirion's error as the reason", async () => {
    const fake = deps([]);
    fake.runTirion.mockResolvedValue({ ...tirionResult(false), error: "e".repeat(400) });
    const { reason } = await fix({ ...input, deps: fake });
    expect(reason).toBe(`Tirion failed (exit 1): ${"e".repeat(300)}`);
  });

  it.each([
    [deps([]), "no change made"],
    [deps(["lib/a.js"], false), "Tirion failed (exit 1): done"],
  ])("resets the worktree on failure (%#)", async (fake, reason) => {
    expect(await fix({ ...input, deps: fake })).toMatchObject({ ok: false, reason });
    expect(fake.resetHard).toHaveBeenCalledWith("wt", "base");
  });
});
