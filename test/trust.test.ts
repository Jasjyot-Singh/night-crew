import { describe, expect, it } from "vitest";
import { trustScore, type TrustSignals } from "../src/agents/trust.ts";
import { NO_STATS } from "../src/state/memory.ts";

const best: TrustSignals = {
  testsPassed: true,
  gateOk: true,
  newIssues: 0,
  covered: true,
  changedLines: 2,
  attempt: 1,
  rule: { successes: 1, failures: 0, rejections: 0 },
};

describe("trustScore", () => {
  it("gives 100 with one reason per signal", () => {
    const result = trustScore(best);
    expect(result).toMatchObject({ score: 100, level: "high" });
    expect(result.reasons).toHaveLength(6);
  });

  it.each<[string, Partial<TrustSignals>, number]>([
    ["failed tests", { testsPassed: false }, 75],
    ["a gate that is not OK", { gateOk: false }, 75],
    ["new issues", { newIssues: 1 }, 75],
    ["an uncovered file", { covered: false }, 85],
    ["10 lines", { changedLines: 10 }, 100],
    ["11 lines", { changedLines: 11 }, 93],
    ["40 lines", { changedLines: 40 }, 93],
    ["41 lines", { changedLines: 41 }, 85],
    ["an unknown size", { changedLines: undefined }, 85],
    ["a second attempt", { attempt: 2 }, 95],
    ["a third attempt", { attempt: 3 }, 90],
    ["an unknown rule", { rule: NO_STATS }, 95],
    ["a rejected rule", { rule: { successes: 3, failures: 0, rejections: 1 } }, 90],
  ])("scores %s", (_, change, score) => {
    expect(trustScore({ ...best, ...change }).score).toBe(score);
  });

  it.each<[Partial<TrustSignals>, number, string]>([
    [{ covered: false, attempt: 2 }, 80, "high"],
    [{ testsPassed: false }, 75, "medium"],
    [{ testsPassed: false, covered: false }, 60, "medium"],
    [{ testsPassed: false, covered: false, attempt: 2 }, 55, "low"],
  ])("levels %j", (change, score, level) => {
    expect(trustScore({ ...best, ...change })).toMatchObject({ score, level });
  });
});
