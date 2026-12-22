import { describe, expect, it } from "vitest";
import type { LogRecord } from "../src/agents/reporter.ts";
import { dashboardData, type DashboardInput } from "../src/dashboard/data.ts";
import { emptyLedger, ledgerEntry, workItem } from "./flowFakes.ts";

const record = (ts: string, event: string, extra: Partial<LogRecord> = {}): LogRecord => ({
  ts,
  agent: "loop",
  event,
  ...extra,
});

const ready = workItem("lib/ready.js");
const running = workItem("lib/running.js");

function ledger() {
  const filled = emptyLedger();
  filled.counters = { tirionCalls: 3, prsOpened: 1, night: "2026-12-22" };
  filled.entries[ready.id] = {
    ...ledgerEntry(ready, "ready"),
    pr: 7,
    prUrl: "https://github.com/me/target/pull/7",
    trustScore: 90,
    attempts: [
      { n: 1, startedAt: "", reason: "tests failed" },
      { n: 2, startedAt: "" },
    ],
  };
  filled.entries[running.id] = ledgerEntry(running, "in_progress");
  return filled;
}

const events = [
  record("2026-12-22T22:00:00Z", "shift_start", { data: { hours: 8 } }),
  record("2026-12-22T22:05:00Z", "heartbeat"),
  record("2026-12-22T22:06:00Z", "restart_detected", { item: running.id, data: { lastStep: "prepare" } }),
  record("2026-12-22T22:07:00Z", "step", { item: running.id, step: 3, data: { name: "fix" } }),
  record("2026-12-22T22:08:00Z", "tirion_done", { level: "warn", message: "usage" }),
  record("2026-12-22T22:10:00Z", "heartbeat"),
];

const input = (extra: Partial<DashboardInput> = {}): DashboardInput => ({
  ledger: ledger(),
  events,
  shift: { startedAt: "2026-12-22T22:00:00Z", endsAt: "2026-12-23T06:00:00Z" },
  memoryStats: [{ rule: "javascript:S3504", successes: 1, failures: 1, rejections: 0 }],
  now: new Date("2026-12-22T23:30:00Z"),
  budgets: { tirionCallsPerNight: 40, prsPerNight: 25, maxAttempts: 3 },
  heartbeatMinutes: 5,
  paused: false,
  stopped: false,
  ...extra,
});

describe("dashboardData", () => {
  it("shapes the shift, counters and items", () => {
    const data = dashboardData(input());
    expect(data.shift).toMatchObject({ hoursUnattended: 1.5, ended: false, paused: false });
    expect(data.counters).toEqual({ tirionCalls: 3, tirionBudget: 40, prs: 1, prBudget: 25 });
    expect(data.statusCounts).toMatchObject({ ready: 1, in_progress: 1, gave_up: 0 });
    expect(data.items[0]).toMatchObject({
      attempts: 2,
      trustScore: 90,
      trustLevel: "high",
      pr: 7,
      lastReason: "tests failed",
    });
    expect(data.items[1]).toMatchObject({ trustScore: null, trustLevel: null, prUrl: null });
    expect(data.memory).toHaveLength(1);
  });

  it("finds the step in progress, incidents and heartbeats", () => {
    const data = dashboardData(input());
    expect(data.current).toMatchObject({ id: running.id, step: "fix", stepNumber: 3 });
    expect(data.heartbeats).toEqual(["2026-12-22T22:05:00Z", "2026-12-22T22:10:00Z"]);
    expect(data.restarts).toMatchObject([{ event: "restart_detected", detail: "lastStep=prepare" }]);
    expect(data.events.map((e) => e.event)).toEqual(["tirion_done", "step", "restart_detected", "shift_start"]);
    expect(data.events[0]).toMatchObject({ level: "warn", message: "usage", item: null });
  });

  it("leaves heartbeats, checkpoints and skipped items off the timeline", () => {
    const noisy = [
      record("2026-12-22T22:00:00Z", "triage_done", { agent: "triage", data: { queued: 1, skipped: 2 } }),
      record("2026-12-22T22:00:01Z", "skipped", { agent: "triage", item: "a" }),
      record("2026-12-22T22:00:02Z", "checkpoint", { agent: "workflow" }),
      record("2026-12-22T22:00:03Z", "heartbeat"),
    ];
    const data = dashboardData(input({ events: noisy }));
    expect(data.events.map((e) => e.event)).toEqual(["triage_done"]);
  });

  it("keeps the last 60 timeline events", () => {
    const many = Array.from({ length: 250 }, (_, i) => record("2026-12-22T22:00:00Z", `e${i}`));
    const data = dashboardData(input({ events: many }));
    expect(data.events).toHaveLength(60);
    expect(data.events[0].event).toBe("e249");
  });

  it("marks the heartbeat dead after two intervals", () => {
    const at = (now: string) => dashboardData(input({ now: new Date(now) })).heartbeat.alive;
    expect(at("2026-12-22T22:20:00Z")).toBe(true);
    expect(at("2026-12-22T22:20:01Z")).toBe(false);
    expect(dashboardData(input({ events: [] })).heartbeat).toMatchObject({ alive: false, last: null });
  });

  it("stops the clock at the end of the shift", () => {
    const ended = [...events, record("2026-12-22T23:00:00Z", "shift_end")];
    expect(dashboardData(input({ events: ended })).shift).toMatchObject({ hoursUnattended: 1, ended: true });
    const late = input({ now: new Date("2026-12-23T09:00:00Z") });
    expect(dashboardData(late).shift).toMatchObject({ hoursUnattended: 8, ended: true });
  });

  it("works with nothing to show", () => {
    const data = dashboardData(input({ ledger: emptyLedger(), events: [], shift: undefined }));
    expect(data.shift).toMatchObject({ started: null, ends: null, hoursUnattended: 0 });
    expect(data.current).toBeNull();
  });
});
