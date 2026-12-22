import { describe, expect, it, vi } from "vitest";
import { alertFor, createAlerter } from "../src/loop/alerts.ts";
import { withListener, type LogEvent } from "../src/state/logger.ts";

const event = (name: string, extra: Partial<LogEvent> = {}): LogEvent => ({
  agent: "loop",
  event: name,
  ...extra,
});

describe("alertFor", () => {
  it.each([
    [event("shift_start", { data: { hours: 8 } }), "shift started for 8 h"],
    [event("shift_end", { data: { ready: 2, gave_up: 1 } }), "shift ended: ready 2, gave_up 1"],
    [
      event("restart_detected", { item: "i", data: { lastStep: "fix" } }),
      "restart detected, i was unfinished (last step: fix)",
    ],
    [event("resume", { item: "i", step: 4 }), "resuming i at step 4"],
    [event("item_ready", { data: { pr: 7, url: "u/7" } }), "PR ready for review: u/7"],
    [event("gave_up", { item: "i", data: { reason: "red" } }), "gave up on i: red"],
    [event("budget_reached", { item: "i" }), "budget reached, i has to wait"],
    [event("tirion_unavailable", { data: { error: "no login" } }), "Tirion is unavailable: no login"],
    [event("cycle_failed", { data: { error: "offline" } }), "cycle failed: offline"],
    [event("stop_requested", { data: { reason: "signal" } }), "stop requested (signal)"],
  ])("describes %j", (input, message) => {
    expect(alertFor(input)).toBe(`🌙 Night Crew: ${message}`);
  });

  it.each([
    event("heartbeat"),
    event("step"),
    event("constructor"),
    event("gave_up", { level: "debug" }),
  ])("stays quiet for %j", (input) => {
    expect(alertFor(input)).toBeUndefined();
  });
});

describe("createAlerter", () => {
  it("suppresses an identical text for ten minutes", async () => {
    let now = 0;
    const send = vi.fn(async () => true);
    const { listener, flush } = createAlerter(send, () => now);
    const failed = event("cycle_failed", { data: { error: "offline" } });
    listener(failed);
    now = 9 * 60_000;
    listener(failed);
    listener(event("heartbeat"));
    listener(event("cycle_failed", { data: { error: "other" } }));
    now = 10 * 60_000;
    listener(failed);
    await flush();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("says once that the budget is reached", async () => {
    let now = 0;
    const send = vi.fn(async () => true);
    const { listener, flush } = createAlerter(send, () => now);
    listener(event("budget_reached", { item: "a" }));
    now = 60 * 60_000;
    listener(event("budget_reached", { item: "b" }));
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("goes on after a send that rejects", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const send = vi.fn(async () => true).mockRejectedValueOnce(new Error("boom"));
    const { listener, flush } = createAlerter(send);
    listener(event("stop_requested"));
    listener(event("shift_start"));
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });
});

describe("withListener", () => {
  it("logs and tells the listener, whose error does not reach the caller", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.fn();
    const listener = vi.fn(() => {
      throw new Error("boom");
    });
    expect(() => withListener(log, listener)(event("step"))).not.toThrow();
    expect(log).toHaveBeenCalledWith(event("step"));
    expect(listener).toHaveBeenCalledWith(event("step"));
    expect(error).toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
