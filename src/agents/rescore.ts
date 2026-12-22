import type { Ledger } from "../state/ledger.ts";
import type { ShiftMemory } from "../state/memory.ts";
import type { Attempt, ItemStatus, LedgerEntry } from "../types.ts";
import { trustScore, type TrustPolicy } from "./trust.ts";

/** A pull request reaches these states only after every required check passed. */
const VERIFIED = new Set<ItemStatus>(["ready", "merged", "rejected"]);

const lines = ({ added, removed }: { added: number; removed: number }): number => added + removed;

/**
 * The size of the whole pull request: as stored, else the sum of the committed attempts' diffs.
 * Unknown when one of those has no diff.
 */
function changedLines({ prDiff, attempts }: LedgerEntry): number | undefined {
  if (prDiff) return lines(prDiff);
  const committed = attempts.filter((attempt) => attempt.commit);
  if (committed.length === 0 || committed.some((attempt) => !attempt.diff)) return undefined;
  return committed.reduce((sum, { diff }) => sum + (diff ? lines(diff) : 0), 0);
}

function scoredAttempt({ attempts }: LedgerEntry): Attempt | undefined {
  return attempts.findLast((attempt) => attempt.outcome === "passed") ?? attempts.at(-1);
}

function checksOf(entry: LedgerEntry, attempt: Attempt | undefined) {
  if (VERIFIED.has(entry.status)) return { testsPassed: true, gateOk: true, newIssues: 0 };
  // Only a pull request that got as far as the gate is known to have passed the tests.
  const atGate = attempt?.reason?.startsWith("quality gate") === true;
  return { testsPassed: atGate, gateOk: false, newIssues: 0 };
}

export interface RescoreDeps {
  ledger: Ledger;
  memory: Pick<ShiftMemory, "ruleStats">;
  policy: TrustPolicy;
}

/** Scores every ledger entry with a pull request again. Changes the given ledger only. */
export async function rescore({ ledger, memory, policy }: RescoreDeps): Promise<string> {
  const rows: string[] = [];
  for (const entry of Object.values(ledger.entries)) {
    if (!entry.pr) continue;
    const attempt = scoredAttempt(entry);
    const signals = {
      ...checksOf(entry, attempt),
      rule: entry.rule,
      file: entry.file,
      changedLines: changedLines(entry),
      attempt: attempt?.n ?? 1,
      modelSteps: attempt?.modelSteps,
      stats: await memory.ruleStats(entry.rule),
    };
    const { score, level, reasons } = trustScore(signals, policy);
    const before = entry.trustScore ?? "-";
    Object.assign(entry, { trustScore: score, trustLevel: level, trustReasons: reasons });
    rows.push(`#${entry.pr}  ${before} -> ${score} (${level})  ${entry.id}`);
  }
  return [
    `Rescored ${rows.length} pull request(s) in the local ledger.`,
    ...rows,
    "GitHub was not called: labels and comments are unchanged.",
  ].join("\n");
}
