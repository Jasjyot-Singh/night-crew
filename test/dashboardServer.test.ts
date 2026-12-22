import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStateReader,
  exportSnapshot,
  loadPage,
  snapshotPage,
  startDashboard,
} from "../src/dashboard/server.ts";
import { descendants, runPage } from "./fakeDom.ts";
import { emptyLedger, fakeMemory, ledgerEntry, policy, workItem } from "./flowFakes.ts";
import { useTempCwd } from "./helpers.ts";

const temp = useTempCwd();
const item = workItem("lib/a.js");
const hostile = "</script><img src=x onerror=alert(1)> $&";

function setUp() {
  const stateDir = join(temp(), "state");
  const runsDir = join(temp(), "runs");
  mkdirSync(stateDir);
  mkdirSync(runsDir);
  const ledger = emptyLedger();
  ledger.entries[item.id] = { ...ledgerEntry(item, "ready"), pr: 7, reason: hostile };
  writeFileSync(join(stateDir, "ledger.json"), JSON.stringify(ledger));
  const event = { ts: "2026-12-22T22:00:00Z", agent: "loop", event: "shift_start" };
  const done = { ts: "2026-12-22T22:30:00Z", agent: "workflow", event: "item_ready", item: item.id };
  const lines = [JSON.stringify(event), JSON.stringify(done), '{"ts":"2026'];
  writeFileSync(join(runsDir, "2026-12-22.jsonl"), lines.join("\n"));
  const warn = vi.fn();
  const read = createStateReader({
    config: {
      policy,
      budgets: { tirionCallsPerNight: 40, prsPerNight: 25, maxAttempts: 3 },
      loop: { cycleMinutes: 20, heartbeatMinutes: 5, hours: 8, pushLogsMinutes: 0, itemsPerCycle: 2 },
    },
    memory: fakeMemory(),
    stateDir,
    runsDir,
    stopFile: join(temp(), "STOP"),
    now: () => new Date("2026-12-22T23:00:00Z"),
    warn,
  });
  return { stateDir, read, warn };
}

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

async function serve(read: ReturnType<typeof setUp>["read"]): Promise<string> {
  server = await startDashboard({ port: 0, page: loadPage(), read });
  const { address, port } = server.address() as AddressInfo;
  expect(address).toBe("127.0.0.1");
  return `http://127.0.0.1:${port}`;
}

describe("dashboard server", () => {
  it("serves the page, the state and a 404", async () => {
    const base = await serve(setUp().read);
    const page = await fetch(`${base}/`);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain("Night Crew");
    const state = await fetch(`${base}/api/state?x=1`);
    expect(state.headers.get("cache-control")).toBe("no-store");
    expect(await state.json()).toMatchObject({
      items: [{ id: item.id }],
      events: [{ event: "item_ready" }, { event: "shift_start" }],
      skippedLines: 1,
      memory: [{ rule: item.rule }],
    });
    expect((await fetch(`${base}/state/ledger.json`)).status).toBe(404);
    expect((await fetch(`${base}/`, { method: "POST" })).status).toBe(404);
  });

  it("keeps the last good ledger while the file is half-written", async () => {
    const { stateDir, read, warn } = setUp();
    const base = await serve(read);
    const get = async () => (await fetch(`${base}/api/state`)).json();
    expect(await get()).toMatchObject({ items: [{ id: item.id }] });
    writeFileSync(join(stateDir, "ledger.json"), '{"entries": {');
    writeFileSync(join(stateDir, "shift.json"), '{"startedAt"');
    expect(await get()).toMatchObject({ items: [{ id: item.id }] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("ledger"));
    writeFileSync(join(stateDir, "ledger.json"), JSON.stringify(emptyLedger()));
    expect(await get()).toMatchObject({ items: [] });
  });

  it("starts empty when the first read already fails", async () => {
    const { stateDir, read } = setUp();
    writeFileSync(join(stateDir, "ledger.json"), "{");
    expect((await read()).items).toEqual([]);
  });

  it("answers 500 instead of crashing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const base = await serve(async () => {
      throw new Error("boom");
    });
    expect((await fetch(`${base}/api/state`)).status).toBe(500);
    vi.restoreAllMocks();
  });
});

