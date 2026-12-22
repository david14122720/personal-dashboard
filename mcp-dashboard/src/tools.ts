// Zod-validated tool definitions + handlers for the personal-dashboard API.
// Routes mirror backend/src/main.rs `api_routes` (mounted under /api).
//
// Auth is per-request: dispatchTool(name, args, token) forwards the token
// (taken from the incoming MCP request's `Authorization` header, already
// validated against the backend). The HTTP gate also passes the resolved
// caller identity, which is what the audit log is attributed to. No global
// state.

import { createHash } from "node:crypto";
import { z } from "zod";
import {
  apiDelete,
  apiGet,
  apiPatch,
  apiPost,
  type RequestToken,
} from "./client.js";
import { exerciseEntries } from "./exercise-tools.js";

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, object>;
    required?: string[];
    minProperties?: number;
    [key: string]: unknown;
  };
}

export interface ToolEntry {
  def: McpToolDef;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  schema: z.ZodTypeAny;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (args: any, token?: RequestToken, context?: DispatchContext) => Promise<string>;
}

/**
 * Facts the HTTP auth gate resolved for this request (audit F-09/S1). Tool
 * handlers that need an identity use `principal`, never the raw credential.
 */
export interface DispatchContext {
  /** Audit principal derived from the backend-resolved `user_id`. */
  principal?: string;
}

const uuid = z.uuid();
const optionalUuid = uuid.optional();

const MAX_TEXT_LEN = 2000;
const MAX_ACCOUNT_COLOR_LEN = 32;
const MAX_ACCOUNT_ICON_LEN = 64;
const MAX_GOAL_COLOR_LEN = 32;
const MAX_EVENT_LOCATION_LEN = 500;
const MAX_DATETIME_LEN = 64;
const MAX_NOTE_BODY_BYTES = 1_048_576;
const MAX_SEARCH_QUERY_LEN = 200;

function fmt(data: unknown): string {
  // G5: backend DELETEs answer 204 → apiDelete resolves `undefined`.
  // JSON.stringify(undefined) is `undefined` (not a string), which produced
  // a malformed MCP text part that strict SDK clients reject (-32602) even
  // though the delete succeeded. Normalize to an explicit success object.
  if (data === undefined) return JSON.stringify({ ok: true }, null, 2);
  if (typeof data === "string") return data;
  return JSON.stringify(data, null, 2);
}

function withoutId<T extends { id: string }>(args: T): Record<string, unknown> {
  const { id: _omit, ...rest } = args;
  void _omit;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rest)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function strProp(description: string, extra: Record<string, unknown> = {}): object {
  return { type: "string", description, ...extra };
}

function optStrProp(description: string, extra: Record<string, unknown> = {}): object {
  return { type: "string", description, ...extra };
}

function dateProp(description: string): object {
  return {
    type: "string",
    description,
    pattern: "^\\d{4}-\\d{2}-\\d{2}$",
    maxLength: 10,
  };
}

function enumProp(description: string, values: string[]): object {
  return { type: "string", description, enum: values };
}

function boolProp(description: string): object {
  return { type: "boolean", description };
}

function confirmProp(description: string): object {
  return { type: "boolean", const: true, description };
}

function intProp(description: string): object {
  return { type: "integer", description };
}

const ListAccountsSchema = z.object({});

const GetAccountSchema = z.object({ id: uuid });

const CreateAccountSchema = z.strictObject({
  name: z.string().min(1).max(200),
  currency: z.string().max(3).optional(),
  notes: z.string().max(MAX_TEXT_LEN).optional(),
  color: z.string().max(MAX_ACCOUNT_COLOR_LEN).optional(),
  icon: z.string().max(MAX_ACCOUNT_ICON_LEN).optional(),
});

const UpdateAccountSchema = z.object({
  id: uuid,
  balance: z.string().max(32).optional(),
  notes: z.string().max(MAX_TEXT_LEN).optional(),
  color: z.string().max(MAX_ACCOUNT_COLOR_LEN).optional(),
  icon: z.string().max(MAX_ACCOUNT_ICON_LEN).optional(),
  is_archived: z.boolean().optional(),
});

// (S3a) Transaction schemas deleted with the ledger: migration 0011 drops
// the table and no tool entry references them.

// --- Finanzas FULL (T2): movements ledger + transfers (backend S-A/W2) ---
// Money travels as decimal STRINGS (e.g. "25000.00"), never JSON numbers:
// the backend rejects numeric amounts at the boundary with 422.
// Dates are calendar YYYY-MM-DD. All UUIDs must be owned by the caller.

const MoneyString = z
  .string()
  .min(1)
  .max(32)
  .regex(/^\d+(\.\d{1,2})?$/, "amount must be a positive decimal string, e.g. \"25000.00\"");

const CalendarDate = z
  .string()
  .length(10, "date must be YYYY-MM-DD (10 characters)")
  .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD");

const MovementBase = {
  amount: MoneyString,
  account_id: uuid,
  occurred_on: CalendarDate,
  description: z.string().max(2000).optional(),
};

const AddExpenseSchema = z.object({
  ...MovementBase,
  category_id: uuid,
});

const AddIncomeSchema = z.object({
  ...MovementBase,
  category_id: uuid,
});

// --- list_movements filters (T4 / S6) ---
// Account filtering is client-side on purpose: the backend has no
// account/category filter on GET /movements (only the occurred_on range).
// from/to travel as query params and are applied server-side.

/**
 * Keep only the movements belonging to `accountId`. `null` means "no
 * account filter" and returns a copy of the whole input, so callers never
 * mutate the fetched payload. Pure: no I/O, no mutation.
 *
 * A transfer stores its origin in `account_id` and its destination in
 * `transfer_account_id`, so it counts for the origin account only — the
 * same rule the finance account chart applies.
 */
export function filterMovementsByAccount<T extends { account_id?: unknown }>(
  movements: readonly T[],
  accountId: string | null,
): T[] {
  if (accountId === null) return [...movements];
  // Zod accepts uppercase UUIDs (the RFC format is case-insensitive) but the
  // backend serializes `account_id` lowercase (`uuid` crate), so both sides
  // normalize to lowercase — otherwise a valid uppercase id would fetch the
  // unfiltered list and silently answer with zero movements.
  const wanted = accountId.toLowerCase();
  return movements.filter(
    (movement) => String(movement.account_id).toLowerCase() === wanted,
  );
}

/**
 * Resolve an exact, case-sensitive account name to its UUID from the owned
 * non-archived accounts returned by GET /accounts. An unknown name is a
 * validation error, never a silent empty result. Pure: no I/O.
 */
export function resolveAccountIdByName(
  accounts: readonly { id: string; name: string }[],
  accountName: string,
): string {
  const match = accounts.find((account) => account.name === accountName);
  if (!match) {
    throw new Error(
      `unknown account_name "${accountName}": no owned non-archived account has that exact name (call list_accounts to see valid names)`,
    );
  }
  return match.id;
}

const ListMovementsSchema = z
  .object({
    account_id: optionalUuid,
    account_name: z.string().min(1).max(200).optional(),
    from: CalendarDate.optional(),
    to: CalendarDate.optional(),
  })
  .refine((args) => !(args.account_id !== undefined && args.account_name !== undefined), {
    message: "account_id and account_name are mutually exclusive: pass at most one",
  })
  .refine((args) => (args.from === undefined) === (args.to === undefined), {
    message: "from and to must be provided together (YYYY-MM-DD)",
  })
  .refine((args) => args.from === undefined || args.to === undefined || args.from <= args.to, {
    message: "to must be after from",
  });

