# Google Calendar Tools — Design Spec

**Date:** 2026-05-06
**Branch:** `week-4`
**Status:** Approved (brainstorming complete; awaiting implementation plan)

## 1. Goal

Add three tools to the agent's catalog that let it read and write the user's primary Google Calendar:

- `list_calendar_events` — list events for a given day or range.
- `find_free_slots` — find free intervals of a given duration in a given range.
- `add_calendar_event` — create an event with conflict detection. If the requested window overlaps an existing event, the tool does **not** create anything and returns up to 3 alternative slots near the original time.

The user's `profile.timezone` is the source of truth for any default-day or "today" interpretation. Events can be scheduled at any hour (24/7); there is no working-hours filter.

## 2. Non-goals (MVP)

- Multi-calendar support. Reads and writes target only the user's `primary` calendar.
- Recurrence (RRULE), custom reminders, conference links, visibility flags.
- Checking attendees' calendars for conflicts. Only the authenticated user's `primary` calendar is consulted.
- Selecting a non-Google calendar provider.
- Pagination beyond Google's default `maxResults`.

## 3. Authentication

Per-user OAuth, mirroring the existing GitHub integration.

### 3.1 OAuth scopes

- `https://www.googleapis.com/auth/calendar.events` — list/insert events on `primary`.
- `https://www.googleapis.com/auth/calendar.freebusy` — query busy intervals on `primary`.

### 3.2 OAuth flow

Three new routes under `apps/web/src/app/api/integrations/google/`:

- `GET /api/integrations/google` — initiate. Generates `state` (random 16 bytes hex), stores it in HttpOnly cookie `google_oauth_state` (separate from GitHub's cookie to avoid collision when both flows are open in different tabs), redirects to:
  ```
  https://accounts.google.com/o/oauth2/v2/auth
    ?client_id=...
    &redirect_uri=<origin>/api/integrations/google/callback
    &response_type=code
    &scope=<calendar.events + calendar.freebusy>
    &state=<state>
    &access_type=offline
    &prompt=consent
  ```
  `prompt=consent` is needed so Google returns a `refresh_token` even on reconnects (Google omits it on re-authorization otherwise).

- `GET /api/integrations/google/callback` — validates `state` against cookie, exchanges `code` at `https://oauth2.googleapis.com/token` for `{ access_token, refresh_token, expires_in }`. Encrypts the JSON `{ access_token, refresh_token, expires_at }` (where `expires_at = (now + expires_in)` as ISO-8601 — the safety margin is applied at refresh time, not at storage time, see §3.3) using the existing `encrypt()` helper (AES-256-GCM, `OAUTH_ENCRYPTION_KEY`). Calls `upsertIntegration(db, userId, "google", scopes, encryptedTokens)`. Redirects to `/settings?google=connected`.

- `POST /api/integrations/google/disconnect` — sets `status="revoked"` in `user_integrations` (same pattern as GitHub).

### 3.3 Token refresh

In `googleCalendar.ts`:

```ts
async function getValidAccessToken(
  db: DbClient,
  userId: string,
  encryptedTokens: string,
): Promise<string>
```

Behavior:

1. Decrypt JSON `{ access_token, refresh_token, expires_at }`.
2. If `expires_at - now > 60s`, return `access_token` directly.
3. Otherwise, POST to `https://oauth2.googleapis.com/token` with `grant_type=refresh_token`, `refresh_token=...`, `client_id`, `client_secret`. Receive `{ access_token, expires_in }` (Google does not always return a new `refresh_token` on refresh; keep the old one).
4. Re-encrypt the updated JSON, persist to `user_integrations.encrypted_tokens`. Return the new `access_token`.
5. If Google returns `invalid_grant` → mark `status="revoked"` in `user_integrations` and throw an error mapped to tool error code `integration_revoked`.

### 3.4 Token resolution at request time

The same four routes that already resolve `githubToken` will additionally resolve `googleAccessToken`:

- `apps/web/src/app/api/chat/route.ts`
- `apps/web/src/app/api/chat/confirm/route.ts`
- `apps/web/src/app/api/telegram/webhook/route.ts`
- `apps/web/src/app/api/cron/scheduled-tasks/route.ts`

Each route reads the active `google` integration, calls `getValidAccessToken()`, and injects the result into `ToolContext.googleAccessToken`. If refresh fails, the field is left undefined and tools will return `{ ok: false, error: { code: "not_connected" | "integration_revoked", ... } }` per the table in §7.

In `apps/web/src/app/api/telegram/webhook/route.ts` there is already a helper `resolveGitHubToken`; add a parallel `resolveGoogleAccessToken` next to it.

### 3.5 Environment variables

Added to `apps/web/.env.example` and `apps/web/.env.local`:

| Variable | Purpose |
|---|---|
| `GOOGLE_CLIENT_ID` | Google OAuth Client ID. |
| `GOOGLE_CLIENT_SECRET` | Google OAuth Client Secret. |

`OAUTH_ENCRYPTION_KEY` is reused — same AES-256-GCM key already used for GitHub.

### 3.6 Settings UI

A "Conectar Google Calendar" button is added to the Settings page next to the existing GitHub connect component. Same three states: not connected / connected / error. The exact component name and path will be matched to the existing GitHub component pattern at implementation time.

### 3.7 Database

No migration required. The `user_integrations` table already supports arbitrary `provider` strings and arbitrary `encrypted_tokens` payloads. New rows simply use `provider="google"`.

## 4. Tool catalog entries

Added to `packages/types/src/catalog.ts`:

```ts
{
  id: "list_calendar_events",
  risk: "low",
  requires_integration: "google",
  // schema: see §5.1
},
{
  id: "find_free_slots",
  risk: "low",
  requires_integration: "google",
  // schema: see §5.2
},
{
  id: "add_calendar_event",
  risk: "medium",  // requires confirmation
  requires_integration: "google",
  // schema: see §5.3
},
```

The existing `isToolAvailable()` check in `adapters.ts` already enforces both "tool enabled" and "integration active" — by setting `requires_integration: "google"`, no special-casing is needed.

## 5. Tool schemas and contracts

All schemas live in `packages/agent/src/tools/schemas.ts` (zod).

### 5.1 `list_calendar_events`

```ts
z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  range_start: z.string().datetime().optional(),
  range_end: z.string().datetime().optional(),
}).refine(
  (d) => !(d.date && (d.range_start || d.range_end)),
  { message: "date is mutually exclusive with range_start/range_end" },
).refine(
  (d) => (d.range_start ? !!d.range_end : !d.range_end),
  { message: "range_start and range_end must be provided together" },
)
```

Behavior:

- No args → today 00:00–24:00 in user's `profile.timezone`.
- `date` only → that day 00:00–24:00 in user's timezone.
- `range_start` + `range_end` → that explicit range.
- Calls `events.list?timeMin&timeMax&singleEvents=true&orderBy=startTime&maxResults=100` on `primary`.

Success response:

```json
{
  "ok": true,
  "events": [
    {
      "id": "...",
      "title": "...",
      "start": "ISO 8601 or YYYY-MM-DD",
      "end": "ISO 8601 or YYYY-MM-DD",
      "all_day": false,
      "location": "...",
      "description": "...",
      "attendees": ["a@x.com"],
      "html_link": "https://calendar.google.com/event?eid=..."
    }
  ],
  "timezone": "America/Bogota",
  "range": { "start": "ISO", "end": "ISO" }
}
```

Cancelled events are filtered out (defense in depth — `singleEvents=true` already excludes them on Google's side).

### 5.2 `find_free_slots`

```ts
z.object({
  duration_minutes: z.number().int().min(5).max(1440),
  range_start: z.string().datetime(),
  range_end: z.string().datetime(),
  max_results: z.number().int().min(1).max(20).optional().default(5),
}).refine(
  (d) => new Date(d.range_end).getTime() > new Date(d.range_start).getTime(),
  { message: "range_end must be after range_start" },
)
```

Behavior:

1. `gcalFreeBusy(token, range_start, range_end)` → `[{ start, end }, ...]` busy intervals on `primary`.
2. `computeFreeGaps(busy, range_start, range_end)` → free intervals.
3. Filter gaps with `(end - start) >= duration_minutes * 60_000`.
4. Each surviving gap emits one slot anchored at `gap.start` with length `duration_minutes`.
5. Sort chronologically; truncate to `max_results`.

Success: `{ ok: true, slots: [{ start: "ISO", end: "ISO" }, ...] }`. Empty `slots: []` is a valid (non-error) result.

### 5.3 `add_calendar_event`

```ts
z.object({
  title: z.string().min(1),
  start: z.string()
    .describe("ISO 8601 datetime when all_day=false. YYYY-MM-DD when all_day=true."),
  end: z.string()
    .describe("ISO 8601 datetime when all_day=false. YYYY-MM-DD (exclusive end) when all_day=true."),
  all_day: z.boolean().optional().default(false),
  description: z.string().optional(),
  location: z.string().optional(),
  attendees: z.array(z.string().email()).optional().default([]),
})
  .refine(
    (d) => {
      if (d.all_day) {
        return /^\d{4}-\d{2}-\d{2}$/.test(d.start) && /^\d{4}-\d{2}-\d{2}$/.test(d.end);
      }
      return !isNaN(Date.parse(d.start)) && !isNaN(Date.parse(d.end));
    },
    { message: "When all_day=true, start/end must be YYYY-MM-DD; otherwise ISO 8601 datetime." },
  )
  .refine(
    (d) => {
      const s = d.all_day ? new Date(`${d.start}T00:00:00Z`) : new Date(d.start);
      const e = d.all_day ? new Date(`${d.end}T00:00:00Z`) : new Date(d.end);
      return e.getTime() > s.getTime();
    },
    { message: "end must be after start." },
  )
```

Algorithm (the conflict check happens **before** the human-confirmation gate; see §5.4):

1. `busy = gcalFreeBusy(token, start, end)` over `primary`.
2. If `busy.length === 0` → call `events.insert?sendUpdates=all`, return `{ ok: true, event: { id, title, start, end, html_link, attendees } }`.
3. If `busy.length > 0` → do **not** insert. Compute suggestions per §6 and return:

```json
{
  "ok": false,
  "reason": "conflict",
  "conflicting_events": [
    { "id": "...", "title": "...", "start": "ISO", "end": "ISO" }
  ],
  "suggested_slots": [
    { "start": "ISO", "end": "ISO" }
  ],
  "message": "El horario propuesto choca con N evento(s). Aquí van hasta 3 alternativas cercanas."
}
```

When `attendees` is non-empty, `sendUpdates=all` causes Google to email the attendees an invitation. This is why the tool is `risk: "medium"` and requires explicit user confirmation in the UI before insert is called.

### 5.4 Confirmation gate interaction (important)

`add_calendar_event` is `risk: "medium"`, so by default the harness intercepts the call and asks the user to confirm before execution. But the conflict check is read-only — it should run **before** the confirmation modal appears.

The flow:

1. Agent calls `add_calendar_event`.
2. Adapter runs `gcalFreeBusy` (read-only, no confirmation needed).
3. **If conflict detected** → adapter returns `{ ok: false, reason: "conflict", suggested_slots: [...] }` to the model. The harness must recognize this as a non-execution result and **not** count it as the "confirmed call". The agent then talks to the user with the suggestions; user picks one; agent calls `add_calendar_event` again with the new time. That second call hits the confirmation gate normally.
4. **If no conflict** → adapter pauses and the harness shows the confirmation modal. On user approval, `events.insert` runs.

This requires a small adjustment to the existing confirmation flow: when a `medium`/`high` tool returns `{ ok: false, reason: "conflict" }` from a pre-flight check, the result is forwarded to the model without marking the tool as "executed". Implementation detail to be finalized in the implementation plan, but the contract above (`reason: "conflict"`) is fixed.

## 6. Conflict detection and slot suggestion

### 6.1 `suggestSlotsNear(originalStart, originalEnd, busyFn)`

Pure function (no I/O — `busyFn` is injected for testability).

1. `duration = originalEnd - originalStart`.
2. `window = [originalStart - 3h, originalStart + 3h + duration]`.
3. `busy = await busyFn(window.start, window.end)`.
4. `gaps = computeFreeGaps(busy, window.start, window.end).filter(g => g.end - g.start >= duration)`.
5. For each gap, generate **candidates** anchored at:
   - `gap.start`
   - `originalStart + Δ` for Δ ∈ {−3h, −2h45, …, +3h} where Δ is a multiple of 15 minutes — only candidates that fit entirely inside the gap.
6. Score each candidate by `|candidate.start - originalStart|`. Take top 3 by lowest score. Deduplicate by `start`.
7. **If fewer than 3 candidates**, expand window to `±12h` and repeat steps 3–6. If still fewer than 3, return what was found (could be 0, 1, or 2).

No working-hours filter. Slots may cross midnight into the next day — explicitly accepted.

### 6.2 `computeFreeGaps(busy, rangeStart, rangeEnd)`

Pure function.

1. Sort `busy` by `start`.
2. Merge overlapping/adjacent busy intervals.
3. Walk from `rangeStart`: each gap from end-of-previous-busy (or `rangeStart` if first) to start-of-next-busy (or `rangeEnd` if last) becomes a free gap, if its duration is positive.

Edge case: an event ending exactly at `T` and another starting exactly at `T` are not a conflict (Google's `freeBusy` treats endpoints as exclusive on the busy side; we follow the same convention).

### 6.3 No attendee-calendar checks

Suggestions are based solely on the user's `primary` calendar. Conflicts on attendees' calendars are not considered (consistent with the "primary only" decision in §2).

## 7. Errors

All tools return `{ ok: false, error: { code, message } }` on failure. Codes:

| Code | When | User-facing message |
|---|---|---|
| `tool_disabled` | Tool not enabled in `user_tools` | "Esta herramienta está desactivada" |
| `not_connected` | No active `google` integration | "Conectá Google Calendar en Ajustes" |
| `integration_revoked` | Refresh returned `invalid_grant` | "Tu conexión con Google expiró. Reconectá en Ajustes" |
| `token_refresh_failed` | Transient network error refreshing | "Error temporal con Google. Intentá de nuevo" |
| `google_api_error` | Google 4xx/5xx (other than refresh) | `Google: <error.message from Google>` |
| `invalid_input` | Post-zod validation (e.g., `end <= start`) | concrete description |
| `quota_exceeded` | HTTP 429 / `rateLimitExceeded` | "Google rate limit, esperá un momento" |

Logging:

- Every tool call is wrapped by the existing `withTracking` (`adapters.ts:255`) → entries land in `tool_calls` and Langfuse.
- On `google_api_error`, the HTTP status and a redacted body excerpt go to Langfuse. Tokens (`access_token`, `refresh_token`, OAuth `code`) are **never** logged.

## 8. Edge cases

| Case | Behavior |
|---|---|
| Day with > 100 events | Truncated to 100. Pagination is out of MVP scope. |
| `events.list` returns `start.date` (all-day) | `parseEventDateTime` detects, returns `all_day=true` and `start: "YYYY-MM-DD"`. |
| Event with `status="cancelled"` | Filtered out (defense; `singleEvents=true` already excludes). |
| Attendee with malformed email | Rejected by zod before reaching the handler. |
| Conflict-check passes but `events.insert` fails | Returns `google_api_error`. User retries; race conditions on the slot are accepted for MVP. |
| User's actual local timezone differs from `profile.timezone` | We trust `profile.timezone`. User updates it in Settings if wrong. |
| `range_end - range_start < duration_minutes` in `find_free_slots` | Returns `{ ok: true, slots: [] }`. Not an error. |
| Refresh token revoked by user from Google's account settings | Next `getValidAccessToken` call gets `invalid_grant` → `status="revoked"`, error code `integration_revoked`. |

## 9. Date/time injection in agent system prompt

`packages/agent/src/graph.ts:129-138` currently hardcodes `America/Bogota` when injecting "Fecha y hora actual" into the system prompt. As part of this work it is changed to use `profile.timezone` (with `UTC` fallback if missing). This gives the model the correct "today" for any user without requiring a `get_current_datetime` tool. Rationale: a tool would force a round-trip every time the model needs to interpret "tomorrow" or "Friday"; the system prompt already carries this for free.

## 10. File layout

### New files

```
packages/agent/src/tools/googleCalendar.ts
apps/web/src/app/api/integrations/google/route.ts
apps/web/src/app/api/integrations/google/callback/route.ts
apps/web/src/app/api/integrations/google/disconnect/route.ts
apps/web/src/components/settings/google-connect.tsx           # tentative path
docs/google-integration.md                                    # user-facing setup guide
```

### Modified files

| File | Change |
|---|---|
| `packages/types/src/catalog.ts` | +3 entries (list/find/add) with `requires_integration: "google"` |
| `packages/agent/src/tools/schemas.ts` | +3 zod schemas |
| `packages/agent/src/tools/adapters.ts` | +3 handlers; `ToolContext` adds `googleAccessToken?: string` |
| `packages/agent/src/graph.ts` | (a) thread `googleAccessToken` through `runAgent` args and into `ToolContext`; (b) use `profile.timezone` for current-date injection |
| `apps/web/src/app/api/chat/route.ts` | Resolve Google token, pass to `runAgent` |
| `apps/web/src/app/api/chat/confirm/route.ts` | Resolve Google token, pass to `runAgent` |
| `apps/web/src/app/api/telegram/webhook/route.ts` | Add `resolveGoogleAccessToken` helper, thread through |
| `apps/web/src/app/api/cron/scheduled-tasks/route.ts` | Resolve Google token, pass to `runAgent` |
| `apps/web/src/app/(authenticated)/settings/...` | Render `<GoogleConnect>` next to GitHub component |
| `apps/web/.env.example` | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` |
| `README.md` | Brief reference to `docs/google-integration.md` |

### `googleCalendar.ts` internal structure

```
types
  GoogleTokens { access_token, refresh_token, expires_at }
  CalendarEvent
  FreeBusyInterval
  FreeSlot

HTTP layer
  gcalFetch(accessToken, path, init?)         # fetch + status mapping
  gcalTokenExchange(grantParams)              # OAuth token endpoint

token management
  getValidAccessToken(db, userId, encryptedTokens)
    # decrypt → check expiry → refresh + re-encrypt + persist if needed

Calendar API wrappers (thin)
  gcalListEvents(token, timeMin, timeMax)
  gcalInsertEvent(token, body, sendUpdates)
  gcalFreeBusy(token, timeMin, timeMax)

pure helpers (no I/O — unit-testable without mocks)
  computeFreeGaps(busy, rangeStart, rangeEnd)
  suggestSlotsNear(originalStart, originalEnd, busyIntervals)
  parseEventDateTime(googleEventResource)
```

`googleCalendar.ts` does **not** import from langchain, zod, or `ToolContext`. It only knows about Google API + DB-for-refresh. `adapters.ts` orchestrates: pulls `ctx.googleAccessToken`, calls helpers, formats the response for the LLM.

## 11. Testing

### Unit tests (pure, no mocks)

- `computeFreeGaps`: empty busy; one busy spanning the whole range; two overlapping busy; busy outside the range; busy adjacent to range boundaries.
- `suggestSlotsNear`: 3+ candidates within ±3h; expansion to ±12h; zero candidates after expansion; gap exactly equal to duration; gap larger than duration (multiple anchored candidates).
- `parseEventDateTime`: timed event; all-day event (`start.date`); event without `end` (Google occasionally omits).

### Integration tests (mocked `fetch`)

- `add_calendar_event` happy path: no busy → `events.insert` called with correct body and `sendUpdates=all`.
- `add_calendar_event` with conflict: busy returned → `events.insert` not called; result includes `reason: "conflict"` and ≤ 3 suggestions.
- `getValidAccessToken` with valid token (>60s remaining): no refresh call.
- `getValidAccessToken` with expired token: refresh called, DB updated, new token returned.
- `getValidAccessToken` with `invalid_grant` from refresh: `user_integrations.status` set to `"revoked"`, throws.

### E2E manual checklist

1. Connect Google from Settings → row appears in `user_integrations` with `provider="google"`, `status="active"`.
2. Ask the agent "qué tengo hoy" → events listed.
3. Ask "agéndame X mañana 14:00 a 15:00" with no conflict → confirmation modal → event created.
4. Ask the same when there is a conflict → conversation shows suggestions, no modal.
5. Pick a suggested slot → confirmation modal → event created.
6. Force `expires_at` to a past time in DB → next agent action triggers refresh; token in DB is updated.
7. Disconnect Google → next calendar tool call returns `not_connected`.

## 12. Out of scope (future work)

- Multi-calendar (`list_calendars`, optional `calendar_id` parameter).
- Recurrence rules.
- Conference link auto-creation.
- Working-hours filter for `find_free_slots`.
- Attendee-calendar conflict detection.
- Pagination for `list_calendar_events` beyond 100 results.
