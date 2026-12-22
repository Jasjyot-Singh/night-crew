import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  endAttempt,
  loadLedger,
  resetNightCountersIfNewNight,
  saveLedger,
  setStatus,
  startAttempt,
  upsertEntry,
  type Ledger,
} from "../src/state/ledger.ts";
import { useTempDir } from "./helpers.ts";

const temp = useTempDir();
const now = new Date(2026, 11, 23, 1, 0);
const later = new Date(2026, 11, 23, 2, 0);

function ledgerWithEntry(): Ledger {
  const ledger = loadLedger(join(temp(), "none.json"));
  upsertEntry(
    ledger,
    {
      id: "a",
      rule: "javascript:S3504",
      file: "lib/a.js",
      issueKeys: ["k1"],
      status: "queued",
      branch: "nightshift/a",
      attempts: [],
    },
    now,
  );
  return ledger;
}

describe("ledger", () => {
  it("is empty when the file is missing", () => {
    expect(loadLedger(join(temp(), "none.json"))).toEqual({
      entries: {},
      counters: { tirionCalls: 0, prsOpened: 0, night: "" },
    });
  });

  it("round-trips through an atomic write that creates the directory", () => {
    const path = join(temp(), "state", "ledger.json");
    const ledger = ledgerWithEntry();
    saveLedger(ledger, path);
    saveLedger(ledger, path);
    expect(loadLedger(path)).toEqual(ledger);
    expect(existsSync(`${path}.tmp`)).toBe(false);
  });

  it("throws on a corrupt file instead of resetting it", () => {
    const path = join(temp(), "ledger.json");
    writeFileSync(path, "{");
    expect(() => loadLedger(path)).toThrow(SyntaxError);
  });

  it("upserts, keeping fields not given again", () => {
    const ledger = ledgerWithEntry();
    ledger.entries.a.pr = 7;
    const { pr, updatedAt, ...rest } = ledger.entries.a;
    upsertEntry(ledger, { ...rest, status: "ready" }, later);
    expect(ledger.entries.a).toMatchObject({ pr, status: "ready", updatedAt: later.toISOString() });
    expect(updatedAt).toBe(now.toISOString());
  });

  it("sets and clears the status reason", () => {
    const ledger = ledgerWithEntry();
    setStatus(ledger, "a", "gave_up", "tests failed", later);
    expect(ledger.entries.a).toMatchObject({ status: "gave_up", reason: "tests failed" });
    setStatus(ledger, "a", "in_progress", undefined, later);
    expect(ledger.entries.a.reason).toBeUndefined();
  });

  it("starts and ends numbered attempts", () => {
    const ledger = ledgerWithEntry();
    expect(startAttempt(ledger, "a", now).n).toBe(1);
    expect(startAttempt(ledger, "a", now).n).toBe(2);
    expect(endAttempt(ledger, "a", { outcome: "failed", reason: "gate" }, later)).toEqual({
      n: 2,
      startedAt: now.toISOString(),
      endedAt: later.toISOString(),
      outcome: "failed",
      reason: "gate",
    });
  });

  it("rejects unknown ids and missing attempts", () => {
    const ledger = ledgerWithEntry();
    expect(() => setStatus(ledger, "zz", "ready")).toThrow("Unknown ledger entry");
    expect(() => endAttempt(ledger, "a", {})).toThrow("No attempt");
  });

  it("resets counters only when the local date changes", () => {
    const ledger = ledgerWithEntry();
    resetNightCountersIfNewNight(ledger, now);
    ledger.counters.tirionCalls = 5;
    resetNightCountersIfNewNight(ledger, later);
    expect(ledger.counters.tirionCalls).toBe(5);
    resetNightCountersIfNewNight(ledger, new Date(2026, 11, 24, 0, 1));
    expect(ledger.counters).toEqual({ tirionCalls: 0, prsOpened: 0, night: "2026-12-24" });
  });
});
