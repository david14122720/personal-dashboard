// Server-side credential validation for the MCP HTTP surface (audit F-09 / S1).
//
// A presented Bearer token is only a credential once the backend accepts it.
// Presence alone never authenticates, so every /mcp request is checked with
// `GET /api/me` before a session is allocated or a `tools/call` is dispatched.
// Definitive verdicts are cached per token hash for at most 15 seconds in a
// bounded map, so a live session's tool calls do not become one API round-trip
// each. Undetermined outcomes (transport failure, timeout, 5xx/429, or the
// local outbound budget being exhausted) are never cached as a rejection: the
// HTTP gate answers 503 with Retry-After instead of 401, and a recently valid
// positive verdict is served stale for a bounded grace window.
//
// Outbound validation calls also spend a bounded local budget whose default
// leaves headroom below the backend's shared default /api budget (600/min), so
// a distributed random-token flood from many admitted sources cannot exhaust
// the bucket that real tokens and tool calls share.
//
// The validator is injectable (McpApp options) so tests never need a backend.

import { createHash } from "node:crypto";
import { AdmissionLimiter } from "./admission.js";
import { ApiError, apiGet } from "./client.js";

/** Who the backend said the presented credential belongs to. */
export interface CallerIdentity {
  /** `users.id` as returned by `GET /api/me`. */
  userId: string;
  email?: string;
}

/**
 * Resolves a presented credential. `undefined` means the backend definitively
 * rejected it (401/403) and may be cached; a throw means the result is
 * undetermined (transport failure, timeout, 5xx/429) and is never cached.
 */
export type TokenValidator = (token: string) => Promise<CallerIdentity | undefined>;

/**
 * True only when the backend itself refused the credential. Client errors
 * such as 400/404 say nothing about the token, and neither does a 5xx or a
 * transport exception: those leave the verdict undetermined.
 */
export function isDefinitiveRejection(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 401 || err.status === 403);
}

interface MePayload {
  id?: unknown;
  email?: unknown;
}

/**
 * Real validator: `GET /api/me` with the presented token. Only a 200 with a
 * non-empty `id` counts.
 *
 * A 401/403 is a definitive rejection and is returned as `undefined`. Every
 * other outcome — network error, timeout, 5xx, 429 — says nothing about the
 * credential, so it is re-thrown for the cache to leave undetermined instead
 * of pinning a valid token as invalid. A malformed 200 is also undetermined:
 * the backend broke its own contract, which is not proof the token is bad.
 */
export function createApiValidator(): TokenValidator {
  return async (token: string) => {
    let me: MePayload;
    try {
      me = await apiGet<MePayload>("/me", undefined, token);
    } catch (err) {
      if (isDefinitiveRejection(err)) return undefined;
      throw err;
    }
    if (typeof me?.id !== "string" || me.id.length === 0) {
      throw new Error("GET /api/me returned no identity");
    }
    return {
      userId: me.id,
      email: typeof me.email === "string" ? me.email : undefined,
    };
  };
}

/** Hard ceiling on how long a validation verdict is trusted (round 10 S9: ≤15 s). */
export const MAX_VALIDATION_TTL_MS = 15_000;

const DEFAULT_VALIDATION_TTL_MS = 5_000;
const DEFAULT_MAX_ENTRIES = 128;

/** Default bounded grace for serving a previously valid verdict on backend errors. */
export const DEFAULT_STALE_IF_ERROR_MS = 60_000;
/** Hard ceiling for the stale-if-error grace window. */
export const MAX_STALE_IF_ERROR_MS = 60_000;

/**
 * Default outbound validation budget per window. The backend's shared `/api`
 * default is 600/min; 240/min leaves 360/min of headroom for tool calls and
 * the owner's own traffic while staying generous for active clients (one live
 * token revalidates ~12/min at the default 5 s TTL).
 */
