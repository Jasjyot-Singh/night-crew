import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  createStopper,
  handleSignals,
  reportRestart,
  runCycle,
  runNight,
  type CycleDeps,
  type NightDeps,
} from "../src/loop/nightly.ts";
import { TirionUnavailableError } from "../src/workflow/issueFlow.ts";
import { emptyLedger, issue, ledgerEntry, policy, workItem } from "./flowFakes.ts";

const summary = { queued: 0, skipped: 0, ready: 0, gaveUp: 0, errors: 0 };

function cycleDeps() {
  const log = vi.fn();
  return {
    ensureClone: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    scout: vi.fn(async () => ["a", "b", "c"].map((n) => issue(n, { file: `lib/${n}.js` }))),
    isRecentlyChanged: () => false,
    runItem: vi.fn<CycleDeps["runItem"]>(async () => ({ status: "ready" })),
    policy,
    ledger: emptyLedger(),
    save: vi.fn(),
    log,
    now: () => new Date(0),
    stopper: createStopper(log, "STOP", () => false),
  } satisfies CycleDeps;
}

describe("runCycle", () => {
  it("runs queued items up to the limit", async () => {
    const deps = cycleDeps();
    expect(await runCycle(deps, { limit: 2 })).toEqual({ ...summary, queued: 3, ready: 2 });
    expect(deps.ensureClone).toHaveBeenCalledBefore(deps.install);
    expect(deps.install).toHaveBeenCalledBefore(deps.scout);
  });

  it("runs an unfinished item first, inside the limit", async () => {
    const deps = cycleDeps();
    const item = workItem("lib/c.js");
    deps.ledger.entries[item.id] = ledgerEntry(item, "in_progress");
    await runCycle(deps, { limit: 2 });
    expect(deps.runItem.mock.calls.map(([i]) => i.file)).toEqual(["lib/c.js", "lib/a.js"]);
  });

  it("runs only the requested item", async () => {
    const deps = cycleDeps();
    await runCycle(deps, { item: "javascript-S3504--lib-b-js" });
    expect(deps.runItem.mock.calls.map(([i]) => i.file)).toEqual(["lib/b.js"]);
  });

  it("logs a failing item and goes on until the budget is reached", async () => {
    const deps = cycleDeps();
    deps.runItem
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce({ status: "budget_reached" });
    expect(await runCycle(deps)).toMatchObject({ errors: 1, stopped: "budget_reached" });
    expect(deps.runItem).toHaveBeenCalledTimes(2);
    expect(deps.log).toHaveBeenCalledWith(
      expect.objectContaining({ event: "item_error", level: "warn" }),
    );
  });

  const fourItems = async () => ["a", "b", "c", "d"].map((n) => issue(n, { file: `lib/${n}.js` }));

  it("stops the cycle after three items in a row that Tirion could not run", async () => {
    const deps = cycleDeps();
    deps.scout.mockImplementation(fourItems);
    deps.runItem.mockRejectedValue(new TirionUnavailableError("no credentials"));
    expect(await runCycle(deps)).toMatchObject({ errors: 3, stopped: "tirion_unavailable" });
    expect(deps.runItem).toHaveBeenCalledTimes(3);
    expect(deps.log).toHaveBeenCalledWith({
      agent: "loop",
      event: "tirion_unavailable",
      level: "error",
      data: { error: "Tirion could not run: no credentials" },
    });
  });

  it("starts the count again after an item that Tirion did run", async () => {
    const deps = cycleDeps();
    deps.scout.mockImplementation(fourItems);
    const down = new TirionUnavailableError("down");
    deps.runItem
      .mockRejectedValueOnce(down)
      .mockRejectedValueOnce(down)
      .mockResolvedValueOnce({ status: "ready" })
      .mockRejectedValueOnce(down);
    expect(await runCycle(deps)).not.toHaveProperty("stopped");
    expect(deps.runItem).toHaveBeenCalledTimes(4);
  });

  it("starts no item after a stop request", async () => {
    const deps = cycleDeps();
    deps.stopper.request("test");
    await runCycle(deps);
    expect(deps.runItem).not.toHaveBeenCalled();
  });
});

