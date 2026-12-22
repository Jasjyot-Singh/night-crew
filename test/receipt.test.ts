import { describe, expect, it } from "vitest";
import { buildReceipt, costLine, isSubscription } from "../src/workflow/receipt.ts";
import { workItem } from "./flowFakes.ts";

const item = workItem("lib/a.js", 2);
const base = {
  item,
  ruleName: "Use let or const",
  attempt: 2,
  projectKey: "me_target",
  pr: 7,
  subscription: false,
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
      "- Tirion cost: est. $0.50",
      "- 2026-12-23T01:00:00.000Z select",
    ]) {
      expect(body).toContain(part);
    }
  });

  it("lists the ended attempts before the current one", () => {
    const ended = { startedAt: "", endedAt: "x", outcome: "failed" };
    const body = buildReceipt({
      ...base,
      attempts: [
        { ...ended, n: 1, reason: "quality gate ERROR\nwith 1 new issue(s)" },
        { n: 2, startedAt: "" },
      ],
    });
    expect(body).toContain(
      "**Earlier attempts**\n- attempt 1: failed - quality gate ERROR with 1 new issue(s)\n",
    );
    expect(body).not.toContain("- attempt 2:");
  });

  it("shows the Trust Score with one bullet per reason", () => {
    const trust = { score: 90, level: "high" as const, reasons: ["Tests passed (+25)", "Small (+15)"], requiredChecks: "Required checks: all" };
    expect(buildReceipt({ ...base, trust })).toContain(
      "**Trust Score: 90/100 (high)**\n- Tests passed (+25)\n- Small (+15)\n",
    );
    expect(buildReceipt(base)).not.toContain("Trust Score");
  });

  it("keeps only the current attempt in the step trail", () => {
    const at = "2026-12-23T01:00:00.000Z";
    const names = ["input", "select", "final", "input", "prepare"];
    const body = buildReceipt({ ...base, trail: names.map((name) => ({ name, at })) });
    expect(body.split("**Step trail**\n")[1]).toBe(`- ${at} prepare`);
  });

  it("has no history section for a first attempt", () => {
    const attempts = [{ n: 1, startedAt: "" }];
    const body = buildReceipt({ ...base, attempt: 1, attempts });
    expect(body).not.toContain("Earlier attempts");
  });

  it("says when the cost and the diff are unknown", () => {
    const body = buildReceipt(base);
    expect(body).toContain("- Tirion cost: unknown");
    expect(body).toContain("- Diff: unknown");
  });

  it("does not present subscription usage as billed", () => {
    const body = buildReceipt({ ...base, subscription: true, costUsd: 0.04 });
    expect(body).toContain("- Tirion usage: est. $0.04 (subscription, not billed)");
    expect(body).not.toContain("Tirion cost");
  });
});

describe("costLine", () => {
  it.each([
    [0.04, true, "Tirion usage: est. $0.04 (subscription, not billed)"],
    [undefined, true, "Tirion usage: unknown (subscription, not billed)"],
    [0.04, false, "Tirion cost: est. $0.04"],
    [undefined, false, "Tirion cost: unknown"],
  ])("words a cost of %s (subscription: %s)", (cost, subscription, expected) => {
    expect(costLine(cost, subscription)).toBe(expected);
  });
});

describe("isSubscription", () => {
  it("is true only for the claude_code provider", () => {
    expect(isSubscription({ TIRION_BUILD_PROVIDER_PROFILE: "claude_code" })).toBe(true);
    expect(isSubscription({ TIRION_BUILD_PROVIDER_PROFILE: "openai" })).toBe(false);
    expect(isSubscription({})).toBe(false);
  });
});
