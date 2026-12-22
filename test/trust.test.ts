import { describe, expect, it } from "vitest";
import { levelOf, trustScore, type TrustPolicy, type TrustSignals } from "../src/agents/trust.ts";
import { loadConfig } from "../src/config.ts";
import { NO_STATS } from "../src/state/memory.ts";

const policy: TrustPolicy = {
  ruleRisk: { "javascript:S7778": "low", "javascript:S3504": "medium", "custom:high": "high" },
  lowRiskPaths: ["examples/"],
};

const best: TrustSignals = {
  testsPassed: true,
  gateOk: true,
  newIssues: 0,
  rule: "javascript:S7778",
  file: "examples/demo.js",
  changedLines: 2,
  attempt: 1,
  stats: { successes: 1, failures: 0, rejections: 0 },
  modelSteps: 2,
};

const score = (change: Partial<TrustSignals> = {}) => trustScore({ ...best, ...change }, policy);

describe("trustScore", () => {
  it("gives one reason with its points per factor", () => {
    expect(score()).toEqual({
      score: 91,
      level: "high",
      reasons: [
        "Rule risk: low, joining consecutive calls keeps their order and arguments (+20)",
        "Track record: 1 success(es), 0 failure(s) with this rule (+13)",
        "Diff of 2 changed line(s) (+18)",
        "Fixed on the first attempt (+15)",
        "Code path: example or demo code (+15)",
        "Tirion effort: 2 model step(s) (+10)",
      ],
      requiredChecks: "Required checks: ✅ tests passed · ✅ quality gate OK · ✅ 0 new issues",
    });
  });

  it.each<[string, Partial<TrustSignals>, number]>([
    ["a medium-risk rule", { rule: "javascript:S3504" }, 81],
    ["a high-risk rule", { rule: "custom:high" }, 71],
    ["a rule that is not in the map", { rule: "constructor" }, 81],
    ["a rule without history", { stats: NO_STATS }, 88],
    ["a long good record", { stats: { successes: 9, failures: 0, rejections: 0 } }, 96],
    ["a failing record", { stats: { successes: 0, failures: 4, rejections: 0 } }, 81],
    ["a rejected rule", { stats: { successes: 9, failures: 0, rejections: 1 } }, 78],
    ["no changed line", { changedLines: 0 }, 93],
    ["25 lines", { changedLines: 25 }, 80],
    ["80 lines", { changedLines: 80 }, 74],
    ["an unknown size", { changedLines: undefined }, 81],
    ["a second attempt", { attempt: 2 }, 83],
    ["a third attempt", { attempt: 3 }, 76],
    ["production code", { file: "lib/router.js" }, 81],
    ["3 model steps", { modelSteps: 3 }, 91],
    ["4 model steps", { modelSteps: 4 }, 87],
    ["6 model steps", { modelSteps: 6 }, 87],
    ["7 model steps", { modelSteps: 7 }, 83],
    ["unknown model steps", { modelSteps: undefined }, 87],
  ])("scores %s", (_, change, expected) => {
    expect(score(change).score).toBe(expected);
  });

  it.each<[Partial<TrustSignals>, string]>([
    [{ testsPassed: false }, "Required check failed: tests did not pass"],
    [{ gateOk: false }, "Required check failed: quality gate not OK"],
    [{ newIssues: 2 }, "Required check failed: 2 new issue(s)"],
  ])("scores 0 when a required check fails: %j", (change, reason) => {
    const result = score(change);
    expect(result).toMatchObject({ score: 0, level: "low", reasons: [reason] });
    expect(result.requiredChecks).toContain("❌");
  });

  it.each([
    [80, "high"],
    [79, "medium"],
    [60, "medium"],
    [59, "low"],
  ])("levels %d as %s", (value, level) => {
    expect(levelOf(value)).toBe(level);
  });

  it("has a risk and a note for every rule the shipped config allows", () => {
    const { policy: shipped } = loadConfig("nightcrew.config.json", {});
    for (const rule of shipped.allowedRules) {
      expect(shipped.ruleRisk[rule], rule).toBeDefined();
      expect(trustScore({ ...best, rule }, shipped).reasons[0]).toContain(", ");
    }
  });
});
