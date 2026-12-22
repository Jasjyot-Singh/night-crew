import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { LogRecord } from "../src/agents/reporter.ts";
import { dashboardData, type DashboardData, type DashboardInput } from "../src/dashboard/data.ts";
import { createStateReader, loadPage, snapshotPage } from "../src/dashboard/server.ts";
import type { LedgerEntry } from "../src/types.ts";
import { descendants, runPage, type FakeNode } from "./fakeDom.ts";
import { emptyLedger, fakeMemory, ledgerEntry, policy, workItem } from "./flowFakes.ts";
import { useTempCwd } from "./helpers.ts";

const temp = useTempCwd();
const budgets = { tirionCallsPerNight: 40, prsPerNight: 25, maxAttempts: 3 };
const shift = { startedAt: "2026-12-22T22:00:00Z", endsAt: "2026-12-23T06:00:00Z" };

const record = (ts: string, event: string, extra: Partial<LogRecord> = {}): LogRecord => ({
  ts,
  agent: "loop",
  event,
  ...extra,
});

/** A ledger with one ready pull request per number. */
function ledgerOf(prs: number[], extra: (pr: number) => Partial<LedgerEntry> = () => ({})) {
  const ledger = emptyLedger();
  for (const pr of prs) {
    const item = workItem(`lib/f${pr}.js`);
    ledger.entries[item.id] = { ...ledgerEntry(item, "ready"), pr, ...extra(pr) };
  }
  return ledger;
}

const readyEvent = (pr: number, ts: string) =>
  record(ts, "item_ready", { item: workItem(`lib/f${pr}.js`).id, data: { pr } });

const data = (extra: Partial<DashboardInput> = {}): DashboardData =>
  dashboardData({
    ledger: emptyLedger(),
    events: [],
    shift,
    memoryStats: [],
    now: new Date("2026-12-22T23:30:00Z"),
    budgets,
    heartbeatMinutes: 5,
    paused: false,
    stopped: false,
    ...extra,
  });

const show = (state: DashboardData) => runPage(snapshotPage(loadPage(), state));
type Page = ReturnType<typeof show>;

const nodes = (page: Page, id: string, tag: string): FakeNode[] =>
  descendants(page.byId(id)).filter((node) => node.tag === tag);

