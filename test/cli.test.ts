import { describe, expect, it, vi } from "vitest";
import { createPrepare, parseCli, previewTriage, scoutText, statusText } from "../src/cli.ts";
import { emptyLedger, issue, ledgerEntry, policy, workItem } from "./flowFakes.ts";

describe("parseCli", () => {
  it("reads commands and options", () => {
    expect(parseCli(["once", "--limit", "2", "--item", "x"])).toMatchObject({
      command: "once",
      limit: 2,
      item: "x",
    });
    expect(parseCli(["run", "--hours", "0.5"])).toMatchObject({ command: "run", hours: 0.5 });
  });

  it("reads --new and the bot command", () => {
    expect(parseCli(["run", "--new"])).toMatchObject({ command: "run", fresh: true });
    expect(parseCli(["bot"])).toMatchObject({ command: "bot" });
  });

  it("reads the report options", () => {
    expect(parseCli(["report", "--since", "2026-12-22T22:00:00Z", "--send"])).toMatchObject({
      command: "report",
      since: new Date("2026-12-22T22:00:00Z"),
      send: true,
    });
    expect(parseCli(["notify-test"])).toMatchObject({ command: "notify-test" });
    expect(() => parseCli(["report", "--since", "yesterday"])).toThrow("Usage");
  });

  it("reads the dashboard options", () => {
    expect(parseCli(["dashboard", "--port", "5000", "--export", "out.html"])).toMatchObject({
      command: "dashboard",
      port: 5000,
      exportTo: "out.html",
    });
    for (const port of ["0", "1.5", "70000"]) {
      expect(() => parseCli(["dashboard", "--port", port])).toThrow("Usage");
    }
  });

  it("keeps only the file name of --export", () => {
    for (const value of ["../../out.html", "/tmp/out.html", "a/b/out.html"]) {
      expect(parseCli(["dashboard", "--export", value]).exportTo, value).toBe("out.html");
    }
    const longest = `${"a".repeat(100)}.html`;
    expect(parseCli(["dashboard", "--export", longest]).exportTo).toBe(longest);
  });

  it.each(["", "..", "out", "out.htm", "out.HTML", ".html", ".a.html", "-a.html", "a b.html", `${"a".repeat(101)}.html`])(
    "rejects the export name %j",
    (value) => {
      expect(() => parseCli(["dashboard", `--export=${value}`])).toThrow("--export must be a file name");
    },
  );

  it("reads the rescore command", () => {
    expect(parseCli(["rescore"])).toMatchObject({ command: "rescore" });
    expect(() => parseCli(["rescore", "7"])).toThrow("Usage");
  });

  it("reads a decision", () => {
    expect(parseCli(["decide", "7", "rejected"])).toMatchObject({
      command: "decide",
      pr: 7,
      decision: "rejected",
    });
    for (const rest of [[], ["7"], ["x", "merged"], ["7", "maybe"], ["7", "merged", "x"]]) {
      expect(() => parseCli(["decide", ...rest])).toThrow("Usage");
    }
  });

  it.each([[[]], [["nope"]], [["once", "--limit", "0"]], [["run", "--hours", "x"]], [["status", "x"]]])(
    "rejects %j",
    (argv) => {
      expect(() => parseCli(argv)).toThrow("Usage");
    },
  );
});

describe("output", () => {
  it("groups scouted issues by rule", () => {
    const issues = [issue("a", { rule: "r:1" }), issue("b", { rule: "r:2" }), issue("c", { rule: "r:2" })];
    expect(scoutText(issues)).toBe("3 open issue(s)\n    2  r:2\n    1  r:1");
  });

  it("summarises the ledger", () => {
    const ledger = emptyLedger();
    const item = workItem("lib/a.js");
    ledger.entries[item.id] = ledgerEntry(item, "ready");
    expect(statusText(ledger)).toContain("1 item(s)");
    expect(statusText(ledger)).toContain(`ready        ${item.id}  attempts=0`);
  });
});

describe("previewTriage", () => {
  const config = {
    policy,
    target: {
      repo: "me/target",
      baseBranch: "main",
      localPath: "l",
      worktreesPath: "w",
      installCommand: "i",
      testCommand: "t",
      testTimeoutSec: 1,
    },
  };
  const issues = [
    ...Array.from({ length: 16 }, (_, i) => issue(`k${i}`, { file: `lib/f${i + 10}.js` })),
    issue("x", { file: "docs/x.js" }),
    issue("y", { file: "docs/y.js" }),
  ];

  it("lists 15 queued items and counts the skip reasons", async () => {
    const ops = { exists: () => true, recentlyChanged: vi.fn(async (_: string, f: string) => f === "lib/f10.js") };
    const text = await previewTriage(issues, config, emptyLedger(), ops);
    expect(text).toContain("15 work item(s) would be queued");
    expect(text).toContain("javascript-S3504--lib-f11-js  1 issue(s)");
    expect(text).toContain("3 work item(s) skipped\n    2  no tests cover this file");
    expect(text).toContain("1  changed in the last 24 hours");
    expect(text).not.toContain("No clone");
  });

  it("says so without a clone and asks git nothing", async () => {
    const ops = { exists: () => false, recentlyChanged: vi.fn(async () => true) };
    const text = await previewTriage(issues, config, emptyLedger(), ops);
    expect(text).toContain("No clone at l: nothing is treated as recently changed.");
    expect(text).toContain("16 work item(s) would be queued");
    expect(text).not.toContain("lib-f25-js");
    expect(ops.recentlyChanged).not.toHaveBeenCalled();
  });
});

describe("createPrepare", () => {
  const target = {
    repo: "me/target",
    baseBranch: "main",
    localPath: "l",
    worktreesPath: "w",
    installCommand: "i",
    testCommand: "t",
    testTimeoutSec: 1,
  };
  const ops = (installed: boolean) => ({
    prepareWorktree: vi.fn(async () => ({ dir: "wt", baseSha: "base", reused: true })),
    resetHard: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    exists: () => installed,
  });

  it.each([
    [false, 1, 2],
    [true, 0, 1],
  ])("cleans the worktree and installs when needed (%s)", async (installed, installs, resets) => {
    const fake = ops(installed);
    const prepared = await createPrepare(target, fake)(workItem("lib/a.js"));
    expect(prepared).toEqual({ dir: "wt", baseSha: "base" });
    expect(fake.install).toHaveBeenCalledTimes(installs);
    expect(fake.resetHard).toHaveBeenCalledTimes(resets);
  });
});
