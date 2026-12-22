import type { PolicyConfig } from "../config.ts";
import type { Ledger } from "../state/ledger.ts";
import type { Log } from "../state/logger.ts";
import type { ShiftMemory } from "../state/memory.ts";
import { isDone, type WorkItem } from "../types.ts";

export interface TriageInput {
  items: WorkItem[];
  policy: PolicyConfig;
  ledger: Ledger;
  isRecentlyChanged: (file: string) => boolean | Promise<boolean>;
  memoryAdvice?: (item: WorkItem) => Promise<MemoryAdvice> | MemoryAdvice;
  log?: Log;
}

/** What Shift Memory says about an item: skip it, or queue it after the others. */
export interface MemoryAdvice {
  skip?: string;
  downgrade?: boolean;
}

/** Failures without any success after which a rule goes to the back of the queue. */
const FAILURES_TO_DOWNGRADE = 2;

export function adviseFrom(
  memory: Pick<ShiftMemory, "ruleStats">,
): (item: WorkItem) => Promise<MemoryAdvice> {
  return async ({ rule }) => {
    const { successes, failures, rejections } = await memory.ruleStats(rule);
    if (rejections > 0) return { skip: "rejected by a human before" };
    return { downgrade: successes === 0 && failures >= FAILURES_TO_DOWNGRADE };
  };
}

export interface Skipped {
  item: WorkItem;
  reason: string;
}

export interface TriageResult {
  queue: WorkItem[];
  skipped: Skipped[];
}

export function isUnder(file: string, prefix: string): boolean {
  if (prefix.endsWith("/")) return file.startsWith(prefix);
  return file === prefix || file.startsWith(`${prefix}/`);
}

/** Rules 2 to 5, in order: the first that fails is the reason. */
async function policyReason(item: WorkItem, input: TriageInput): Promise<string | undefined> {
  const { policy, isRecentlyChanged } = input;
  if (!policy.allowedRules.includes(item.rule)) return "rule not on the safe allowlist";
  if (policy.excludedPaths.some((p) => isUnder(item.file, p))) return "excluded path";
  if (!policy.testedPaths.some((p) => isUnder(item.file, p))) return "no tests cover this file";
  if (await isRecentlyChanged(item.file)) {
    return `changed in the last ${policy.recentChangeHours} hours`;
  }
  return undefined;
}

/** More than the dashboard shows, since a cycle finishes some of them. */
const LISTED_NEXT = 10;

function queueOrder(
  ledger: Ledger,
  downgraded: Set<string>,
): (a: WorkItem, b: WorkItem) => number {
  const resume = (item: WorkItem): number =>
    ledger.entries[item.id]?.status === "in_progress" ? 0 : 1;
  const last = (item: WorkItem): number => (downgraded.has(item.id) ? 1 : 0);
  return (a, b) =>
    resume(a) - resume(b) ||
    last(a) - last(b) ||
    a.issues.length - b.issues.length ||
    a.file.localeCompare(b.file);
}

export async function triage(input: TriageInput): Promise<TriageResult> {
  const queue: WorkItem[] = [];
  const skipped: Skipped[] = [];
  const downgraded = new Set<string>();
  for (const item of input.items) {
    const status = input.ledger.entries[item.id]?.status;
    if (isDone(status)) continue;
    let reason = await policyReason(item, input);
    const advice = reason ? undefined : await input.memoryAdvice?.(item);
    reason ??= advice?.skip;
    if (advice?.downgrade) downgraded.add(item.id);
    if (reason) skipped.push({ item, reason });
    else queue.push(item);
  }
  queue.sort(queueOrder(input.ledger, downgraded));
  // `next` is for the dashboard's "next up" list.
  const next = queue.slice(0, LISTED_NEXT).map(({ id, rule, file }) => ({ id, rule, file }));
  const data = { queued: queue.length, skipped: skipped.length, next };
  input.log?.({ agent: "triage", event: "triage_done", data });
  return { queue, skipped };
}
