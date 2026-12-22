import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { fix, FixInput } from "../src/agents/fixer.ts";
import { main } from "../src/cli.ts";
import type { BotDeps } from "../src/integrations/telegramBot.ts";
import type { FlowDeps } from "../src/workflow/issueFlow.ts";
import { emptyLedger, ledgerEntry, workItem } from "./flowFakes.ts";
import { useTempDir } from "./helpers.ts";

// Everything that would reach git remotes, Tirion, GitHub or Telegram's long poll is faked.
const fakes = vi.hoisted(() => ({
  git: {
    ensureClone: vi.fn(),
    recentlyChanged: vi.fn(async () => false),
    prepareWorktree: vi.fn(async () => ({ dir: "wt", baseSha: "base", reused: false })),
    resetHard: vi.fn(async () => {}),
    headMessage: vi.fn(async () => "fix\n\nNight Crew attempt 2."),
    diffStats: vi.fn(async () => ({ files: ["lib/a.js"], added: 1, removed: 1 })),
    mergeBase: vi.fn(async () => "merge-base"),
    changedHunk: vi.fn(async () => ({ before: "var a;", after: "let a;" })),
    changedRanges: vi.fn(async () => []),
  },
  fix: vi.fn(),
  publish: vi.fn(),
  awaitGate: vi.fn(),
  runTirion: vi.fn(),
  runItem: vi.fn(),
  runBot: vi.fn(),
  startBot: vi.fn(),
  runNight: vi.fn(),
  startDashboard: vi.fn(),
}));

vi.mock("../src/integrations/git.ts", () => fakes.git);
vi.mock("../src/integrations/tirion.ts", () => ({ runTirion: fakes.runTirion }));
vi.mock("../src/agents/fixer.ts", () => ({ fix: fakes.fix }));
vi.mock("../src/workflow/issueFlow.ts", async (original) => ({
  ...(await original<object>()),
  runItem: fakes.runItem,
}));
vi.mock("../src/agents/gatekeeper.ts", async (original) => ({
  ...(await original<object>()),
  publish: fakes.publish,
  awaitGate: fakes.awaitGate,
}));
vi.mock("../src/integrations/telegramBot.ts", async (original) => ({
  ...(await original<object>()),
  runBot: fakes.runBot,
  startBot: fakes.startBot,
}));
vi.mock("../src/loop/nightly.ts", async (original) => ({
  ...(await original<object>()),
  runNight: fakes.runNight,
}));
vi.mock("../src/dashboard/server.ts", async (original) => ({
  ...(await original<object>()),
  startDashboard: fakes.startDashboard,
}));

const temp = useTempDir();
const item = workItem("lib/a.js");
const projectConfig = JSON.parse(readFileSync("nightcrew.config.json", "utf8"));
const repoRoot = process.cwd();
let printed: string[] = [];
const output = (): string => printed.join("\n");

const sonarIssues = {
  paging: { total: 1 },
  issues: [
    {
      key: "k1",
      rule: "javascript:S3504",
      component: "Jasjyot-Singh_night-crew-target:lib/a.js",
      line: 1,
      message: "Unexpected var",
    },
  ],
};
const fetchFake = vi.fn(async (url: string | URL | Request) =>
  Response.json(String(url).includes("/api/issues/search") ? sonarIssues : { ok: true }),
);

function writeState(): void {
  const ledger = emptyLedger();
  ledger.entries[item.id] = { ...ledgerEntry(item, "ready"), pr: 7 };
  mkdirSync("state", { recursive: true });
  writeFileSync(join("state", "ledger.json"), JSON.stringify(ledger));
}

function enableTelegram(): void {
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "bot-token");
  vi.stubEnv("TELEGRAM_OWNER_CHAT_ID", "1");
}

