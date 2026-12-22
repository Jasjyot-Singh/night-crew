import { describe, expect, it } from "vitest";
import { buildReceipt } from "../src/workflow/receipt.ts";
import { workItem } from "./flowFakes.ts";

const item = workItem("lib/a.js", 2);
const base = {
  item,
  ruleName: "Use let or const",
  attempt: 2,
  projectKey: "me_target",
  pr: 7,
  trail: [{ name: "select", at: "2026-12-23T01:00:00.000Z" }],
};

describe("buildReceipt", () => {
  it("reports the fix and its verification", () => {
    const body = buildReceipt({
      ...base,
      testSummary: "tests passed",
      gateStatus: "OK",
      newIssues: 0,
      diff: { files: ["lib/a.js"], added: 3, removed: 2 },
      costUsd: 0.5,
      commit: "sha1",
    });
    expect(body.startsWith(`<!-- nightcrew:${item.id} -->\n`)).toBe(true);
    for (const part of [
      "`javascript:S3504` (Use let or const) in `lib/a.js`, attempt 2.",
      "- line 1: Unexpected var 1",
      "- line 2: Unexpected var 2",
      "- Tests: tests passed",
      "[OK](https://sonarcloud.io/summary/new_code?id=me_target&pullRequest=7)",
      "- New issues: 0",
      "+3 / −2 lines",
      "- Tirion cost: $0.50",
      "- 2026-12-23T01:00:00.000Z select",
    ]) {
      expect(body).toContain(part);
    }
  });

  it("leaves out an unknown cost", () => {
    const body = buildReceipt(base);
    expect(body).not.toContain("Tirion cost");
    expect(body).toContain("- Diff: unknown");
  });
});
