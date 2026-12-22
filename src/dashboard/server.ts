import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { defaultSince, readRunLog, type RunLog } from "../agents/reporter.ts";
import type { Config } from "../config.ts";
import { pauseFile } from "../integrations/telegramBot.ts";
import { loadLedger, writeTextAtomic, type Ledger } from "../state/ledger.ts";
import type { ShiftMemory } from "../state/memory.ts";
import { within } from "../state/safePath.ts";
import { loadShift } from "../state/shift.ts";
import { dashboardData, type DashboardData, type DashboardLinks, type RuleMemory } from "./data.ts";

const HOST = "127.0.0.1";
const SNAPSHOT_SLOT = '<script id="snapshot" type="application/json">null</script>';

export interface SourceOptions {
  config: Pick<Config, "budgets" | "loop" | "policy"> & Partial<Pick<Config, "target" | "sonar">>;
  memory: Pick<ShiftMemory, "ruleStats">;
  stateDir?: string;
  runsDir?: string;
  stopFile?: string;
  now?: () => Date;
  warn?: (message: string) => void;
}

export type ReadState = () => Promise<DashboardData>;

/** Reads afresh on every call; a failing read (a half-written file) answers with the last good one. */
function lastGood<T>(
  name: string,
  initial: T,
  read: () => T | Promise<T>,
  warn: (message: string) => void,
): () => Promise<T> {
  let good = initial;
  return async () => {
    try {
      good = await read();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      warn(`dashboard: cannot read ${name}, showing the last good read: ${reason}`);
    }
    return good;
  };
}

async function memoryStats(
  memory: SourceOptions["memory"],
  ledger: Ledger,
  allowedRules: string[],
): Promise<RuleMemory[]> {
  const used = new Set(Object.values(ledger.entries).map((entry) => entry.rule));
  const stats: RuleMemory[] = [];
  for (const rule of [...new Set([...allowedRules, ...used])].sort((a, b) => a.localeCompare(b))) {
    const found = await memory.ruleStats(rule);
    const known = found.successes + found.failures + found.rejections > 0;
    if (known || used.has(rule)) stats.push({ rule, ...found });
  }
  return stats;
}

function linksOf({ target, sonar }: SourceOptions["config"]): DashboardLinks | undefined {
  if (!target || !sonar) return undefined;
  const base = sonar.baseUrl.replace(/\/$/, "");
  return {
    repoUrl: `https://github.com/${target.repo}`,
    sonarUrl: `${base}/project/overview?id=${encodeURIComponent(sonar.projectKey)}`,
  };
}

/** The dashboard's data from `state/` and `runs/`. */
export function createStateReader(options: SourceOptions): ReadState {
  const { config, memory, stateDir = "state", runsDir = "runs", stopFile = "STOP" } = options;
  const { now = () => new Date(), warn = console.warn } = options;
  const emptyLedger: Ledger = { entries: {}, counters: { tirionCalls: 0, prsOpened: 0, night: "" } };
  const readLedger = lastGood("ledger", emptyLedger, () => loadLedger(within(stateDir, "ledger.json")), warn);
  const readShift = lastGood("shift", undefined, () => loadShift(within(stateDir, "shift.json")), warn);
  const readLog = lastGood<RunLog>(
    "run logs",
    { events: [], corrupt: 0 },
    async () => {
      const shift = await readShift();
      const since = shift ? new Date(shift.startedAt) : defaultSince(runsDir, now());
      return readRunLog(runsDir, since);
    },
    warn,
  );
  const readMemory = lastGood(
    "memory",
    [],
    async () => memoryStats(memory, await readLedger(), config.policy.allowedRules),
    warn,
  );
  return async () => {
    const { events, corrupt } = await readLog();
    return dashboardData({
      ledger: await readLedger(),
      events,
      skippedLines: corrupt,
      shift: await readShift(),
      memoryStats: await readMemory(),
      now: now(),
      budgets: config.budgets,
      heartbeatMinutes: config.loop.heartbeatMinutes,
      paused: existsSync(pauseFile(stateDir)),
      stopped: existsSync(stopFile),
      links: linksOf(config),
    });
  };
}

export function loadPage(): string {
  return readFileSync(new URL("./page.html", import.meta.url), "utf8");
}

function reply(response: ServerResponse, status: number, type: string, body: string): void {
  response.writeHead(status, {
    "content-type": `${type}; charset=utf-8`,
    "cache-control": "no-store",
  });
  response.end(body);
}

async function route(
  request: IncomingMessage,
  response: ServerResponse,
  page: string,
  read: ReadState,
): Promise<void> {
  const [path] = (request.url ?? "").split("?");
  if (request.method === "GET" && path === "/") reply(response, 200, "text/html", page);
  else if (request.method === "GET" && path === "/api/state") {
    reply(response, 200, "application/json", JSON.stringify(await read()));
  } else reply(response, 404, "text/plain", "Not found");
}

export interface DashboardServerOptions {
  port: number;
  page: string;
  read: ReadState;
}

/** Listens on the loopback address only; port 0 picks a free one. */
export function startDashboard({ port, page, read }: DashboardServerOptions): Promise<Server> {
  const server = createServer((request, response) => {
    route(request, response, page, read).catch((error: unknown) => {
      console.error("dashboard request failed:", error);
      reply(response, 500, "text/plain", "Internal error");
    });
  });
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(port, HOST, () => done(server));
  });
}

/** The page with `data` in it, so that it works as a file without a server. */
export function snapshotPage(page: string, data: DashboardData): string {
  if (!page.includes(SNAPSHOT_SLOT)) throw new Error("The page has no place for a snapshot");
  // `<` is escaped so that no string in the data can close the script element.
  const json = JSON.stringify(data).replaceAll("<", String.raw`\u003c`);
  return page.replace(SNAPSHOT_SLOT, () => SNAPSHOT_SLOT.replace("null", () => json));
}

export async function exportSnapshot(path: string, page: string, read: ReadState): Promise<void> {
  writeTextAtomic(path, snapshotPage(page, await read()));
}