export const DEFAULT_VALIDATION_BUDGET_PER_WINDOW = 240;
export const DEFAULT_VALIDATION_BUDGET_WINDOW_MS = 60_000;
/** Hard ceiling keeping validation traffic below the backend's 600/min default. */
export const MAX_VALIDATION_BUDGET_PER_WINDOW = 480;
/** Retry-After fallback when the backend cannot give a validation verdict. */
export const DEFAULT_UNAVAILABLE_RETRY_AFTER_MS = 1_000;

export interface ValidationCacheOptions {
  /** How long a verdict is reused. Clamped to `MAX_VALIDATION_TTL_MS`. */
  ttlMs?: number;
  /** Upper bound on cached verdicts (bounded eviction beyond it). */
  maxEntries?: number;
  /** Injectable clock so the TTL is testable without sleeping. */
  now?: () => number;
  /** Bounded stale-if-error grace for positive verdicts. */
  staleIfErrorMs?: number;
  /** Outbound validation calls allowed per window (fail fast beyond it). */
  validationPerWindow?: number;
  /** Window length for the outbound validation budget. */
  validationWindowMs?: number;
}

/** Detailed result of a credential check used by the HTTP gate. */
export type ValidationResult =
  | { state: "valid"; identity: CallerIdentity }
  | { state: "invalid" }
  | { state: "unavailable"; retryAfterMs: number };

interface Verdict {
  identity: CallerIdentity | undefined;
  expiresAt: number;
}

interface ValidationAttempt {
  definite: boolean;
  identity?: CallerIdentity;
}

/**
 * Bounded TTL cache of credential verdicts, keyed by SHA-256 of the token so
 * the raw credential never lives in the cache. Concurrent checks of the same
 * token share one in-flight validation. Only definitive verdicts are cached —
 * acceptances and the backend's own 401/403 rejections (both for the same
 * short window) — so a hostile client cannot turn the cache into an API
 * amplifier while a transient backend failure stays retryable.
 *
 * Outbound validations are additionally capped by a local budget so random
 * tokens spread across many admitted sources cannot exhaust the backend's
 * shared /api limiter. A positive verdict that expired is kept for a bounded
 * stale-if-error grace window, so a transient 429/5xx does not turn a valid
 * token into 401 or 503; transient failures never write/evict cache entries.
 */
export class TokenValidationCache {
  private readonly verdicts = new Map<string, Verdict>();
  private readonly pending = new Map<string, Promise<ValidationResult>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly staleIfErrorMs: number;
  private readonly now: () => number;
  private readonly budget: AdmissionLimiter;

  constructor(
    private readonly validate: TokenValidator,
    options: ValidationCacheOptions = {},
  ) {
    const ttl = options.ttlMs ?? DEFAULT_VALIDATION_TTL_MS;
    this.ttlMs = Math.max(0, Math.min(ttl, MAX_VALIDATION_TTL_MS));
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    const stale = options.staleIfErrorMs ?? DEFAULT_STALE_IF_ERROR_MS;
    this.staleIfErrorMs = Math.max(0, Math.min(stale, MAX_STALE_IF_ERROR_MS));
    this.now = options.now ?? (() => Date.now());
    const requestedPerWindow = options.validationPerWindow ?? DEFAULT_VALIDATION_BUDGET_PER_WINDOW;
    const perWindow = Number.isFinite(requestedPerWindow) && requestedPerWindow > 0
      ? Math.floor(requestedPerWindow)
      : DEFAULT_VALIDATION_BUDGET_PER_WINDOW;
    const requestedWindowMs = options.validationWindowMs ?? DEFAULT_VALIDATION_BUDGET_WINDOW_MS;
    const windowMs = Number.isFinite(requestedWindowMs) && requestedWindowMs > 0
      ? Math.floor(requestedWindowMs)
      : DEFAULT_VALIDATION_BUDGET_WINDOW_MS;
    this.budget = new AdmissionLimiter({
      perWindow: Math.min(perWindow, MAX_VALIDATION_BUDGET_PER_WINDOW),
      windowMs,
      maxKeys: 1,
      now: this.now,
    });
  }

  /** Number of cached verdicts (bounded by `maxEntries`). */
  get size(): number {
    return this.verdicts.size;
  }

