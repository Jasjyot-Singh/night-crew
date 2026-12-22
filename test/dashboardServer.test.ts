import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStateReader,
  exportSnapshot,
  loadPage,
  snapshotPage,
  startDashboard,
} from "../src/dashboard/server.ts";
import { emptyLedger, fakeMemory, ledgerEntry, policy, workItem } from "./flowFakes.ts";
import { useTempDir } from "./helpers.ts";

const temp = useTempDir();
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
  writeFileSync(join(runsDir, "2026-12-22.jsonl"), `${JSON.stringify(event)}\n{"ts":"2026`);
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
      events: [{ event: "shift_start" }],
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

/** Just enough of a DOM to run the page's script; it records the text put into it. */
function runPage(html: string): string[] {
  const texts: string[] = [];
  const nodes = new Map<string, object>();
  const node = () => {
    let text = "";
    return {
      style: {},
      append: () => {},
      replaceChildren: () => {},
      get textContent() {
        return text;
      },
      set textContent(value: string) {
        text = value;
        texts.push(value);
      },
    };
  };
  const snapshot = /<script id="snapshot" type="application\/json">(.*?)<\/script>/s.exec(html)?.[1];
  const script = /<script>(.*?)<\/script>/s.exec(html)?.[1] ?? "";
  const getElementById = (id: string) => {
    if (id === "snapshot") return { textContent: snapshot };
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  };
  runInNewContext(script, { document: { getElementById, createElement: node } });
  return texts;
}

describe("snapshot export", () => {
  it("embeds the data so that it cannot break out of its script", async () => {
    const path = join(temp(), "out", "snapshot.html");
    await exportSnapshot(path, loadPage(), setUp().read);
    const html = readFileSync(path, "utf8");
    expect(html).not.toContain("</script><img");
    const json = /type="application\/json">(.*?)<\/script>/s.exec(html)?.[1] ?? "";
    expect(JSON.parse(json).items[0].lastReason).toBe(hostile);
    expect(runPage(html)).toEqual(expect.arrayContaining([hostile, item.rule]));
  });

  it("rejects a page without a place for the data", async () => {
    const data = await setUp().read();
    expect(() => snapshotPage("<html></html>", data)).toThrow("snapshot");
  });

  it("never writes data as HTML", () => {
    expect(loadPage()).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });
});