/** The PR numbers of the table, top to bottom. */
const prColumn = (page: Page) =>
  descendants(page.byId("pr-table"))
    .map((node) => node.textContent)
    .filter((text) => /^#\d+$/.test(text));

const click = (page: Page, id: string, label: string) => {
  const button = nodes(page, id, "button").find((node) => node.textContent === label);
  button?.listeners.click();
};

const sorting = (page: Page) =>
  nodes(page, "pr-table", "th").flatMap((th) => th.attributes["aria-sort"] ?? []);

describe("dashboard edge cases", () => {
  it("works without shift.json", async () => {
    mkdirSync(join(temp(), "runs"));
    const line = JSON.stringify(record("2026-12-22T22:00:00Z", "shift_start"));
    writeFileSync(join(temp(), "runs", "2026-12-22.jsonl"), line);
    const read = createStateReader({
      config: { policy, budgets, loop: { heartbeatMinutes: 5 } as never },
      memory: fakeMemory(),
      stateDir: join(temp(), "state"),
      runsDir: join(temp(), "runs"),
      stopFile: join(temp(), "STOP"),
      now: () => new Date("2026-12-22T23:00:00Z"),
    });
    const state = await read();
    expect(state.shift).toMatchObject({ started: "2026-12-22T22:00:00Z", ends: null, hoursUnattended: 1 });
    expect(show(state).texts).toContain("Running");
  });

  it("renders an empty ledger and log", () => {
    const { texts } = show(data({ shift: undefined }));
    expect(texts.filter((text) => text === "not enough data yet")).toHaveLength(4);
    expect(texts).toEqual(expect.arrayContaining([expect.stringContaining("No PRs yet")]));
  });

  it("counts a corrupt log line and keeps the rest", () => {
    expect(show(data({ skippedLines: 2 })).texts).toContain("2 corrupt log line(s) skipped");
    expect(data().skippedLines).toBe(0);
  });

  it("copes with an item that has no pull request or score", () => {
    const ledger = ledgerOf([1], () => ({ pr: null, trustScore: null }) as never);
    const events = [readyEvent(1, "2026-12-22T22:10:00Z")];
    const state = data({ ledger, events });
    expect(state.items[0]).toMatchObject({ pr: null, trustScore: null, trustLevel: null });
    expect(state.kpis).toMatchObject({ trustScores: [], firstTries: [], averageTrust: null });
    expect(prColumn(show(state))).toEqual([]);
  });

  it("shows a hostile rule or file name as text", () => {
    const hostile = "<img src=x onerror=alert(1)>";
    const ledger = ledgerOf([1], () => ({ rule: hostile, file: hostile, trustScore: 70, trustReasons: [hostile] }));
    const page = show(data({ ledger, events: [readyEvent(1, "2026-12-22T22:10:00Z")] }));
    expect(page.texts.filter((text) => text === hostile).length).toBeGreaterThanOrEqual(3);
    const tags = descendants(page.byId("pr-table")).map((node) => node.tag);
    expect(tags).not.toContain("img");
  });

  it("renders 500 items", () => {
    const prs = Array.from({ length: 500 }, (_, i) => i + 1);
    const events = prs.map((pr) => readyEvent(pr, "2026-12-22T22:10:00Z"));
    const page = show(data({ ledger: ledgerOf(prs, () => ({ trustScore: 80 })), events }));
    expect(nodes(page, "pr-table", "tr")).toHaveLength(501);
  });

  it("shows a shift that has ended", () => {
    const state = data({ now: new Date("2026-12-23T09:00:00Z") });
    expect(state.shift).toMatchObject({ ended: true, hoursUnattended: 8 });
    expect(state.kpis.hoursTrend.at(-1)).toEqual({ time: "2026-12-23T06:00:00.000Z", hours: 8 });
    expect(show(state).texts).toContain("The shift is over");
  });

  it("copes with event timestamps in the future", () => {
    const events = [
      readyEvent(1, "2026-12-23T03:00:00Z"),
      record("2026-12-23T03:00:00Z", "heartbeat"),
      record("2026-12-23T04:00:00Z", "shift_end"),
    ];
    const state = data({ ledger: ledgerOf([1]), events });
    expect(state.shift.hoursUnattended).toBe(1.5);
    expect(state.heartbeat.longestGapMinutes).toBeGreaterThanOrEqual(0);
    const hours = state.kpis.hoursTrend.map((point) => point.hours);
    expect(hours).toEqual([0, 1, 1.5]);
    expect(prColumn(show(state))).toEqual(["#1"]);
  });
});

describe("KPI trends", () => {
  const ledger = ledgerOf([1, 2], (pr) => ({ trustScore: pr === 1 ? 60 : 90 }));
  const events = [readyEvent(1, "2026-12-22T22:10:00Z"), readyEvent(2, "2026-12-22T23:00:00Z")];

  it("captions each trend and draws one mark or bar per PR", () => {
    const page = show(data({ ledger, events }));
    for (const caption of [
      "Cumulative PRs over shift time",
      "Cumulative hours over shift time",
      "One mark per PR: tall passed first time, short did not",
      "Trust Score of each PR, in order",
    ]) {
      expect(page.texts).toContain(caption);
    }
    const labels = nodes(page, "kpis", "svg").map((chart) => chart.attributes["aria-label"]);
    expect(labels[2]).toBe("First attempt of each PR: PR #1 passed first time, PR #2 passed first time");
    expect(labels[3]).toBe("Trust Score of each PR: PR #1 60, PR #2 90");
    const heights = nodes(page, "kpis", "rect").map((rect) => Number(rect.attributes.height));
    expect(heights).toEqual([26, 26, expect.closeTo(16.8), expect.closeTo(25.2)]);
  });

  it("says which scope the numbers cover", () => {
    const { texts } = show(data({ ledger, events }));
    expect(texts).toEqual(
      expect.arrayContaining([
        "PRs ready · this shift",
        "Budgets · tonight",
        "Items by status · all time",
        "Trust mix · this shift",
      ]),
    );
  });
});

describe("PR table", () => {
  const ledger = ledgerOf([1, 2, 3], (pr) => ({
    trustScore: { 1: 90, 2: 70, 3: 80 }[pr],
    trustReasons: pr === 2 ? ["Diff size unknown (+8)"] : undefined,
  }));
  // #1 became ready before this shift started.
  const events = [
    readyEvent(1, "2026-12-22T21:00:00Z"),
    readyEvent(2, "2026-12-22T22:10:00Z"),
    readyEvent(3, "2026-12-22T22:20:00Z"),
  ];

  it("shows this shift, newest first, and all time on request", () => {
    const page = show(data({ ledger, events }));
    expect(prColumn(page)).toEqual(["#3", "#2"]);
    click(page, "scope", "All time");
    expect(prColumn(page)).toEqual(["#3", "#2", "#1"]);
    click(page, "scope", "This shift");
    expect(prColumn(page)).toEqual(["#3", "#2"]);
  });

  it("sorts by the PR # and Trust headers and says so", () => {
    const page = show(data({ ledger, events }));
    click(page, "scope", "All time");
    expect(sorting(page)).toEqual(["descending", "none"]);
    click(page, "pr-table", "PR #");
    expect(prColumn(page)).toEqual(["#1", "#2", "#3"]);
    expect(sorting(page)).toEqual(["ascending", "none"]);
    click(page, "pr-table", "Trust");
    expect(prColumn(page)).toEqual(["#1", "#3", "#2"]);
    expect(sorting(page)).toEqual(["none", "descending"]);
    click(page, "pr-table", "Trust");
    expect(prColumn(page)).toEqual(["#2", "#3", "#1"]);
  });

  it("lists the stored reasons in a popover", () => {
    const page = show(data({ ledger, events }));
    expect(nodes(page, "pr-table", "details")).toHaveLength(1);
    expect(nodes(page, "pr-table", "li").map((li) => li.textContent)).toEqual(["Diff size unknown (+8)"]);
  });

  it("points to All time when this shift has no PR yet", () => {
    const { texts } = show(data({ ledger, events: [] }));
    expect(texts).toContain("No PRs this shift yet - see All time");
  });
});
