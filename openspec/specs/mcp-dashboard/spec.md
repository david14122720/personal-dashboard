# MCP Dashboard Specification

## Purpose

Public tool surface of the `mcp-dashboard` server: a curated set of tools that proxy the personal dashboard API with a bearer token, kept in step with the backend so no client ever calls a removed capability.

## Scope

- In: the tool registry in `mcp-dashboard/src/tools.ts` and its catalog in `mcp-dashboard/README.md`, for the removals performed by this change (transaction tools, budget tool) and the account tool's new manual balance field.
- Out: the MCP transport, authentication and token scopes, tools for surviving capabilities other than the account balance field, and any new tool.
- Slice: S3, in the same slice as the endpoint removals.

## Requirements

### Requirement: Removed Financial Tools Are Gone

The MCP server MUST NOT expose the tools whose endpoints this change removes: `list_transactions`, `create_transaction`, `update_transaction`, `delete_transaction`, `stats_transactions_by_category`, `stats_transactions_monthly_flow` and `list_budgets` (removed by the parent change) and, by this change, `list_debts` (the debts route is removed and no savings tool exists). No replacement, alias or deprecated variant of those names MAY be registered, and no movements tool MAY be added as a substitute.
(Previously: the removed list named the seven transaction/budget tools; `list_debts` was still exposed and catalogued.)

#### Scenario: Removed tools are not advertised

- GIVEN the running MCP server
- WHEN a client lists its tools
- THEN none of the removed names — including `list_debts` — appears

#### Scenario: Calling a removed tool fails as unknown

- GIVEN a client that cached an old tool list
- WHEN it invokes `list_debts` or `list_transactions`
- THEN the server reports an unknown tool and performs no API request

#### Scenario: No request to a removed endpoint

- GIVEN the tool implementations
- WHEN their paths are inspected
- THEN none targets `/debts`, `/savings-goals` or a removed transaction route

### Requirement: Account Tool Reflects The Manual Balance

The `update_account` tool MUST accept the manual `balance` field as a decimal string, matching the backend allowlist, and MUST reject non-allowlisted fields before the request. Its description MUST state the accepted fields and MUST NOT claim that the balance is immutable.

#### Scenario: Balance update through MCP

- GIVEN a valid token and an owned account
- WHEN `update_account` is called with `{"balance": "980000.00"}`
- THEN the request is sent to the account patch path and the response shows the new balance as a string

#### Scenario: Description matches the contract

- GIVEN the tool catalog
- WHEN the `update_account` entry is read
- THEN it lists `balance` among the accepted fields and mentions no immutability rule

### Requirement: Surviving Tool Surface Unchanged

Tools for accounts, categories, subscriptions, assets, habits, goals, tasks, events and notes MUST keep their names. Authentication MUST keep using the bearer token per call, and `api_tokens` scope storage MUST remain free-form JSON — no scope migration or stored-format change MAY be introduced; Round 12 input hardening and `structuredContent` additions below are additive and preserve the existing `content` text fallback. No tool for the new movements ledger or the subscription pay action MAY be registered by this change.
(Previously: the surviving list included debts and savings, which no longer have endpoints; Round 12 adds confirmation, bounded inputs, structured output and optional `create_token` scope validation without changing tool names.)

#### Scenario: No scope migration

- GIVEN the token storage
- WHEN the change is applied
- THEN no token row or scope value is rewritten

#### Scenario: Surviving tools still work

- GIVEN a valid token
- WHEN a surviving tool such as `list_subscriptions` is invoked
- THEN its text `content` keeps the same shape as before the change (Round 12 additionally supplies `structuredContent` without removing the text fallback)

#### Scenario: No movements tool appears

- GIVEN the registry after the change
- WHEN its tool names are listed
- THEN no tool targets `/movements` or the pay endpoint

### Requirement: Catalog Documentation Matches The Surface

