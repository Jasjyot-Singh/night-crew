import { describe, expect, it, vi } from "vitest";
import { createTelegram } from "../src/integrations/telegram.ts";
import { fakeFetch, json } from "./fakeFetch.ts";

const token = ["123", "fake-bot-value"].join(":");
const options = { token, chatId: "42" };
const tooMany = () => json({ ok: false, parameters: { retry_after: 3 } }, 429);

describe("createTelegram", () => {
  it("posts plain text, trimmed to 4000 characters", async () => {
    const { fetchFn, calls } = fakeFetch(() => json({ ok: true }));
    const telegram = createTelegram({ ...options, fetch: fetchFn });
    expect(telegram.enabled).toBe(true);
    expect(await telegram.send("x".repeat(5000))).toBe(true);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url.href).toBe(`https://api.telegram.org/bot${token}/sendMessage`);
    expect(calls[0].body).toEqual({
      chat_id: "42",
      text: "x".repeat(4000),
      disable_web_page_preview: true,
    });
  });

  it.each([{ chatId: "42" }, { token }, {}])("does nothing when disabled (%#)", async (partial) => {
    const { fetchFn, calls } = fakeFetch(() => json({ ok: true }));
    const telegram = createTelegram({ ...partial, fetch: fetchFn });
    expect(telegram.enabled).toBe(false);
    expect(await telegram.send("hi")).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("retries once after retry_after", async () => {
    const answers = [tooMany(), json({ ok: true })];
    const { fetchFn, calls } = fakeFetch(() => answers.shift() ?? tooMany());
    const sleep = vi.fn(async () => {});
    expect(await createTelegram({ ...options, fetch: fetchFn, sleep }).send("hi")).toBe(true);
    expect(sleep).toHaveBeenCalledWith(3000);
    expect(calls).toHaveLength(2);
  });

  it("gives up after a second 429", async () => {
    const { fetchFn, calls } = fakeFetch(tooMany);
    const sleep = async () => {};
    expect(await createTelegram({ ...options, fetch: fetchFn, sleep }).send("hi")).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("never throws and redacts the token", async () => {
    const onError = vi.fn();
    const fetchFn = async () => {
      throw new Error(`cannot reach https://api.telegram.org/bot${token}/sendMessage`);
    };
    expect(await createTelegram({ ...options, fetch: fetchFn, onError }).send("hi")).toBe(false);
    expect(onError).toHaveBeenCalledWith(
      "cannot reach https://api.telegram.org/bot<redacted>/sendMessage",
    );
  });

  it("reports an HTTP error, even when the reporting itself fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { fetchFn } = fakeFetch(() => json({ description: "chat not found" }, 400));
    const onError = vi.fn(() => {
      throw new Error("disk full");
    });
    expect(await createTelegram({ ...options, fetch: fetchFn, onError }).send("hi")).toBe(false);
    expect(onError).toHaveBeenCalledWith('HTTP 400: {"description":"chat not found"}');
    vi.restoreAllMocks();
  });
});
