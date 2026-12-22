import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "../src/integrations/exec.ts";
import * as git from "../src/integrations/git.ts";
import { useTempDir } from "./helpers.ts";

const temp = useTempDir();
let origin = "";
let local = "";

async function run(cwd: string, ...args: string[]): Promise<string> {
  const result = await runCommand("git", args, { cwd, timeoutMs: 30_000 });
  expect(result.code, result.stderr).toBe(0);
  return result.stdout.trim();
}

const clone = () =>
  git.ensureClone({ repo: "me/target", localPath: local, baseBranch: "main", url: origin });

const worktree = () =>
  git.prepareWorktree({
    localPath: local,
    worktreesPath: join(temp(), "worktrees"),
    itemId: "item-1",
    branch: "nightshift/item-1",
    baseBranch: "main",
  });

beforeEach(async () => {
  // Keep the developer's own git settings (signing, hooks, line endings) out of the tests.
  const config = join(temp(), "gitconfig");
  writeFileSync(config, "");
  vi.stubEnv("GIT_CONFIG_GLOBAL", config);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");

  origin = join(temp(), "origin.git");
  local = join(temp(), "clone");
  const seed = join(temp(), "seed");
  mkdirSync(seed);
  await run(temp(), "init", "--bare", "-b", "main", origin);
  await run(seed, "init", "-b", "main");
  writeFileSync(join(seed, "a.js"), "var a = 1;\nvar b = 2;\n");
  await git.commitAll(seed, "seed");
  await run(seed, "remote", "add", "origin", origin);
  await git.push(seed, "main");
  await clone();
}, 30_000);

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("git helpers", { timeout: 30_000 }, () => {
  it("hard-resets an existing clone to the remote base branch", async () => {
    const sha = await git.headSha(local);
    writeFileSync(join(local, "a.js"), "local edit\n");
    await git.commitAll(local, "local only");
    await clone();
    expect(await git.headSha(local)).toBe(sha);
    expect(readFileSync(join(local, "a.js"), "utf8")).toContain("var a");
  });

  it("creates a worktree from the base branch and reuses it", async () => {
    const first = await worktree();
    expect(first).toMatchObject({ reused: false, baseSha: await git.headSha(local) });
    writeFileSync(join(first.dir, "wip.txt"), "wip");
    expect(await worktree()).toEqual({ ...first, reused: true });
    expect(existsSync(join(first.dir, "wip.txt"))).toBe(true);
  });

  it("measures a branch from where it left the base, with the changed hunk", async () => {
    const { dir, baseSha } = await worktree();
    writeFileSync(join(dir, "a.js"), "const a = 1;\nvar b = 2;\n");
    await git.commitAll(dir, "fix");
    writeFileSync(join(local, "other.js"), "later\n");
    await git.commitAll(local, "main moves on");
    const base = await git.mergeBase(dir, "main");
    expect(base).toBe(baseSha);
    expect(await git.changedHunk(dir, base, "a.js")).toEqual({
      before: "var a = 1;\nvar b = 2;",
      after: "const a = 1;\nvar b = 2;",
    });
    expect(await git.changedHunk(dir, "HEAD", "a.js")).toBeUndefined();
  });

  it("bases a new worktree on the remote branch when it exists", async () => {
    const first = await worktree();
    writeFileSync(join(first.dir, "a.js"), "const a = 1;\n");
    const sha = await git.commitAll(first.dir, "fix");
    expect(await git.remoteBranchExists(local, "nightshift/item-1")).toBe(false);
    await git.push(first.dir, "nightshift/item-1");
    expect(await git.remoteBranchExists(local, "nightshift/item-1")).toBe(true);
    expect(await git.remoteBranchExists(local, "item-1")).toBe(false);

    await git.removeWorktree(local, first.dir);
    expect(existsSync(first.dir)).toBe(false);
    await git.removeWorktree(local, first.dir);
    expect(await worktree()).toMatchObject({ reused: false, baseSha: sha });
  });

  it("replaces a leftover directory that is not a worktree", async () => {
    const dir = join(temp(), "worktrees", "item-1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "junk"), "");
    expect((await worktree()).reused).toBe(false);
    expect(existsSync(join(dir, "a.js"))).toBe(true);
  });

  it("counts tracked and untracked changes, then resets them", async () => {
    const { dir, baseSha } = await worktree();
    expect(await git.diffStats(dir, baseSha)).toEqual({ files: [], added: 0, removed: 0 });
    writeFileSync(join(dir, "a.js"), "const a = 1;\nvar b = 2;\n");
    writeFileSync(join(dir, "new file.js"), "one\ntwo\nthree\n");
    expect(await git.diffStats(dir, baseSha)).toEqual({
      files: ["a.js", "new file.js"],
      added: 4,
      removed: 1,
    });
    await git.resetHard(dir, baseSha);
    expect(await git.diffStats(dir, baseSha)).toEqual({ files: [], added: 0, removed: 0 });
  });

  it("commits as Night Crew, and returns undefined when nothing changed", async () => {
    const { dir } = await worktree();
    expect(await git.commitAll(dir, "nothing")).toBeUndefined();
    writeFileSync(join(dir, "a.js"), "const a = 1;\n");
    const sha = await git.commitAll(dir, "fix(sonar): x");
    expect(sha).toBe(await git.headSha(dir));
    expect(await run(dir, "log", "-1", "--format=%an <%ae>|%s")).toBe(
      "Night Crew <night-crew@users.noreply.github.com>|fix(sonar): x",
    );
  });

  it("tells whether a file changed recently", async () => {
    expect(await git.recentlyChanged(local, "a.js", 24)).toBe(true);
    expect(await git.recentlyChanged(local, "other.js", 24)).toBe(false);
    expect(await git.recentlyChanged(local, "a.js", 0)).toBe(false);
  });

  it("finds the old lines of several hunks, a pure insertion among them", async () => {
    const { dir, baseSha } = await worktree();
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    writeFileSync(join(dir, "long.js"), `${lines.join("\n")}\n`);
    const base = await git.commitAll(dir, "long");
    lines.splice(19, 3, "changed");
    lines.splice(12, 0, "inserted");
    lines[1] = "changed";
    writeFileSync(join(dir, "long.js"), `${lines.join("\n")}\n`);
    expect(await git.changedRanges(dir, base ?? baseSha, "long.js")).toEqual([
      { start: 2, end: 2 },
      { start: 12, end: 12 },
      { start: 20, end: 22 },
    ]);
    expect(await git.changedRanges(dir, "HEAD", "a.js")).toEqual([]);
  });

  it.each<[string, git.LineRange[]]>([
    ["", []],
    ["not a diff\n@@ broken @@\n@@ -x,1 +1 @@", []],
    ["@@ -12,0 +13,2 @@ context", [{ start: 12, end: 12 }]],
    ["@@ -0,0 +1 @@", [{ start: 0, end: 0 }]],
    ["@@ -5 +5 @@\n-@@ -9 +9 @@\n@@ -7,4 +7,0 @@", [{ start: 5, end: 5 }, { start: 7, end: 10 }]],
  ])("parses the hunk headers of %j", (diff, ranges) => {
    expect(git.parseHunkRanges(diff)).toEqual(ranges);
  });

  it("reports the failing command", async () => {
    await expect(git.resetHard(local, "no-such-ref")).rejects.toThrow(
      "git reset --hard no-such-ref failed",
    );
  });
});