const GetMovementSchema = z.object({ id: uuid });

const UpdateMovementSchema = z.object({
  id: uuid,
  direction: z.enum(["expense", "income"]).optional(),
  amount: MoneyString.optional(),
  account_id: optionalUuid,
  category_id: optionalUuid,
  occurred_on: CalendarDate.optional(),
  description: z.string().max(2000).optional(),
});

const TransferMoneySchema = z.object({
  from_account_id: uuid,
  to_account_id: uuid,
  amount: MoneyString,
  occurred_on: CalendarDate,
  description: z.string().max(2000).optional(),
});

const GetSubscriptionSchema = z.object({ id: uuid });

const ListTasksSchema = z.object({
  view: z.enum(["today", "upcoming", "overdue", "done"]).optional(),
});

const GetTaskSchema = z.object({ id: uuid });

// Tasks: `category_id` is dropped by `TaskWire` (no reader anywhere). The two
// fields that stay both have a real effect — `goal_id` is rendered under the
// task and feeds the goal/linked-task KPIs, and `sort_order` is the list's own
// ORDER BY (`ORDER BY sort_order ASC, created_at ASC`).
const CreateTaskSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(MAX_TEXT_LEN).optional(),
  priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
  status: z.enum(["pending", "in_progress", "completed", "cancelled"]).optional(),
  due_date: CalendarDate.optional(),
  goal_id: optionalUuid,
  sort_order: z.number().int().optional(),
});

const UpdateTaskSchema = z.object({
  id: uuid,
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(MAX_TEXT_LEN).optional(),
  priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
  status: z.enum(["pending", "in_progress", "completed", "cancelled"]).optional(),
  due_date: CalendarDate.optional(),
  goal_id: optionalUuid,
  sort_order: z.number().int().optional(),
});

const ListHabitsSchema = z.object({});

const GetHabitSchema = z.object({ id: uuid });

const HabitStreakSchema = z.object({ id: uuid });

const ListGoalsSchema = z.object({});

const GetGoalSchema = z.object({ id: uuid });

// Goals: `category_id` is dropped by `GoalWire` and rendered nowhere. 
// `start_date` stays even though no component renders it: it is load-bearing.
// The backend validates `due_date >= start_date` and defaults `start_date` to
// today, so without it an agent cannot create a goal dated in the past.
const CreateGoalSchema = z.object({
  name: z.string().min(1).max(200),
  area: z.string().min(1).max(100),
  description: z.string().max(MAX_TEXT_LEN).optional(),
  start_date: CalendarDate.optional(),
  due_date: CalendarDate.optional(),
  status: z.enum(["active", "completed", "paused", "cancelled"]).optional(),
  color: z.string().max(MAX_GOAL_COLOR_LEN).optional(),
});

const UpdateGoalSchema = z.object({
  id: uuid,
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(MAX_TEXT_LEN).optional(),
  area: z.string().min(1).max(100).optional(),
  start_date: CalendarDate.optional(),
  due_date: CalendarDate.optional(),
  status: z.enum(["active", "completed", "paused", "cancelled"]).optional(),
  color: z.string().max(MAX_GOAL_COLOR_LEN).optional(),
});

const RFC3339_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i;

const EventDateTime = z
  .string()
  .min(1)
  .max(MAX_DATETIME_LEN, `datetime must be at most ${MAX_DATETIME_LEN} characters`)
  .regex(RFC3339_RE, "datetime must be an RFC 3339 timestamp (e.g. 2026-10-10T09:00:00Z)");

const ListEventsSchema = z.object({
  from: EventDateTime.optional(),
  to: EventDateTime.optional(),
});

const GetEventSchema = z.object({ id: uuid });

// Events carry no link fields here. Every UUID link the backend DTO still
// accepts (`habit_id`, `goal_id`, `task_id`, `subscription_id`,
// `category_id`) is dropped by the frontend wire type
// (`frontend/lib/api/productivity.ts` `EventWire`) and rendered nowhere, so
// an agent could only write a link nobody can see. `debt_id` is worse than
// invisible: migration 0013 dropped the column, so the backend rejects the
// key outright (422) — advertising it was a guaranteed failure.
const CreateEventSchema = z.object({
  title: z.string().min(1).max(200),
  starts_at: EventDateTime,
  description: z.string().max(MAX_TEXT_LEN).optional(),
  kind: z.string().max(MAX_DATETIME_LEN).optional(),
  ends_at: EventDateTime.optional(),
  all_day: z.boolean().optional(),
  location: z.string().max(MAX_EVENT_LOCATION_LEN).optional(),
});

const UpdateEventSchema = z.object({
  id: uuid,
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(MAX_TEXT_LEN).optional(),
  kind: z.string().max(MAX_DATETIME_LEN).optional(),
  starts_at: EventDateTime.optional(),
  ends_at: EventDateTime.optional(),
  all_day: z.boolean().optional(),
  location: z.string().max(MAX_EVENT_LOCATION_LEN).optional(),
});

const ListNotesSchema = z.object({});

const GetNoteSchema = z.object({ id: uuid });

// A note is title + body + pin. `category_id` and `is_markdown` are gone:
// the dashboard never writes or renders either (`NoteWire` drops the first
// and no component reads the second), so exposing them let an agent record
// a classification and a format that produce no visible effect.
const CreateNoteSchema = z.object({
  title: z.string().min(1).max(200),
  body: z.string().max(MAX_NOTE_BODY_BYTES).optional(),
  is_pinned: z.boolean().optional(),
});

const UpdateNoteSchema = z.object({
  id: uuid,
  title: z.string().min(1).max(200).optional(),
  body: z.string().max(MAX_NOTE_BODY_BYTES).optional(),
  is_pinned: z.boolean().optional(),
});

const SearchNotesSchema = z.object({ q: z.string().min(1).max(MAX_SEARCH_QUERY_LEN) });

const ListCategoriesSchema = z.object({
  kind: z.enum(["finance", "habit", "goal", "task", "subscription"]).optional(),
});

const EmptySchema = z.object({});

const ConfirmSchema = z
  .literal(true)
  .describe("Must be true to confirm this destructive/irreversible action");

const DeleteByIdSchema = z.object({
  id: uuid,
  confirm: ConfirmSchema,
});

// --- Config FULL (T3): tokens + preferences (backend routes::tokens, routes::me) ---
// Security: the raw `pd_...` secret travels ONLY in the create_token response
// (backend sets Cache-Control: no-store there). List/revoke shapes carry
// metadata (id, name, prefix, scopes, timestamps) — never the raw secret or
// its hash. Descriptions below warn agents to never log/commit the raw value.

const CreateTokenSchema = z.object({
  name: z.string().min(1).max(80),
  expires_in_days: z.number().int().min(1).max(180).optional(),
  scopes: z
    .array(z.enum(["read", "write"]))
    .min(1, "scopes must contain at least one of read, write")
    .max(2, "scopes must be a subset of read, write")
    .refine((scopes) => new Set(scopes).size === scopes.length, {
      message: "scopes must not repeat",
    })
    .optional(),
});

const ListTokensSchema = z.object({});

const RevokeTokenSchema = z.object({ id: uuid, confirm: ConfirmSchema });

const GetPreferencesSchema = z.object({});

