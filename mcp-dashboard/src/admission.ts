/**
 * Per-source admission budget for the MCP HTTP surface (hardening round 4, S2).
 *
 * Why this exists: every `POST /mcp` request used to reach the credential
 * validator, which calls the backend's `GET /api/me` for any token it has not
 * seen in the last 15 seconds. A source that sprays random bearers therefore
 * spends the backend's shared per-source `/api` budget (600/min) from the
 * container address and, in the worst case, answers `429` to the owner's own
 * MCP traffic. The budget here is spent *before* authentication, so an
 * unauthenticated flood costs one map lookup and never reaches the validator,
 * the session registry or the tools.
 *
 * The window is per source address and per process, exactly like the backend
 * limiters: not distributed protection. A refused admission is a delay, never
 * a persistent lockout — the window rolls forward by itself.
 */

/** Default admissions per source per window: generous for a human/agent. */
export const DEFAULT_ADMISSION_PER_WINDOW = 120;
/** Default window for the admission budget (one minute). */
export const DEFAULT_ADMISSION_WINDOW_MS = 60_000;
/** Hard ceiling for distinct source keys, so a scan cannot grow the map. */
export const DEFAULT_MAX_ADMISSION_KEYS = 1024;

export interface AdmissionLimiterOptions {
  /** Admissions allowed per source inside one window. */
  perWindow: number;
  /** Rolling window length in milliseconds. */
  windowMs: number;
  /** Upper bound on retained source keys. */
  maxKeys?: number;
  /** Injectable clock so the window is testable without sleeping. */
  now?: () => number;
}

export type AdmissionVerdict =
  | { ok: true }
  | { ok: false; retryAfterMs: number };

/**
 * Rolling-window admission counter keyed by source address.
 *
 * Admission is one synchronous check-and-record, so two concurrent requests
 * cannot both see the last free slot.
 */
export class AdmissionLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly perWindow: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly clock: () => number;

  constructor(options: AdmissionLimiterOptions) {
    this.perWindow = Math.max(1, Math.floor(options.perWindow));
    this.windowMs = Math.max(1, Math.floor(options.windowMs));
    this.maxKeys = Math.max(1, Math.floor(options.maxKeys ?? DEFAULT_MAX_ADMISSION_KEYS));
    this.clock = options.now ?? Date.now;
  }

  /** Retained source keys (bounded by `maxKeys`). */
  get size(): number {
    return this.hits.size;
  }

  /**
   * Admit or refuse one request for `source`, recording it on success.
   * A refusal carries how long until the oldest admitted hit leaves the
   * window, so the caller can answer `Retry-After`.
   */
  admit(source: string): AdmissionVerdict {
    const now = this.clock();
    const cutoff = now - this.windowMs;
    const recent = this.recent(source, cutoff);

    if (recent.length >= this.perWindow) {
      const oldest = recent[0] ?? now;
      return { ok: false, retryAfterMs: Math.max(1, this.windowMs - (now - oldest)) };
    }

    recent.push(now);
    if (!this.hits.has(source)) {
      this.reserveKey(source, now);
    }
    this.hits.set(source, recent);
    return { ok: true };
  }

  /** Prune one source's hits and return the live (bounded) list. */
  private recent(source: string, cutoff: number): number[] {
    const hits = this.hits.get(source);
    if (hits === undefined) return [];
    const live = hits.filter((at) => at > cutoff);
    if (live.length === 0) this.hits.delete(source);
    return live;
  }

  /**
   * Keep the table bounded before inserting a new source: drop expired keys
   * first, then evict the source whose newest hit is oldest. Evicting a live
   * key only forgets a partial window, which is the documented tradeoff of a
   * bounded in-process table (the same one the backend limiters make).
   */
  private reserveKey(source: string, now: number): void {
    if (this.hits.size < this.maxKeys) return;
    const cutoff = now - this.windowMs;
    for (const [key, hits] of this.hits) {
      const live = hits.filter((at) => at > cutoff);
      if (live.length === 0) this.hits.delete(key);
      else this.hits.set(key, live);
    }
    if (this.hits.size < this.maxKeys) return;
    let stalestKey: string | undefined;
    let stalestAt = Number.POSITIVE_INFINITY;
    for (const [key, hits] of this.hits) {
      const newest = hits[hits.length - 1] ?? Number.NEGATIVE_INFINITY;
      if (newest < stalestAt) {
        stalestAt = newest;
        stalestKey = key;
      }
    }
    if (stalestKey !== undefined) this.hits.delete(stalestKey);
  }
}
