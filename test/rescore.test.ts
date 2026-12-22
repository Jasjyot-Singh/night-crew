import { describe, expect, it, vi } from "vitest";
import { rescore } from "../src/agents/rescore.ts";
import { NO_STATS } from "../src/state/memory.ts";
import type { Attempt, LedgerEntry } from "../src/types.ts";
import { emptyLedger, ledgerEntry, policy, workItem } from "./flowFakes.ts";

const attempt = (n: number, extra: Partial<Attempt> = {}): Attempt => ({
  n,
  startedAt: "",
  outcome: "passed",
  commit: `sha${n}`,
  diff: { files: [], added: 1, removed: 1 },
  ...extra,
});

async function run(extra: Partial<LedgerEntry>) {
  const item = workItem("lib/a.js");
  const ledger = emptyLedger();
  ledger.entries[item.id] = { ...ledgerEntry(item, "ready"), pr: 7, trustScore: 95, ...extra };
  const memory = { ruleStats: vi.fn(async () => NO_STATS) };
  const summary = await rescore({ ledger, memory, policy });
  return { summary, entry: ledger.entries[item.id] };
}

const sizeReason = (entry: LedgerEntry) => entry.trustReasons?.find((r) => r.startsWith("Diff"));

describe("rescore", () => {
  it("writes score, level and reasons, and says that GitHub was not called", async () => {
    const { summary, entry } = await run({ attempts: [attempt(1, { modelSteps: 2 })] });
    // 10 risk + 10 track + 18 size + 15 attempt + 5 path + 10 effort
    expect(entry).toMatchObject({ trustScore: 68, trustLevel: "medium" });
    expect(entry.trustReasons).toContain("Tirion effort: 2 model step(s) (+10)");
    expect(summary).toContain("Rescored 1 pull request(s) in the local ledger.");
    expect(summary).toContain("#7  95 -> 68 (medium)");
    expect(summary).toContain("GitHub was not called: labels and comments are unchanged.");
  });

  it("sums the committed attempts, or prefers the stored diff of the pull request", async () => {
    const attempts = [
      attempt(1, { outcome: "failed", reason: "quality gate ERROR" }),
      attempt(2, { outcome: "failed", commit: undefined, diff: undefined }),
      attempt(3),
    ];
    const summed = await run({ attempts });
    expect(sizeReason(summed.entry)).toContain("4 changed line(s)");
    expect(summed.entry.trustReasons).toContain("Needed 3 attempts (+0)");
    const stored = await run({ attempts, prDiff: { files: [], added: 5, removed: 4 } });
    expect(sizeReason(stored.entry)).toContain("9 changed line(s)");
  });

  it.each<[string, Attempt[]]>([
    ["no committed attempt", []],
    ["a committed attempt without a diff", [attempt(1, { diff: undefined })]],
  ])("calls the size unknown with %s", async (_, attempts) => {
    const { entry } = await run({ attempts });
    expect(entry.trustReasons).toContain("Diff size unknown (+8)");
  });

  it.each([
    ["quality gate ERROR with 1 new issue(s)", ["Required check failed: quality gate not OK"]],
    ["tests failed", ["Required check failed: tests did not pass", "Required check failed: quality gate not OK"]],
  ])("scores a given-up pull request 0 (%s)", async (reason, reasons) => {
    const attempts = [attempt(1, { outcome: "failed", reason })];
    const { entry } = await run({ status: "gave_up", attempts });
    expect(entry).toMatchObject({ trustScore: 0, trustLevel: "low", trustReasons: reasons });
  });

  it("leaves entries without a pull request alone", async () => {
    const { summary, entry } = await run({ pr: undefined });
    expect(entry.trustScore).toBe(95);
    expect(summary).toContain("Rescored 0 pull request(s)");
  });
});