const UpdatePreferencesSchema = z
  .object({
    currency_code: z.string().max(3).optional(),
    locale: z.string().max(5).optional(),
    timezone: z.string().max(64).optional(),
    dashboard_layout: z.unknown().optional(),
  })
  .refine(
    (v) =>
      v.currency_code !== undefined ||
      v.locale !== undefined ||
      v.timezone !== undefined ||
      v.dashboard_layout !== undefined,
    {
      message:
        "at least one field (currency_code, locale, timezone, dashboard_layout) is required",
    },
  );

// --- Dashboard read (T3): no backend aggregate endpoint exists (main.rs has
// no /stats or /dashboard route; dashboard_layout lives in user_preferences
// and the layout is frontend-only). Composition is client-side only.
const DashboardSummarySchema = z.object({});

// --- Audit log read (T7): in-memory ring buffer, read-only. Optional
// limit 1-200 (default applied at read time); validation rejects 0,
// negatives and >200 before any read.
const ListAuditLogSchema = z.object({
  limit: z.number().int().min(1).max(200).optional(),
});

const entries: ToolEntry[] = [
  {
    def: {
      name: "list_accounts",
      description: "GET /api/accounts. Lists non-archived accounts.",
      inputSchema: { type: "object", properties: {} },
    },
    schema: ListAccountsSchema,
    run: async (_args, token) => fmt(await apiGet("/accounts", undefined, token)),
  },
  {
    def: {
      name: "get_account",
      description: "GET /api/accounts/{id}. Fetches one account.",
      inputSchema: {
        type: "object",
        properties: { id: strProp("Account UUID") },
        required: ["id"],
      },
    },
    schema: GetAccountSchema,
    run: async (args, token) => fmt(await apiGet(`/accounts/${args.id}`, undefined, token)),
  },
  {
    def: {
      name: "create_account",
      description:
        "POST /api/accounts. Creates an account with name plus optional currency/notes/color/icon. Unknown keys are rejected by the strict schema, including the removed card fields (type, credit_limit, statement_day, payment_due_day). Bounds: currency max 3 chars, notes max 2000, color max 32, icon max 64.",
      inputSchema: {
        type: "object",
        properties: {
          name: strProp("Account name (1-200 chars)"),
          currency: optStrProp("ISO currency, e.g. USD (max 3 chars)", { maxLength: 3 }),
          notes: optStrProp("Notes (max 2000 chars)", { maxLength: MAX_TEXT_LEN }),
          color: optStrProp("Color tag (max 32 chars)", { maxLength: MAX_ACCOUNT_COLOR_LEN }),
          icon: optStrProp("Icon tag (max 64 chars)", { maxLength: MAX_ACCOUNT_ICON_LEN }),
        },
        required: ["name"],
      },
    },
    schema: CreateAccountSchema,
    run: async (args, token) => fmt(await apiPost("/accounts", args, token)),
  },
  {
    def: {
      name: "update_account",
      description:
        "PATCH /api/accounts/{id}. Accepted fields: balance/notes/color/icon/is_archived. Balance is user-owned manual data as a decimal string (e.g. \"980000.00\", max 32 chars), notes max 2000, color max 32, icon max 64.",
      inputSchema: {
        type: "object",
        properties: {
          id: strProp("Account UUID"),
          balance: optStrProp("Manual balance as a decimal string, e.g. \"980000.00\"", { maxLength: 32 }),
          notes: optStrProp("Notes (max 2000 chars)", { maxLength: MAX_TEXT_LEN }),
          color: optStrProp("Color tag (max 32 chars)", { maxLength: MAX_ACCOUNT_COLOR_LEN }),
          icon: optStrProp("Icon tag (max 64 chars)", { maxLength: MAX_ACCOUNT_ICON_LEN }),
          is_archived: boolProp("Archive flag"),
        },
        required: ["id"],
      },
    },
    schema: UpdateAccountSchema,
    run: async (args, token) => fmt(await apiPatch(`/accounts/${args.id}`, withoutId(args), token)),
  },
  {
    def: {
      name: "delete_account",
      description:
        "DELETE /api/accounts/{id}. Deletes an account. CONFIRMATION REQUIRED: pass confirm:true because this action is destructive and irreversible.",
      inputSchema: {
        type: "object",
        properties: {
          id: strProp("Account UUID"),
          confirm: confirmProp(
            "Must be true to confirm deleting this account (destructive and irreversible)",
          ),
        },
        required: ["id", "confirm"],
      },
    },
    schema: DeleteByIdSchema,
    run: async (args, token) => fmt(await apiDelete(`/accounts/${args.id}`, token)),
  },
  {
    def: {
      name: "add_expense",
      description:
        "POST /api/movements. Records an expense: debits the account balance atomically. Requires account_id (owned account UUID), category_id (owned category UUID), amount as a decimal string (e.g. \"25000.00\", never a JSON number), occurred_on as YYYY-MM-DD. Optional description (max 2000 chars).",
      inputSchema: {
        type: "object",
        properties: {
          account_id: strProp("Owned account UUID to debit"),
          category_id: strProp("Owned category UUID"),
          amount: strProp("Positive amount as a decimal string, e.g. \"25000.00\""),
          occurred_on: strProp("Calendar date YYYY-MM-DD"),
          description: optStrProp("Free text, max 2000 chars"),
        },
        required: ["account_id", "category_id", "amount", "occurred_on"],
      },
    },
    schema: AddExpenseSchema,
    run: async (args, token) =>
      fmt(await apiPost("/movements", { direction: "expense", ...args }, token)),
  },
  {
    def: {
      name: "add_income",
      description:
        "POST /api/movements. Records income: credits the account balance atomically. Requires account_id (owned account UUID), category_id (owned category UUID), amount as a decimal string (e.g. \"25000.00\", never a JSON number), occurred_on as YYYY-MM-DD. Optional description (max 2000 chars).",
      inputSchema: {
        type: "object",
        properties: {
          account_id: strProp("Owned account UUID to credit"),
          category_id: strProp("Owned category UUID"),
          amount: strProp("Positive amount as a decimal string, e.g. \"25000.00\""),
          occurred_on: strProp("Calendar date YYYY-MM-DD"),
          description: optStrProp("Free text, max 2000 chars"),
        },
        required: ["account_id", "category_id", "amount", "occurred_on"],
      },
    },
    schema: AddIncomeSchema,
    run: async (args, token) =>
      fmt(await apiPost("/movements", { direction: "income", ...args }, token)),
  },
  {
    def: {
      name: "list_movements",
      description:
        "GET /api/movements. Lists movements (expenses, income and transfers) ordered by date descending. Optional filters: account_id (owned account UUID) or account_name (exact, case-sensitive name of an owned non-archived account; mutually exclusive with account_id, and an unknown name is a validation error) restrict the result to one account; from/to (YYYY-MM-DD, inclusive, both together) bound the occurred_on range server-side. Account filtering is client-side over the fetched payload on the movement's account_id (a transfer counts for its origin account only). No other filters server-side: fetch then filter client-side for charts or summaries. With no arguments it returns the full unfiltered list, exactly as before.",
      inputSchema: {
        type: "object",
        properties: {
          account_id: optStrProp("Owned account UUID; mutually exclusive with account_name"),
          account_name: optStrProp(
            "Exact owned non-archived account name (case-sensitive); mutually exclusive with account_id",
          ),
          from: optStrProp("Inclusive start date YYYY-MM-DD; requires to"),
          to: optStrProp("Inclusive end date YYYY-MM-DD; requires from"),
        },
      },
    },
    schema: ListMovementsSchema,
    run: async (args, token) => {
      const query =
        args.from !== undefined && args.to !== undefined
          ? { from: args.from, to: args.to }
          : undefined;
      // Resolve the name first: an unknown account_name must fail before the
      // movements request, never degrade to an unfiltered (or empty) list.
      const accountId: string | null =
        args.account_id !== undefined
          ? args.account_id
          : args.account_name !== undefined
            ? resolveAccountIdByName(
                await apiGet<Array<{ id: string; name: string }>>(
                  "/accounts",
                  undefined,
                  token,
                ),
                args.account_name,
              )
            : null;
      const movements = await apiGet<Array<{ account_id?: unknown }>>(
        "/movements",
        query,
        token,
      );
      return fmt(filterMovementsByAccount(movements, accountId));
    },
  },
  {
    def: {
      name: "get_movement",
      description: "GET /api/movements/{id}. Fetches one movement by UUID.",
      inputSchema: {
        type: "object",
        properties: { id: strProp("Movement UUID") },
        required: ["id"],
      },
    },
    schema: GetMovementSchema,
    run: async (args, token) => fmt(await apiGet(`/movements/${args.id}`, undefined, token)),
  },
  {
    def: {
      name: "update_movement",
      description:
        "PATCH /api/movements/{id}. Edits an expense/income movement; omitted fields keep their stored value and balances are reversed/re-applied atomically. Any subset of direction (expense|income), amount (decimal string), account_id, category_id, occurred_on (YYYY-MM-DD), description. Transfers cannot be edited (backend is 422): delete and re-create instead.",
      inputSchema: {
        type: "object",
        properties: {
          id: strProp("Movement UUID"),
          direction: optStrProp("expense|income"),
          amount: optStrProp("Amount as a decimal string, e.g. \"25000.00\""),
          account_id: optStrProp("Owned account UUID"),
          category_id: optStrProp("Owned category UUID"),
          occurred_on: optStrProp("Calendar date YYYY-MM-DD"),
          description: optStrProp("Free text, max 2000 chars"),
        },
        required: ["id"],
      },
    },
    schema: UpdateMovementSchema,
    run: async (args, token) =>
      fmt(await apiPatch(`/movements/${args.id}`, withoutId(args), token)),
  },
  {
    def: {
      name: "delete_movement",
      description:
        "DELETE /api/movements/{id}. Deletes a movement and reverses its balance effect atomically. Also the way to remove a transfer (transfers are create/delete only). CONFIRMATION REQUIRED: pass confirm:true because this action is destructive and irreversible.",
      inputSchema: {
        type: "object",
        properties: {
          id: strProp("Movement UUID"),
          confirm: confirmProp(
            "Must be true to confirm deleting this movement (destructive and irreversible)",
          ),
        },
        required: ["id", "confirm"],
      },
    },
    schema: DeleteByIdSchema,
    run: async (args, token) => fmt(await apiDelete(`/movements/${args.id}`, token)),
  },
  {
    def: {
      name: "transfer_money",
      description:
        "POST /api/movements/transfer. Moves money between two owned accounts in one atomic transaction: debits from_account_id, credits to_account_id. Both accounts must be owned, distinct, and share the same currency. Amount is a decimal string (e.g. \"25000.00\"), occurred_on is YYYY-MM-DD, description optional. No category: transfers carry no category_id.",
      inputSchema: {
        type: "object",
        properties: {
          from_account_id: strProp("Origin account UUID (debited)"),
          to_account_id: strProp("Destination account UUID (credited)"),
          amount: strProp("Positive amount as a decimal string, e.g. \"25000.00\""),
          occurred_on: strProp("Calendar date YYYY-MM-DD"),
          description: optStrProp("Free text, max 2000 chars"),
        },
        required: ["from_account_id", "to_account_id", "amount", "occurred_on"],
      },
    },
    schema: TransferMoneySchema,
    run: async (args, token) => fmt(await apiPost("/movements/transfer", args, token)),
  },
  {
    def: {
      name: "list_tasks",
      description:
        "GET /api/tasks. Lists tasks, optionally filtered by status view (today|upcoming|overdue|done). Omitted view returns all tasks.",
      inputSchema: {
        type: "object",
        properties: {
          view: enumProp("Status view filter: today|upcoming|overdue|done. Omit for all tasks.", [
            "today",
            "upcoming",
            "overdue",
            "done",
          ]),
        },
      },
    },
    schema: ListTasksSchema,
    run: async (args, token) =>
      fmt(await apiGet("/tasks", args.view ? { view: args.view } : undefined, token)),
  },
  {
    def: {
      name: "get_task",
      description: "GET /api/tasks/{id}. Fetches one task by its UUID.",
      inputSchema: {
        type: "object",
        properties: { id: strProp("Task UUID") },
        required: ["id"],
      },
    },
    schema: GetTaskSchema,
    run: async (args, token) => fmt(await apiGet(`/tasks/${args.id}`, undefined, token)),
  },
  {
    def: {
      name: "create_task",
      description:
        "POST /api/tasks. Creates a task. Only title is required; priority defaults server-side, status defaults to pending. Dates are YYYY-MM-DD; goal_id must be an owned goal UUID (the task card shows the goal name). No category: the dashboard never renders one. sort_order drives the list order. Example: {\"title\":\"Pay rent\",\"priority\":\"high\",\"due_date\":\"2026-10-10\"}.",
      inputSchema: {
        type: "object",
        properties: {
          title: strProp("Task title (1-200 chars, required)"),
          description: optStrProp("Description (max 2000 chars)", { maxLength: MAX_TEXT_LEN }),
          priority: enumProp("Priority: low|medium|high|urgent", [
            "low",
            "medium",
            "high",
            "urgent",
          ]),
          status: enumProp("Status: pending|in_progress|completed|cancelled", [
            "pending",
            "in_progress",
            "completed",
            "cancelled",
          ]),
          due_date: dateProp("Due date as YYYY-MM-DD"),
          goal_id: optStrProp("Owned goal UUID"),
          sort_order: intProp("Ordering within the list (the list's own ORDER BY)"),
        },
        required: ["title"],
      },
    },
    schema: CreateTaskSchema,
    run: async (args, token) => fmt(await apiPost("/tasks", args, token)),
  },
  {
    def: {
      name: "update_task",
      description:
        "PATCH /api/tasks/{id}. Partial update: only supplied fields change (title, description, priority, status, due_date YYYY-MM-DD, goal_id UUID, sort_order). Requires the task UUID. No category: the dashboard never renders one.",
      inputSchema: {
        type: "object",
        properties: {
          id: strProp("Task UUID"),
          title: optStrProp("Title (1-200 chars)"),
          description: optStrProp("Description (max 2000 chars)", { maxLength: MAX_TEXT_LEN }),
          priority: enumProp("Priority: low|medium|high|urgent", [
            "low",
            "medium",
            "high",
            "urgent",
          ]),
          status: enumProp("Status: pending|in_progress|completed|cancelled", [
            "pending",
            "in_progress",
            "completed",
            "cancelled",
          ]),
          due_date: dateProp("Due date as YYYY-MM-DD"),
          goal_id: optStrProp("Owned goal UUID"),
          sort_order: intProp("Sort order (the list's own ORDER BY)"),
        },
        required: ["id"],
      },
    },
    schema: UpdateTaskSchema,
    run: async (args, token) => fmt(await apiPatch(`/tasks/${args.id}`, withoutId(args), token)),
  },
  {
    def: {
      name: "delete_task",
      description:
        "DELETE /api/tasks/{id}. Deletes a task by its UUID. CONFIRMATION REQUIRED: pass confirm:true because this action is destructive and irreversible.",
      inputSchema: {
        type: "object",
        properties: {
          id: strProp("Task UUID"),
          confirm: confirmProp(
            "Must be true to confirm deleting this task (destructive and irreversible)",
          ),
        },
        required: ["id", "confirm"],
      },
    },
    schema: DeleteByIdSchema,
    run: async (args, token) => fmt(await apiDelete(`/tasks/${args.id}`, token)),
  },
  {
    def: {
      name: "list_habits",
      description: "GET /api/habits.",
      inputSchema: { type: "object", properties: {} },
    },
    schema: ListHabitsSchema,
    run: async (_args, token) => fmt(await apiGet("/habits", undefined, token)),
  },
  {
    def: {
      name: "get_habit",
      description: "GET /api/habits/{id}.",
      inputSchema: {
        type: "object",
        properties: { id: strProp("Habit UUID") },
        required: ["id"],
      },
    },
    schema: GetHabitSchema,
    run: async (args, token) => fmt(await apiGet(`/habits/${args.id}`, undefined, token)),
  },
  {
    def: {
      name: "habits_today",
      description: "GET /api/habits/today. Today's habit checklist.",
      inputSchema: { type: "object", properties: {} },
    },
    schema: EmptySchema,
    run: async (_args, token) => fmt(await apiGet("/habits/today", undefined, token)),
  },
  {
    def: {
      name: "get_habit_streak",
      description: "GET /api/habits/{id}/streak. On-demand streak read model.",
      inputSchema: {
        type: "object",
        properties: { id: strProp("Habit UUID") },
        required: ["id"],
      },
    },
    schema: HabitStreakSchema,
    run: async (args, token) => fmt(await apiGet(`/habits/${args.id}/streak`, undefined, token)),
  },
  {
    def: {
      name: "list_goals",
      description: "GET /api/goals. Lists all goals.",
      inputSchema: { type: "object", properties: {} },
    },
    schema: ListGoalsSchema,
    run: async (_args, token) => fmt(await apiGet("/goals", undefined, token)),
  },
  {
    def: {
      name: "get_goal",
      description: "GET /api/goals/{id}. Fetches one goal by its UUID.",
      inputSchema: {
        type: "object",
        properties: { id: strProp("Goal UUID") },
        required: ["id"],
      },
    },
    schema: GetGoalSchema,
    run: async (args, token) => fmt(await apiGet(`/goals/${args.id}`, undefined, token)),
  },
  {
    def: {
      name: "create_goal",
      description:
        "POST /api/goals. Creates a goal. Requires name (1-200 chars) and area (free-form label, 1-100 chars); progress is trigger-owned (read-only). Dates are YYYY-MM-DD. No category: the goal card renders none. start_date is accepted and matters — the backend requires due_date >= start_date and defaults start_date to today, so set it to create a goal dated in the past. Example: {\"name\":\"Run 10k\",\"area\":\"health\"}.",
      inputSchema: {
        type: "object",
        properties: {
          name: strProp("Goal name (1-200 chars, required)"),
          area: strProp("Free-form area label (1-100 chars, required)"),
          description: optStrProp("Description (max 2000 chars)", { maxLength: MAX_TEXT_LEN }),
          start_date: dateProp("Start date YYYY-MM-DD (must be <= due_date; needed for past-dated goals)"),
          due_date: dateProp("Due date as YYYY-MM-DD"),
          status: enumProp("Status: active|completed|paused|cancelled", [
            "active",
            "completed",
            "paused",
            "cancelled",
          ]),
          color: optStrProp("Color tag (max 32 chars)", { maxLength: MAX_GOAL_COLOR_LEN }),
        },
        required: ["name", "area"],
      },
    },
    schema: CreateGoalSchema,
    run: async (args, token) => fmt(await apiPost("/goals", args, token)),
  },
  {
    def: {
      name: "update_goal",
      description:
        "PATCH /api/goals/{id}. Partial update: only supplied fields change. Requires the goal UUID.",
      inputSchema: {
        type: "object",
        properties: {
          id: strProp("Goal UUID"),
          name: optStrProp("Name (1-200 chars)"),
          description: optStrProp("Description (max 2000 chars)", { maxLength: MAX_TEXT_LEN }),
          area: optStrProp("Area label (1-100 chars)"),
          start_date: dateProp("Start date YYYY-MM-DD (must be <= due_date)"),
          due_date: dateProp("Due date as YYYY-MM-DD"),
          status: enumProp("Status: active|completed|paused|cancelled", [
            "active",
            "completed",
            "paused",
            "cancelled",
          ]),
          color: optStrProp("Color tag (max 32 chars)", { maxLength: MAX_GOAL_COLOR_LEN }),
        },
        required: ["id"],
      },
    },
    schema: UpdateGoalSchema,
    run: async (args, token) => fmt(await apiPatch(`/goals/${args.id}`, withoutId(args), token)),
  },
  {
    def: {
      name: "delete_goal",
      description:
        "DELETE /api/goals/{id}. Deletes a goal by its UUID. CONFIRMATION REQUIRED: pass confirm:true because this action is destructive and irreversible.",
      inputSchema: {
        type: "object",
        properties: {
          id: strProp("Goal UUID"),
          confirm: confirmProp(
            "Must be true to confirm deleting this goal (destructive and irreversible)",
          ),
        },
        required: ["id", "confirm"],
      },
    },
    schema: DeleteByIdSchema,
    run: async (args, token) => fmt(await apiDelete(`/goals/${args.id}`, token)),
  },
  {
    def: {
      name: "list_events",
      description:
        "GET /api/events. Lists events, optionally filtered by from/to date range (RFC3339 datetime or YYYY-MM-DD). Omitted filters return all events.",
      inputSchema: {
        type: "object",
        properties: {
          from: optStrProp("Start filter: RFC3339 datetime (max 64 chars)", {
            maxLength: MAX_DATETIME_LEN,
            pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$",
          }),
          to: optStrProp("End filter: RFC3339 datetime (max 64 chars)", {
            maxLength: MAX_DATETIME_LEN,
            pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$",
          }),
        },
      },
    },
    schema: ListEventsSchema,
    run: async (args, token) => fmt(await apiGet("/events", args, token)),
  },
  {
    def: {
      name: "get_event",
      description: "GET /api/events/{id}. Fetches one event by its UUID.",
      inputSchema: {
        type: "object",
        properties: { id: strProp("Event UUID") },
        required: ["id"],
      },
    },
    schema: GetEventSchema,
    run: async (args, token) => fmt(await apiGet(`/events/${args.id}`, undefined, token)),
  },
  {
    def: {
      name: "create_event",
      description:
        "POST /api/events. Creates a calendar event. Requires title (1-200 chars) and starts_at (RFC3339 datetime, e.g. 2026-10-10T09:00:00Z). Optional ends_at must be > starts_at. The dashboard renders events standalone: no UUID link field is accepted here (see the event schema note). Example: {\"title\":\"Dentist\",\"starts_at\":\"2026-10-10T09:00:00Z\"}.",
      inputSchema: {
        type: "object",
        properties: {
          title: strProp("Title (1-200 chars, required)"),
          starts_at: strProp("Start as RFC3339 datetime (required), e.g. 2026-10-10T09:00:00Z (max 64 chars)", {
            maxLength: MAX_DATETIME_LEN,
            pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$",
          }),
          description: optStrProp("Description (max 2000 chars)", { maxLength: MAX_TEXT_LEN }),
          kind: optStrProp("Event kind label (max 64 chars)", { maxLength: MAX_DATETIME_LEN }),
          ends_at: optStrProp("End as RFC3339 datetime, must be > starts_at (max 64 chars)", {
            maxLength: MAX_DATETIME_LEN,
            pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$",
          }),
          all_day: boolProp("All-day flag"),
          location: optStrProp("Location (max 500 chars)", { maxLength: MAX_EVENT_LOCATION_LEN }),
        },
        required: ["title", "starts_at"],
      },
    },
    schema: CreateEventSchema,
    run: async (args, token) => fmt(await apiPost("/events", args, token)),
  },
  {
    def: {
      name: "update_event",
      description:
        "PATCH /api/events/{id}. Partial update: only supplied fields change (datetimes are RFC3339). Requires the event UUID.",
      inputSchema: {
        type: "object",
        properties: {
          id: strProp("Event UUID"),
          title: optStrProp("Title (1-200 chars)"),
          description: optStrProp("Description (max 2000 chars)", { maxLength: MAX_TEXT_LEN }),
          kind: optStrProp("Event kind (max 64 chars)", { maxLength: MAX_DATETIME_LEN }),
          starts_at: optStrProp("Start as RFC3339 datetime (max 64 chars)", {
            maxLength: MAX_DATETIME_LEN,
            pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$",
          }),
          ends_at: optStrProp("End as RFC3339 datetime (max 64 chars)", {
            maxLength: MAX_DATETIME_LEN,
            pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$",
          }),
          all_day: boolProp("All-day flag"),
          location: optStrProp("Location (max 500 chars)", { maxLength: MAX_EVENT_LOCATION_LEN }),
        },
        required: ["id"],
      },
    },
    schema: UpdateEventSchema,
    run: async (args, token) => fmt(await apiPatch(`/events/${args.id}`, withoutId(args), token)),
  },
  {
    def: {
      name: "delete_event",
      description:
        "DELETE /api/events/{id}. Deletes an event by its UUID. CONFIRMATION REQUIRED: pass confirm:true because this action is destructive and irreversible.",
      inputSchema: {
        type: "object",
        properties: {
          id: strProp("Event UUID"),
          confirm: confirmProp(
            "Must be true to confirm deleting this event (destructive and irreversible)",
          ),
        },
        required: ["id", "confirm"],
      },
    },
    schema: DeleteByIdSchema,
    run: async (args, token) => fmt(await apiDelete(`/events/${args.id}`, token)),
  },
  {
    def: {
      name: "list_notes",
      description: "GET /api/notes. Pinned-first order.",
      inputSchema: { type: "object", properties: {} },
    },
    schema: ListNotesSchema,
    run: async (_args, token) => fmt(await apiGet("/notes", undefined, token)),
  },
  {
    def: {
      name: "get_note",
      description: "GET /api/notes/{id}.",
      inputSchema: {
        type: "object",
        properties: { id: strProp("Note UUID") },
        required: ["id"],
      },
    },
    schema: GetNoteSchema,
    run: async (args, token) => fmt(await apiGet(`/notes/${args.id}`, undefined, token)),
  },
  {
    def: {
      name: "create_note",
      description:
        "POST /api/notes. Creates a note from title plus optional body and optional pin. A note has no category and no format flag here: the dashboard never writes or renders either, so the backend defaults them (body \"\", markdown true). Backend accepts bodies up to 1 MiB (1048576 bytes), but the MCP HTTP request body is intentionally capped at 100 KiB for every JSON-RPC request, so a body sent through MCP must fit inside that 100 KiB envelope including JSON overhead.",
      inputSchema: {
        type: "object",
        properties: {
          title: strProp("Title (1-200 chars, trimmed)"),
          body: optStrProp(
            "Body (backend max 1 MiB / 1048576 bytes; MCP request body cap is intentionally 100 KiB including JSON overhead)",
            { maxLength: MAX_NOTE_BODY_BYTES },
          ),
          is_pinned: boolProp("Pin flag (default false)"),
        },
        required: ["title"],
      },
    },
    schema: CreateNoteSchema,
    run: async (args, token) => fmt(await apiPost("/notes", args, token)),
  },
  {
    def: {
      name: "update_note",
      description:
        "PATCH /api/notes/{id}. Partial update of title/body. Pin toggle via {is_pinned:true}. No category and no format flag (see create_note). Backend accepts bodies up to 1 MiB, but the MCP HTTP request body is intentionally capped at 100 KiB, so updates sent through MCP must fit inside that envelope.",
      inputSchema: {
        type: "object",
        properties: {
          id: strProp("Note UUID"),
          title: optStrProp("Title (1-200 chars, trimmed)"),
          body: optStrProp(
            "Body (backend max 1 MiB / 1048576 bytes; MCP request body cap is intentionally 100 KiB including JSON overhead)",
            { maxLength: MAX_NOTE_BODY_BYTES },
          ),
          is_pinned: boolProp("Pin flag"),
        },
        required: ["id"],
      },
    },
    schema: UpdateNoteSchema,
    run: async (args, token) => fmt(await apiPatch(`/notes/${args.id}`, withoutId(args), token)),
  },
  {
    def: {
      name: "delete_note",
      description:
        "DELETE /api/notes/{id}. Deletes a note by its UUID. CONFIRMATION REQUIRED: pass confirm:true because this action is destructive and irreversible.",
      inputSchema: {
        type: "object",
        properties: {
          id: strProp("Note UUID"),
          confirm: confirmProp(
            "Must be true to confirm deleting this note (destructive and irreversible)",
          ),
        },
        required: ["id", "confirm"],
      },
    },
    schema: DeleteByIdSchema,
    run: async (args, token) => fmt(await apiDelete(`/notes/${args.id}`, token)),
  },
  {
    def: {
      name: "search_notes",
      description:
        "GET /api/notes/search?q=. Full-text search over title/body. Query length capped at 200 characters.",
      inputSchema: {
        type: "object",
        properties: { q: strProp("Search query (1-200 chars)", { maxLength: MAX_SEARCH_QUERY_LEN }) },
        required: ["q"],
      },
    },
    schema: SearchNotesSchema,
    run: async (args, token) => fmt(await apiGet("/notes/search", { q: args.q }, token)),
  },
  {
    def: {
      name: "list_categories",
      description:
        "GET /api/categories. Optional kind filter (finance|habit|goal|task|subscription).",
      inputSchema: {
        type: "object",
        properties: {
          kind: enumProp("Category kind filter", [
            "finance",
            "habit",
            "goal",
            "task",
            "subscription",
          ]),
        },
      },
    },
    schema: ListCategoriesSchema,
    run: async (args, token) =>
      fmt(await apiGet("/categories", args.kind ? { kind: args.kind } : undefined, token)),
  },
  {
    def: {
      name: "list_subscriptions",
      description: "GET /api/subscriptions.",
      inputSchema: { type: "object", properties: {} },
    },
    schema: EmptySchema,
    run: async (_args, token) => fmt(await apiGet("/subscriptions", undefined, token)),
  },
  {
    def: {
      name: "get_subscription",
      description:
        "GET /api/subscriptions/{id}. Fetches one subscription with its lifecycle (is_active, cancelled_at) and pay state (last_paid_on, next_billing_on).",
      inputSchema: {
        type: "object",
        properties: { id: strProp("Subscription UUID") },
        required: ["id"],
      },
    },
    schema: GetSubscriptionSchema,
    run: async (args, token) =>
      fmt(await apiGet(`/subscriptions/${args.id}`, undefined, token)),
  },
  {
    def: {
      name: "list_assets",
      description: "GET /api/assets.",
      inputSchema: { type: "object", properties: {} },
    },
    schema: EmptySchema,
    run: async (_args, token) => fmt(await apiGet("/assets", undefined, token)),
  },
  {
    def: {
      name: "get_net_worth",
      description: "GET /api/net-worth. Total assets valuation.",
      inputSchema: { type: "object", properties: {} },
    },
    schema: EmptySchema,
    run: async (_args, token) => fmt(await apiGet("/net-worth", undefined, token)),
  },
  {
    def: {
      name: "list_tokens",
      description:
        "GET /api/tokens. Lists personal API tokens as metadata only (id, name, prefix, scopes, expires_at, last_used_at, revoked_at, created_at). NEVER returns the raw secret or its hash — the raw `pd_...` value appears only once in the create_token response. Accepts session or API-token auth.",
      inputSchema: { type: "object", properties: {} },
    },
    schema: ListTokensSchema,
    run: async (_args, token) => fmt(await apiGet("/tokens", undefined, token)),
  },
  {
    def: {
      name: "create_token",
      description:
        "POST /api/tokens. Creates a personal API token. SESSION AUTH ONLY: call with a dashboard session Bearer token, never with an existing `pd_...` token (backend is 401 otherwise). Returns the raw `pd_...` secret EXACTLY ONCE (Cache-Control: no-store) — copy it now, it is never stored nor shown again. SENSITIVE: never log, commit, or share the raw value; only the masked prefix is ever recorded in audit entries. Optional least-privilege scopes: a non-empty, duplicate-free subset of read|write; omitted keeps the backend default of both [read, write]. Optional expires_in_days (1-180); omitted means 180 days, the backend's `MAX_EXPIRES_IN_DAYS` ceiling (audit F-01/A6/F-13). Duplicate names per user are 409.",
      inputSchema: {
        type: "object",
        properties: {
          name: strProp("Token name, 1-80 chars (trimmed)"),
          expires_in_days: {
            type: "integer",
            minimum: 1,
            maximum: 180,
            description: "Lifetime in whole days, 1-180; omitted means 180 days",
          },
          scopes: {
            type: "array",
            description:
              "Optional least-privilege scopes: non-empty, duplicate-free subset of read|write. Omitted defaults to both [\"read\", \"write\"].",
            items: { type: "string", enum: ["read", "write"] },
            minItems: 1,
            maxItems: 2,
            uniqueItems: true,
          },
        },
        required: ["name"],
      },
    },
    schema: CreateTokenSchema,
    run: async (args, token) => {
      // Explicit body: omitted scopes stay omitted so the backend applies its
      // both-scopes default; the raw `pd_...` secret only travels back in the
      // response and is never logged here or in the audit entry.
      const body: Record<string, unknown> = { name: args.name };
      if (args.expires_in_days !== undefined) body.expires_in_days = args.expires_in_days;
      if (args.scopes !== undefined) body.scopes = args.scopes;
      return fmt(await apiPost("/tokens", body, token));
    },
  },
  {
    def: {
      name: "revoke_token",
      description:
        "DELETE /api/tokens/{id}. Revokes an API token immediately (soft revoke; idempotent — a repeated call returns 200 with the original revoked_at). A revoked token is rejected with 401 on next use. Accepts session or API-token auth. Returns the revoked token metadata (no secret). CONFIRMATION REQUIRED: pass confirm:true because revoking a token is destructive and irreversible.",
      inputSchema: {
        type: "object",
        properties: {
          id: strProp("Token UUID"),
          confirm: confirmProp(
            "Must be true to confirm revoking this API token (destructive and irreversible)",
          ),
        },
        required: ["id", "confirm"],
      },
    },
    schema: RevokeTokenSchema,
    run: async (args, token) => fmt(await apiDelete(`/tokens/${args.id}`, token)),
  },
  {
    def: {
      name: "get_preferences",
      description:
        "GET /api/me (preferences view). Returns the caller's stored preferences (currency_code, locale, timezone, dashboard_layout). No dedicated GET /api/me/preferences exists on the backend — this tool reads GET /api/me and returns its `preferences` object. Session auth.",
      inputSchema: { type: "object", properties: {} },
    },
    schema: GetPreferencesSchema,
    run: async (_args, token) => {
      const me = await apiGet<{ preferences?: unknown }>("/me", undefined, token);
      return fmt(me.preferences ?? me);
    },
  },
  {
    def: {
      name: "update_preferences",
      description:
        "PATCH /api/me/preferences. Partial update: only supplied fields change (currency_code must be a known ISO-4217 code, e.g. USD; locale must match ll or ll-CC, e.g. es-CO; timezone must be a known IANA name, e.g. America/Bogota; dashboard_layout must be {widgets:[{id,type,order,size}]} with type in metric|chart|list|ledger|heatmap and size in sm|md|lg). Every value is validated before any write — invalid input is 422 and writes nothing. At least one field is required.",
      inputSchema: {
        type: "object",
        minProperties: 1,
        properties: {
          currency_code: optStrProp("Known ISO-4217 code, e.g. USD (max 3 chars)", {
            maxLength: 3,
          }),
          locale: optStrProp("ll or ll-CC, e.g. es-CO (max 5 chars)", { maxLength: 5 }),
          timezone: optStrProp("IANA time zone name, e.g. America/Bogota (max 64 chars)", {
            maxLength: 64,
          }),
          dashboard_layout: {
            type: "object",
            description:
              "{widgets:[{id,type,order,size}]} with type in metric|chart|list|ledger|heatmap and size in sm|md|lg, max 32 widgets",
          },
        },
      },
    },
    schema: UpdatePreferencesSchema,
    run: async (args, token) => fmt(await apiPatch("/me/preferences", args, token)),
  },
  {
    def: {
      name: "get_dashboard_summary",
      description:
        "Client-side read-only summary (no backend aggregate endpoint exists — main.rs has no /stats or /dashboard route and the layout is frontend-only). Composes GET /api/accounts + GET /api/movements + GET /api/tasks?view=today + GET /api/habits/today into one JSON snapshot. For charts or totals, fetch list_movements and aggregate locally.",
      inputSchema: { type: "object", properties: {} },
    },
    schema: DashboardSummarySchema,
    run: async (_args, token) => {
      const [accounts, movements, tasks, habits] = await Promise.all([
        apiGet<unknown>("/accounts", undefined, token),
        apiGet<unknown>("/movements", undefined, token),
        apiGet<unknown>("/tasks", { view: "today" }, token),
        apiGet<unknown>("/habits/today", undefined, token),
      ]);
      const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
      return fmt({
        accounts: { count: asArray(accounts).length, items: accounts },
        movements: { count: asArray(movements).length, items: movements },
        tasks_today: { count: asArray(tasks).length, items: tasks },
        habits_today: habits,
        note: "Client-side composition; no backend aggregate endpoint. Aggregate list_movements locally for charts/totals.",
      });
    },
  },
  {
    def: {
      name: "list_audit_log",
      description:
        "Read-only view of YOUR OWN in-memory MCP audit entries (T7, scoped per caller since audit F-04). Returns recent tools/call entries newest-first: occurred_at, tool, success, error_code, token_prefix (masked display prefix only, never a secret), request_id. Requires the same Bearer credential as every other tool. Optional limit (1-200, default 50). The log is partitioned per caller and bounded (up to 100 entries per caller, 200 total), so one caller cannot evict another caller's entries, and it resets on server restart — it is a demo, not durable storage (durable table design is pending owner decision, see backend/migrations/0017_mcp_audit_log.sql).",
      inputSchema: {
        type: "object",
        properties: {
          limit: intProp("Max entries to return, 1-200 (default 50)"),
        },
      },
    },
    schema: ListAuditLogSchema,
    run: async (args, token, context) => {
      // Audit F-04: scoping needs an identity. Behind the HTTP gate the
      // principal comes from the validated identity (F-09/S1); a defined-but-
      // blank credential has none, so it must be rejected instead of falling
      // back to the whole buffer (readAuditLog returns everything when no
      // principal is given).
      const principal = context?.principal ?? principalForToken(token);
      if (principal === undefined) {
        throw new Error("list_audit_log requires an authenticated caller");
      }
      return fmt(readAuditLog(args.limit, principal));
    },
  },
  ...exerciseEntries,
];