beforeEach(() => {
  process.chdir(temp());
  const target = { ...projectConfig.target, installCommand: "node --version", testCommand: "node --version" };
  writeFileSync("nightcrew.config.json", JSON.stringify({ ...projectConfig, target }));
  for (const name of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_OWNER_CHAT_ID", "SONAR_ORG", "TIRION_PATH"]) {
    vi.stubEnv(name, "");
  }
  vi.stubEnv("SONAR_TOKEN", "sonar");
  vi.stubEnv("GITHUB_TOKEN", "github");
  vi.stubGlobal("fetch", fetchFake);
  fakes.git.ensureClone.mockImplementation(async () => {
    mkdirSync(projectConfig.target.localPath, { recursive: true });
  });
  // The install step runs a command inside the worktree.
  fakes.git.prepareWorktree.mockImplementation(async () => {
    mkdirSync("wt", { recursive: true });
    return { dir: "wt", baseSha: "base", reused: false };
  });
  fakes.startBot.mockReturnValue(async () => {});
  fakes.runItem.mockResolvedValue({ status: "ready" });
  printed = [];
  vi.spyOn(console, "log").mockImplementation((line) => void printed.push(String(line)));
  // The logger's lines.
  vi.spyOn(process.stdout, "write").mockImplementation((line) => {
    printed.push(String(line));
    return true;
  });
});

