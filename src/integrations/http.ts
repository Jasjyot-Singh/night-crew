/** Shared request, retry and error rules for the Sonar and GitHub clients. */

export type FetchFn = typeof fetch;
export type Sleep = (ms: number) => Promise<void>;

/** A token that can change: `invalidate` makes the next `get` fetch a new one. */
export interface TokenSource {
  get(): Promise<string>;
  invalidate(): void;
}

export interface HttpOptions {
  service: string;
  baseUrl: string;
  /** A fixed token, or a source that is asked again once after a 401. */
  token: string | TokenSource;
  headers?: Record<string, string>;
  fetchFn?: FetchFn;
  sleep?: Sleep;
}

export type Requester = (method: string, path: string, body?: unknown) => Promise<Response>;

export class HttpError extends Error {
  readonly status: number;

  constructor(service: string, method: string, path: string, status: number) {
    super(`${service} ${method} ${path} failed with HTTP ${status}`);
    this.name = "HttpError";
    this.status = status;
  }
}

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;

const wait: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isRetryable = (status: number): boolean => status === 429 || status >= 500;

/** Throws `HttpError` on a non-2xx answer, after retrying 429 and 5xx with exponential backoff. */
export function createRequester(options: HttpOptions): Requester {
  const { service, baseUrl, fetchFn = fetch, sleep = wait } = options;
  const source = typeof options.token === "string" ? undefined : options.token;

  async function send(method: string, path: string, body?: unknown): Promise<Response> {
    const token = (typeof options.token === "string" ? options.token : await options.token.get()).trim();
    const headers = { ...options.headers, Authorization: `Bearer ${token}` };
    try {
      return await fetchFn(`${baseUrl.replace(/\/$/, "")}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      // The original error is not attached as cause: its message could quote the auth header.
      const detail = error instanceof Error ? error.message : String(error);
      const safe = token ? detail.replaceAll(token, "***") : detail;
      throw new Error(`${service} ${method} ${path} failed: ${safe}`);
    }
  }

  async function sendAuthorized(method: string, path: string, body?: unknown): Promise<Response> {
    const response = await send(method, path, body);
    if (response.status !== 401 || !source) return response;
    source.invalidate();
    return send(method, path, body);
  }

  return async (method, path, body) => {
    let response = await sendAuthorized(method, path, body);
    for (let retry = 0; retry < MAX_RETRIES && isRetryable(response.status); retry += 1) {
      await sleep(BASE_DELAY_MS * 2 ** retry);
      response = await sendAuthorized(method, path, body);
    }
    if (!response.ok) throw new HttpError(service, method, path, response.status);
    return response;
  };
}