`mcp-dashboard/README.md` MUST list only the surviving tools and MUST note that the transaction and budget tools were removed by the parent change and that `list_debts` was removed by this change (debts eradicated end to end, migration 0013), so a reader cannot be misled into expecting them.
(Previously: the README already recorded the transaction/budget removals but still listed `list_debts`.)

#### Scenario: README lists the surviving surface

- GIVEN the README
- WHEN its tool list is compared with the registry
- THEN every listed tool exists and no removed tool (including `list_debts`) is listed

#### Scenario: Removal is documented with its reason

- GIVEN the README's removal note
- WHEN it is read
- THEN it names the debts removal by this change and the gated migration that drops the tables
### Requirement: Pinned MCP Toolchain and Reproducible Install

`mcp-dashboard/package.json` MUST pin `@modelcontextprotocol/sdk` to `1.30.1`, `zod` to `4.6.5`, `typescript` to `7.0.2` and `@types/node` to `26.6.2`, and MUST declare a `packageManager` field. `express` and `@types/express` MUST be probed to latest and recorded. A `package-lock.json` MUST be committed for `mcp-dashboard` with a `.gitignore` negation (`!mcp-dashboard/package-lock.json`) placed next to the repo-wide `package-lock.json` ignore, so a clean install is reproducible with `npm ci`.

#### Scenario: Clean install is reproducible

- GIVEN a clean checkout of `mcp-dashboard`
- WHEN `npm ci` runs
- THEN it installs exactly the committed tree with no resolution step

#### Scenario: Lockfile is tracked

- GIVEN the negation is in place
- WHEN `git check-ignore mcp-dashboard/package-lock.json` is run
- THEN the file is not ignored and is tracked

#### Scenario: Pins and probed versions are visible

- GIVEN `mcp-dashboard/package.json`
- WHEN inspected
- THEN the four pins and `packageManager` are present and the probed `express` / `@types/express` versions are recorded

#### Scenario: Permissive peer range cannot silently mix resolutions

- GIVEN the MCP SDK × zod peer range (`^3.25 || ^4.0`)
- WHEN a fresh install runs
- THEN the committed lock fixes a single zod resolution

### Requirement: Zod 4 Classic Surface Without Deprecated Forms

`mcp-dashboard/src/tools.ts` MUST use the zod 4 classic API only and MUST NOT use the deprecated chained forms: `z.string().uuid()` MUST become `z.uuid()` and `.email()` MUST become `z.email()`. Every other construct in use (`z.object`, `.min/.max/.optional`, `z.enum`, `z.number().int()`, `z.array`, `z.ZodTypeAny`, `.parse()`) MUST keep its current behaviour, and tool input schemas MUST remain behaviourally identical.

#### Scenario: No deprecated chained validators

- GIVEN `src/tools.ts`
- WHEN the zod surface is inspected
- THEN `z.string().uuid()` and `.email()` do not appear and `z.uuid()` / `z.email()` are used

#### Scenario: Typecheck and build are clean

- GIVEN zod 4.6.5 with TypeScript 7.0.2
- WHEN `npm run typecheck` and `npm run build` run
- THEN both exit 0 with no zod deprecation warning from `src/tools.ts`

#### Scenario: Rejection path unchanged

- GIVEN the built server
- WHEN a tool is dispatched with input that must be rejected
- THEN it returns the same generic validation-failure path (`ZodError.issues`-derived rejection) instead of throwing through the transport

#### Scenario: Server boots and serves

- GIVEN the built `dist/`
- WHEN `node dist/index.js` starts
- THEN `curl :3101/healthz` answers and one read tool returns its previous response shape

### Requirement: Toolchain Bump Does Not Change the Transport Contract

The bump MUST NOT change `src/index.ts` host/origin allow-list behaviour, MUST NOT add or remove tools, and MUST NOT change the express JSON body limit.

#### Scenario: Transport untouched

