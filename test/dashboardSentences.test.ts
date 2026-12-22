import { describe, expect, it } from "vitest";
import type { LogRecord } from "../src/agents/reporter.ts";
import { ruleName, sentence, type SentenceContext } from "../src/dashboard/sentences.ts";

const context: SentenceContext = { subject: () => "Use includes() · lib/a.js", maxAttempts: 3, endsAt: null };

const say = (event: string, extra: Partial<LogRecord> = {}): string =>
  sentence({ ts: "2026-12-22T22:00:00Z", agent: "loop", event, ...extra }, context);

const end = new Date(2026, 11, 23, 6, 5).toISOString();

describe("sentence", () => {
  it.each<[string, Partial<LogRecord>, string]>([
    ["cycle_done", { data: { queued: 26, ready: 2, gaveUp: 0 } }, "Cycle finished: 2 ready, 0 gave up, 24 left"],
    ["scout_done", { data: { total: 89 } }, "Scout found 89 open SonarQube issues"],
    ["triage_done", { data: { queued: 26, skipped: 28 } }, "Triage queued 26 safe items, skipped 28"],
    [
      "attempt_failed",
      { attempt: 1, data: { reason: "quality gate ERROR with 1 new issue(s)" } },
      "Attempt 1 failed: quality gate ERROR with 1 new issue - sent back to Tirion",
    ],
    ["attempt_failed", { attempt: 3, data: { reason: "tests" } }, "Attempt 3 failed: tests - no attempts left"],
    ["restart_detected", { item: "a", data: { lastStep: "test" } }, "Restart detected - Use includes() · lib/a.js was at test"],
    ["resume", { item: "a", step: 3 }, "Resumed Use includes() · lib/a.js at step 3/6 (fix)"],
    ["shift_resumed", { data: { endsAt: end } }, "Shift resumed after a restart (ends 06:05)"],
    ["shift_resumed", {}, "Shift resumed after a restart"],
    [
      "tirion_done",
      { attempt: 2, data: { durationMs: 23_800, modelSteps: 3 } },
      "Tirion finished attempt 2 in 24 s (3 model steps)",
    ],
    ["tirion_done", { attempt: 1 }, "Tirion finished attempt 1"],
    ["item_ready", { data: { pr: 10 } }, "PR #10 ready for review"],
    ["bot_ignored", { data: { chat: "x" } }, "Bot ignored"],
    ["telegram_failed", { data: { error: "offline" } }, "Telegram failed: offline"],
  ])("describes %s", (event, extra, text) => {
    expect(say(event, extra)).toBe(text);
  });

  it("names rules, keeping unknown keys", () => {
    expect(ruleName("javascript:S7765")).toBe("Use includes()");
    expect(ruleName("x:S1")).toBe("x:S1");
  });
});