// --- T7 audit log (in-memory ring buffer, mostrable sin migración) ---
//
// What is stored per tools/call: occurred_at, tool name, success flag,
// error_code (UNKNOWN_TOOL | TOOL_ERROR | null), token_prefix (masked —
// `pd_` display prefix of 8 chars, or the label "session"/"none"; NEVER
// the raw token), request_id (random UUID per call).
// What is NEVER stored: raw tokens, token hashes, tool arguments, request
// bodies, Authorization headers. `tools/list` is not logged (call only).

/** One auditable tools/call outcome. No secrets, no params, no bodies. */
export interface AuditEntry {
  occurred_at: string;
  tool: string;
  success: boolean;
  error_code: string | null;
  token_prefix: string;
  request_id: string;
  /** Non-reversible caller id; entries are only served back to their owner. */
  principal?: string;
}

export const MAX_AUDIT_ENTRIES = 200;
export const MAX_AUDIT_ENTRIES_PER_PRINCIPAL = 100;
const MAX_TOOL_NAME_LEN = 64;
const TOOL_NAME_SAFE = /^[A-Za-z0-9_.-]+$/;

interface StoredAuditEntry {
  seq: number;
  entry: AuditEntry;
}

// Partitioned per principal (audit X-e59130e9ee): one caller flooding the log
// can only trim its own quota and can never erase another principal's rows.
// Total retained entries stay bounded by MAX_AUDIT_ENTRIES.
const auditBuckets = new Map<string, StoredAuditEntry[]>();
let auditSequence = 0;
let auditCount = 0;

