import { describe, expect, it, vi } from "vitest";
import { groupIssues, scout } from "../src/agents/scout.ts";
import { issue } from "./flowFakes.ts";

describe("scout", () => {
  it("returns the open issues and logs counts by rule", async () => {
    const issues = [issue("a"), issue("b"), issue("c", { rule: "javascript:S1" })];
    const log = vi.fn();
    const sonar = { searchIssues: vi.fn(async () => issues) };
    expect(await scout({ sonar, log })).toBe(issues);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "scout_done",
        data: { total: 3, "javascript:S3504": 2, "javascript:S1": 1 },
      }),
    );
  });
});

describe("groupIssues", () => {
  it("groups by rule and file with deterministic ids", () => {
    const issues = [issue("a"), issue("b", { file: "lib/Other_File.js" }), issue("c")];
    const items = groupIssues(issues, 10);
    expect(items.map((i) => [i.id, i.branch, i.issues.length])).toEqual([
      ["javascript-S3504--lib-a-js", "nightshift/javascript-S3504--lib-a-js", 2],
      ["javascript-S3504--lib-other-file-js", "nightshift/javascript-S3504--lib-other-file-js", 1],
    ]);
  });

  it("chunks large groups in line order, whatever the input order", () => {
    const issues = [5, 2, 4, 1, 3].map((line) => issue(`k${line}`, { line }));
    const items = groupIssues(issues, 2);
    expect(items.map((i) => i.id)).toEqual([
      "javascript-S3504--lib-a-js",
      "javascript-S3504--lib-a-js--part2",
      "javascript-S3504--lib-a-js--part3",
    ]);
    expect(items.map((i) => i.issues.map((x) => x.line))).toEqual([[1, 2], [3, 4], [5]]);
    expect(groupIssues([...issues].reverse(), 2)).toEqual(items);
  });

  it("returns nothing for no issues", () => {
    expect(groupIssues([], 3)).toEqual([]);
  });
});
