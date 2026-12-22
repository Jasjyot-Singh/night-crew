import { existsSync, readFileSync, rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { readEvents } from "../agents/reporter.ts";
import { loadCheckpoint } from "../state/checkpoints.ts";
import { setStatus, writeJsonAtomic, writeTextAtomic, type Ledger } from "../state/ledger.ts";
import { localDate, type Log } from "../state/logger.ts";
import type { Decision, ShiftMemory } from "../state/memory.ts";
import { safeId, within } from "../state/safePath.ts";
import { loadShift } from "../state/shift.ts";
import { STEPS, type LedgerEntry } from "../types.ts";
import type { GitHubClient, PullRequest } from "./github.ts";
import type { Keyboard, Message, Telegram, Update } from "./telegram.ts";

const FIRST_BACKOFF_MS = 5000;
const MAX_BACKOFF_MS = 60_000;
const HEARTBEAT_WINDOW_MS = 16 * 3_600_000;
const GREEN = new Set(["success", "neutral", "skipped"]);
const REJECT_COMMENT = "Rejected by the owner from Telegram.";
const REJECT_LABEL = "night-crew:rejected";
const HELP = [
  "🌙 Night Crew commands:",
  "/status - what the shift is doing",
  "/pause - start no new item",
  "/resume - go on",
  "/stop - end the shift",
  "/report - send the report now",
  "/forget <rule> - forget what is remembered about a rule",
  "/help - this list",
].join("\n");

export interface BotDeps {
  phone: Telegram;
  ownerChatId: string;
  log: Log;
  github: Pick<
    GitHubClient,
    | "getPullRequest"
    | "listCheckRuns"
    | "mergePullRequest"
    | "deleteBranch"
    | "closePullRequest"
    | "addLabels"
  >;
  memory: Pick<ShiftMemory, "recordDecision" | "forget">;
  ledger: () => Ledger;
  save: (ledger: Ledger) => void;
  tirionBudget: number;
  /** Writes and sends the report. */
  report: () => Promise<void>;
  stateDir: string;
  stopFile: string;
  runsDir: string;
  now: () => Date;
}

/** The buttons under the alert of a pull request that is ready. */
export function pullRequestKeyboard(pr: number, url: string): Keyboard {
  return [
    [
      { text: "✅ Approve & merge", callback_data: `m:${pr}` },
      { text: "❌ Reject", callback_data: `r:${pr}` },
    ],
    [{ text: "🔍 Open diff", url: `${url}/files` }],
  ];
}

export const pauseFile = (stateDir: string): string => within(stateDir, "PAUSE");
const offsetFile = (stateDir: string): string => within(stateDir, "telegram.json");

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function logFailure(deps: BotDeps, event: string, error: unknown, more: object = {}): void {
  deps.log({ agent: "bot", event, level: "warn", data: { error: messageOf(error), ...more } });
}

function when(date: string | undefined): string {
  if (!date) return "none";
  const at = new Date(date);
  const time = at.toTimeString().slice(0, 8);
  return `${localDate(at)} ${time}`;
}

function progressLine(deps: BotDeps, entry: LedgerEntry): string {
  const dir = within(deps.stateDir, "checkpoints", safeId(entry.id));
  const done = loadCheckpoint(dir)?.checkpoint.completedNodeIds ?? [];
  const index = STEPS.findIndex((id) => !done.includes(id));
  const step = index < 0 ? "finishing" : `step ${index + 1}/${STEPS.length} ${STEPS[index]}`;
  return `in progress: ${entry.id} (${step})`;
}

export function statusReply(deps: BotDeps): string {
  const ledger = deps.ledger();
  const entries = Object.values(ledger.entries);
  const counts: Record<string, number> = {};
  for (const { status } of entries) counts[status] = (counts[status] ?? 0) + 1;
  const running = entries.filter((e) => e.status === "in_progress").map((e) => progressLine(deps, e));
  const since = new Date(deps.now().getTime() - HEARTBEAT_WINDOW_MS);
  const beat = readEvents(deps.runsDir, since).findLast((e) => e.event === "heartbeat");
  const shift = loadShift(within(deps.stateDir, "shift.json"));
  const summary = Object.entries(counts).map(([status, count]) => `${status} ${count}`);
  return [
    "🌙 Night Crew status",
    `items: ${summary.join(", ") || "none"}`,
    ...(running.length > 0 ? running : ["in progress: nothing"]),
    ...(existsSync(pauseFile(deps.stateDir)) ? ["paused: yes"] : []),
    `last heartbeat: ${when(beat?.ts)}`,
    `shift ends at: ${when(shift?.endsAt)}`,
    `Tirion calls: ${ledger.counters.tirionCalls} of ${deps.tirionBudget}`,
  ].join("\n");
}

type Command = (deps: BotDeps, argument: string) => Promise<string | undefined>;

const COMMANDS: Record<string, Command> = {
  "/status": async (deps) => statusReply(deps),
  "/pause": async (deps) => {
    writeTextAtomic(pauseFile(deps.stateDir), `${deps.now().toISOString()}\n`);
    return "Paused: the item in flight is finished, then nothing new starts. /resume to go on.";
  },
  "/resume": async (deps) => {
    rmSync(pauseFile(deps.stateDir), { force: true });
    return "Resumed.";
  },
  "/stop": async (deps) => {
    writeTextAtomic(deps.stopFile, "stopped from Telegram\n");
    return "Stopping after the current step. Delete the STOP file before the next shift.";
  },
  "/report": async (deps) => {
    await deps.report();
    return undefined;
  },
  "/forget": async (deps, rule) => {
    if (!rule) return "Usage: /forget <rule>, for example /forget javascript:S3504";
    await deps.memory.forget(rule);
    return `Forgot what was remembered about ${rule}.`;
  },
  "/help": async () => HELP,
};

async function handleText(deps: BotDeps, text: string): Promise<void> {
  const [word = "", argument = ""] = text.trim().split(/\s+/);
  // In a group, Telegram appends the bot's name: /status@my_bot
  const [name] = word.split("@");
  const command = Object.hasOwn(COMMANDS, name) ? name : "/help";
  deps.log({ agent: "bot", event: "bot_command", data: { command } });
  let reply: string | undefined;
  try {
    reply = await COMMANDS[command](deps, argument);
  } catch (error) {
    logFailure(deps, "bot_failed", error, { command });
    reply = `${command} failed, see the log.`;
  }
  if (reply) await deps.phone.send(reply);
}

async function remember(deps: BotDeps, entry: LedgerEntry, pr: number, decision: Decision) {
  const { rule, file } = entry;
  try {
    await deps.memory.recordDecision({ rule, file, pr, decision, by: "owner" });
  } catch (error) {
    logFailure(deps, "memory_failed", error, { operation: "recordDecision" });
  }
}

interface Press {
  deps: BotDeps;
  pr: number;
  entry: LedgerEntry;
  pull: PullRequest;
  message?: Message;
}

async function settle(press: Press, status: "merged" | "rejected", mark: string): Promise<void> {
  const { deps, pr, entry, message } = press;
  const ledger = deps.ledger();
  setStatus(ledger, entry.id, status, undefined, deps.now());
  deps.save(ledger);
  await remember(deps, entry, pr, status);
  if (message) {
    await deps.phone.editMessage(message, `${message.text ?? `Pull request ${pr}`}\n${mark}`);
  }
}

async function checksAreGreen(deps: BotDeps, sha: string): Promise<boolean> {
  const runs = await deps.github.listCheckRuns(sha);
  // No check run at all means the checks have not started yet.
  return (
    runs.length > 0 &&
    runs.every((run) => run.status === "completed" && GREEN.has(run.conclusion ?? ""))
  );
}

async function approve(press: Press): Promise<string> {
  const { deps, pr, entry, pull } = press;
  if (entry.status !== "ready") return `Pull request ${pr} is not ready (status: ${entry.status})`;
  if (!(await checksAreGreen(deps, pull.headSha))) return "checks are not green yet";
  // The sha makes GitHub refuse the merge when a commit arrived after the checks were read.
  await deps.github.mergePullRequest(pr, pull.headSha);
  await settle(press, "merged", "✅ merged");
  try {
    await deps.github.deleteBranch(entry.branch);
  } catch (error) {
    logFailure(deps, "branch_delete_failed", error, { pr });
  }
  return "Merged";
}

async function reject(press: Press): Promise<string> {
  const { deps, pr } = press;
  await deps.github.closePullRequest(pr, REJECT_COMMENT);
  await deps.github.addLabels(pr, [REJECT_LABEL]);
  await settle(press, "rejected", "❌ rejected");
  return "Rejected";
}

async function pressButton(deps: BotDeps, data: string, message?: Message): Promise<string> {
  const match = /^([mr]):(\d+)$/.exec(data);
  if (!match) return "Unknown button";
  const [, action, number] = match;
  const pr = Number(number);
  const command = action === "m" ? "approve" : "reject";
  deps.log({ agent: "bot", event: "bot_command", data: { command, pr } });
  const entry = Object.values(deps.ledger().entries).find((e) => e.pr === pr);
  if (!entry) return `Pull request ${pr} is not in the ledger`;
  const pull = await deps.github.getPullRequest(pr);
  if (pull.merged) return `Pull request ${pr} is already merged`;
  if (pull.state !== "open") return `Pull request ${pr} is already closed`;
  const press = { deps, pr, entry, pull, message };
  return action === "m" ? approve(press) : reject(press);
}

async function handleCallback(
  deps: BotDeps,
  { id, data, message }: NonNullable<Update["callback_query"]>,
): Promise<void> {
  let answer: string;
  try {
    answer = await pressButton(deps, data ?? "", message);
  } catch (error) {
    logFailure(deps, "bot_failed", error, { button: data });
    answer = "That failed, see the log";
  }
  await deps.phone.answerCallback(id, answer);
}

/** Acts on one update, if it comes from the owner's chat. */
export async function handleUpdate(deps: BotDeps, update: Update): Promise<void> {
  const { message, callback_query: callback } = update;
  const chat = (callback ? callback.message : message)?.chat.id;
  if (chat === undefined || String(chat) !== deps.ownerChatId) {
    deps.log({ agent: "bot", event: "bot_ignored", level: "warn", data: { chat: chat ?? "unknown" } });
    return;
  }
  if (callback) await handleCallback(deps, callback);
  else await handleText(deps, message?.text ?? "");
}

function readOffset(file: string): number {
  const { offset } = JSON.parse(readFileSync(file, "utf8")) as { offset?: unknown };
  if (typeof offset !== "number" || !Number.isSafeInteger(offset)) {
    throw new TypeError("the offset file holds no offset");
  }
  return offset;
}

/** The next update to ask for; 0 when there is no offset file or it cannot be used. */
export function loadOffset(stateDir: string, log: Log): number {
  const file = offsetFile(stateDir);
  if (!existsSync(file)) return 0;
  try {
    return readOffset(file);
  } catch (error) {
    log({ agent: "bot", event: "bot_offset_reset", level: "warn", data: { error: messageOf(error) } });
    return 0;
  }
}

/** Waits, or returns early once `signal` is aborted. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

/** Handles the updates and returns the offset to ask for next. */
async function handleAll(
  deps: BotDeps,
  updates: Update[],
  offset: number,
  signal: AbortSignal,
): Promise<number> {
  let next = offset;
  for (const update of updates) {
    if (signal.aborted) return next;
    next = update.update_id + 1;
    // Saved first: an action is never repeated, even when the process dies in the middle of it.
    writeJsonAtomic(offsetFile(deps.stateDir), { offset: next });
    try {
      await handleUpdate(deps, update);
    } catch (error) {
      logFailure(deps, "bot_failed", error);
    }
  }
  return next;
}

/** Long-polls until `signal` is aborted; a failure backs off and never escapes. */
export async function runBot(
  deps: BotDeps,
  signal: AbortSignal,
  sleep: (ms: number, signal: AbortSignal) => Promise<void> = pause,
): Promise<void> {
  let backoff = FIRST_BACKOFF_MS;
  // Read once: this is the only poller, so a broken file is reported once.
  let offset = loadOffset(deps.stateDir, deps.log);
  while (!signal.aborted) {
    try {
      const updates = await deps.phone.getUpdates(offset, signal);
      backoff = FIRST_BACKOFF_MS;
      offset = await handleAll(deps, updates, offset, signal);
    } catch (error) {
      if (signal.aborted) return;
      logFailure(deps, "bot_poll_failed", error, { retryInSec: backoff / 1000 });
      await sleep(backoff, signal);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  }
}

/** Polls in the background; the returned function stops it and waits for what is in flight. */
export function startBot(deps: BotDeps): () => Promise<void> {
  if (!deps.phone.enabled) return async () => {};
  const controller = new AbortController();
  const running = runBot(deps, controller.signal).catch((error: unknown) =>
    logFailure(deps, "bot_failed", error),
  );
  return async () => {
    controller.abort();
    await running;
  };
}
