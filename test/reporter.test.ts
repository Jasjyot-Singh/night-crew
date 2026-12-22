import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildReport,
  defaultSince,
  publishReport,
  readEvents,
  type LogRecord,
} from "../src/agents/reporter.ts";
import { localDate } from "../src/state/logger.ts";
import { emptyLedger, ledgerEntry, workItem } from "./flowFakes.ts";
import { useTempDir } from "./helpers.ts";

const temp = useTempDir();
const now = new Date("2026-12-23T06:00:00Z");

const record = (ts: string, event: string, extra: Partial<LogRecord> = {}): LogRecord => ({
  ts,
  agent: "loop",
  event,
  ...extra,
});

const usage = "Tirion usage: est. $0.25 (subscription, not billed)";
const night = [
  record("2026-12-22T22:00:00Z", "shift_start"),
  record("2026-12-22T22:01:00Z", "triage_done", { data: { queued: 5 } }),
  record("2026-12-22T22:05:00Z", "heartbeat"),
  record("2026-12-22T22:10:00Z", "heartbeat"),
  record("2026-12-22T22:22:00Z", "heartbeat"),
  record("2026-12-22T22:30:00Z", "restart_detected", { item: "i", data: { lastStep: "fix" } }),
  record("2026-12-22T22:30:01Z", "resume", { item: "i", data: { message: "resumed at step 4/6 (test)" } }),
  record("2026-12-22T22:31:00Z", "drill_injected", { agent: "drill", item: "i" }),
  record("2026-12-22T22:40:00Z", "tirion_done", { message: usage }),
  record("2026-12-22T22:41:00Z", "tirion_done", { message: usage }),
  record("2026-12-22T22:42:00Z", "tirion_done", {
    message: "Tirion usage: unknown (subscription, not billed)",
  }),
  record("2026-12-22T23:00:00Z", "item_ready"),
  record("2026-12-23T01:00:00Z", "cycle_failed", { level: "error", data: { error: "offline" } }),
  record("2026-12-23T04:00:00Z", "shift_end"),
];

function filledLedger() {
  const ledger = emptyLedger();
  const add = (file: string, status: "ready" | "gave_up" | "queued", updatedAt: string) => {
    const item = workItem(file);
    ledger.entries[item.id] = { ...ledgerEntry(item, status), updatedAt };
    return ledger.entries[item.id];
  };
  const ready = add("lib/ready.js", "ready", "2026-12-22T23:00:00Z");
  ready.prUrl = "https://github.com/me/target/pull/7";
  ready.attempts = [{ n: 1, startedAt: "" }];
  add("lib/old.js", "ready", "2026-12-20T23:00:00Z");
  add("lib/lost.js", "gave_up", "2026-12-23T00:00:00Z").reason = "tests failed";
  add("lib/later.js", "queued", "2026-12-22T23:30:00Z");
  return ledger;
}

const write = (name: string, records: LogRecord[], extra = "") =>
  writeFileSync(join(temp(), name), records.map((r) => JSON.stringify(r)).join("\n") + extra);

describe("readEvents", () => {
  it("reads every run file from `since` on and skips malformed lines", () => {
    write("2026-12-23.jsonl", [record("2026-12-23T01:00:00Z", "b")], '\n{"ts":\nnull\n{"event":"x"}\n');
    write("2026-12-22.jsonl", [
      record("2026-12-21T01:00:00Z", "old"),
      record("2026-12-22T23:00:00Z", "a"),
    ]);
    write("2026-12-22.log", [record("2026-12-22T23:00:00Z", "not-read")]);
    const events = readEvents(temp(), new Date("2026-12-22T00:00:00Z"));
    expect(events.map((e) => e.event)).toEqual(["a", "b"]);
    expect(readEvents(join(temp(), "none"), now)).toEqual([]);
  });

  it("defaults to the earliest shift_start of the last 16 hours", () => {
    expect(defaultSince(temp(), now).toISOString()).toBe("2026-12-22T14:00:00.000Z");
    write("2026-12-22.jsonl", [
      record("2026-12-22T13:00:00Z", "shift_start"),
      record("2026-12-22T20:00:00Z", "shift_start"),
      record("2026-12-22T22:00:00Z", "shift_start"),
    ]);
    expect(defaultSince(temp(), now).toISOString()).toBe("2026-12-22T20:00:00.000Z");
  });
});

describe("buildReport", () => {
  it("summarises the night", () => {
    const report = buildReport({ ledger: filledLedger(), events: night, now });
    for (const part of [
      "1 PR(s) ready, 1 gave up, 3 Tirion call(s), 1 error(s)",
      "Unattended: 6.0 h",
      "Heartbeats: 3, longest gap 12.0 min",
      "restart: i (last step: fix)",
      "i resumed at step 4/6 (test)",
      "drill drill_injected: i",
      "javascript:S3504 in lib/ready.js: https://github.com/me/target/pull/7 (1 attempt(s))",
      "javascript-S3504--lib-lost-js: tests failed",
      "4 work item(s) of the last triage queue not finished",
      "javascript-S3504--lib-later-js (queued)",
      "Tirion usage: est. $0.50 (subscription, not billed)",
      "1 call(s) reported no estimate",
      "cycle_failed: offline",
    ]) {
      expect(report).toContain(part);
    }
    expect(report).not.toContain("lib/old.js");
  });

  it("copes with a night without events", () => {
    const report = buildReport({ ledger: emptyLedger(), events: [], now });
    expect(report).toContain("no log events in this window");
    expect(report).toContain("Calls: 0");
  });

  it("lists only the last ten errors", () => {
    const events = Array.from({ length: 12 }, (_, i) =>
      record("2026-12-23T01:00:00Z", "item_error", { item: `i${i}` }),
    );
    const report = buildReport({ ledger: emptyLedger(), events, now });
    expect(report).toContain("2 earlier error(s) not listed");
    expect(report).not.toContain("item_error i1:");
  });
});

describe("publishReport", () => {
  it("writes the dated file and sends it", async () => {
    write("2026-12-22.jsonl", night);
    const send = vi.fn(async () => true);
    const reportsDir = join(temp(), "reports");
    const input = { ledger: filledLedger(), now, send, runsDir: temp(), reportsDir };
    const { path, delivered } = await publishReport(input);
    expect(path).toBe(join(reportsDir, `${localDate(now)}.md`));
    expect(delivered).toBe(true);
    expect(send).toHaveBeenCalledWith(readFileSync(path, "utf8"));
  });

  it("only writes without a sender", async () => {
    const input = { ledger: emptyLedger(), now, runsDir: temp(), reportsDir: temp() };
    expect(await publishReport(input)).toMatchObject({ delivered: false });
  });
});
