import type { LedgerEntry } from "../types.ts";
import type { Ledger } from "./ledger.ts";
import type { Log } from "./logger.ts";
import type { ShiftMemory } from "./memory.ts";

type BackfillMemory = Pick<ShiftMemory, "has" | "recordOutcome" | "recordDecision">;

/** Records what the entry says and memory lacks; returns whether it recorded anything. */
async function backfillEntry(entry: LedgerEntry, memory: BackfillMemory): Promise<boolean> {
  const { status, rule, file, pr, attempts } = entry;
  if (status === "ready" || status === "merged") {
    if (await memory.has("outcome", rule, file)) return false;
    const attempt = attempts.at(-1)?.n ?? 1;
    await memory.recordOutcome({ rule, file, outcome: "passed", attempt, pr });
    return true;
  }
  // A decision is about a pull request, so there is none to record without one.
  if (status !== "rejected" || pr === undefined) return false;
  if (await memory.has("rejected", rule, file)) return false;
  await memory.recordDecision({ rule, file, pr, decision: "rejected", by: "backfill" });
  return true;
}

/**
 * Fills Shift Memory from the ledger, for work that ended without being remembered. Pass the guarded
 * memory: a failing call must not stop the shift.
 */
export async function backfillMemory(ledger: Ledger, memory: BackfillMemory, log: Log): Promise<void> {
  let count = 0;
  for (const entry of Object.values(ledger.entries)) {
    if (await backfillEntry(entry, memory)) count += 1;
  }
  log({ agent: "memory", event: "memory_backfilled", data: { count } });
}
