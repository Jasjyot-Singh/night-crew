import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { CheckRun, PullRequest } from "../src/integrations/github.ts";
import { createTelegram, type Update } from "../src/integrations/telegram.ts";
import {
  handleUpdate,
  loadOffset,
  pullRequestKeyboard,
  runBot,
  startBot,
  type BotDeps,
} from "../src/integrations/telegramBot.ts";
import { fakeFetch, json } from "./fakeFetch.ts";
import { emptyLedger, fakeMemory, ledgerEntry, pullRequest, workItem } from "./flowFakes.ts";
import { useTempCwd } from "./helpers.ts";

const temp = useTempCwd();
const token = ["123", "fake-bot-value"].join(":");
const item = workItem("lib/a.js");
const green: CheckRun = { name: "test", status: "completed", conclusion: "success" };

function setup() {
  const ledger = emptyLedger();
  ledger.entries[item.id] = { ...ledgerEntry(item, "ready"), pr: 7 };
  const { fetchFn, calls } = fakeFetch(() => json({ ok: true, result: [] }));
  const memory = fakeMemory();
  const dir = temp();
  const deps = {
    phone: createTelegram({ token, chatId: "42", fetch: fetchFn }),
    ownerChatId: "42",
    log: vi.fn(),
    github: {
      getPullRequest: vi.fn(async (): Promise<PullRequest> => pullRequest()),
      listCheckRuns: vi.fn(async (): Promise<CheckRun[]> => [green, { ...green, conclusion: "skipped" }]),
      mergePullRequest: vi.fn(async () => {}),
      deleteBranch: vi.fn(async () => {}),
      closePullRequest: vi.fn(async () => {}),
      addLabels: vi.fn(async () => {}),
    },
    memory: { recordDecision: memory.recordDecision, forget: vi.fn(async () => {}) },
    ledger: () => ledger,
    save: vi.fn(),
    tirionBudget: 40,
    report: vi.fn(async () => {}),
    stateDir: join(dir, "state"),
    stopFile: join(dir, "STOP"),
    runsDir: join(dir, "runs"),
    now: () => new Date("2026-12-22T22:00:00Z"),
  } satisfies BotDeps;
  const sent = (method: string) =>
    calls.filter((c) => c.url.pathname.endsWith(`/${method}`)).map((c) => c.body as Record<string, unknown>);
  return { deps, ledger, memory, sent, calls };
}

const text = (value: string, chat = 42): Update => ({
  update_id: 1,
  message: { message_id: 1, chat: { id: chat }, text: value },
});

const press = (data: string, chat = 42): Update => ({
  update_id: 2,
  callback_query: { id: "cb", data, message: { message_id: 5, chat: { id: chat }, text: "PR ready" } },
});

describe("owner check", () => {
  it.each([text("/stop", 13), press("m:7", 13), { update_id: 3 }])("ignores %j", async (update) => {
    const { deps, calls } = setup();
    await handleUpdate(deps, update);
    expect(calls).toHaveLength(0);
    expect(deps.github.getPullRequest).not.toHaveBeenCalled();
    expect(existsSync(deps.stopFile)).toBe(false);
    expect(deps.log).toHaveBeenCalledWith(expect.objectContaining({ event: "bot_ignored" }));
  });
});

