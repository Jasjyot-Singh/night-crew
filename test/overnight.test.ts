import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { runCommand } from "../src/integrations/exec.ts";
import { alertFor, buttonsFor } from "../src/loop/alerts.ts";
import { createLogPush, startLogPushes } from "../src/loop/logPush.ts";
import { createStopper, runCycle, runNight, type CycleDeps, type NightDeps } from "../src/loop/nightly.ts";
import { loadShift, openShift } from "../src/state/shift.ts";
import { emptyLedger, issue, policy } from "./flowFakes.ts";
import { useTempDir } from "./helpers.ts";

const temp = useTempDir();
const HOUR = 3_600_000;
const summary = { queued: 0, skipped: 0, ready: 0, gaveUp: 0, errors: 0 };

describe("openShift", () => {
  const start = new Date("2026-12-22T22:00:00Z");
  const after = (hours: number) => new Date(start.getTime() + hours * HOUR);
  const path = () => join(temp(), "shift.json");

  it("writes a new shift and continues it while it runs", () => {
    const file = path();
    const first = openShift({ path: file, now: start, hours: 8 });
    expect(first).toEqual({ startedAt: start.toISOString(), endsAt: after(8).toISOString(), resumed: false });
    const later = openShift({ path: file, now: after(3), hours: 2 });
    expect(later).toEqual({ ...first, resumed: true });
  });

  it.each([
    ["ended", 9, 8, false],
    ["older than 16 h", 17, 24, false],
    ["replaced with --new", 1, 8, true],
  ])("starts anew when the saved shift is %s", (_name, hoursLater, length, fresh) => {
    const file = path();
    openShift({ path: file, now: start, hours: length });
    const next = openShift({ path: file, now: after(hoursLater), hours: 4, fresh });
    expect(next.resumed).toBe(false);
    expect(loadShift(file)?.startedAt).toBe(after(hoursLater).toISOString());
  });
});

function nightDeps() {
  const clock = { ms: 0 };
  const log = vi.fn();
  return {
    cycle: vi.fn<NightDeps["cycle"]>(async () => summary),
    ledger: emptyLedger(),
    log,
    now: () => new Date(clock.ms),
    sleep: async (ms: number) => {
      clock.ms += ms;
    },
    stopper: createStopper(log, "STOP", () => false),
    checkpointDir: () => "no-such-dir",
    loop: { cycleMinutes: 20, heartbeatMinutes: 5, itemsPerCycle: 2, pushLogsMinutes: 60 },
    night: { consecutiveUnavailable: 0 },
  } satisfies NightDeps;
}

describe("runNight across restarts", () => {
  it("continues to the saved end and logs shift_resumed", async () => {
    const deps = nightDeps();
    const endsAt = new Date(HOUR / 3).toISOString();
    await runNight(deps, { hours: 8, endsAt, resumed: true });
    expect(deps.cycle).toHaveBeenCalledTimes(1);
    expect(deps.log.mock.calls.map(([e]) => e.event)).toEqual(["shift_resumed", "shift_end"]);
    expect(alertFor(deps.log.mock.calls[0][0])).toContain(endsAt);
  });

  it("pushes the logs at shift end, after the report", async () => {
    const order: string[] = [];
    const pushLogs = async () => void order.push("push");
    const report = async () => void order.push("report");
    await runNight({ ...nightDeps(), pushLogs, report }, { hours: 0.1 });
    expect(order).toEqual(["report", "push"]);
  });

  it("does not push when turned off", async () => {
    const deps = nightDeps();
    const pushLogs = vi.fn(async () => {});
    await runNight({ ...deps, pushLogs, loop: { ...deps.loop, pushLogsMinutes: 0 } }, { hours: 0.1 });
    expect(pushLogs).not.toHaveBeenCalled();
  });

  it("says paused in the heartbeat", async () => {
    vi.useFakeTimers();
    const deps = nightDeps();
    deps.cycle.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(5 * 60_000);
      return summary;
    });
    await runNight({ ...deps, isPaused: () => true }, { hours: 0.1 });
    expect(deps.log).toHaveBeenCalledWith(
      expect.objectContaining({ event: "heartbeat", data: expect.objectContaining({ state: "paused" }) }),
    );
    vi.useRealTimers();
  });
});

