import type { Keyboard } from "../integrations/telegram.ts";
import { pullRequestKeyboard } from "../integrations/telegramBot.ts";
import type { LogEvent } from "../state/logger.ts";

const PREFIX = "🌙 Night Crew:";
const DEDUPE_MS = 10 * 60_000;
const MAX_DETAIL = 300;

/** A data value as short text. */
function detail(event: LogEvent, key: string): string {
  const value = event.data?.[key];
  return value === undefined ? "unknown" : String(value).slice(0, MAX_DETAIL);
}

function counts(event: LogEvent): string {
  return Object.entries(event.data ?? {})
    .map(([name, value]) => `${name} ${String(value)}`)
    .join(", ");
}

const MESSAGES: Record<string, (event: LogEvent) => string> = {
  shift_start: (e) => `shift started for ${detail(e, "hours")} h`,
  shift_resumed: (e) => `shift resumed, it ends at ${detail(e, "endsAt")}`,
  shift_end: (e) => `shift ended: ${counts(e)}`,
  restart_detected: (e) =>
    `restart detected, ${e.item} was unfinished (last step: ${detail(e, "lastStep")})`,
  resume: (e) => `resuming ${e.item} at step ${e.step}`,
  item_ready: (e) => `PR ready for review: ${detail(e, "url")}`,
  gave_up: (e) => `gave up on ${e.item}: ${detail(e, "reason")}`,
  budget_reached: (e) => `budget reached, ${e.item ?? "work"} has to wait`,
  tirion_unavailable: (e) => `Tirion is unavailable: ${detail(e, "error")}`,
  cycle_failed: (e) => `cycle failed: ${detail(e, "error")}`,
  stop_requested: (e) => `stop requested (${detail(e, "reason")})`,
};

/** The phone message for a log event, or `undefined` when it is not worth one. */
export function alertFor(event: LogEvent): string | undefined {
  if (event.level === "debug" || !Object.hasOwn(MESSAGES, event.event)) return undefined;
  return `${PREFIX} ${MESSAGES[event.event](event)}`;
}

/** A ready pull request can be decided on from the phone. */
export function buttonsFor(event: LogEvent): Keyboard | undefined {
  const { pr, url } = event.data ?? {};
  if (event.event !== "item_ready" || typeof pr !== "number" || typeof url !== "string") {
    return undefined;
  }
  return pullRequestKeyboard(pr, url);
}

export interface Alerter {
  listener: (event: LogEvent) => void;
  /** Resolves once every alert so far was handed to Telegram. */
  flush: () => Promise<void>;
}

/** Sends the alerts one after another, without repeating a text within ten minutes. */
export function createAlerter(
  send: (text: string, keyboard?: Keyboard) => Promise<boolean>,
  now: () => number = Date.now,
): Alerter {
  const sent = new Map<string, number>();
  // Every later cycle hits a spent budget again, so this one is said once per process.
  let budgetSaid = false;
  let queue: Promise<unknown> = Promise.resolve();
  return {
    listener(event) {
      const text = alertFor(event);
      if (text === undefined) return;
      if (event.event === "budget_reached") {
        if (budgetSaid) return;
        budgetSaid = true;
      }
      const last = sent.get(text);
      if (last !== undefined && now() - last < DEDUPE_MS) return;
      sent.set(text, now());
      queue = queue
        .then(() => send(text, buttonsFor(event)))
        .catch((error: unknown) => console.error("alert failed:", error));
    },
    async flush() {
      await queue;
    },
  };
}
