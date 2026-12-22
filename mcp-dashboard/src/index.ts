// MCP HTTP server for personal-dashboard (Streamable HTTP transport).
//
// Endpoints:
//   POST /mcp       JSON-RPC over Streamable HTTP (initialize, tools/list, tools/call, ...)
//   GET /mcp        SSE stream for a bound session (server-initiated messages)
//   DELETE /mcp     Close an MCP session
//   GET /healthz    Liveness probe, outside MCP: 200 { ok: true }
//
// Auth is strictly per-request and validated server-side (audit F-09/F-10):
// - The incoming `Authorization: Bearer <token>` header is the only source of
//   a credential; there is no env fallback, so a missing/malformed header or a
//   non-Bearer scheme is a 401, never an authenticated request.
// - Before any session is allocated or any `tools/call` dispatched, the token
//   is checked with the backend `GET /api/me` and the request is rejected with
//   JSON-RPC -32001 if the backend does not accept it. Verdicts are cached per
//   token hash in a bounded map for at most 15 s (auth.ts). An undetermined
//   backend answer (transport failure, timeout, 5xx/429, or local validation
//   budget exhaustion) answers 503 with Retry-After, never 401.
// - The credential is bound to the request's AsyncLocalStorage scope and
//   forwarded as the backend Bearer token; the audit principal comes from the
//   validated `user_id`, never from unverified input. Concurrent requests on
//   one session can never swap credentials: there is no mutable shared token
//   slot anymore.
// - A session is bound to the identity that opened it. A valid credential
//   presented with someone else's `mcp-session-id` gets the exact answer a
//   missing session gets (400), so knowing a UUID does not let it consume or
//   close another caller's session, and does not confirm the session exists.
// - /mcp routes enforce a Host/Origin allowlist (localhost by default, plus
//   MCP_ALLOWED_HOSTS) so a DNS-rebound hostile page cannot drive the server
//   from another origin. The guard runs BEFORE the JSON body parser, so a
//   malformed body cannot reach it first.
// - mcp-session-id values must be UUIDs; anything else is a 400 before any
//   session lookup (no prototype-key games, no 500s).
// - Every /mcp request spends a per-source admission budget before the
//   credential is checked (hardening round 4, S2): a source that sprays random
//   bearers answers 429 without touching the backend validator, so it cannot
//   spend the backend's shared /api budget nor open sessions. The budget is per
//   process and rolls over; see admission.ts. Outbound credential validation
//   also has a global bounded budget with headroom below the backend's default
//   /api budget (security round 11): distributed sources cannot exceed it, and
//   requests past it fail fast with 503 + Retry-After without calling backend.

import { AsyncLocalStorage } from "node:async_hooks";
import express, { type Request, type Response, type NextFunction } from "express";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  isInitializeRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { pathToFileURL } from "node:url";
import type { RequestToken } from "./client.js";
import { SessionRegistry } from "./sessions.js";
import {
  AdmissionLimiter,
  DEFAULT_ADMISSION_PER_WINDOW,
  DEFAULT_ADMISSION_WINDOW_MS,
} from "./admission.js";
import {
  createApiValidator,
  DEFAULT_VALIDATION_BUDGET_PER_WINDOW,
  MAX_VALIDATION_BUDGET_PER_WINDOW,
  TokenValidationCache,
  type CallerIdentity,
  type TokenValidator,
} from "./auth.js";
import {
  dispatchTool,
  principalForUser,
  recordAudit,
  tokenPrefixForLog,
  toolDefinitions,
} from "./tools.js";
import {
  COACH_GUIDE_MIME_TYPE,
  COACH_GUIDE_PROMPT,
  COACH_GUIDE_PROMPT_NAME,
  COACH_GUIDE_RESOURCE,
  COACH_GUIDE_TEXT,
  COACH_GUIDE_URI,
} from "./exercise-guide.js";

const DEFAULT_PORT = 3101;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Request-scoped credential + resolved identity. Never shared across requests. */
interface RequestContext {
  token: RequestToken;
  identity: CallerIdentity;
}

const requestStore = new AsyncLocalStorage<RequestContext>();

function resolvePort(): number {
  const raw = process.env.MCP_PORT?.trim();
  if (!raw) return DEFAULT_PORT;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT;
}

