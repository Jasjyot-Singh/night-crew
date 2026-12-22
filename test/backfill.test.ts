import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { backfillMemory } from "../src/state/backfill.ts";
import { guardMemory, openShiftMemory } from "../src/state/memory.ts";
import type { ItemStatus } from "../src/types.ts";
import { emptyLedger, fakeMemory, ledgerEntry, workItem } from "./flowFakes.ts";
import { useTempCwd } from "./helpers.ts";

const temp = useTempCwd();

function ledger() {
  const filled = emptyLedger();
  const statuses: ItemStatus[] = ["ready", "merged", "rejected", "gave_up", "in_progress"];
  statuses.forEach((status, index) => {
    const item = workItem(`lib/${status}.js`);
    filled.entries[item.id] = { ...ledgerEntry(item, status), pr: index + 1 };
  });
  return filled;
}

const backfilled = (count: number) => ({ agent: "memory", event: "memory_backfilled", data: { count } });

describe("backfillMemory", () => {
  it("records passed outcomes and rejections once", async () => {
    const memory = fakeMemory();
    const log = vi.fn();
    await backfillMemory(ledger(), memory, log);
    expect(memory.outcomes).toMatchObject([
      { file: "lib/ready.js", outcome: "passed", attempt: 1, pr: 1 },
      { file: "lib/merged.js", outcome: "passed", pr: 2 },
    ]);
    expect(memory.decisions).toMatchObject([{ file: "lib/rejected.js", decision: "rejected", pr: 3 }]);
    expect(log).toHaveBeenLastCalledWith(backfilled(3));

    await backfillMemory(ledger(), memory, log);
    expect(memory.outcomes).toHaveLength(2);
    expect(memory.decisions).toHaveLength(1);
    expect(log).toHaveBeenLastCalledWith(backfilled(0));
  });

  it("finds what an earlier process stored", async () => {
    const path = join(temp(), "memory.json");
    const log = vi.fn();
    await backfillMemory(ledger(), openShiftMemory(path, () => false), log);
    await backfillMemory(ledger(), openShiftMemory(path, () => false), log);
    expect(log.mock.calls).toEqual([[backfilled(3)], [backfilled(0)]]);
  });

  it("records nothing when memory cannot be read", async () => {
    const memory = fakeMemory();
    memory.has = async () => {
      throw new Error("locked");
    };
    const log = vi.fn();
    await backfillMemory(ledger(), guardMemory(memory, log), log);
    expect(memory.outcomes).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "memory_failed" }));
    expect(log).toHaveBeenLastCalledWith(backfilled(0));
  });
});
