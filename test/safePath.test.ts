import { existsSync } from "node:fs";
import { join, parse, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCli } from "../src/cli.ts";
import { writeJsonAtomic } from "../src/state/ledger.ts";
import { safeId, within } from "../src/state/safePath.ts";
import { branchFor, itemId } from "../src/types.ts";
import { useTempCwd } from "./helpers.ts";

const temp = useTempCwd();

describe("safeId", () => {
  it("accepts work item ids", () => {
    for (const id of ["a", "javascript-S3504--lib-a-js--part2", "a.b_c", "a".repeat(200)]) {
      expect(safeId(id)).toBe(id);
    }
  });

  it("rejects anything that is not one plain name", () => {
    const bad = ["", ".", "..", ".a", "-a", "a..b", "a/b", "a\\b", "C:x", "a b", "a\n", "a".repeat(201)];
    for (const id of bad) expect(() => safeId(id), id).toThrow("Unsafe id");
  });
});

describe("within", () => {
  it("resolves parts inside the root", () => {
    expect(within(temp(), "a", "b")).toBe(join(temp(), "a", "b"));
    expect(within(temp())).toBe(temp());
    expect(within("state", "x.json")).toBe(resolve("state", "x.json"));
  });

  it("accepts a filesystem root as the root", () => {
    expect(within(parse(temp()).root, temp())).toBe(temp());
  });

  it("rejects paths that leave the root", () => {
    const root = join(temp(), "root");
    for (const part of ["..", "../x", "a/../../x", "../root-sibling", temp()]) {
      expect(() => within(root, part), part).toThrow("outside");
    }
  });

  it.runIf(process.platform === "win32")("ignores case on Windows", () => {
    const upper = join(temp().toUpperCase(), "a");
    expect(within(temp().toLowerCase(), upper)).toBe(upper);
  });
});

describe("writes", () => {
  it("refuses a target outside the allowed root", () => {
    const root = join(temp(), "root");
    const outside = join(temp(), "outside.json");
    expect(() => writeJsonAtomic(outside, {}, root)).toThrow("outside");
    expect(() => writeJsonAtomic("../escape.json", {})).toThrow("outside");
    expect(existsSync(outside)).toBe(false);
  });
});

describe("ids from hostile input", () => {
  it("are always safe", () => {
    const hostile = ["../../etc/passwd", "a/..\\b", "..", "", "C:\\x", "x".repeat(500)];
    for (const rule of ["javascript:S3504", ...hostile]) {
      for (const file of hostile) {
        const id = `${itemId(rule, file)}--part12`;
        expect(safeId(id)).toBe(id);
        expect(branchFor(id)).not.toContain("..");
      }
    }
  });

  it("keep their usual form", () => {
    expect(itemId("javascript:S3504", "lib/a.js")).toBe("javascript-S3504--lib-a-js");
  });
});

describe("--item", () => {
  it("is validated at the command line", () => {
    expect(() => parseCli(["once", "--item", "../../x"])).toThrow("--item must be a work item id");
  });
});