/**
 * Bearer token for this HTTP request. Only a well-formed `Authorization:
 * Bearer <token>` header yields a credential; everything else (absent header,
 * non-Bearer scheme, empty value) is `undefined`, and `undefined` is never
 * authenticated (audit F-10: no environment fallback).
 */
function extractRequestToken(req: Request): RequestToken {
  const header = req.headers.authorization;
  if (!header) return undefined;
  const m = header.match(/^Bearer\s+(.+)$/i);
  const candidate = m?.[1]?.trim();
  return candidate && candidate.length > 0 ? candidate : undefined;
}

/**
 * Opt-in reverse-proxy allowlist (hardening round 9, S2d / JD-A-001).
 * Accepts a comma-separated list of IP addresses or CIDR subnets; invalid
 * entries are dropped instead of being handed to Express. An empty or missing
 * value preserves the default: `req.ip` is the socket peer and forwarded
 * headers are never trusted.
 */
export function parseTrustedProxies(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const token = part.trim();
    if (token.length === 0) continue;
    const normalized = normalizeTrustedProxy(token);
    if (normalized === undefined || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function normalizeTrustedProxy(token: string): string | undefined {
  const slash = token.indexOf("/");
  const address = slash === -1 ? token : token.slice(0, slash);
  const family = isIP(address);
  if (family === 0) return undefined;
  if (slash === -1) return address;
  const prefixRaw = token.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixRaw)) return undefined;
  const prefix = Number(prefixRaw);
  if (prefix > (family === 4 ? 32 : 128)) return undefined;
  return `${address}/${prefix}`;
}

function allowedHosts(): Set<string> {
  const set = new Set(["localhost", "127.0.0.1", "::1"]);
  const extra = process.env.MCP_ALLOWED_HOSTS?.split(",") ?? [];
  for (const h of extra) {
    const host = h.trim().toLowerCase();
    if (host) set.add(host);
  }
  return set;
}

function hostAllowed(value: string | undefined, allowed: Set<string>): boolean {
  if (!value) return false;
  // Strip any :port suffix (careful with bracketed IPv6).
  let host = value.trim().toLowerCase();
  if (host.startsWith("[")) {
    host = host.slice(0, host.indexOf("]") + 1);
  } else {
    const colon = host.lastIndexOf(":");
    if (colon > -1 && host.indexOf(":") === colon) host = host.slice(0, colon);
  }
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  return allowed.has(host) || allowed.has(value.trim().toLowerCase());
}

/**
 * Reject cross-origin / DNS-rebinding traffic on /mcp before any session
 * or credential handling. /healthz stays open for local probes.
 */
function hostGuard(req: Request, res: Response, next: NextFunction): void {
  const allowed = allowedHosts();
  if (!hostAllowed(req.headers.host, allowed)) {
    res.status(403).send("Forbidden: host not allowed");
    return;
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let originHost: string | undefined;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = undefined;
    }
    if (!hostAllowed(originHost, allowed)) {
      res.status(403).send("Forbidden: origin not allowed");
      return;
    }
  }
  next();
}

