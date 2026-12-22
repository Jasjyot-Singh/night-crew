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
    const restarted = "Restart detected - Use let or const · lib/running.js was at prepare";
    expect(data.restarts).toMatchObject([{ event: "restart_detected", text: restarted }]);
    expect(data.events.map((e) => e.event)).toEqual(["tirion_done", "restart_detected", "shift_start"]);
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

  const shiftEvents = [
    record("2026-12-22T22:00:00Z", "shift_start"),
    record("2026-12-22T22:10:00Z", "attempt_failed", { item: running.id, attempt: 1, data: { reason: "tests" } }),
    record("2026-12-22T22:20:00Z", "item_ready", { item: ready.id, data: { pr: 7 } }),
    record("2026-12-22T23:05:00Z", "item_ready", { item: running.id, data: { pr: 8 } }),
    record("2026-12-22T23:06:00Z", "item_ready", { item: running.id, data: { pr: 8 } }),
    record("2026-12-22T23:10:00Z", "heartbeat", { data: { queued: 4, nextCycleAt: "2026-12-22T23:40:00Z" } }),
  ];

  it("builds the ready series, hourly activity and KPIs from the whole shift", () => {
    const noise = Array.from({ length: 250 }, () => record("2026-12-22T23:20:00Z", "cycle_done"));
    const data = dashboardData(input({ events: [...shiftEvents, ...noise] }));
    expect(data.readySeries).toEqual([
      { time: "2026-12-22T22:20:00Z", count: 1, item: ready.id, pr: 7 },
      { time: "2026-12-22T23:05:00Z", count: 2, item: running.id, pr: 8 },
    ]);
    expect(data.activityByHour.map(({ passed, failed }) => [passed, failed])).toEqual([[1, 1], [2, 0]]);
    expect(data.kpis).toMatchObject({
      ready: 2,
      readyLastHour: 1,
      firstPassRate: 50,
      firstTries: [{ pr: 7, passed: true }],
      trustScores: [{ pr: 7, score: 90 }],
      hoursTrend: [
        { time: "2026-12-22T22:00:00.000Z", hours: 0 },
        { time: "2026-12-22T23:00:00.000Z", hours: 1 },
        { time: "2026-12-22T23:30:00.000Z", hours: 1.5 },
      ],
      retriesFixed: 1,
      averageTrust: 90,
      trustCounts: { high: 1, medium: 0, low: 0 },
    });
    expect(data).toMatchObject({ queued: 4, nextCycleAt: "2026-12-22T23:40:00Z" });
    expect(data.shift).toMatchObject({ plannedHours: 8, until: "2026-12-22T23:30:00.000Z" });
    expect(data.heartbeat.longestGapMinutes).toBe(70);
  });

  it("describes the current item, gates and events in words", () => {
    const filled = ledger();
    filled.entries[running.id].attempts = [{ n: 1, startedAt: "", endedAt: "x" }, { n: 2, startedAt: "" }];
    filled.entries[running.id].reason = "quality gate ERROR with 1 new issue(s)";
    const step = record("2026-12-22T22:07:00Z", "step", { item: running.id, step: 3, data: { name: "fix" } });
    const data = dashboardData(input({ ledger: filled, events: [...shiftEvents, step] }));
    expect(data.current).toMatchObject({ attempt: 2, stepStartedAt: step.ts, ruleName: "Use let or const" });
    expect(data.items.map((i) => i.gate)).toEqual(["OK", "ERROR"]);
    expect(data.events.map((e) => e.text)).toContain("PR #7 ready for review");
    expect(data.events.map((e) => e.text)).toContain("Attempt 1 failed: tests - sent back to Tirion");
  });

  it("takes the queue from the last heartbeat, else from the last cycle", () => {
    const cycle = record("2026-12-22T22:20:00Z", "cycle_done", { data: { queued: 26, ready: 2, gaveUp: 0 } });
    const beat = record("2026-12-22T22:25:00Z", "heartbeat", { data: { queued: 7 } });
    const from = (list: LogRecord[]) => dashboardData(input({ events: list }));
    expect(from([cycle, beat])).toMatchObject({ queued: 7, statusCounts: { queued: 7 } });
    const silent = record("2026-12-22T22:25:00Z", "heartbeat");
    expect(from([cycle, silent])).toMatchObject({ queued: 24, statusCounts: { queued: 24 } });
    expect(from([])).toMatchObject({ queued: null, statusCounts: { queued: 0 } });
  });

  it("lists the next three unfinished items of the queue", () => {
    const next = [ready.id, "b", "c", "d", "e"].map((id) => ({ id, rule: "javascript:S3504", file: `${id}.js` }));
    const triaged = record("2026-12-22T22:00:00Z", "triage_done", { data: { next } });
    const { nextUp } = dashboardData(input({ events: [triaged] }));
    expect(nextUp.map((i) => i.file)).toEqual(["b.js", "c.js", "d.js"]);
    expect(nextUp[0].ruleName).toBe("Use let or const");
    const filled = ledger();
    filled.entries[running.id].status = "queued";
    expect(dashboardData(input({ ledger: filled })).nextUp).toEqual([
      { ruleName: "Use let or const", file: "lib/running.js" },
    ]);
  });

  it("has empty chart data before anything happens", () => {
    const data = dashboardData(input({ events: [], shift: undefined }));
    expect(data).toMatchObject({ readySeries: [], activityByHour: [], nextCycleAt: null, queued: null, links: null });
    expect(data.kpis).toMatchObject({ firstPassRate: null, averageTrust: null });
  });

  it("works with nothing to show", () => {
    const data = dashboardData(input({ ledger: emptyLedger(), events: [], shift: undefined }));
    expect(data.shift).toMatchObject({ started: null, ends: null, hoursUnattended: 0 });
    expect(data.current).toBeNull();
  });
});
