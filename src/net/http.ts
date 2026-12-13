/**
 * The one HTTP client every source uses.
 *
 * Both public APIs rate limit without an API key. GeckoTerminal answers 429
 * after roughly 30 calls a minute, Blockscout drops connections under
 * load. The rules live here so no source module can forget them.
 */

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface FetchOptions {
  /** Minimum milliseconds between two calls to the same host. */
  minIntervalMs?: number;
  attempts?: number;
  headers?: Record<string, string>;
  /** Reads the body as JSON and returns it. Defaults to true. */
  json?: boolean;
  signal?: AbortSignal;
}

const lastCallAt = new Map<string, number>();

/**
 * How long a host stays closed after it answered 429.
 *
 * GeckoTerminal's free tier allows a short burst and then refuses calls for
 * roughly twenty seconds. Its 429 carries no Retry-After header, so the
 * wait has to be known rather than asked for.
 */
const hostCooldownMs = new Map<string, number>();

const DEFAULT_COOLDOWN_MS = 20_000;

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/**
 * Space out calls per host so a burst cannot trigger the rate limiter.
 *
 * The slot is reserved before the call, not after it, so two calls that
 * start at the same moment still land at different times.
 */
async function waitForSlot(host: string, minIntervalMs: number): Promise<void> {
  const now = Date.now();
  const previous = lastCallAt.get(host) ?? 0;
  const cooldownUntil = hostCooldownMs.get(host) ?? 0;
  const startAt = Math.max(now, previous + minIntervalMs, cooldownUntil);
  lastCallAt.set(host, startAt);
  const wait = startAt - now;
  if (wait > 0) await sleep(wait);
}

/** Close a host for a while, so the next call does not run into the limit. */
function closeHost(host: string, ms: number): void {
  const until = Date.now() + ms;
  const current = hostCooldownMs.get(host) ?? 0;
  if (until > current) hostCooldownMs.set(host, until);
}

function retryAfterMs(response: Response): number | null {
  const header = response.headers.get("retry-after");
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return null;
}

/**
 * Fetch JSON with backoff. A 429 or a 5xx is retried with an exponential
 * delay; any other status throws.
 */
export async function fetchJson<T>(url: string, options: FetchOptions = {}): Promise<T> {
  const {
    minIntervalMs = 250,
    attempts = 5,
    headers = {},
    json = true,
    signal,
  } = options;

  const host = new URL(url).host;
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < attempts; attempt++) {
    await waitForSlot(host, minIntervalMs);
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json", ...headers },
        signal,
      });

      if (response.ok) {
        if (!json) return (await response.text()) as unknown as T;
        return (await response.json()) as T;
      }

      const retryable = response.status === 429 || response.status >= 500;
      const body = await response.text().catch(() => "");
      if (!retryable || attempt === attempts - 1) {
        throw new HttpError(
          response.status,
          url,
          `${response.status} ${response.statusText} for ${url}: ${body.slice(0, 200)}`,
        );
      }

      const hinted = retryAfterMs(response);
      const cooldown = response.status === 429 ? DEFAULT_COOLDOWN_MS : 0;
      if (cooldown > 0) closeHost(host, cooldown);
      const backoff = hinted ?? Math.max(cooldown, Math.min(60_000, 3000 * 2 ** attempt));
      await sleep(backoff);
      lastError = new HttpError(response.status, url, body.slice(0, 200));
    } catch (error) {
      if (error instanceof HttpError && error.status < 429) throw error;
      if (attempt === attempts - 1) {
        throw new Error(
          `GET ${url} failed after ${attempts} attempts: ${(error as Error).message}`,
        );
      }
      lastError = error as Error;
      await sleep(Math.min(60_000, 3000 * 2 ** attempt));
    }
  }

  throw lastError ?? new Error(`GET ${url} failed`);
}

/**
 * Blockscout refuses bursts harder than GeckoTerminal, but it has no fixed
 * cap, so a short pause is enough.
 */
export const BLOCKSCOUT_MIN_INTERVAL_MS = 150;

/**
 * GeckoTerminal's free tier allows roughly 30 calls per minute. The pause
 * is set below that ceiling so a run of pool reads does not trip the
 * limiter in the first place.
 */
export const GECKOTERMINAL_MIN_INTERVAL_MS = 7000;