describe("dashboard error paths", () => {
  it("rejects when the port is already taken", async () => {
    const { read } = setUp();
    await serve(read);
    const { port } = server?.address() as AddressInfo;
    await expect(startDashboard({ port, page: "", read })).rejects.toThrow("EADDRINUSE");
  });

  it("warns and keeps answering when Shift Memory cannot be read", async () => {
    const warn = vi.fn();
    const memory = fakeMemory();
    memory.ruleStats = async () => {
      throw "locked";
    };
    const read = createStateReader({
      config: {
        policy,
        budgets: { tirionCallsPerNight: 1, prsPerNight: 1, maxAttempts: 1 },
        loop: { cycleMinutes: 1, heartbeatMinutes: 1, hours: 1, pushLogsMinutes: 0, itemsPerCycle: 1 },
        target: { repo: "me/target" } as never,
        sonar: { baseUrl: "https://sonar.example/", projectKey: "me target" } as never,
      },
      memory,
      stateDir: join(temp(), "none"),
      runsDir: join(temp(), "none"),
      warn,
    });
    const data = await read();
    expect(data.memory).toEqual([]);
    expect(data.links).toEqual({
      repoUrl: "https://github.com/me/target",
      sonarUrl: "https://sonar.example/project/overview?id=me%20target",
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("cannot read memory"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("locked"));
  });

  it("writes no snapshot when the state cannot be read", async () => {
    const path = join(temp(), "snapshot.html");
    const read = async () => {
      throw new Error("boom");
    };
    await expect(exportSnapshot(path, loadPage(), read)).rejects.toThrow("boom");
    expect(existsSync(path)).toBe(false);
  });
});

describe("snapshot export", () => {
  it("embeds the data so that it cannot break out of its script", async () => {
    const path = join(temp(), "out", "snapshot.html");
    await exportSnapshot(path, loadPage(), setUp().read);
    const html = readFileSync(path, "utf8");
    expect(html).not.toContain("</script><img");
    const json = /type="application\/json">(.*?)<\/script>/s.exec(html)?.[1] ?? "";
    expect(JSON.parse(json).items[0].lastReason).toBe(hostile);
    expect(runPage(html).texts).toEqual(expect.arrayContaining([hostile, item.rule]));
  });

  it("renders the PR table and the line chart without throwing", async () => {
    const data = await setUp().read();
    data.readySeries = [{ time: "2026-12-22T22:30:00Z", count: 1, item: item.id, pr: 7 }];
    data.restarts = [{ time: "2026-12-22T22:20:00Z", event: "restart_detected", item: item.id, text: "Restart detected" }];
    const page = runPage(snapshotPage(loadPage(), data));
    const chart = descendants(page.byId("ready-chart"));
    expect(chart.some((n) => n.attributes["data-kind"] === "ready-line")).toBe(true);
    expect(chart.map((n) => n.textContent)).toContain("restart");
    const rows = descendants(page.byId("pr-table")).filter((n) => n.tag === "tr");
    expect(rows).toHaveLength(2);
    page.byId("ready-toggle").listeners.click();
    expect(page.byId("ready-chart").hidden).toBe(false);
  });

  it("renders friendly empty states", async () => {
    const data = await setUp().read();
    data.items = [];
    const { texts } = runPage(snapshotPage(loadPage(), data));
    expect(texts).toEqual(expect.arrayContaining([expect.stringContaining("No PRs yet - the first cycle")]));
  });

  it("shows the stepper and what comes next while idle", async () => {
    const data = await setUp().read();
    data.current = null;
    data.statusCounts.queued = 24;
    data.nextUp = [{ ruleName: "Use includes()", file: "lib/next.js" }];
    data.readySeries = [{ time: "2026-12-22T22:30:00Z", count: 1, item: item.id, pr: 7 }];
    const page = runPage(snapshotPage(loadPage(), data));
    const card = descendants(page.byId("current"));
    expect(card.filter((n) => n.tag === "li").length).toBe(7);
    const texts = card.map((n) => n.textContent);
    expect(texts).toEqual(expect.arrayContaining(["24 items left in the queue", "lib/next.js"]));
    expect(texts.some((t) => t.startsWith("Next cycle at "))).toBe(true);
    expect(texts.some((t) => t.startsWith("Last finished: PR #7, "))).toBe(true);
    data.shift.ended = true;
    expect(runPage(snapshotPage(loadPage(), data)).texts).toContain("The shift is over");
  });

  it("ticks the line chart from the shift start to now", async () => {
    const data = await setUp().read();
    data.readySeries = [{ time: "2026-12-22T22:10:00Z", count: 1, item: item.id, pr: 7 }];
    const page = runPage(snapshotPage(loadPage(), data));
    const chart = descendants(page.byId("ready-chart"));
    const ticks = chart.filter((n) => n.tag === "text" && /^\d\d:\d\d$/.test(n.textContent));
    expect(ticks).toHaveLength(5);
    const line = chart.find((n) => n.attributes["data-kind"] === "ready-line");
    expect(line?.attributes.d.endsWith("H628")).toBe(true);
  });

  it("rejects a page without a place for the data", async () => {
    const data = await setUp().read();
    expect(() => snapshotPage("<html></html>", data)).toThrow("snapshot");
  });

  it("never writes data as HTML", () => {
    expect(loadPage()).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });
});