describe("approve", () => {
  it("merges a green pull request, records it and marks the message", async () => {
    const { deps, ledger, memory, sent } = setup();
    await handleUpdate(deps, press("m:7"));
    expect(deps.github.listCheckRuns).toHaveBeenCalledWith("sha1");
    expect(deps.github.mergePullRequest).toHaveBeenCalledWith(7, "sha1");
    expect(deps.github.deleteBranch).toHaveBeenCalledWith(item.branch);
    expect(ledger.entries[item.id].status).toBe("merged");
    expect(deps.save).toHaveBeenCalled();
    expect(memory.decisions).toEqual([
      { rule: item.rule, file: item.file, pr: 7, decision: "merged", by: "owner" },
    ]);
    expect(sent("editMessageText")[0]).toMatchObject({ message_id: 5, text: "PR ready\n✅ merged" });
    expect(sent("answerCallbackQuery")).toEqual([{ callback_query_id: "cb", text: "Merged" }]);
  });

  it.each<[string, CheckRun[]]>([
    ["failed", [green, { ...green, conclusion: "failure" }]],
    ["running", [{ ...green, status: "in_progress", conclusion: null }]],
    ["absent", []],
  ])("does nothing while a check is %s", async (_name, runs) => {
    const { deps, ledger, sent } = setup();
    deps.github.listCheckRuns.mockResolvedValue(runs);
    await handleUpdate(deps, press("m:7"));
    expect(deps.github.mergePullRequest).not.toHaveBeenCalled();
    expect(ledger.entries[item.id].status).toBe("ready");
    expect(sent("answerCallbackQuery")[0].text).toBe("checks are not green yet");
  });

  it.each<[Partial<PullRequest>, string]>([
    [{ merged: true, state: "closed" }, "already merged"],
    [{ state: "closed" }, "already closed"],
  ])("says so for a finished pull request (%j)", async (state, answer) => {
    const { deps, sent } = setup();
    deps.github.getPullRequest.mockResolvedValue({ ...pullRequest(), ...state });
    for (const data of ["m:7", "r:7"]) await handleUpdate(deps, press(data));
    expect(deps.github.mergePullRequest).not.toHaveBeenCalled();
    expect(deps.github.closePullRequest).not.toHaveBeenCalled();
    expect(sent("answerCallbackQuery")[1].text).toContain(answer);
  });

  it("answers when GitHub fails, and for an unknown pull request or button", async () => {
    const { deps, sent } = setup();
    deps.github.mergePullRequest.mockRejectedValue(new Error("HTTP 409"));
    for (const data of ["m:7", "m:99", "zzz"]) await handleUpdate(deps, press(data));
    expect(sent("answerCallbackQuery").map((b) => b.text)).toEqual([
      "That failed, see the log",
      "Pull request 99 is not in the ledger",
      "Unknown button",
    ]);
  });

  it.each(["in_progress", "gave_up", "rejected", "merged"] as const)(
    "refuses to merge an entry that is %s",
    async (status) => {
      const { deps, ledger, sent } = setup();
      ledger.entries[item.id].status = status;
      await handleUpdate(deps, press("m:7"));
      expect(deps.github.mergePullRequest).not.toHaveBeenCalled();
      expect(ledger.entries[item.id].status).toBe(status);
      expect(sent("answerCallbackQuery")[0].text).toBe(`Pull request 7 is not ready (status: ${status})`);
    },
  );

  it("stays merged when the branch cannot be deleted", async () => {
    const { deps, ledger } = setup();
    deps.github.deleteBranch.mockRejectedValue(new Error("protected"));
    await handleUpdate(deps, press("m:7"));
    expect(ledger.entries[item.id].status).toBe("merged");
  });
});

describe("reject", () => {
  it("closes, labels, records and marks the message", async () => {
    const { deps, ledger, memory, sent } = setup();
    await handleUpdate(deps, press("r:7"));
    expect(deps.github.closePullRequest).toHaveBeenCalledWith(7, "Rejected by the owner from Telegram.");
    expect(deps.github.addLabels).toHaveBeenCalledWith(7, ["night-crew:rejected"]);
    expect(ledger.entries[item.id].status).toBe("rejected");
    expect(memory.decisions[0]).toMatchObject({ decision: "rejected", by: "owner" });
    expect(sent("editMessageText")[0].text).toBe("PR ready\n❌ rejected");
    expect(sent("answerCallbackQuery")[0].text).toBe("Rejected");
  });
});

describe("commands", () => {
  async function reply(command: string, env = setup()) {
    await handleUpdate(env.deps, text(command));
    return String(env.sent("sendMessage").at(-1)?.text);
  }

  it("/status shows counts, progress, heartbeat, shift and budget", async () => {
    const env = setup();
    const other = workItem("lib/b.js");
    env.ledger.entries[other.id] = ledgerEntry(other, "in_progress");
    env.ledger.counters.tirionCalls = 3;
    const status = await reply("/status", env);
    expect(status).toContain("ready 1, in_progress 1");
    expect(status).toContain(`in progress: ${other.id} (step 1/6 select)`);
    expect(status).toContain("last heartbeat: none");
    expect(status).toContain("shift ends at: none");
    expect(status).toContain("Tirion calls: 3 of 40");
    expect(env.deps.log).toHaveBeenCalledWith(
      expect.objectContaining({ event: "bot_command", data: { command: "/status" } }),
    );
  });

  it("/pause and /resume write and remove the PAUSE file", async () => {
    const env = setup();
    await reply("/pause", env);
    expect(existsSync(join(env.deps.stateDir, "PAUSE"))).toBe(true);
    expect(await reply("/status", env)).toContain("paused: yes");
    await reply("/resume@night_bot", env);
    expect(existsSync(join(env.deps.stateDir, "PAUSE"))).toBe(false);
  });

  it("/stop creates the STOP file and /report sends the report", async () => {
    const env = setup();
    await handleUpdate(env.deps, text("/stop"));
    await handleUpdate(env.deps, text("/report"));
    expect(existsSync(env.deps.stopFile)).toBe(true);
    expect(env.deps.report).toHaveBeenCalledTimes(1);
  });

  it("/forget needs a rule", async () => {
    const env = setup();
    expect(await reply("/forget", env)).toContain("Usage");
    expect(env.deps.memory.forget).not.toHaveBeenCalled();
    await reply("/forget javascript:S3504", env);
    expect(env.deps.memory.forget).toHaveBeenCalledWith("javascript:S3504");
    env.deps.memory.forget.mockRejectedValueOnce(new Error("locked"));
    expect(await reply("/forget javascript:S3504", env)).toBe("/forget failed, see the log.");
  });

  it.each(["/help", "hello", "constructor", ""])("answers %j with the help", async (command) => {
    expect(await reply(command)).toContain("/forget <rule>");
  });
});

