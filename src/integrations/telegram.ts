import type { FetchFn } from "./http.ts";

const MAX_TEXT = 4000;
const MAX_REASON = 300;
const TIMEOUT_MS = 15_000;
const MAX_RETRY_AFTER_SEC = 60;

export interface Telegram {
  /** False without a token and a chat id; `send` then does nothing. */
  enabled: boolean;
  /** True when Telegram accepted the message. Never throws. */
  send: (text: string) => Promise<boolean>;
}

export interface TelegramOptions {
  token?: string;
  chatId?: string;
  fetch?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  /** Told why a message was not delivered; the reason never contains the token. */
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

export function createTelegram(options: TelegramOptions): Telegram {
  const { token, chatId, fetch: fetchFn = fetch, sleep = wait, onError } = options;
  if (!token || !chatId) return { enabled: false, send: async () => false };

  const post = (text: string): Promise<Response> =>
    fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: text.slice(0, MAX_TEXT),
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

  const fail = (reason: string): false => {
    const safe = reason.replaceAll(token, "<redacted>").slice(0, MAX_REASON);
    try {
      onError?.(safe);
    } catch (error) {
      console.error("telegram: could not report a failed send:", error);
    }
    return false;
  };

  const send = async (text: string): Promise<boolean> => {
    try {
      let response = await post(text);
      if (response.status === 429) {
        await sleep(await retryAfterMs(response));
        response = await post(text);
      }
      if (response.ok) return true;
      return fail(`HTTP ${response.status}: ${await response.text()}`);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  };

  return { enabled: true, send };
}
