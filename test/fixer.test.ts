import { describe, expect, it, vi } from "vitest";
import { buildFixPrompt, checkDiff, fix, type FixDeps } from "../src/agents/fixer.ts";
import { changedRanges, issue, policy, rule, tirionResult, workItem } from "./flowFakes.ts";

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

  const touching = [{ start: 1, end: 2 }];

  it.each([
    [diff([]), "no change made"],
    [diff(["lib/a.js", "lib/b.js"]), "changed files outside scope: lib/b.js"],
    [diff(["lib/a.js"], 41, 40), "diff too large (81 lines)"],
  ])("rejects %j", (stats, reason) => {
    expect(checkDiff(stats, item, policy, touching)).toEqual({ ok: false, reason });
  });

  it("accepts a change at the limit", () => {
    expect(checkDiff(diff(["lib/a.js"], 40, 40), item, policy, touching)).toEqual({ ok: true });
  });

  const flagged = (...lines: (number | undefined)[]) => ({
    file: "lib/a.js",
    issues: lines.map((line, i) => issue(`k${i}`, { line })),
  });
  const check = (lines: (number | undefined)[], ranges: { start: number; end: number }[]) =>
    checkDiff(diff(["lib/a.js"]), flagged(...lines), policy, ranges);
  const missed = (lines: string) => ({
    ok: false,
    reason: `change does not touch flagged line(s): ${lines}`,
  });

  it("accepts when every flagged line is within 3 lines of a change", () => {
    const ranges = [{ start: 10, end: 12 }, { start: 40, end: 40 }];
    expect(check([7, 15, 37, 43], ranges)).toEqual({ ok: true });
  });

  it("names every issue that was missed", () => {
    const ranges = [{ start: 10, end: 12 }];
    expect(check([11, 16], ranges)).toEqual(missed("16"));
    expect(check([6, 11, 90], ranges)).toEqual(missed("6, 90"));
  });

  it("skips an issue without a line number", () => {
    expect(check([undefined], [])).toEqual({ ok: true });
  });

  it("fails when the diff had no hunk", () => {
    expect(check([1], [])).toEqual(missed("1"));
  });
});

describe("fix", () => {
  function deps(files: string[], ok = true) {
    return {
      getRule: vi.fn(async () => rule),
      runTirion: vi.fn(async () => tirionResult(ok)),
      diffStats: vi.fn(async () => ({ files, added: 1, removed: 1 })),
      changedRanges: vi.fn(changedRanges),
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

  it("rejects and resets a change away from the flagged lines", async () => {
    const fake = deps(["lib/a.js"]);
    fake.changedRanges.mockResolvedValue([{ start: 50, end: 50 }]);
    const reason = "change does not touch flagged line(s): 1, 2";
    expect(await fix({ ...input, deps: fake })).toMatchObject({ ok: false, reason });
    expect(fake.changedRanges).toHaveBeenCalledWith("wt", "lib/a.js");
    expect(fake.resetHard).toHaveBeenCalledWith("wt", "base");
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