/**
 * Bound what goes into the log (audit F-03). A tool name is attacker-controlled
 * — the call may name a tool that does not exist — so anything outside the
 * identifier allowlist, or longer than 64 characters, is stored as a fixed
 * placeholder instead of as free text an agent would later read.
 */
export function sanitizeToolName(raw: unknown): string {
  const value = typeof raw === "string" ? raw : "";
  if (value.length === 0) return "invalid_name";
  if (value.length > MAX_TOOL_NAME_LEN) return "invalid_name";
  if (!TOOL_NAME_SAFE.test(value)) return "invalid_name";
  return value;
}

/**
 * Stable, non-reversible caller id: shortened SHA-256 of the credential. The
 * raw token is never stored, and two different tokens cannot collide by
 * accident.
 */
export function principalForToken(token?: RequestToken): string | undefined {
  if (token === undefined) return undefined;
  const trimmed = token.trim();
  if (trimmed.length === 0) return undefined;
  return createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
}

/**
 * Caller id for the identity the backend resolved (audit F-09/S1). The audit
 * principal is the validated `users.id`, never a hash of unverified input, so
 * two sessions of the same account land on the same principal. The `user:`
 * namespace keeps it from ever colliding with a token hash.
 */
export function principalForUser(userId: string): string | undefined {
  const id = userId.trim();
  if (id.length === 0) return undefined;
  return createHash("sha256").update(`user:${id}`).digest("hex").slice(0, 16);
}

