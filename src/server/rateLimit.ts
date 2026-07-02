import type { IncomingMessage } from 'node:http';

export type RateLimiterOptions = {
  /** Auth failures allowed per window before throttling. */
  maxFailures?: number;
  /** Fixed window length in ms. */
  windowMs?: number;
  /** Hard cap on tracked client keys; oldest entries are evicted beyond it. */
  maxEntries?: number;
  /** Injected clock (tests). */
  now?: () => number;
};

export type AuthFailureRateLimiter = {
  /** True (with Retry-After seconds) when the key is over the failure budget. */
  check(key: string): { throttled: boolean; retryAfterSeconds: number };
  recordFailure(key: string): void;
  /** Number of tracked keys (tests). */
  size(): number;
};

const DEFAULT_MAX_FAILURES = 10;
const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 10_000;

/**
 * Fixed-window, in-memory, per-client throttle on authentication failures.
 * Per-replica by design: with N replicas an attacker gets N× the budget,
 * which is still a brute-force stopper (documented in the README).
 */
export function createAuthFailureRateLimiter(options: RateLimiterOptions = {}): AuthFailureRateLimiter {
  const maxFailures = options.maxFailures ?? DEFAULT_MAX_FAILURES;
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const entries = new Map<string, { windowStart: number; failures: number }>();

  function prune(currentTime: number) {
    for (const [key, entry] of entries) {
      if (currentTime - entry.windowStart >= windowMs) entries.delete(key);
    }
  }

  return {
    check(key) {
      const currentTime = now();
      const entry = entries.get(key);
      if (!entry || currentTime - entry.windowStart >= windowMs) {
        return { throttled: false, retryAfterSeconds: 0 };
      }
      if (entry.failures < maxFailures) return { throttled: false, retryAfterSeconds: 0 };
      return { throttled: true, retryAfterSeconds: Math.max(1, Math.ceil((entry.windowStart + windowMs - currentTime) / 1000)) };
    },
    recordFailure(key) {
      const currentTime = now();
      const entry = entries.get(key);
      if (!entry || currentTime - entry.windowStart >= windowMs) {
        if (entries.size >= maxEntries) {
          prune(currentTime);
          // Still full after pruning expired windows: evict oldest-inserted.
          while (entries.size >= maxEntries) {
            const oldest = entries.keys().next().value;
            if (oldest === undefined) break;
            entries.delete(oldest);
          }
        }
        entries.delete(key);
        entries.set(key, { windowStart: currentTime, failures: 1 });
        return;
      }
      entry.failures += 1;
    },
    size() {
      return entries.size;
    },
  };
}

export function resolveRateLimiterFromEnv(env: Record<string, string | undefined> = process.env): AuthFailureRateLimiter {
  return createAuthFailureRateLimiter({
    maxFailures: parsePositiveInt(env.RATE_LIMIT_AUTH_FAILURES, DEFAULT_MAX_FAILURES),
    windowMs: parsePositiveInt(env.RATE_LIMIT_WINDOW_MS, DEFAULT_WINDOW_MS),
  });
}

/**
 * Client key for rate limiting. Only when TRUST_PROXY=true is
 * X-Forwarded-For consulted, and then only the RIGHTMOST entry — the hop
 * appended by the trusted proxy. Leftmost entries are client-supplied and
 * spoofable (bucket evasion / victim framing).
 */
export function clientKey(request: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const header = request.headers['x-forwarded-for'];
    const raw = Array.isArray(header) ? header[header.length - 1] : header;
    if (raw) {
      const hops = raw.split(',').map((hop) => hop.trim()).filter(Boolean);
      const rightmost = hops[hops.length - 1];
      if (rightmost) return rightmost;
    }
  }
  return request.socket?.remoteAddress ?? 'unknown';
}

export function resolveTrustProxy(env: Record<string, string | undefined> = process.env): boolean {
  return env.TRUST_PROXY?.trim().toLowerCase() === 'true';
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const value = raw?.trim() ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
