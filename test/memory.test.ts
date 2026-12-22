import { existsSync, promises, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { FileMemoryStore } from "@future-agi/omega-memory";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fix } from "../src/agents/fixer.ts";
import { adviseFrom, triage } from "../src/agents/triage.ts";
import { decide } from "../src/cli.ts";
import {
  createShiftMemory,
  openShiftMemory,
  startShiftMemory,
  type ShiftMemory,
} from "../src/state/memory.ts";
import {
  emptyLedger,
  fakeMemory,
  ledgerEntry,
  policy,
  rule,
  tirionResult,
  workItem,
} from "./flowFakes.ts";
import { useTempCwd } from "./helpers.ts";

const temp = useTempCwd();
const RULE = "javascript:S3504";
const OTHER = "javascript:S7773";
const outcome = { rule: RULE, file: "lib/a.js", attempt: 1 };

/** The real store locks with a symlink; where that is refused, a file holding the target stands in. */
function standInForSymlinks(): void {
  const { symlink, readlink, readFile, writeFile } = promises;
  beforeAll(() => {
    promises.symlink = async (target, path) =>
      symlink(target, path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EPERM") throw error;
        return writeFile(path, String(target), { flag: "wx" });
      });
    promises.readlink = (async (path: string) =>
      readlink(path).catch(() => readFile(path, "utf8"))) as typeof readlink;
    syncBuiltinESMExports();
  });
  afterAll(() => {
    Object.assign(promises, { symlink, readlink });
    syncBuiltinESMExports();
  });
}

async function roundTrip(open: () => ShiftMemory): Promise<void> {
    const memory = open();
    await memory.recordOutcome({ ...outcome, outcome: "passed", pr: 7 });
    await memory.recordOutcome({ ...outcome, outcome: "failed", reason: "tests failed" });
    await memory.recordOutcome({ ...outcome, outcome: "gave_up" });
    await memory.recordDecision({ rule: RULE, file: "lib/a.js", pr: 7, decision: "rejected", by: "me" });
    const example = { rule: RULE, file: "lib/a.js", before: "var a;", after: "let a;" };
    await memory.recordExample(example);
    await memory.recordExample({ ...example, rule: OTHER });

    const reopened = open();
    expect(await reopened.ruleStats(RULE)).toEqual({ successes: 1, failures: 1, rejections: 1 });
    expect(await reopened.examples(RULE, 2)).toEqual([example]);

    await reopened.forget(RULE);
    expect(await reopened.ruleStats(RULE)).toEqual({ successes: 0, failures: 0, rejections: 0 });
    expect(await reopened.examples(RULE, 2)).toEqual([]);
    expect(await reopened.examples(OTHER, 2)).toHaveLength(1);
    await reopened.forget();
    expect(await reopened.examples(OTHER, 2)).toEqual([]);
}

describe("Shift Memory on FileMemoryStore", () => {
  standInForSymlinks();

  it("writes, reopens, searches and forgets", async () => {
    const path = join(temp(), "memory.json");
    await roundTrip(() =>
      createShiftMemory(() => new FileMemoryStore(path, { embedder: null, lexical: true })),
    );
    expect(existsSync(path)).toBe(true);
  }, 30_000);
});

describe("openShiftMemory", () => {
  it("works on this host, with or without symlinks", async () => {
    const path = join(temp(), "memory.json");
    await roundTrip(() => openShiftMemory(path));
  }, 30_000);
});