function nightDeps() {
  const clock = { ms: 0 };
  const log = vi.fn();
  const stop = { file: false };
  const deps = {
    cycle: vi.fn<NightDeps["cycle"]>(async () => summary),
    ledger: emptyLedger(),
    log,
    now: () => new Date(clock.ms),
    sleep: async (ms: number) => {
      clock.ms += ms;
    },
    stopper: createStopper(log, "STOP", () => stop.file),
    checkpointDir: () => "no-such-dir",
    loop: { cycleMinutes: 20, heartbeatMinutes: 5, itemsPerCycle: 2 },
  } satisfies NightDeps;
  const logged = () => log.mock.calls.map(([e]) => e.event);
  return { deps, stop, logged, log };
}

describe("runNight", () => {
  it("runs a cycle every cycleMinutes until the hours are over", async () => {
    const { deps, logged } = nightDeps();
    deps.cycle.mockRejectedValueOnce(new Error("offline"));
    await runNight(deps, { hours: 1 });
    expect(deps.cycle).toHaveBeenCalledTimes(3);
    expect(logged()).toEqual(["shift_start", "cycle_failed", "shift_end"]);
  });

  it("gives every cycle itemsPerCycle as its limit", async () => {
    const { deps } = nightDeps();
    await runNight(deps, { hours: 1 });
    expect(deps.cycle.mock.calls.map(([options]) => options.limit)).toEqual([2, 2, 2]);
  });

  it("says in the heartbeat what is left and when the next cycle is", async () => {
    vi.useFakeTimers();
    const { deps, log } = nightDeps();
    deps.cycle.mockResolvedValueOnce({ ...summary, queued: 5, ready: 1, gaveUp: 1 });
    deps.cycle.mockRejectedValueOnce(new Error("offline"));
    // Each sleep slice moves both clocks, so the heartbeat fires between cycles.
    const sleep = async (ms: number) => {
      await deps.sleep(ms);
      vi.advanceTimersByTime(ms);
    };
    await runNight({ ...deps, sleep }, { hours: 0.6 });
    const beats = log.mock.calls.map(([e]) => e).filter((e) => e.event === "heartbeat");
    expect(beats[0].data).toMatchObject({ queued: 3, nextCycleAt: new Date(20 * 60_000).toISOString() });
    // The failed second cycle keeps the last known count.
    expect(beats.at(-1)?.data).toMatchObject({ queued: 3, nextCycleAt: new Date(40 * 60_000).toISOString() });
    vi.useRealTimers();
  });

  it("ends when the STOP file appears", async () => {
    const { deps, stop, logged } = nightDeps();
    deps.cycle.mockImplementationOnce(async () => {
      stop.file = true;
      return summary;
    });
    await runNight(deps, { hours: 8 });
    expect(deps.cycle).toHaveBeenCalledTimes(1);
    expect(logged()).toEqual(["shift_start", "stop_requested", "shift_end"]);
  });
});

describe("runNight report", () => {
  it("reports after shift_end, also when stopped", async () => {
    const { deps, logged } = nightDeps();
    deps.stopper.request("signal");
    const report = vi.fn(async () => expect(logged()).toContain("shift_end"));
    await runNight({ ...deps, report }, { hours: 1 });
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("logs a failing report", async () => {
    const { deps, logged } = nightDeps();
    const report = async () => {
      throw new Error("disk full");
    };
    await runNight({ ...deps, report }, { hours: 0.1 });
    expect(logged().at(-1)).toBe("report_failed");
  });
});

describe("signals and restart", () => {
  it("stops on the first signal and exits on the second", () => {
    const source = new EventEmitter();
    const stopper = createStopper(vi.fn(), "STOP", () => false);
    const exit = vi.fn();
    const release = handleSignals(stopper, source, exit);
    source.emit("SIGINT");
    expect(stopper.signal.aborted).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    source.emit("SIGTERM");
    expect(exit).toHaveBeenCalledWith(130);
    release();
    expect(source.listenerCount("SIGINT")).toBe(0);
  });

  it("reports unfinished items", () => {
    const ledger = emptyLedger();
    const item = workItem("lib/a.js");
    ledger.entries[item.id] = ledgerEntry(item, "in_progress");
    const log = vi.fn();
    reportRestart(ledger, log, () => "no-such-dir");
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "restart_detected",
        item: item.id,
        data: { lastStep: "none" },
      }),
    );
  });
});
