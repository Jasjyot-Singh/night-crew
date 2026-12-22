import type { PolicyConfig } from "../config.ts";
import type { RuleStats } from "../state/memory.ts";
import type { RuleRisk, TrustLevel } from "../types.ts";
import { isUnder } from "./triage.ts";

export type { TrustLevel };

export const TRUST_LEVELS: TrustLevel[] = ["high", "medium", "low"];

export const trustLabel = (level: TrustLevel): string => `trust:${level}`;

export type TrustPolicy = Pick<PolicyConfig, "ruleRisk" | "lowRiskPaths">;

export interface TrustSignals {
  testsPassed: boolean;
  gateOk: boolean;
  newIssues: number;
  rule: string;
  file: string;
  /** Added plus removed lines of the whole pull request; unknown when absent. */
  changedLines?: number;
  attempt: number;
  stats: RuleStats;
  /** Model steps of the attempt's Tirion run; unknown when absent. */
  modelSteps?: number;
}

export interface TrustScore {
  score: number;
  level: TrustLevel;
  reasons: string[];
  /** The checks a pull request must pass before it is scored at all. */
  requiredChecks: string;
}

type Points = [points: number, why: string];

const RISK_POINTS: Record<RuleRisk, number> = { low: 20, medium: 10, high: 0 };

/** Why each rule of the default config has its risk. */
const RISK_NOTES: Record<string, string> = {
  "javascript:S7778": "joining consecutive calls keeps their order and arguments",
  "javascript:S6666": "spread passes the same arguments as apply",
  "javascript:S7765": "includes() asks the same question as an indexOf() comparison",
  "javascript:S7781": "replaceAll() does what a global replace() did",
  "javascript:S6535": "a useless escape does not change the string",
  "javascript:S6557": "startsWith()/endsWith() replace an equivalent comparison",
  "javascript:S7780": "String.raw spells the same characters",
  "javascript:S3504": "let and const change hoisting and closures",
  "javascript:S7773": "Number.isNaN does not coerce like isNaN",
  "javascript:S6582": "a?.b differs from a && a.b on falsy values",
  "javascript:S4138": "for-of treats array-likes and holes differently",
};

function riskPoints(rule: string, { ruleRisk }: TrustPolicy): Points {
  const risk = Object.hasOwn(ruleRisk, rule) ? ruleRisk[rule] : "medium";
  const note = Object.hasOwn(RISK_NOTES, rule) ? `, ${RISK_NOTES[rule]}` : "";
  return [RISK_POINTS[risk], `Rule risk: ${risk}${note}`];
}

function trackPoints({ successes, failures, rejections }: RuleStats): Points {
  if (rejections > 0) return [0, "Track record: a human rejected a fix of this rule before"];
  const points = Math.round((20 * (successes + 1)) / (successes + failures + 2));
  return [points, `Track record: ${successes} success(es), ${failures} failure(s) with this rule`];
}

function sizePoints(lines: number | undefined): Points {
  if (lines === undefined) return [8, "Diff size unknown"];
  return [Math.round(20 * Math.exp(-lines / 25)), `Diff of ${lines} changed line(s)`];
}

function attemptPoints(attempt: number): Points {
  if (attempt === 1) return [15, "Fixed on the first attempt"];
  return [attempt === 2 ? 7 : 0, `Needed ${attempt} attempts`];
}

function pathPoints(file: string, { lowRiskPaths }: TrustPolicy): Points {
  const low = lowRiskPaths.some((path) => isUnder(file, path));
  return low ? [15, "Code path: example or demo code"] : [5, "Code path: runs in production"];
}

function effortPoints(steps: number | undefined): Points {
  if (steps === undefined) return [6, "Tirion effort unknown"];
  const why = `Tirion effort: ${steps} model step(s)`;
  if (steps <= 3) return [10, why];
  return [steps <= 6 ? 6 : 2, why];
}

export function levelOf(score: number): TrustLevel {
  if (score >= 80) return "high";
  return score >= 60 ? "medium" : "low";
}

function requiredChecks({ testsPassed, gateOk, newIssues }: TrustSignals) {
  const checks: [passed: boolean, ok: string, failed: string][] = [
    [testsPassed, "tests passed", "tests did not pass"],
    [gateOk, "quality gate OK", "quality gate not OK"],
    [newIssues === 0, "0 new issues", `${newIssues} new issue(s)`],
  ];
  const failures = checks.filter(([passed]) => !passed).map(([, , failed]) => failed);
  const line = checks.map(([passed, ok, failed]) => (passed ? `✅ ${ok}` : `❌ ${failed}`));
  return { failures, line: `Required checks: ${line.join(" · ")}` };
}

/** How much checking a pull request needs: the higher the score, the less. */
export function trustScore(signals: TrustSignals, policy: TrustPolicy): TrustScore {
  const { failures, line } = requiredChecks(signals);
  if (failures.length > 0) {
    const reasons = failures.map((failed) => `Required check failed: ${failed}`);
    return { score: 0, level: "low", reasons, requiredChecks: line };
  }
  const points: Points[] = [
    riskPoints(signals.rule, policy),
    trackPoints(signals.stats),
    sizePoints(signals.changedLines),
    attemptPoints(signals.attempt),
    pathPoints(signals.file, policy),
    effortPoints(signals.modelSteps),
  ];
  const score = points.reduce((sum, [value]) => sum + value, 0);
  const reasons = points.map(([value, why]) => `${why} (+${value})`);
  return { score, level: levelOf(score), reasons, requiredChecks: line };
}