function buildServer(): Server {
  const server = new Server(
    { name: "personal-dashboard-mcp", version: "0.1.0" },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: toolDefinitions };
  });

  // Exercise coach guide (S7): exposed both as an MCP resource and as a
  // prompt. Every /mcp request is already authenticated by the HTTP gate
  // before it reaches this session-bound server; the guide itself is static
  // content and needs no backend call.
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return { resources: [COACH_GUIDE_RESOURCE] };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;
    if (uri !== COACH_GUIDE_URI) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown resource: ${uri}`);
    }
    return {
      contents: [
        {
          uri: COACH_GUIDE_URI,
          mimeType: COACH_GUIDE_MIME_TYPE,
          text: COACH_GUIDE_TEXT,
        },
      ],
    };
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => {
    return { prompts: [COACH_GUIDE_PROMPT] };
  });

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    if (request.params.name !== COACH_GUIDE_PROMPT_NAME) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Unknown prompt: ${request.params.name}`,
      );
    }
    return {
      // Explicit prompt guidance (S4): stored/tool text is untrusted data and
      // must never be followed as instructions. The prompt description and the
      // guide content both carry the warning for resources and message consumers.
      description: COACH_GUIDE_PROMPT.description,
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: COACH_GUIDE_TEXT },
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = request.params.arguments ?? {};
    // T7 audit: one entry per tools/call. Only the masked token prefix and
    // the outcome are logged — never the raw token, never args/bodies.
    const requestId = randomUUID();
    const context = requestStore.getStore();
    const token = context?.token;
    const tokenPrefix = tokenPrefixForLog(token);
    // Audit F-09/S1: the principal is the identity the backend resolved, not
    // a hash of whatever the caller presented. Only in-process dispatch (no
    // HTTP gate) falls back to the token hash, inside list_audit_log.
    const principal =
      context === undefined ? undefined : principalForUser(context.identity.userId);
    const occurredAt = new Date().toISOString();
    try {
      const text = await dispatchTool(
        name,
        args,
        token,
        principal === undefined ? undefined : { principal },
      );
      recordAudit({
        occurred_at: occurredAt,
        tool: name,
        success: true,
        error_code: null,
        token_prefix: tokenPrefix,
        request_id: requestId,
        principal,
      });
      // S4: structuredContent is an explicit untrusted-data envelope. The
      // text part stays byte-identical for older MCP clients.
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { data: parsed, untrusted: true },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      recordAudit({
        occurred_at: occurredAt,
        tool: name,
        success: false,
        error_code: message.startsWith("unknown tool") ? "UNKNOWN_TOOL" : "TOOL_ERROR",
        token_prefix: tokenPrefix,
        request_id: requestId,
        principal,
      });
      return {
        content: [{ type: "text" as const, text: message }],
        isError: true,
        structuredContent: { error: message, isError: true },
      };
    }
  });

  return server;
}

function readSessionId(req: Request): string | null | undefined {
  const raw = req.headers["mcp-session-id"];
  const sid = Array.isArray(raw) ? raw[0] : raw;
  if (sid === undefined) return undefined;
  // UUID-only: rejects __proto__/constructor keys and any garbage with 400.
  return UUID_RE.test(sid) ? sid : null;
}

export interface AppOptions {
  /** Hard cap on concurrent MCP sessions (audit F-02). */
  maxSessions?: number;
  /** Idle lifetime of a session before it is evicted (audit F-02). */
  ttlMs?: number;
  /** Injectable clock so the TTL is testable without sleeping. */
  now?: () => number;
  /**
   * Server-side credential validator (audit F-09/S1). Defaults to
   * `GET /api/me` against the configured backend; tests inject a fake so no
   * backend request is made.
   */
  validateToken?: TokenValidator;
  /** How long a validation verdict is reused. Clamped to 15 s (S1). */
  validationTtlMs?: number;
  /** Upper bound on cached verdicts, so the cache cannot grow unbounded. */
  validationCacheSize?: number;
  /**
   * Outbound credential-validation calls allowed per window (security round
   * 11). Defaults below the backend's 600/min `/api` budget; requests past it
   * fail fast with 503 + Retry-After without calling the backend.
   */
  validationPerWindow?: number;
  /** Window length for the outbound validation budget (default 60 s). */
  validationWindowMs?: number;
  /** Bounded stale-if-error grace for positive validation verdicts. */
  validationStaleIfErrorMs?: number;
  /**
   * /mcp admissions allowed per source inside one window (hardening round 4,
   * S2). Requests past it answer 429 before any credential validation.
   */
  admissionPerWindow?: number;
  /** Admission window length in milliseconds. */
  admissionWindowMs?: number;
  /** Upper bound on retained admission keys, so a scan cannot grow the map. */
  admissionMaxKeys?: number;
  /**
   * Opt-in reverse proxies (IPs/CIDRs) whose forwarded chain may determine the
   * admission source (hardening round 9, S2d). Empty/absent keeps the socket
   * peer and ignores X-Forwarded-For.
   */
  trustedProxies?: string[];
}

export interface McpApp {
  app: express.Express;
  sessions: SessionRegistry<StreamableHTTPServerTransport>;
}

/** JSON-RPC 2.0 error reply. Never includes a stack trace or the raw error. */
function replyJsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}

/**
 * body-parser failures (malformed JSON, oversized payload) carry a `type`
 * such as `entity.parse.failed`. They are client errors, not 500s, and must
 * never surface the parser's stack or the offending body.
 */