/**
 * Mask a request token for the audit log. `pd_` API tokens contribute
 * only their 8-char display prefix (useless without the 256-bit secret);
 * opaque session tokens collapse to the label "session"; missing tokens
 * log as "none". The raw value never reaches the log.
 */
export function tokenPrefixForLog(token?: RequestToken): string {
  if (token === undefined) return "none";
  const t = token.trim();
  if (t.length === 0) return "none";
  if (t.startsWith("pd_")) return t.slice(0, 8);
  return "session";
}

/**
 * Append an entry to its principal's partition. A principal trims only its
 * own bucket (per-principal cap); when the global cap is reached, overflow is
 * removed from the recording principal's bucket first, and a brand-new
 * principal's entry is dropped rather than evicting someone else's rows.
 */
export function recordAudit(entry: AuditEntry): void {
  const sanitized: AuditEntry = { ...entry, tool: sanitizeToolName(entry.tool) };
  const key = sanitized.principal ?? "";
  let bucket = auditBuckets.get(key);
  if (bucket === undefined) {
    bucket = [];
    auditBuckets.set(key, bucket);
  }
  bucket.push({ seq: ++auditSequence, entry: sanitized });
  auditCount += 1;
  while (bucket.length > MAX_AUDIT_ENTRIES_PER_PRINCIPAL) {
    bucket.shift();
    auditCount -= 1;
  }
  while (auditCount > MAX_AUDIT_ENTRIES && bucket.length > 0) {
    bucket.shift();
    auditCount -= 1;
  }
  if (bucket.length === 0) auditBuckets.delete(key);
}

