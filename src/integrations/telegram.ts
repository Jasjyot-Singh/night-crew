import type { FetchFn } from "./http.ts";

const MAX_TEXT = 4000;
const MAX_ANSWER = 200;
const MAX_REASON = 300;
const TIMEOUT_MS = 15_000;
const MAX_RETRY_AFTER_SEC = 60;
const POLL_SECONDS = 30;
/** The long poll, plus time for Telegram to answer. */
const POLL_TIMEOUT_MS = (POLL_SECONDS + 15) * 1000;

export interface Button {
  text: string;
  callback_data?: string;
  url?: string;
}

/** Rows of inline buttons under a message. */
export type Keyboard = Button[][];

export interface Chat {
  id: number | string;
}

export interface Message {
  message_id: number;
  chat: Chat;
  text?: string;
}

export interface Update {
  update_id: number;
  message?: Message;
  callback_query?: { id: string; data?: string; message?: Message };
}

export interface Telegram {
  /** False without a token and a chat id; nothing is sent then. */
  enabled: boolean;
  /** True when Telegram accepted the message. Never throws. */
  send: (text: string, keyboard?: Keyboard) => Promise<boolean>;
  /** Long-polls for updates from `offset` on. Throws on failure, without the token. */
  getUpdates: (offset: number, signal?: AbortSignal) => Promise<Update[]>;
  /** Never throws. */
  answerCallback: (id: string, text: string) => Promise<boolean>;
  /** Replaces the text of a message, which also removes its buttons. Never throws. */
  editMessage: (message: Message, text: string) => Promise<boolean>;
}

export interface TelegramOptions {
  token?: string;
  chatId?: string;
  fetch?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  /** Told why a call failed; the reason never contains the token. */
  onError?: (reason: string) => void;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How long a 429 asks us to wait, capped so that one message cannot stall the night. */
async function retryAfterMs(response: Response): Promise<number> {
  let seconds: unknown;
  try {
    const body = (await response.json()) as { parameters?: { retry_after?: unknown } };
    seconds = body.parameters?.retry_after;
  } catch (error) {
    // The token is not part of a response body's parse error.
    console.warn("telegram: unreadable 429 body:", error instanceof Error ? error.name : error);
  }
  const valid = typeof seconds === "number" && seconds > 0 ? seconds : 1;
  return Math.min(valid, MAX_RETRY_AFTER_SEC) * 1000;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const disabled: Telegram = {
  enabled: false,
  send: async () => false,
  getUpdates: async () => [],
  answerCallback: async () => false,
  editMessage: async () => false,
};

export function createTelegram(options: TelegramOptions): Telegram {
  const { token, chatId, fetch: fetchFn = fetch, sleep = wait, onError } = options;
  if (!token || !chatId) return disabled;

  const post = (method: string, body: object, signal: AbortSignal): Promise<Response> =>
    fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });

  const redact = (reason: string): string =>
    reason.replaceAll(token, "<redacted>").slice(0, MAX_REASON);

  const fail = (reason: string): false => {
    try {
      onError?.(redact(reason));
    } catch (error) {
      console.error("telegram: could not report a failed send:", error);
    }
    return false;
  };

  const deliver = async (method: string, body: object): Promise<boolean> => {
    try {
      let response = await post(method, body, AbortSignal.timeout(TIMEOUT_MS));
      if (response.status === 429) {
        await sleep(await retryAfterMs(response));
        response = await post(method, body, AbortSignal.timeout(TIMEOUT_MS));
      }
      if (response.ok) return true;
      return fail(`HTTP ${response.status}: ${await response.text()}`);
    } catch (error) {
      return fail(messageOf(error));
    }
  };

  const getUpdates = async (offset: number, signal?: AbortSignal): Promise<Update[]> => {
    const timeout = AbortSignal.timeout(POLL_TIMEOUT_MS);
    const body = { offset, timeout: POLL_SECONDS, allowed_updates: ["message", "callback_query"] };
    try {
      const either = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const response = await post("getUpdates", body, either);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { result } = (await response.json()) as { result?: Update[] };
      return result ?? [];
    } catch (error) {
      // The original error is not attached as cause: its message could quote the token.
      throw new Error(`getUpdates failed: ${redact(messageOf(error))}`);
    }
  };

  return {
    enabled: true,
    send: (text, keyboard) =>
      deliver("sendMessage", {
        chat_id: chatId,
        text: text.slice(0, MAX_TEXT),
        disable_web_page_preview: true,
        reply_markup: keyboard && { inline_keyboard: keyboard },
      }),
    getUpdates,
    answerCallback: (id, text) =>
      deliver("answerCallbackQuery", { callback_query_id: id, text: text.slice(0, MAX_ANSWER) }),
    editMessage: ({ chat, message_id }, text) =>
      deliver("editMessageText", {
        chat_id: chat.id,
        message_id,
        text: text.slice(0, MAX_TEXT),
        disable_web_page_preview: true,
      }),
  };
}
