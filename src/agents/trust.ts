import type { RuleStats } from "../state/memory.ts";

export type TrustLevel = "high" | "medium" | "low";

export const TRUST_LEVELS: TrustLevel[] = ["high", "medium", "low"];

export const trustLabel = (level: TrustLevel): string => `trust:${level}`;

export interface TrustSignals {
  testsPassed: boolean;
  gateOk: boolean;
  newIssues: number;
  /** The changed file is under `policy.testedPaths`. */
  covered: boolean;
  /** Added plus removed lines of the whole pull request; unknown when absent. */
  changedLines?: number;
  attempt: number;
  rule: RuleStats;
}

export interface TrustScore {
  score: number;
  level: TrustLevel;
  reasons: string[];
}

type Points = [points: number, why: string];

function sizePoints(lines: number | undefined): Points {
  if (lines === undefined) return [0, "Diff size unknown"];
  const why = `Diff of ${lines} changed line(s)`;
  if (lines <= 10) return [15, why];
  return [lines <= 40 ? 8 : 0, why];
}

function attemptPoints(attempt: number): Points {
  if (attempt === 1) return [10, "Fixed on the first attempt"];
  return [attempt === 2 ? 5 : 0, `Needed ${attempt} attempts`];
}

function trackPoints({ successes, rejections }: RuleStats): Points {
  if (rejections > 0) return [0, "A human rejected a fix of this rule before"];
  if (successes > 0) return [10, `${successes} earlier success(es) with this rule`];
  return [5, "No track record for this rule yet"];
}

export function levelOf(score: number): TrustLevel {
  if (score >= 80) return "high";
  return score >= 60 ? "medium" : "low";
}

/** How much checking a pull request needs: the higher the score, the less. */
export function trustScore(signals: TrustSignals): TrustScore {
  const { testsPassed, gateOk, newIssues, covered } = signals;
  const clean = gateOk && newIssues === 0;
  const points: Points[] = [
    testsPassed ? [25, "Tests passed"] : [0, "Tests did not pass"],
    clean ? [25, "Quality gate OK with no new issues"] : [0, "Quality gate not clean"],
    covered ? [15, "Changed file is covered by tests"] : [0, "Changed file is not covered by tests"],
    sizePoints(signals.changedLines),
    attemptPoints(signals.attempt),
    trackPoints(signals.rule),
  ];
  const score = points.reduce((sum, [value]) => sum + value, 0);
  const reasons = points.map(([value, why]) => `${why} (+${value})`);
  return { score, level: levelOf(score), reasons };
}