describe("runBot", () => {
  it("persists the offset so that nothing is handled twice", async () => {
    const { deps } = setup();
    const controller = new AbortController();
    const offsets: number[] = [];
    const getUpdates = vi.fn(async (offset: number) => {
      offsets.push(offset);
      if (offsets.length === 2) controller.abort();
      return offset === 0 ? [{ ...text("/report"), update_id: 10 }] : [];
    });
    const phone = { ...deps.phone, getUpdates };
    await runBot({ ...deps, phone }, controller.signal);
    expect(offsets).toEqual([0, 11]);
    expect(loadOffset(deps.stateDir, deps.log)).toBe(11);
    expect(JSON.parse(readFileSync(join(deps.stateDir, "telegram.json"), "utf8"))).toEqual({ offset: 11 });
    expect(deps.report).toHaveBeenCalledTimes(1);
  });

  it("backs off 5 s doubling to 60 s, and starts over after a success", async () => {
    const { deps } = setup();
    const controller = new AbortController();
    const waits: number[] = [];
    let call = 0;
    const getUpdates = async () => {
      call += 1;
      if (call === 7) return [];
      throw new Error("offline");
    };
    const sleep = async (ms: number) => {
      waits.push(ms);
      if (waits.length === 7) controller.abort();
    };
    await runBot({ ...deps, phone: { ...deps.phone, getUpdates } }, controller.signal, sleep);
    expect(waits).toEqual([5000, 10_000, 20_000, 40_000, 60_000, 60_000, 5000]);
    expect(deps.log).toHaveBeenCalledWith(expect.objectContaining({ event: "bot_poll_failed" }));
  });

  it.each(["not json", "null", '{"offset":"11"}', "{}"])(
    "starts from 0 after a corrupt offset file: %s",
    async (content) => {
      const { deps } = setup();
      await handleUpdate(deps, text("/pause"));
      writeFileSync(join(deps.stateDir, "telegram.json"), content);
      const controller = new AbortController();
      const offsets: number[] = [];
      const getUpdates = async (offset: number) => {
        offsets.push(offset);
        if (offsets.length === 2) controller.abort();
        return [];
      };
      await runBot({ ...deps, phone: { ...deps.phone, getUpdates } }, controller.signal);
      expect(offsets).toEqual([0, 0]);
      const resets = deps.log.mock.calls.filter(([event]) => event.event === "bot_offset_reset");
      expect(resets).toHaveLength(1);
    },
  );

  it("starts from 0 when the offset file cannot be read", () => {
    const { deps } = setup();
    mkdirSync(join(deps.stateDir, "telegram.json"), { recursive: true });
    expect(loadOffset(deps.stateDir, deps.log)).toBe(0);
    expect(deps.log).toHaveBeenCalledWith(expect.objectContaining({ event: "bot_offset_reset" }));
  });

  it("stops the long poll when asked to", async () => {
    const { deps } = setup();
    const getUpdates = (_offset: number, signal?: AbortSignal) =>
      new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    const stop = startBot({ ...deps, phone: { ...deps.phone, getUpdates } });
    await stop();
    expect(deps.log).not.toHaveBeenCalled();
  });
});

describe("Telegram bot calls", () => {
  it("long-polls for messages and button presses", async () => {
    const { deps, sent } = setup();
    await deps.phone.getUpdates(4);
    expect(sent("getUpdates")).toEqual([
      { offset: 4, timeout: 30, allowed_updates: ["message", "callback_query"] },
    ]);
  });

  it("never puts the token into an error", async () => {
    const fetchFn = async () => {
      throw new Error(`cannot reach https://api.telegram.org/bot${token}/getUpdates`);
    };
    const phone = createTelegram({ token, chatId: "42", fetch: fetchFn });
    await expect(phone.getUpdates(0)).rejects.toThrow("bot<redacted>/getUpdates");
  });

  it("sends the buttons of a ready pull request", async () => {
    const { deps, sent } = setup();
    await deps.phone.send("ready", pullRequestKeyboard(7, "u/7"));
    expect(sent("sendMessage")[0].reply_markup).toEqual({
      inline_keyboard: [
        [
          { text: "✅ Approve & merge", callback_data: "m:7" },
          { text: "❌ Reject", callback_data: "r:7" },
        ],
        [{ text: "🔍 Open diff", url: "u/7/files" }],
      ],
    });
  });
});