describe("startShiftMemory", () => {
  standInForSymlinks();
  const now = () => new Date(2026, 11, 22, 12);
  const decision = { rule: RULE, file: "lib/a.js", pr: 7, decision: "rejected" as const, by: "me" };
  const omega = (path: string) =>
    createShiftMemory(() => new FileMemoryStore(path, { embedder: null, lexical: true }));

  async function seedFallback(path: string): Promise<void> {
    const memory = openShiftMemory(path, () => false);
    await memory.recordOutcome({ ...outcome, outcome: "failed" });
    await memory.recordDecision(decision);
  }

  it("migrates the fallback file without duplicates and renames it", async () => {
    const path = join(temp(), "memory.json");
    await seedFallback(path);
    await omega(path).recordDecision(decision);
    const log = vi.fn();
    const memory = await startShiftMemory(log, { path, canLink: () => true, now });
    expect(await memory.ruleStats(RULE)).toEqual({ successes: 0, failures: 1, rejections: 1 });
    expect(existsSync(join(temp(), "memory.fallback.json"))).toBe(false);
    expect(existsSync(join(temp(), "memory.fallback.migrated-2026-12-22.json"))).toBe(true);
    expect(log.mock.calls.map(([e]) => [e.event, e.data.count ?? e.data.backend])).toEqual([
      ["memory_migrated", 1],
      ["memory_backend", "omega-file"],
    ]);
  }, 30_000);

  it("keeps using the fallback where symlinks are refused", async () => {
    const path = join(temp(), "memory.json");
    await seedFallback(path);
    const log = vi.fn();
    const memory = await startShiftMemory(log, { path, canLink: () => false });
    expect(await memory.ruleStats(RULE)).toEqual({ successes: 0, failures: 1, rejections: 1 });
    expect(existsSync(join(temp(), "memory.fallback.json"))).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatchObject({ event: "memory_backend", data: { backend: "fallback" } });
  });

  it("stays on the fallback when the migration fails", async () => {
    const path = join(temp(), "memory.json");
    writeFileSync(join(temp(), "memory.fallback.json"), "not json");
    const log = vi.fn();
    await startShiftMemory(log, { path, canLink: () => true });
    expect(log.mock.calls.map(([e]) => e.event)).toEqual(["memory_failed", "memory_backend"]);
    expect(log.mock.calls[1][0].data).toEqual({ backend: "fallback" });
  });
});

describe("triage with memory", () => {
  const run = (memory: ReturnType<typeof fakeMemory>) =>
    triage({
      items: [workItem("lib/a.js"), workItem("lib/b.js", 3, OTHER)],
      policy: { ...policy, allowedRules: [RULE, OTHER] },
      ledger: emptyLedger(),
      isRecentlyChanged: () => false,
      memoryAdvice: adviseFrom(memory),
    });
  const files = async (memory: ReturnType<typeof fakeMemory>) =>
    (await run(memory)).queue.map((item) => item.file);

  it("sorts a rule last after two failures without a success", async () => {
    const memory = fakeMemory();
    await memory.recordOutcome({ ...outcome, outcome: "failed" });
    expect(await files(memory)).toEqual(["lib/a.js", "lib/b.js"]);
    await memory.recordOutcome({ ...outcome, outcome: "failed" });
    expect(await files(memory)).toEqual(["lib/b.js", "lib/a.js"]);
    await memory.recordOutcome({ ...outcome, outcome: "passed" });
    expect(await files(memory)).toEqual(["lib/a.js", "lib/b.js"]);
  });

  it("skips a rule a human rejected", async () => {
    const memory = fakeMemory();
    await memory.recordDecision({ rule: RULE, file: "lib/a.js", pr: 7, decision: "rejected", by: "me" });
    const { skipped } = await run(memory);
    expect(skipped.map((s) => s.reason)).toEqual(["rejected by a human before"]);
  });
});

describe("fixer with memory", () => {
  it("puts up to two earlier fixes of the rule into the prompt", async () => {
    const memory = fakeMemory();
    for (const name of ["one", "two", "three"]) {
      await memory.recordExample({ rule: RULE, file: `lib/${name}.js`, before: "var x;", after: "let x;" });
    }
    const runTirion = vi.fn(async (_prompt: string, _cwd: string) => tirionResult());
    const item = workItem("lib/a.js");
    await fix({
      item,
      worktree: { dir: "wt", baseSha: "base" },
      attempt: 1,
      deps: {
        getRule: async () => rule,
        runTirion,
        diffStats: async () => ({ files: [item.file], added: 1, removed: 1 }),
        changedRanges: async () => [{ start: 1, end: 1 }],
        resetHard: async () => {},
        policy,
        testCommand: "npm test",
        memory,
      },
    });
    const [[prompt]] = runTirion.mock.calls;
    expect(prompt).toContain("Earlier accepted fixes of this rule:\nIn lib/three.js, before:\nvar x;");
    expect(prompt).toContain("lib/two.js");
    expect(prompt).not.toContain("lib/one.js");
  });
});

describe("decide", () => {
  const item = workItem("lib/a.js");
  const ledger = emptyLedger();
  ledger.entries[item.id] = { ...ledgerEntry(item, "ready"), pr: 7 };

  it("records the decision for the pull request's rule", async () => {
    const memory = fakeMemory();
    await decide({ pr: 7, decision: "merged" }, ledger, memory);
    expect(memory.decisions).toEqual([
      { rule: RULE, file: "lib/a.js", pr: 7, decision: "merged", by: "cli" },
    ]);
  });

  it("refuses an unknown pull request", async () => {
    await expect(decide({ pr: 8, decision: "merged" }, ledger, fakeMemory())).rejects.toThrow(
      "No work item with pull request 8",
    );
  });
});