/**
 * Recent entries newest-first, capped to the buffer size.
 *
 * With a `principal`, only that caller's entries are returned (audit F-04);
 * without one the whole buffer is visible, which is only reachable from code
 * that already holds the process, never from a request without a credential.
 */
export function readAuditLog(limit?: number, principal?: string): AuditEntry[] {
  const n =
    limit === undefined ? 50 : Math.max(1, Math.min(Math.floor(limit), MAX_AUDIT_ENTRIES));
  if (principal !== undefined) {
    const bucket = auditBuckets.get(principal);
    if (bucket === undefined) return [];
    return bucket
      .slice(-n)
      .reverse()
      .map((stored) => stored.entry);
  }
  const all: StoredAuditEntry[] = [];
  for (const bucket of auditBuckets.values()) all.push(...bucket);
  all.sort((a, b) => b.seq - a.seq);
  return all.slice(0, n).map((stored) => stored.entry);
}

export const toolDefinitions: McpToolDef[] = entries.map((e) => e.def);

export async function dispatchTool(
  name: string,
  rawArgs: unknown,
  token?: RequestToken,
  context?: DispatchContext,
): Promise<string> {
  const entry = entries.find((e) => e.def.name === name);
  if (!entry) {
    // Never echo an unknown name back (audit F-03): it is model-supplied text.
    throw new Error("unknown tool");
  }
  let parsed: unknown;
  try {
    parsed = entry.schema.parse(rawArgs ?? {});
  } catch (err) {
    if (err instanceof z.ZodError) {
      const details = err.issues
        .map((issue) => {
          const path = issue.path.length > 0 ? issue.path.join(".") : "arguments";
          return `${path}: ${issue.message}`;
        })
        .join("; ");
      throw new Error(`invalid arguments for ${entry.def.name}: ${details}`);
    }
    throw err;
  }
  return entry.run(parsed, token, context);
}

export function listToolNames(): string[] {
  return entries.map((e) => e.def.name);
}
