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
  /**
   * How many times a Cloudflare challenge is tried again.
   *
   * A challenge is worth one more try, not five, because a chain that
   * challenges every request has to be given up on quickly so another
   * source can serve it.
   */
  challengeAttempts?: number;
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
 * Whether a response is a Cloudflare challenge rather than a refusal.
 *
 * A challenge is served as HTTP 403 with the header `Cf-Mitigated:
 * challenge` and a page that starts with "Just a moment". It clears on its
 * own after a pause, and the same endpoint answers normally minutes later,
 * so it is worth waiting for rather than giving up on the chain.
 */
function isChallenge(response: Response, body: string): boolean {
  if (response.status !== 403) return false;
  if (response.headers.get("cf-mitigated") === "challenge") return true;
  return body.includes("Just a moment");
}

/**
 * Fetch JSON with backoff. A 429, a 5xx or a Cloudflare challenge is
 * retried with an exponential delay; any other status throws.
 */
export async function fetchJson<T>(url: string, options: FetchOptions = {}): Promise<T> {
  const {
    minIntervalMs = 250,
    attempts = 5,
    challengeAttempts = 2,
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

      const body = await response.text().catch(() => "");
      const challenged = isChallenge(response, body);
      const retryable =
        response.status === 429 ||
        response.status >= 500 ||
        (challenged && attempt < challengeAttempts);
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
      // A challenge clears on the edge's own schedule, so it is worth a short
      // pause. It is not worth many: a chain that challenges every request
      // must not hold up a run, and the caller has another source to try.
      const backoff =
        hinted ??
        Math.max(
          cooldown,
          challenged ? 4_000 : 0,
          Math.min(60_000, 3000 * 2 ** attempt),
        );
      await sleep(backoff);
      lastError = new HttpError(response.status, url, body.slice(0, 200));
    } catch (error) {
      // A status below 429 is a refusal, not a condition to wait out.
      if (error instanceof HttpError && error.status < 429) throw error;
      if (attempt === attempts - 1) {
        if (error instanceof HttpError) throw error;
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
