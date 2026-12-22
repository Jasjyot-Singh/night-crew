import { describe, expect, it, vi } from "vitest";
import { triage, type TriageInput } from "../src/agents/triage.ts";
import type { ItemStatus } from "../src/types.ts";
import { emptyLedger, ledgerEntry, policy, workItem } from "./flowFakes.ts";

const run = (input: Partial<TriageInput>) =>
  triage({
    items: [],
    policy,
    ledger: emptyLedger(),
    isRecentlyChanged: () => false,
    ...input,
  });

describe("triage", () => {
  it("ignores finished items without reporting them", async () => {
    const items = [workItem("lib/a.js"), workItem("lib/b.js")];
    const ledger = emptyLedger();
    for (const [index, status] of (["ready", "gave_up"] as ItemStatus[]).entries()) {
      ledger.entries[items[index].id] = ledgerEntry(items[index], status);
    }
    expect(await run({ items, ledger })).toEqual({ queue: [], skipped: [] });
  });

  it.each([
    [workItem("test/a.js", 1, "javascript:S1"), "rule not on the safe allowlist"],
    [workItem("test/a.js"), "excluded path"],
    [workItem("src/a.js"), "no tests cover this file"],
    [workItem("index.jsx"), "no tests cover this file"],
    [workItem("lib/recent.js"), "changed in the last 24 hours"],
    [workItem("lib/remembered.js"), "rejected before"],
  ])("gives the first failing rule as the reason (%#)", async (item, reason) => {
    const result = await run({
      items: [item],
      isRecentlyChanged: async (file) => file !== "lib/remembered.js",
      memoryAdvice: () => ({ skip: "rejected before" }),
    });
    expect(result).toEqual({ queue: [], skipped: [{ item, reason }] });
  });

  it("queues resumable items first, then fewer issues, then by path", async () => {
    const items = [
      workItem("lib/c.js", 1),
      workItem("lib/a.js", 3),
      workItem("lib/b.js", 1),
      workItem("index.js", 5),
    ];
    const ledger = emptyLedger();
    ledger.entries[items[3].id] = ledgerEntry(items[3], "in_progress");
    const log = vi.fn();
    const { queue } = await run({ items, ledger, log });
    expect(queue.map((i) => i.file)).toEqual(["index.js", "lib/b.js", "lib/c.js", "lib/a.js"]);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ event: "triage_done", data: expect.objectContaining({ queued: 4, skipped: 0 }) }),
    );
  });
});
