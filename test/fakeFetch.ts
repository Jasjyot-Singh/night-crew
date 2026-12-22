import { readFileSync } from "node:fs";
import type { FetchFn } from "../src/integrations/http.ts";

export interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: unknown;
}

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
}

export const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status });

/** A `fetch` that records each call and answers with `answer(call)`. */
export function fakeFetch(answer: (call: Call) => Response): { fetchFn: FetchFn; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn: FetchFn = async (input, init) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return answer(call);
  };
  return { fetchFn, calls };
}