afterEach(() => {
  process.chdir(repoRoot);
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("read-only commands", () => {
  it("prints the status of the ledger", async () => {
    writeState();
    await main(["status"]);
    expect(output()).toContain("1 item(s)");
  });

  it("scouts and previews the queue without a clone", async () => {
    await main(["scout"]);
    expect(output()).toContain("1 open issue(s)");
    expect(output()).toContain("1 work item(s) would be queued");
    expect(fakes.git.ensureClone).not.toHaveBeenCalled();
  });

  it("refuses to scout without a Sonar token", async () => {
    vi.stubEnv("SONAR_TOKEN", "");
    await expect(main(["scout"])).rejects.toThrow("SONAR_TOKEN is not set");
  });

  it("keeps a snapshot inside exports/", async () => {
    await main(["dashboard", "--export", "../escape.html"]);
    expect(existsSync(join("exports", "escape.html"))).toBe(true);
    expect(existsSync("../escape.html")).toBe(false);
  });

  it("refuses an export name that is not an HTML file", async () => {
    await expect(main(["dashboard", "--export", "notes.txt"])).rejects.toThrow(
      "--export must be a file name",
    );
    expect(existsSync("exports")).toBe(false);
  });

  it("writes a snapshot of the dashboard, or serves it", async () => {
    await main(["dashboard", "--export", "snapshot.html"]);
    expect(existsSync(join("exports", "snapshot.html"))).toBe(true);
    expect(output()).toContain(`Snapshot written to ${join("exports", "snapshot.html")}`);
    expect(fakes.startDashboard).not.toHaveBeenCalled();
    await main(["dashboard", "--port", "5000"]);
    expect(fakes.startDashboard).toHaveBeenCalledWith(expect.objectContaining({ port: 5000 }));
    expect(output()).toContain("http://127.0.0.1:5000");
  });
});

describe("report, notify-test and decide", () => {
  it("writes the report and says why it was not sent", async () => {
    await main(["report"]);
    expect(readdirSync("reports")).toHaveLength(1);
    await main(["report", "--send"]);
    expect(output()).toContain("Telegram is disabled");
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it("sends the report and the test message", async () => {
    enableTelegram();
    await main(["report", "--send"]);
    await main(["notify-test"]);
    expect(output()).toContain("Report sent");
    expect(output()).toContain("Test message delivered");
  });

  it("reports a test message that was not delivered", async () => {
    await main(["notify-test"]);
    expect(output()).toContain("Telegram is disabled");
    expect(output()).toContain("Test message not delivered");
  });

  it("records a decision, and rejects an unknown pull request", async () => {
    writeState();
    await main(["decide", "7", "merged"]);
    expect(output()).toContain("Recorded: pull request 7");
    await expect(main(["decide", "8", "merged"])).rejects.toThrow("No work item with pull request 8");
  });
});

describe("rescore", () => {
  it("rewrites the scores in the local ledger without calling GitHub", async () => {
    writeState();
    await main(["rescore"]);
    const saved = JSON.parse(readFileSync(join("state", "ledger.json"), "utf8"));
    expect(saved.entries[item.id].trustScore).toEqual(expect.any(Number));
    expect(saved.entries[item.id].trustReasons).toHaveLength(6);
    expect(output()).toContain("GitHub was not called");
    expect(fetchFake).not.toHaveBeenCalled();
  });
});

describe("bot", () => {
  it("does not start without Telegram", async () => {
    await main(["bot"]);
    expect(output()).toContain("Telegram is disabled");
    expect(fakes.runBot).not.toHaveBeenCalled();
  });

  it("wires the bot to the ledger and the report", async () => {
    enableTelegram();
    writeState();
    fakes.runBot.mockImplementation(async (deps: BotDeps) => {
      expect(Object.keys(deps.ledger().entries)).toEqual([item.id]);
      await deps.report();
    });
    await main(["bot"]);
    expect(fakes.runBot).toHaveBeenCalledOnce();
    expect(readdirSync("reports")).toHaveLength(1);
  });
});

/** Calls every step of the flow that `cli.ts` wires up. */
async function exerciseFlow(flow: FlowDeps): Promise<void> {
  expect(await flow.prepare(item)).toEqual({ dir: "wt", baseSha: "base" });
  expect(await flow.hasAttemptCommit("wt", 2)).toBe(true);
  expect(await flow.test({ dir: "." })).toMatchObject({ passed: true });
  await flow.fix({ item } as unknown as Omit<FixInput, "deps">);
  await flow.publish({ item, worktree: { dir: "wt" }, attempt: 1 });
  await flow.awaitGate({} as never);
  await flow.prDiff("wt");
  await flow.changedHunk("wt", "lib/a.js");
  flow.tirionRan?.();
  expect(flow.checkpointDir(item.id)).toBe(resolve("state", "checkpoints", item.id));
  expect(() => flow.checkpointDir("../x")).toThrow("Unsafe id");
}

describe("once and run", () => {
  it("runs one cycle with the flow wired to its integrations", async () => {
    fakes.fix.mockImplementation(async ({ deps }: Parameters<typeof fix>[0]) => {
      await deps.changedRanges("wt", "lib/a.js");
      return deps.runTirion("prompt", "wt");
    });
    fakes.runItem.mockImplementation(async (_: unknown, flow: FlowDeps) => {
      await exerciseFlow(flow);
      return { status: "ready" };
    });
    await main(["once", "--limit", "1"]);

    expect(output()).not.toContain("item_error");
    expect(fakes.runItem).toHaveBeenCalledOnce();
    expect(fakes.runTirion).toHaveBeenCalledWith(expect.objectContaining({ prompt: "prompt", cwd: "wt" }));
    expect(fakes.git.changedHunk).toHaveBeenCalledWith("wt", "merge-base", "lib/a.js");
    expect(fakes.git.changedRanges).toHaveBeenCalledWith("wt", "merge-base", "lib/a.js");
    expect(fakes.git.mergeBase).toHaveBeenCalledWith("wt", "origin/main");
    expect(fakes.publish).toHaveBeenCalledOnce();
    expect(fakes.awaitGate).toHaveBeenCalledOnce();
  });

  it("fails when the install command fails", async () => {
    const target = { ...projectConfig.target, installCommand: 'node -e "process.exit(2)"' };
    writeFileSync("nightcrew.config.json", JSON.stringify({ ...projectConfig, target }));
    await expect(main(["once"])).rejects.toThrow("Install failed (exit 2)");
  });

  const savedCounters = () =>
    JSON.parse(readFileSync(join("state", "ledger.json"), "utf8")).counters;

  it("keeps the budget of a running shift in once", async () => {
    const startedAt = new Date(Date.now() - 3_600_000).toISOString();
    const endsAt = new Date(Date.now() + 3_600_000).toISOString();
    const counters = { tirionCalls: 4, prsOpened: 2, night: startedAt };
    mkdirSync("state", { recursive: true });
    writeFileSync(join("state", "shift.json"), JSON.stringify({ startedAt, endsAt }));
    writeFileSync(join("state", "ledger.json"), JSON.stringify({ ...emptyLedger(), counters }));
    await main(["once"]);
    expect(savedCounters()).toEqual(counters);
  });

  it("starts a shift and hands the night its cycle and morning report", async () => {
    fakes.runNight.mockImplementation(async (night) => {
      expect(night.isPaused()).toBe(false);
      await night.sleep(0);
      await night.cycle({});
      await night.report();
    });
    await main(["run", "--hours", "1"]);

    expect(fakes.runNight).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ hours: 1, resumed: false }));
    const shift = JSON.parse(readFileSync(join("state", "shift.json"), "utf8"));
    expect(savedCounters().night).toBe(shift.startedAt);
    expect(readdirSync("reports")).toHaveLength(1);
  });
});