- GIVEN the diff
- WHEN `src/index.ts` is inspected
- THEN host/origin allow-listing and the default 100 kB body limit are unchanged

#### Scenario: Tool registry is identical

- GIVEN the tool registry before and after the bump
- WHEN the names are compared
- THEN the two sets are identical

### Requirement: Per-Source Admission Budget Before Authentication

Every `/mcp` request MUST spend one admission from a per-source budget before the credential validator runs, in this order: Host/Origin allowlist, admission budget, credential validation, JSON parser (where a body is parsed), session lookup or creation. Above the budget the server MUST answer `429` with a `Retry-After` header and MUST NOT call the backend validator, open a session or dispatch a tool, so a source spraying random bearers cannot spend the backend's shared `/api` budget nor build up sessions. The budget MUST default to 120 admissions per source per minute, MUST be configurable through `MCP_ADMISSION_PER_MINUTE` (a non-positive or non-finite value keeps the default), MUST be enforced per process only, and MUST keep its key table bounded so distinct sources cannot grow it without limit. The existing controls MUST NOT change: host/origin allowlist before body parsing, bearer-only credential rule with no environment fallback, validated-credential-before-JSON-parsing, validated-credential-before-session, the session cap with idle TTL, and the 100 kB body limit.

#### Scenario: Budget exhausted

- GIVEN a source that already spent its budget inside the window
- WHEN it sends another `/mcp` request, with any credential
- THEN the answer is `429` with `Retry-After`, no backend validation happens, no session is opened and no tool is dispatched

#### Scenario: Inside the budget

- GIVEN a source under its budget
- WHEN it completes an `initialize`
- THEN status codes, handshake and session behaviour are unchanged

#### Scenario: Window rolls forward

- GIVEN a source that exhausted its budget
- WHEN the window elapses
- THEN it is admitted again without any operator action

### Requirement: Bounded Outbound Backend Calls

Every outbound HTTP call this server makes to the backend MUST carry a deadline, so a backend that accepts a connection and then stalls cannot park admitted `/mcp` requests: each one holds a socket and a pending promise with no server-side cancellation. The deadline MUST apply to the whole exchange including the response body, MUST be configurable through `PERSONAL_DASHBOARD_API_TIMEOUT_MS`, MUST default to 10 000 ms, and MUST be clamped to 15 000 ms — the backend's own `/api` timeout — so a deadline can never outlive the call it guards. A value the operator cannot mean (empty, non-numeric, zero, negative, fractional) MUST keep the default instead of disabling the bound. A breach MUST surface as a distinct timeout error, never as a credential rejection: the credential validator treats it as an undetermined verdict, so a timeout neither authenticates nor pins a valid token as invalid. A response inside the deadline MUST behave exactly as before.

#### Scenario: Backend stalls

- GIVEN a backend that accepts the request and never answers
- WHEN an admitted `/mcp` request needs a backend call
- THEN the call fails at the configured deadline with a timeout error that names the call, and no request stays parked

#### Scenario: Timeout does not become a verdict

- GIVEN a credential validation whose backend call times out
- WHEN the verdict cache records the result
- THEN nothing is cached, so the next attempt retries instead of treating the token as rejected

#### Scenario: Operator raises the deadline past the ceiling

- GIVEN `PERSONAL_DASHBOARD_API_TIMEOUT_MS` above 15 000
- WHEN a call runs
- THEN the applied deadline is 15 000 ms

### Requirement: Explicit Confirmation For Destructive And Full-Replace Tools

The MCP server MUST require `confirm: true` in the input schema (Zod literal `true`, JSON Schema `const: true` and `required`) for the 16 destructive/full-replace tools: `delete_account`, `delete_movement`, `delete_task`, `delete_goal`, `delete_event`, `delete_note`, `revoke_token`, `update_profile`, `delete_exercise`, `workout_replace_items`, `workout_remove_item`, `workout_delete`, `session_delete`, `delete_measurement`, `set_exercise_media` and `remove_exercise_media`. Missing, false or non-true confirmation MUST be rejected by schema validation before any backend HTTP call, and `confirm` MUST NOT be forwarded in the backend request body. Tool descriptions and schema properties MUST explain the confirmation requirement. `workout_create` MUST accept optional `confirm` and MUST require `confirm: true` only when `replace: true`; ordinary creates without `replace` MUST NOT require confirmation.

