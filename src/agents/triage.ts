import type { PolicyConfig } from "../config.ts";
import type { Ledger } from "../state/ledger.ts";
import type { Log } from "../state/logger.ts";
import type { WorkItem } from "../types.ts";

export interface TriageInput {
  items: WorkItem[];
  policy: PolicyConfig;
  ledger: Ledger;
  isRecentlyChanged: (file: string) => boolean | Promise<boolean>;
  memoryAdvice?: (item: WorkItem) => string | undefined;
  log?: Log;
}

export interface Skipped {
  item: WorkItem;
  reason: string;
}

export interface TriageResult {
  queue: WorkItem[];
  skipped: Skipped[];
}

function isUnder(file: string, prefix: string): boolean {
  if (prefix.endsWith("/")) return file.startsWith(prefix);
  return file === prefix || file.startsWith(`${prefix}/`);
}

/** Rules 2 to 6, in order: the first that fails is the reason. */
async function skipReason(item: WorkItem, input: TriageInput): Promise<string | undefined> {
  const { policy, isRecentlyChanged, memoryAdvice } = input;
  if (!policy.allowedRules.includes(item.rule)) return "rule not on the safe allowlist";
  if (policy.excludedPaths.some((p) => isUnder(item.file, p))) return "excluded path";
  if (!policy.testedPaths.some((p) => isUnder(item.file, p))) return "no tests cover this file";
  if (await isRecentlyChanged(item.file)) {
    return `changed in the last ${policy.recentChangeHours} hours`;
  }
  return memoryAdvice?.(item);
}

function queueOrder(ledger: Ledger): (a: WorkItem, b: WorkItem) => number {
  const resume = (item: WorkItem): number =>
    ledger.entries[item.id]?.status === "in_progress" ? 0 : 1;
  return (a, b) =>
    resume(a) - resume(b) || a.issues.length - b.issues.length || a.file.localeCompare(b.file);
}

export async function triage(input: TriageInput): Promise<TriageResult> {
  const queue: WorkItem[] = [];
  const skipped: Skipped[] = [];
  for (const item of input.items) {
    const status = input.ledger.entries[item.id]?.status;
    if (status === "ready" || status === "gave_up") continue;
    const reason = await skipReason(item, input);
    if (reason) skipped.push({ item, reason });
    else queue.push(item);
  }
  queue.sort(queueOrder(input.ledger));
  const data = { queued: queue.length, skipped: skipped.length };
  input.log?.({ agent: "triage", event: "triage_done", data });
  return { queue, skipped };
}