describe("pause", () => {
  it("starts no new item until resumed", async () => {
    const log = vi.fn();
    let paused = false;
    const sleep = vi.fn(async () => {
      if (sleep.mock.calls.length === 3) paused = false;
    });
    const runItem = vi.fn<CycleDeps["runItem"]>(async () => {
      // The owner pauses while the first item is in flight.
      paused = runItem.mock.calls.length === 1;
      return { status: "ready" };
    });
    const result = await runCycle({
      ensureClone: async () => {},
      install: async () => {},
      scout: async () => ["a", "b"].map((n) => issue(n, { file: `lib/${n}.js` })),
      isRecentlyChanged: () => false,
      runItem,
      policy,
      ledger: emptyLedger(),
      save: () => {},
      log,
      now: () => new Date(0),
      stopper: createStopper(log, "STOP", () => false),
      pause: { isPaused: () => paused, sleep },
      night: { consecutiveUnavailable: 0 },
    });
    expect(result.ready).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(3);
  });
});

describe("createLogPush", () => {
  function setup(codes: Record<string, number> = { diff: 1 }) {
    const cwd = temp();
    for (const dir of ["runs", "reports"]) {
      mkdirSync(join(cwd, dir));
      writeFileSync(join(cwd, dir, "file"), "x");
    }
    const run = vi.fn<typeof runCommand>(async (_command, args) => ({
      code: codes[args[0]] ?? 0,
      stdout: "",
      stderr: "rejected",
      durationMs: 1,
      timedOut: false,
    }));
    const log = vi.fn();
    const push = createLogPush({ run, log, cwd, now: () => new Date(2026, 11, 23, 3, 5) });
    const commands = () => run.mock.calls.map(([command, args]) => [command, ...args].join(" "));
    return { push, log, commands, cwd, run };
  }

  it("commits only runs/ and reports/, then pushes", async () => {
    const { push, commands, log } = setup();
    await push();
    expect(commands()).toEqual([
      "git add -- runs reports",
      "git diff --cached --quiet -- runs reports",
      "git commit -m chore(runs): night log 2026-12-23 03:05 -- runs reports",
      "git push",
    ]);
    expect(log).not.toHaveBeenCalled();
  });

  it("skips when nothing changed", async () => {
    const { push, commands } = setup({ diff: 0 });
    await push();
    expect(commands()).toHaveLength(2);
  });

  it.each(["add", "commit", "push"])("logs a failing git %s and does not throw", async (command) => {
    const { push, log } = setup({ diff: 1, [command]: 1 });
    await expect(push()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "log_push_failed", level: "warn" }));
  });

  const rejected = "! [rejected]        main -> main (fetch first)";

  /** `fails` says which call of which git command exits 1; `rebasing` leaves a rebase behind. */
  function movedRemote(fails: string[], rebasing = false) {
    const context = setup();
    const seen: Record<string, number> = {};
    context.run.mockImplementation(async (_command, [name]) => {
      seen[name] = (seen[name] ?? 0) + 1;
      if (name === "pull" && rebasing) mkdirSync(join(context.cwd, "rebase-merge"));
      const failed = name === "diff" || fails.includes(`${name} ${seen[name]}`);
      const stdout = name === "rev-parse" ? "rebase-merge\nrebase-apply\n" : "";
      return { code: failed ? 1 : 0, stdout, stderr: rejected, durationMs: 1, timedOut: false };
    });
    const afterCommit = () => context.commands().slice(3);
    return { ...context, afterCommit };
  }

  it("rebases once and pushes again when the remote moved on", async () => {
    const { push, log, afterCommit } = movedRemote(["push 1"]);
    await push();
    expect(afterCommit()).toEqual(["git push", "git pull --rebase --autostash", "git push"]);
    expect(log).not.toHaveBeenCalled();
  });

  it("aborts a rebase that stopped and logs the failure", async () => {
    const { push, log, afterCommit } = movedRemote(["push 1", "pull 1"], true);
    await push();
    expect(afterCommit().slice(-2)).toEqual([
      "git rev-parse --git-path rebase-merge --git-path rebase-apply",
      "git rebase --abort",
    ]);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "log_push_failed", level: "warn" }));
  });

  it("does not abort or retry again when the second push fails", async () => {
    const { push, log, afterCommit } = movedRemote(["push 1", "push 2"]);
    await push();
    expect(afterCommit()).not.toContain("git rebase --abort");
    expect(afterCommit().filter((c) => c === "git push")).toHaveLength(2);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "log_push_failed" }));
  });

  it("pushes every interval and once more when stopped", async () => {
    vi.useFakeTimers();
    const push = vi.fn(async () => {});
    const stop = startLogPushes(push, 1000);
    await vi.advanceTimersByTimeAsync(2500);
    await stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(push).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });
});

describe("alert buttons", () => {
  it("are attached to item_ready only", () => {
    const event = { agent: "workflow", event: "item_ready", data: { pr: 7, url: "u/7" } };
    expect(buttonsFor(event)?.[0][0].callback_data).toBe("m:7");
    expect(buttonsFor({ ...event, event: "gave_up" })).toBeUndefined();
  });
});