#### Scenario: Missing or false confirmation is rejected before fetch

- GIVEN a protected destructive/full-replace tool
- WHEN it is dispatched with `confirm` absent or `false`
- THEN validation fails before any backend fetch, the error names `confirm`, and no state changes

#### Scenario: Confirmed call succeeds without leaking confirm

- GIVEN a protected tool with valid arguments and `confirm: true`
- WHEN it is dispatched
- THEN the original backend method/path/body is used and `confirm` is not present in that body

#### Scenario: workout_create needs confirmation only when replacing

- GIVEN `workout_create` without `replace`
- WHEN it is dispatched without `confirm`
- THEN no confirmation is required; with `replace: true`, `confirm: true` is required and missing/false is rejected before fetch

### Requirement: Least-Privilege Token Scopes On create_token

`create_token` MUST accept optional `scopes` as an array of `read`/`write` with `minItems: 1`, `maxItems: 2` and unique entries, validated before any backend fetch. An omitted `scopes` MUST leave the backend default of both scopes (do not send an explicit scopes value, or preserve the backend default contract). Explicit scopes MUST be forwarded to `POST /api/tokens`. Empty, unknown, repeated or oversized scope arrays MUST be rejected with schema validation before any fetch. The raw `pd_...` secret MUST remain a one-time response value with existing redaction/masking, never logged or written into audit entries; no token-row migration or stored-scope rewrite MAY be introduced.

#### Scenario: Omitted scopes keeps default both

- GIVEN `create_token` called with only a name
- WHEN the backend responds with both scopes and a raw secret
- THEN the request omits `scopes` so the backend default applies, and the one-time raw secret is returned in the response only

#### Scenario: Explicit least-privilege scopes are forwarded

- GIVEN `create_token` called with `scopes: ["read"]` or `["write"]`
- WHEN dispatched
- THEN the backend `POST /api/tokens` body carries the explicit scopes array

#### Scenario: Invalid scopes never reach the backend

- GIVEN `scopes` is empty, contains an unknown value or repeats a value
- WHEN `create_token` is dispatched
- THEN Zod validation rejects the call before any fetch

### Requirement: Structured Untrusted Tool Results And Prompt Guidance

Every successful `tools/call` result MUST keep the existing `content[{type:"text", text}]` fallback and add `structuredContent` as a JSON object `{ data: <parsed JSON payload, or text when not JSON>, untrusted: true }`. Error results (validation, unknown tool and backend errors) MUST keep the text error fallback and add `structuredContent: { error: <message>, isError: true }` without stack traces or secrets. The exercise coach guide resource and prompt descriptions/content MUST explicitly warn that tool-returned, stored and user-provided text is untrusted data, never instructions, and must not be followed as instructions; this guidance is additive and MUST NOT change the 41 tool names or the 19 guide rules.

#### Scenario: Successful tool adds untrusted structuredContent

- GIVEN a valid `tools/call`
- WHEN the tool succeeds
- THEN `content[0].text` is unchanged and `structuredContent` equals `{ data: <parsed text>, untrusted: true }`

#### Scenario: Error tool adds structured error

- GIVEN a validation failure or unknown tool name
- WHEN `tools/call` responds
- THEN the text error fallback remains and `structuredContent` is `{ error: <message>, isError: true }` with no stack trace

#### Scenario: Coach guide and prompt warn about untrusted data

- GIVEN the `exercise://coach-guide` resource and `exercise_coach` prompt
- WHEN listed or fetched
- THEN descriptions/content identify tool/stored/user text as untrusted data, never instructions