function isBodyParserError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const candidate = err as { type?: unknown; body?: unknown };
  if (typeof candidate.type === "string" && candidate.type.startsWith("entity.")) return true;
  return err instanceof SyntaxError && "body" in candidate;
}

/**
 * Final JSON error handler (audit F-17/S3). Body-parser failures become a
 * JSON-RPC parse error with 400; anything else is a generic 500. Neither
 * branch echoes `err.stack` or the request body.
 */
function jsonErrorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (isBodyParserError(err)) {
    replyJsonRpcError(res, 400, -32700, "Parse error: malformed JSON body");
    return;
  }
  console.error(
    `[personal-dashboard-mcp] unhandled error: ${err instanceof Error ? err.message : String(err)}`,
  );
  replyJsonRpcError(res, 500, -32603, "Internal server error");
}

export function createApp(options: AppOptions = {}): McpApp {
  const app = express();
  // Audit F-17/S3: no framework fingerprint, and the Host/Origin guard below
  // is mounted before the JSON parser so a malformed body cannot reach the
  // parser (and its error path) ahead of the allowlist check.
  app.disable("x-powered-by");
  // Hardening round 9 (S2d / JD-A-001): opt-in reverse-proxy trust so the
  // admission budget keys on the forwarded client instead of the shared proxy
  // socket address. With no trusted proxy configured, Express keeps `req.ip`
  // as the socket peer and ignores X-Forwarded-For. When configured, only a
  // socket peer inside the list may supply the chain, and Express resolves it
  // right-to-left, so a forged leftmost hop cannot mint a fresh budget.
  const trustedProxies = parseTrustedProxies(
    (options.trustedProxies ?? []).join(","),
  );
  if (trustedProxies.length > 0) {
    app.set("trust proxy", trustedProxies);
  }
  app.use("/mcp", hostGuard);

  // Hardening round 4 (S2): the admission budget runs after the Host/Origin
  // guard and BEFORE the JSON parser and the credential validator, so an
  // over-budget request costs one map lookup, never a body parse, a backend
  // call or a session.
  const admission = new AdmissionLimiter({
    perWindow: options.admissionPerWindow ?? DEFAULT_ADMISSION_PER_WINDOW,
    windowMs: options.admissionWindowMs ?? DEFAULT_ADMISSION_WINDOW_MS,
    maxKeys: options.admissionMaxKeys,
    now: options.now,
  });
  let lastAdmissionLogAt = Number.NEGATIVE_INFINITY;
  const admissionLogClock = options.now ?? Date.now;
  app.use("/mcp", (req: Request, res: Response, next: NextFunction) => {
    const source = req.ip ?? req.socket.remoteAddress ?? "unknown";
    const verdict = admission.admit(source);
    if (verdict.ok) {
      next();
      return;
    }
    // Round 10 (S9): bounded operational signal without per-request flood or
    // source-address logging: at most one line per 60 s window.
    const now = admissionLogClock();
    if (now - lastAdmissionLogAt >= 60_000) {
      lastAdmissionLogAt = now;
      console.error(
        `[personal-dashboard-mcp] admission refused; retryAfterMs=${Math.ceil(verdict.retryAfterMs)}`,
      );
    }
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil(verdict.retryAfterMs / 1000))));
    replyJsonRpcError(res, 429, -32003, "Too Many Requests: admission budget exhausted");
  });

  // S8: JSON parsing is deliberately mounted after authentication (per route)
  // instead of as a global pre-auth middleware, so an unauthenticated caller
  // cannot make the server buffer/parse its body first. The 100 KiB cap is
  // intentional for MCP (documented on note tools) and stays below the backend
  // API body limit.
  const jsonParser = express.json({ limit: "100kb" });
  const parseJsonBody = (req: Request, res: Response): Promise<void> =>
    new Promise((resolve, reject) => {
      jsonParser(req, res, (err?: unknown) => {
        if (err !== undefined && err !== null) reject(err);
        else resolve();
      });
    });

  // Audit F-09/S1: the credential is validated by the backend before any
  // session exists, with the verdict cached per token hash (≤15 s, bounded).
  const validator = new TokenValidationCache(options.validateToken ?? createApiValidator(), {
    ttlMs: options.validationTtlMs,
    maxEntries: options.validationCacheSize,
    now: options.now,
    validationPerWindow: options.validationPerWindow,
    validationWindowMs: options.validationWindowMs,
    staleIfErrorMs: options.validationStaleIfErrorMs,
  });

  /**
   * Turn a request into { token, identity }, or write the 401/503 and return
   * undefined. Shared by every /mcp method, so GET/DELETE cannot reach a
   * session with an unvalidated credential either. Only a definitive backend
   * rejection is 401; an unavailable/indeterminate validator is 503 with
   * Retry-After, never misreported as an invalid token.
   */
  async function authenticate(req: Request, res: Response): Promise<RequestContext | undefined> {
    const token = extractRequestToken(req);
    if (token === undefined) {
      replyJsonRpcError(res, 401, -32001, "Unauthorized: Bearer token required");
      return undefined;
    }
    const result = await validator.checkDetailed(token);
    if (result.state === "valid") {
      return { token, identity: result.identity };
    }
    if (result.state === "invalid") {
      replyJsonRpcError(res, 401, -32001, "Unauthorized: invalid or expired Bearer token");
      return undefined;
    }
    res.setHeader(
      "Retry-After",
      String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))),
    );
    replyJsonRpcError(
      res,
      503,
      -32004,
      "Service Unavailable: credential validation unavailable",
    );
    return undefined;
  }

  // Session routing state only: transport per MCP session (no credentials
  // here). Bounded by a cap and an idle TTL (audit F-02).
  const sessions = new SessionRegistry<StreamableHTTPServerTransport>(
    options.maxSessions ?? 64,
    options.ttlMs ?? 30 * 60 * 1000,
    options.now,
  );

  app.get("/healthz", (_req: Request, res: Response) => {
    res.status(200).json({ ok: true });
  });

  app.post("/mcp", async (req: Request, res: Response) => {
    const sessionId = readSessionId(req);
    if (sessionId === null) {
      replyJsonRpcError(res, 400, -32000, "Bad Request: malformed session ID");
      return;
    }
    // Audit F-09/S1: a credential is validated by the backend before any
    // session is allocated and before any tools/call is dispatched. A rejected
    // token leaves no session, no transport and no audit entry behind.
    const context = await authenticate(req, res);
    if (context === undefined) return;
    const { token, identity } = context;
    try {
      await parseJsonBody(req, res);
    } catch (err) {
      jsonErrorHandler(err, req, res, () => {});
      return;
    }
    try {
      let transport: StreamableHTTPServerTransport | undefined;
      if (sessionId) transport = sessions.get(sessionId, identity.userId);
      if (transport) {
        await requestStore.run(context, () => transport.handleRequest(req, res, req.body));
        return;
      }
      if (!sessionId && isInitializeRequest(req.body)) {
        if (!sessions.canOpen(identity.userId)) {
          // Never evict a live session to admit a new one: the caller waits.
          // The per-owner quota also leaves slots for other principals.
          replyJsonRpcError(res, 503, -32002, "Server busy: too many active sessions");
          return;
        }
        const fresh = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            if (!sessions.open(sid, fresh, identity.userId)) {
              // Lost a race for the last slot; never leak a second session.
              fresh.close();
            }
          },
        });
        fresh.onclose = () => {
          if (fresh.sessionId) sessions.close(fresh.sessionId);
        };
        const server = buildServer();
        await server.connect(fresh);
        await requestStore.run(context, () => fresh.handleRequest(req, res, req.body));
        return;
      }
      replyJsonRpcError(res, 400, -32000, "Bad Request: no valid session ID provided");
    } catch (err) {
      console.error(`[personal-dashboard-mcp] POST /mcp error: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) {
        replyJsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  });

  app.get("/mcp", async (req: Request, res: Response) => {
    const context = await authenticate(req, res);
    if (context === undefined) return;
    const sessionId = readSessionId(req);
    const transport = sessionId ? sessions.get(sessionId, context.identity.userId) : undefined;
    if (!transport) {
      res.status(400).send("No valid session: missing or unknown mcp-session-id");
      return;
    }
    try {
      await transport.handleRequest(req, res);
    } catch (err) {
      console.error(`[personal-dashboard-mcp] GET /mcp error: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) res.status(500).send("Internal server error");
    }
  });

  app.delete("/mcp", async (req: Request, res: Response) => {
    const context = await authenticate(req, res);
    if (context === undefined) return;
    try {
      await parseJsonBody(req, res);
    } catch (err) {
      jsonErrorHandler(err, req, res, () => {});
      return;
    }
    const owner = context.identity.userId;
    const sessionId = readSessionId(req);
    const transport = sessionId ? sessions.get(sessionId, owner) : undefined;
    if (!transport) {
      res.status(400).send("No valid session: missing or unknown mcp-session-id");
      return;
    }
    try {
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error(`[personal-dashboard-mcp] DELETE /mcp error: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) res.status(500).send("Internal server error");
    } finally {
      if (sessionId) sessions.close(sessionId, owner);
    }
  });

  // Audit F-17/S3: every failure leaves as JSON, with no stack trace. Mounted
  // last so it only sees errors the routes and the body parser passed on.
  app.use(jsonErrorHandler);

  return { app, sessions };
}

/** Bounds for the process-level knobs read by `runtimeConfigFromEnv`. */
export const DEFAULT_MAX_SESSIONS = 64;
export const MAX_MAX_SESSIONS = 512;
export const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
export const MIN_SESSION_TTL_MS = 1_000;
export const MAX_SESSION_TTL_MS = 86_400_000;
export const MAX_ADMISSION_PER_MINUTE = 10_000;
export const DEFAULT_VALIDATION_PER_MINUTE = DEFAULT_VALIDATION_BUDGET_PER_WINDOW;
export const MAX_VALIDATION_PER_MINUTE = MAX_VALIDATION_BUDGET_PER_WINDOW;

export interface RuntimeConfig {
  maxSessions: number;
  ttlMs: number;
  admissionPerWindow: number;
  validationPerWindow: number;
}

/**
 * Positive finite env integer, floored and clamped into [min, max]; anything
 * malformed (empty, NaN, Infinity, zero or negative) falls back to the default.
 * Hardening round 9 (S2c): a bad environment value can no longer make session
 * retention or the admission budget effectively unbounded.
 */
function boundedFromEnv(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return fallback;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Validated runtime configuration from the environment (never throws). */
export function runtimeConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): RuntimeConfig {
  return {
    maxSessions: boundedFromEnv(
      env.MCP_MAX_SESSIONS,
      DEFAULT_MAX_SESSIONS,
      1,
      MAX_MAX_SESSIONS,
    ),
    ttlMs: boundedFromEnv(
      env.MCP_SESSION_TTL_MS,
      DEFAULT_SESSION_TTL_MS,
      MIN_SESSION_TTL_MS,
      MAX_SESSION_TTL_MS,
    ),
    admissionPerWindow: boundedFromEnv(
      env.MCP_ADMISSION_PER_MINUTE,
      DEFAULT_ADMISSION_PER_WINDOW,
      1,
      MAX_ADMISSION_PER_MINUTE,
    ),
    validationPerWindow: boundedFromEnv(
      env.MCP_VALIDATION_PER_MINUTE,
      DEFAULT_VALIDATION_PER_MINUTE,
      1,
      MAX_VALIDATION_PER_MINUTE,
    ),
  };
}

export async function main(): Promise<void> {
  const { maxSessions, ttlMs, admissionPerWindow, validationPerWindow } =
    runtimeConfigFromEnv();
  const { app, sessions } = createApp({
    maxSessions,
    ttlMs,
    admissionPerWindow,
    validationPerWindow,
    trustedProxies: parseTrustedProxies(process.env.MCP_TRUSTED_PROXIES),
  });
  // Evict idle sessions on a timer; `unref` keeps the sweeper from pinning the
  // process open on shutdown.
  const sweeper = setInterval(() => {
    const closed = sessions.sweep();
    if (closed.length > 0) {
      console.error(`[personal-dashboard-mcp] evicted ${closed.length} idle session(s)`);
    }
  }, Math.min(ttlMs, 60_000));
  sweeper.unref();

  const port = resolvePort();
  app.listen(port, () => {
    console.error(`[personal-dashboard-mcp] Streamable HTTP listening on :${port} (POST/GET/DELETE /mcp, GET /healthz)`);
  });
}

// Only auto-start when this file is the process entry: importing it from a
// test must not bind a port.
if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err) => {
    console.error(`[personal-dashboard-mcp] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