  /** Validate a credential, reusing a recent verdict when there is one. */
  async check(rawToken: string): Promise<CallerIdentity | undefined> {
    const result = await this.checkDetailed(rawToken);
    return result.state === "valid" ? result.identity : undefined;
  }

  /**
   * Detailed validation result: `invalid` is only a definitive backend
   * rejection; transient failures and local budget exhaustion are
   * `unavailable` so the HTTP gate answers 503 (Retry-After), never 401.
   */
  async checkDetailed(rawToken: string): Promise<ValidationResult> {
    const token = rawToken.trim();
    if (token.length === 0) return { state: "invalid" };
    const key = createHash("sha256").update(token).digest("hex");
    const now = this.now();

    const cached = this.verdicts.get(key);
    if (cached !== undefined) {
      if (cached.expiresAt > now) {
        return cached.identity === undefined
          ? { state: "invalid" }
          : { state: "valid", identity: cached.identity };
      }
      // Drop expired rejections and positives past the stale-if-error grace.
      if (cached.identity === undefined || now > cached.expiresAt + this.staleIfErrorMs) {
        this.verdicts.delete(key);
      }
    }

    const inFlight = this.pending.get(key);
    if (inFlight !== undefined) return inFlight;

    const stale = cached?.identity;
    const staleUsable =
      cached !== undefined &&
      stale !== undefined &&
      now <= cached.expiresAt + this.staleIfErrorMs;

    const admitted = this.budget.admit("validation");
    if (!admitted.ok) {
      if (staleUsable) return { state: "valid", identity: stale };
      return { state: "unavailable", retryAfterMs: admitted.retryAfterMs };
    }

    const settled: Promise<ValidationResult> = this.validate(token)
      .then(
        (identity): ValidationAttempt => ({
          definite: true,
          identity,
        }),
      )
      .catch((err: unknown): ValidationAttempt => {
        if (isDefinitiveRejection(err)) {
          return { definite: true, identity: undefined };
        }
        return { definite: false, identity: undefined };
      })
      .then((attempt): ValidationResult => {
        if (attempt.definite) {
          this.remember(key, attempt.identity);
          return attempt.identity === undefined
            ? { state: "invalid" }
            : { state: "valid", identity: attempt.identity };
        }
        // Undetermined stays uncached so the next call retries. A previously
        // valid token inside the bounded stale grace still works during a
        // transient backend 429/5xx instead of surfacing as invalid.
        const current = this.verdicts.get(key);
        if (
          current?.identity !== undefined &&
          this.now() <= current.expiresAt + this.staleIfErrorMs
        ) {
          return { state: "valid", identity: current.identity };
        }
        return {
          state: "unavailable",
          retryAfterMs: DEFAULT_UNAVAILABLE_RETRY_AFTER_MS,
        };
      })
      .finally(() => {
        this.pending.delete(key);
      });
    this.pending.set(key, settled);
    return settled;
  }

  private remember(key: string, identity: CallerIdentity | undefined): void {
    this.verdicts.delete(key);
    if (this.verdicts.size >= this.maxEntries) this.evictOne();
    this.verdicts.set(key, { identity, expiresAt: this.now() + this.ttlMs });
  }

  /**
   * Evict one verdict while protecting fresh positive cache entries from a
   * flood of negative ones: expired entries go first, then negative verdicts,
   * then stale positives, and only last a fresh positive.
   */
  private evictOne(): void {
    const now = this.now();
    for (const [key, verdict] of this.verdicts) {
      if (verdict.expiresAt <= now && now > verdict.expiresAt + this.staleIfErrorMs) {
        this.verdicts.delete(key);
        return;
      }
    }
    for (const [key, verdict] of this.verdicts) {
      if (verdict.identity === undefined) {
        this.verdicts.delete(key);
        return;
      }
    }
    for (const [key, verdict] of this.verdicts) {
      if (verdict.expiresAt <= now) {
        this.verdicts.delete(key);
        return;
      }
    }
    // Map iterates in insertion order, so the first key is the oldest.
    const oldest = this.verdicts.keys().next();
    if (!oldest.done) this.verdicts.delete(oldest.value);
  }
}