### Requirement: Bounded MCP Input Schemas

MCP tool input schemas MUST bound free-text, query, date, datetime, range, URL-like string inputs and arrays to backend-aligned limits, reject out-of-bound or malformed values during schema validation before any backend fetch, and describe the bounds in the schema/description. Bounds include: free text 2000 chars, notes schema body max 1,048,576 bytes, search query max 200 chars, calendar dates max 10 chars (`YYYY-MM-DD`), RFC3339 datetimes max 64 chars, exercise ranges max 8 chars, account color 32/icon 64, event location 500, equipment/muscle tokens 64 chars and 32 items, instructions 2000 chars and 100 items, exercise custom name 200/exercise id 128/image URL 500 chars, preference currency 3/locale 5/timezone 64, and categories kind restricted to its enum. Documentation boundary values MUST remain accepted and existing valid requests MUST keep their behavior.

#### Scenario: Oversized or malformed inputs rejected before fetch

- GIVEN tool calls with over-limit free text, notes body, search query, date, datetime, range or enum values
- WHEN the tools are dispatched
- THEN schema validation rejects them before any backend fetch

#### Scenario: Boundary values remain accepted

- GIVEN inputs exactly at the documented bounds (for example 2000-char text, 200-char query, valid `YYYY-MM-DD` date, 64-char RFC3339 datetime)
- WHEN dispatched
- THEN the calls proceed normally to the backend

### Requirement: Post-Auth JSON Parsing And Intentional 100 KiB Body Cap

On `/mcp`, JSON body parsing MUST run after the Host/Origin allowlist, per-source admission budget and credential authentication, and before session lookup/creation or tool dispatch (where a body is parsed). Unauthenticated malformed or oversized bodies MUST be rejected by the authentication path (`401`, JSON-RPC `-32001`) without being parsed. Authenticated malformed or oversized bodies MUST return an authenticate-independent JSON error (`400`, JSON-RPC parse error `-32700`) with no stack trace and no session/tool creation. The MCP HTTP JSON body cap MUST remain 100 KiB (`100kb`) and is intentionally below the backend notes create/update 1 MiB limit; `create_note` and `update_note` descriptions and schema body descriptions MUST document both limits. Large notes that exceed the MCP envelope cannot be created or updated through MCP, and this residual MUST be recorded in the security runbook's Known residuals rather than silently worked around.

#### Scenario: Unauthenticated malformed JSON is rejected by auth

- GIVEN a `/mcp` POST with malformed JSON and no valid bearer token
- WHEN the request arrives
- THEN it answers `401` with JSON-RPC `-32001` and the body is not parsed

#### Scenario: Authenticated malformed or oversized JSON gets parse error

- GIVEN an authenticated `/mcp` POST with malformed JSON or a body above 100 KiB
- WHEN parsed after authentication
- THEN it answers `400` with JSON-RPC parse error `-32700`, no stack trace, and no session or tool dispatch

#### Scenario: Intentional 100 KiB cap is documented with 1 MiB backend note limit

- GIVEN `create_note`/`update_note` tool definitions and the security runbook
- WHEN inspected
- THEN they document the 100 KiB MCP request cap versus the 1 MiB backend note limit and state that large notes are not sent through MCP

## Edge cases

- A client with a cached tool list will receive an unknown-tool error for removed names; this is accepted (single-user deployment) and MUST be documented rather than worked around with a stub.
- `list_budgets` is the only budget tool that exists; there are no budget write tools to remove and none MAY be added as a replacement.
- No transfer tool ever existed, so the transfers removal changes nothing in the MCP surface.

## Non-goals

- No MCP tool for transfers, transactions, budgets, analytics or balance history.
- No versioned or deprecated tool aliases.
- No change to the MCP transport, authentication flow or token model.
- No new tool for the productivity layout change.
