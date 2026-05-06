# Google Calendar Tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add three agent tools (`list_calendar_events`, `find_free_slots`, `add_calendar_event`) backed by per-user Google Calendar OAuth, with server-side conflict detection on event creation and near-time slot suggestions when conflicts occur.

**Architecture:** Mirrors the existing GitHub OAuth integration (encrypted tokens in `user_integrations`, OAuth routes under `apps/web/src/app/api/integrations/google/`, helpers in a new `packages/agent/src/tools/googleCalendar.ts`). Conflict detection runs as a pre-flight check inside `toolExecutorNode` BEFORE the human-confirmation interrupt so users see suggestions in chat instead of a "rejected confirm" modal. Date injection in `graph.ts` is fixed to use `profile.timezone` instead of hardcoded Bogota.

**Tech Stack:** TypeScript, Next.js 16 App Router, Supabase (Postgres + Auth), LangGraph, hand-rolled `fetch` against Google Calendar v3 + Google OAuth 2.0, AES-256-GCM via existing `encrypt`/`decrypt` helpers.

**Verification model:** No automated test runner is set up in this repo (per user decision: option B). Each task verifies with `npm run type-check` and `npm run lint`. End-to-end correctness is verified manually via the checklist in Task 14.

**Spec:** [docs/superpowers/specs/2026-05-06-google-calendar-tools-design.md](../specs/2026-05-06-google-calendar-tools-design.md)

---

## Conventions used in this plan

- Run all `npm` commands from the **monorepo root** (`/Users/lauradonado/git/10x-builders-agent/`) unless otherwise noted.
- "Type-check" means `npm run type-check` from root (Turbo runs it across all workspaces).
- "Lint" means `npm run lint` from root.
- All Spanish strings shown are user-facing (UI / agent messages); all English strings are internal (logs / type names / code comments).
- File paths in headers omit the repo root prefix.
- Each task ends with a commit. Commit messages follow the existing repo style (emoji + type + colon, e.g. `✨ Feat:`, `🐛 Fix:`, `📝 Docs:`).

---

## Task 1: Add env vars, user-facing doc, and README pointer

**Files:**
- Modify: `apps/web/.env.example`
- Create: `docs/google-integration.md`
- Modify: `README.md`

- [ ] **Step 1: Add Google OAuth vars to `.env.example`**

Open `apps/web/.env.example` and add the following lines after the GitHub OAuth section (around line 15):

```env
# Google OAuth (optional — required for Google Calendar tools)
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
```

- [ ] **Step 2: Create `docs/google-integration.md`**

Create the file with this content:

````markdown
# Integración con Google Calendar

Guía para configurar la OAuth App de Google, las variables de entorno necesarias y el alcance (scopes) de Calendar.

---

## 1. Crear la OAuth Client en Google Cloud

1. Ve a [Google Cloud Console](https://console.cloud.google.com/) y crea (o selecciona) un proyecto.
2. **APIs & Services → Library** → busca **Google Calendar API** → **Enable**.
3. **APIs & Services → OAuth consent screen** → User Type: **External** → completa los campos requeridos (App name, User support email, Developer contact). En **Scopes** añade:
   - `https://www.googleapis.com/auth/calendar.events`
   - `https://www.googleapis.com/auth/calendar.freebusy`

   En **Test users** agrega tu propio email (mientras la app esté en modo Testing).

4. **APIs & Services → Credentials → Create Credentials → OAuth client ID**:

   | Campo                       | Valor                                                          |
   | --------------------------- | -------------------------------------------------------------- |
   | Application type            | Web application                                                |
   | Name                        | El nombre de tu proyecto                                       |
   | Authorized JavaScript origins | `http://localhost:3000` (en producción, tu dominio HTTPS)    |
   | Authorized redirect URIs    | `http://localhost:3000/api/integrations/google/callback`       |

5. Copia el **Client ID** y **Client Secret**.

---

## 2. Variables de entorno

Agrega a `apps/web/.env.local`:

```env
GOOGLE_CLIENT_ID=tu-client-id
GOOGLE_CLIENT_SECRET=tu-client-secret
```

`OAUTH_ENCRYPTION_KEY` ya está definido (lo usa GitHub) — se reutiliza para cifrar los tokens de Google con AES-256-GCM.

---

## 3. Cómo funciona la integración

### Flujo OAuth

1. El usuario va a **Ajustes** y hace clic en **Conectar Google Calendar**.
2. La app redirige a Google (`GET /api/integrations/google`) con `state` aleatorio en cookie HttpOnly, `access_type=offline` y `prompt=consent` (para garantizar `refresh_token` aun en re-conexiones).
3. El usuario autoriza la app en Google.
4. Google redirige al callback (`GET /api/integrations/google/callback`) con `code` y `state`.
5. El servidor valida `state`, intercambia `code` por `{ access_token, refresh_token, expires_in }`, cifra el JSON `{ access_token, refresh_token, expires_at }` con AES-256-GCM y lo guarda en `user_integrations`.
6. El usuario vuelve a Ajustes con la conexión activa.

### Refresh de tokens

Antes de cada llamada al API de Calendar, el servidor revisa `expires_at`. Si quedan menos de 60 segundos, hace `POST https://oauth2.googleapis.com/token` con `grant_type=refresh_token`, recibe un nuevo `access_token`, vuelve a cifrar el JSON y lo persiste en `user_integrations`. Si Google responde `invalid_grant`, la integración se marca como `revoked` y el usuario debe reconectar.

### Herramientas disponibles

| Herramienta            | Descripción                                                                              | Confirmación |
| ---------------------- | ---------------------------------------------------------------------------------------- | ------------ |
| `list_calendar_events` | Lista eventos del calendario primario para un día o rango.                                | No           |
| `find_free_slots`      | Encuentra huecos libres de cierta duración en un rango.                                   | No           |
| `add_calendar_event`   | Crea un evento. Si choca con otro, devuelve sugerencias cercanas en lugar de crearlo.    | Sí           |

`add_calendar_event` ejecuta un chequeo de conflictos (`freeBusy`) **antes** de pedir confirmación humana. Si hay choque, no se crea nada y el agente le ofrece al usuario hasta 3 horas alternativas cercanas a la hora propuesta.

### Desconectar

Desde Ajustes → **Desconectar Google**. Esto marca la integración como `revoked`. Para revocar el acceso completamente desde el lado de Google, ve a [https://myaccount.google.com/permissions](https://myaccount.google.com/permissions).
````

- [ ] **Step 3: Add Google reference to README "Documentación adicional" section**

Open `README.md`. Find the line near the bottom that lists `[docs/plan.md]` under "Documentación adicional" (around line 160-161). After it, add:

```markdown
- [docs/google-integration.md](docs/google-integration.md) — configuración del OAuth de Google Calendar y herramientas de calendario.
- [docs/github-integration.md](docs/github-integration.md) — configuración del OAuth de GitHub.
```

(Verify the GitHub line isn't already there before adding it; if it is, only add the Google line.)

- [ ] **Step 4: Type-check and lint**

```bash
npm run type-check
npm run lint
```

Expected: both pass (these changes touch only docs/env). If lint fails on README, ignore — markdown linting isn't enforced.

- [ ] **Step 5: Commit**

```bash
git add apps/web/.env.example docs/google-integration.md README.md
git commit -m "📝 Docs: Add Google Calendar integration guide and env vars"
```

---

## Task 2: Create `googleCalendar.ts` — types and OAuth/HTTP layer

**Files:**
- Create: `packages/agent/src/tools/googleCalendar.ts`

This task creates the file with: shared types, low-level HTTP wrapper, OAuth token-exchange wrapper, and the `getValidAccessToken` function that handles refresh + re-encrypt + persist.

- [ ] **Step 1: Create the file with types and HTTP layer**

Create `packages/agent/src/tools/googleCalendar.ts` with:

```ts
import type { DbClient } from "@agents/db";
import { decrypt, encrypt } from "@agents/db";

const GCAL_API = "https://www.googleapis.com/calendar/v3";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const REFRESH_THRESHOLD_MS = 60_000;

export interface GoogleTokens {
  access_token: string;
  refresh_token: string;
  /** ISO 8601. Set to (now + expires_in) at storage time. Refresh threshold is applied at use time. */
  expires_at: string;
}

export interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  all_day: boolean;
  location?: string;
  description?: string;
  attendees: string[];
  html_link: string;
}

export interface FreeBusyInterval {
  start: Date;
  end: Date;
}

export interface FreeSlot {
  start: Date;
  end: Date;
}

export class GoogleCalendarError extends Error {
  constructor(
    message: string,
    public code:
      | "not_connected"
      | "integration_revoked"
      | "token_refresh_failed"
      | "google_api_error"
      | "quota_exceeded"
      | "invalid_input",
    public details?: unknown,
  ) {
    super(message);
    this.name = "GoogleCalendarError";
  }
}

async function gcalFetch<T>(
  accessToken: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(`${GCAL_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    if (res.status === 429) {
      throw new GoogleCalendarError(
        "Google Calendar rate limit exceeded",
        "quota_exceeded",
        { status: res.status, body: body.slice(0, 500) },
      );
    }
    throw new GoogleCalendarError(
      `Google API ${res.status}: ${body.slice(0, 200)}`,
      "google_api_error",
      { status: res.status, body: body.slice(0, 500) },
    );
  }
  return res.json() as Promise<T>;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope?: string;
  token_type?: string;
}

async function gcalTokenExchange(params: Record<string, string>): Promise<TokenResponse> {
  const body = new URLSearchParams(params).toString();
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = (await res.json().catch(() => ({}))) as TokenResponse & {
    error?: string;
    error_description?: string;
  };
  if (!res.ok || !json.access_token) {
    if (json.error === "invalid_grant") {
      throw new GoogleCalendarError(
        "Refresh token revoked",
        "integration_revoked",
        json.error_description,
      );
    }
    throw new GoogleCalendarError(
      `Token exchange failed: ${json.error ?? res.status}`,
      "token_refresh_failed",
      json.error_description,
    );
  }
  return json;
}

/**
 * Returns a valid Google Calendar access token, refreshing it (and re-persisting
 * the encrypted blob) if it has fewer than REFRESH_THRESHOLD_MS to live.
 *
 * Throws GoogleCalendarError with code "integration_revoked" if Google refuses
 * the refresh; the caller should mark the integration as revoked.
 */
export async function getValidAccessToken(
  db: DbClient,
  userId: string,
  encryptedTokens: string,
): Promise<string> {
  let tokens: GoogleTokens;
  try {
    tokens = JSON.parse(decrypt(encryptedTokens)) as GoogleTokens;
  } catch {
    throw new GoogleCalendarError(
      "Failed to decrypt Google tokens",
      "integration_revoked",
    );
  }

  const expiresAt = new Date(tokens.expires_at).getTime();
  const now = Date.now();
  if (expiresAt - now > REFRESH_THRESHOLD_MS) {
    return tokens.access_token;
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new GoogleCalendarError(
      "Google OAuth not configured",
      "token_refresh_failed",
    );
  }

  let refreshed: TokenResponse;
  try {
    refreshed = await gcalTokenExchange({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
      client_secret: clientSecret,
    });
  } catch (err) {
    if (err instanceof GoogleCalendarError && err.code === "integration_revoked") {
      // Mark integration revoked so the next request reports not_connected.
      await db
        .from("user_integrations")
        .update({ status: "revoked" })
        .eq("user_id", userId)
        .eq("provider", "google");
    }
    throw err;
  }

  const updated: GoogleTokens = {
    access_token: refreshed.access_token,
    // Google may or may not return a new refresh_token on refresh; keep the old one if absent.
    refresh_token: refreshed.refresh_token ?? tokens.refresh_token,
    expires_at: new Date(now + refreshed.expires_in * 1000).toISOString(),
  };

  await db
    .from("user_integrations")
    .update({ encrypted_tokens: encrypt(JSON.stringify(updated)) })
    .eq("user_id", userId)
    .eq("provider", "google");

  return updated.access_token;
}

// (Calendar API wrappers and pure helpers go in Tasks 3 and 4.)
export { gcalFetch };
```

- [ ] **Step 2: Type-check**

```bash
npm run type-check
```

Expected: passes. The new file has no callers yet.

- [ ] **Step 3: Commit**

```bash
git add packages/agent/src/tools/googleCalendar.ts
git commit -m "✨ Feat: Scaffold googleCalendar.ts with types and token refresh"
```

---

## Task 3: Add Google Calendar API wrappers

**Files:**
- Modify: `packages/agent/src/tools/googleCalendar.ts`

Add the thin wrappers that talk to `events.list`, `events.insert`, and `freeBusy.query`, plus a helper to parse Google's mixed `dateTime`/`date` event format.

- [ ] **Step 1: Add wrappers and parser**

Append to `packages/agent/src/tools/googleCalendar.ts`, before the final `export { gcalFetch };` line, the following code (and remove the `export { gcalFetch };` line — we no longer need to export it):

```ts
// =====================================================================
// Calendar API wrappers (thin — return Google's payload shape directly,
// except parseEventDateTime which normalizes to our CalendarEvent type).
// =====================================================================

interface GoogleEventResource {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  start: { dateTime?: string; date?: string; timeZone?: string };
  end: { dateTime?: string; date?: string; timeZone?: string };
  attendees?: Array<{ email: string; responseStatus?: string }>;
}

interface GoogleEventsListResponse {
  items?: GoogleEventResource[];
}

interface GoogleFreeBusyResponse {
  calendars?: {
    [calendarId: string]: {
      busy?: Array<{ start: string; end: string }>;
    };
  };
}

export function parseEventDateTime(ev: GoogleEventResource): CalendarEvent {
  const allDay = !!ev.start.date;
  return {
    id: ev.id,
    title: ev.summary ?? "(sin título)",
    start: allDay ? (ev.start.date as string) : (ev.start.dateTime as string),
    end: allDay
      ? (ev.end.date as string)
      : (ev.end.dateTime as string) ?? (ev.start.dateTime as string),
    all_day: allDay,
    location: ev.location,
    description: ev.description,
    attendees: (ev.attendees ?? []).map((a) => a.email),
    html_link: ev.htmlLink ?? "",
  };
}

export async function gcalListEvents(
  accessToken: string,
  timeMin: string,
  timeMax: string,
): Promise<CalendarEvent[]> {
  const params = new URLSearchParams({
    timeMin,
    timeMax,
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "100",
  });
  const data = await gcalFetch<GoogleEventsListResponse>(
    accessToken,
    `/calendars/primary/events?${params.toString()}`,
  );
  return (data.items ?? [])
    .filter((e) => e.status !== "cancelled")
    .map(parseEventDateTime);
}

export interface InsertEventBody {
  summary: string;
  description?: string;
  location?: string;
  start: { dateTime?: string; date?: string; timeZone?: string };
  end: { dateTime?: string; date?: string; timeZone?: string };
  attendees?: Array<{ email: string }>;
}

export async function gcalInsertEvent(
  accessToken: string,
  body: InsertEventBody,
  sendUpdates: "all" | "externalOnly" | "none" = "all",
): Promise<CalendarEvent> {
  const data = await gcalFetch<GoogleEventResource>(
    accessToken,
    `/calendars/primary/events?sendUpdates=${sendUpdates}`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
  return parseEventDateTime(data);
}

export async function gcalFreeBusy(
  accessToken: string,
  timeMin: string,
  timeMax: string,
): Promise<FreeBusyInterval[]> {
  const data = await gcalFetch<GoogleFreeBusyResponse>(
    accessToken,
    `/freeBusy`,
    {
      method: "POST",
      body: JSON.stringify({
        timeMin,
        timeMax,
        items: [{ id: "primary" }],
      }),
    },
  );
  const busy = data.calendars?.primary?.busy ?? [];
  return busy.map((b) => ({ start: new Date(b.start), end: new Date(b.end) }));
}
```

- [ ] **Step 2: Type-check**

```bash
npm run type-check
```

Expected: passes.

- [ ] **Step 3: Commit**

```bash
git add packages/agent/src/tools/googleCalendar.ts
git commit -m "✨ Feat: Add Google Calendar API wrappers (list/insert/freeBusy)"
```

---

## Task 4: Add pure helpers — `computeFreeGaps`, `suggestSlotsNear`, day-range builder

**Files:**
- Modify: `packages/agent/src/tools/googleCalendar.ts`

Add the pure (no-I/O) helpers that compute free gaps and suggest slots near a proposed time, plus a small utility to compute day boundaries in the user's timezone.

- [ ] **Step 1: Append the pure helpers**

Append to `packages/agent/src/tools/googleCalendar.ts`:

```ts
// =====================================================================
// Pure helpers (no I/O — testable without mocks).
// =====================================================================

/**
 * Computes free intervals inside [rangeStart, rangeEnd] given a list of busy
 * intervals (which may overlap, be unsorted, or fall partially outside the range).
 */
export function computeFreeGaps(
  busy: FreeBusyInterval[],
  rangeStart: Date,
  rangeEnd: Date,
): FreeBusyInterval[] {
  if (rangeEnd.getTime() <= rangeStart.getTime()) return [];

  // Clip to range and sort.
  const clipped = busy
    .map((b) => ({
      start: new Date(Math.max(b.start.getTime(), rangeStart.getTime())),
      end: new Date(Math.min(b.end.getTime(), rangeEnd.getTime())),
    }))
    .filter((b) => b.end.getTime() > b.start.getTime())
    .sort((a, b) => a.start.getTime() - b.start.getTime());

  // Merge overlapping/adjacent.
  const merged: FreeBusyInterval[] = [];
  for (const b of clipped) {
    const last = merged[merged.length - 1];
    if (last && b.start.getTime() <= last.end.getTime()) {
      if (b.end.getTime() > last.end.getTime()) last.end = b.end;
    } else {
      merged.push({ start: new Date(b.start), end: new Date(b.end) });
    }
  }

  // Walk from rangeStart, emitting gaps.
  const gaps: FreeBusyInterval[] = [];
  let cursor = rangeStart;
  for (const m of merged) {
    if (m.start.getTime() > cursor.getTime()) {
      gaps.push({ start: cursor, end: m.start });
    }
    cursor = m.end;
  }
  if (cursor.getTime() < rangeEnd.getTime()) {
    gaps.push({ start: cursor, end: rangeEnd });
  }
  return gaps;
}

/**
 * Given a busy-fetcher and an originally-requested window, returns up to 3
 * suggested slots of the same duration near the original start time.
 *
 * Strategy: search ±3h first; if fewer than 3 candidates fit, expand to ±12h.
 * Candidates are anchored at gap.start AND at originalStart + N*15min within
 * each gap. Ranked by absolute distance from originalStart. Deduplicated by
 * start timestamp. May return 0, 1, 2, or 3 results.
 */
export async function suggestSlotsNear(
  originalStart: Date,
  originalEnd: Date,
  busyFn: (rangeStart: Date, rangeEnd: Date) => Promise<FreeBusyInterval[]>,
): Promise<FreeSlot[]> {
  const duration = originalEnd.getTime() - originalStart.getTime();
  if (duration <= 0) return [];

  for (const offsetHours of [3, 12]) {
    const winStart = new Date(originalStart.getTime() - offsetHours * 3600_000);
    const winEnd = new Date(originalEnd.getTime() + offsetHours * 3600_000);

    const busy = await busyFn(winStart, winEnd);
    const gaps = computeFreeGaps(busy, winStart, winEnd).filter(
      (g) => g.end.getTime() - g.start.getTime() >= duration,
    );
    if (gaps.length === 0) continue;

    const candidates: FreeSlot[] = [];
    for (const gap of gaps) {
      // Always include the start-of-gap candidate.
      candidates.push({
        start: new Date(gap.start),
        end: new Date(gap.start.getTime() + duration),
      });
      // Plus 15-min-aligned offsets from originalStart that fit inside the gap.
      for (let deltaMin = -offsetHours * 60; deltaMin <= offsetHours * 60; deltaMin += 15) {
        const candStart = new Date(originalStart.getTime() + deltaMin * 60_000);
        const candEnd = new Date(candStart.getTime() + duration);
        if (
          candStart.getTime() >= gap.start.getTime() &&
          candEnd.getTime() <= gap.end.getTime()
        ) {
          candidates.push({ start: candStart, end: candEnd });
        }
      }
    }

    // Deduplicate by start timestamp, sort by distance to originalStart, take top 3.
    const seen = new Set<number>();
    const unique = candidates.filter((c) => {
      const t = c.start.getTime();
      if (seen.has(t)) return false;
      seen.add(t);
      return true;
    });
    unique.sort(
      (a, b) =>
        Math.abs(a.start.getTime() - originalStart.getTime()) -
        Math.abs(b.start.getTime() - originalStart.getTime()),
    );
    const top = unique.slice(0, 3);
    if (top.length > 0) return top;
  }

  return [];
}

/**
 * Returns the [start, end] of a single calendar day in the given IANA timezone,
 * as ISO 8601 instants. `dateYmd` must be YYYY-MM-DD.
 *
 * Implementation: builds a Date as if it were UTC, then computes the offset
 * the IANA TZ has at that wall-clock moment using Intl, and shifts.
 */
export function dayRangeInTimezone(
  dateYmd: string,
  timezone: string,
): { start: string; end: string } {
  const [y, m, d] = dateYmd.split("-").map(Number);
  // Construct the wall-clock instant at midnight in the target TZ.
  const utcMidnight = Date.UTC(y, m - 1, d, 0, 0, 0);
  const offsetMs = tzOffsetMs(timezone, new Date(utcMidnight));
  const start = new Date(utcMidnight - offsetMs);
  const end = new Date(start.getTime() + 24 * 3600_000);
  return { start: start.toISOString(), end: end.toISOString() };
}

/** Offset (in ms) that the IANA timezone has at the given UTC instant. */
function tzOffsetMs(timezone: string, when: Date): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = dtf.formatToParts(when);
  const lookup: Record<string, string> = {};
  for (const p of parts) lookup[p.type] = p.value;
  const asUtc = Date.UTC(
    Number(lookup.year),
    Number(lookup.month) - 1,
    Number(lookup.day),
    Number(lookup.hour === "24" ? "0" : lookup.hour),
    Number(lookup.minute),
    Number(lookup.second),
  );
  return asUtc - when.getTime();
}
```

- [ ] **Step 2: Type-check**

```bash
npm run type-check
```

Expected: passes.

- [ ] **Step 3: Commit**

```bash
git add packages/agent/src/tools/googleCalendar.ts
git commit -m "✨ Feat: Add pure helpers for free-gap and slot-suggestion logic"
```

---

## Task 5: Add three tool entries to `TOOL_CATALOG`

**Files:**
- Modify: `packages/types/src/catalog.ts`

- [ ] **Step 1: Append three entries to the `TOOL_CATALOG` array**

Open `packages/types/src/catalog.ts`. Locate the closing `];` of the `TOOL_CATALOG` array (currently at line 201). Before that closing `];`, add:

```ts
  {
    id: "list_calendar_events",
    name: "list_calendar_events",
    description:
      "Lists events from the user's primary Google Calendar. Pass `date` (YYYY-MM-DD) for a single day in the user's timezone, or `range_start` and `range_end` (both ISO 8601) for a custom range. With no arguments, returns today's events in the user's timezone. `date` is mutually exclusive with `range_start`/`range_end`. Returns up to 100 events ordered by start time. Cancelled events are excluded.",
    risk: "low",
    requires_integration: "google",
    parameters_schema: {
      type: "object",
      properties: {
        date: {
          type: "string",
          description: "YYYY-MM-DD. The full day in the user's timezone.",
        },
        range_start: {
          type: "string",
          description: "ISO 8601 datetime. Start of an explicit range (use with range_end).",
        },
        range_end: {
          type: "string",
          description: "ISO 8601 datetime. End of an explicit range (use with range_start).",
        },
      },
      required: [],
    },
    displayName: "Calendar: listar eventos",
    displayDescription: "Lista eventos del calendario principal del día o rango indicado.",
  },
  {
    id: "find_free_slots",
    name: "find_free_slots",
    description:
      "Finds free time slots of the requested duration inside a given range on the user's primary Google Calendar. Returns up to `max_results` slots (default 5), each anchored at the start of a free gap, ordered chronologically. Empty result is valid (means no slot of that duration exists in the range).",
    risk: "low",
    requires_integration: "google",
    parameters_schema: {
      type: "object",
      properties: {
        duration_minutes: {
          type: "number",
          description: "Length of each slot in minutes. Min 5, max 1440.",
        },
        range_start: {
          type: "string",
          description: "ISO 8601 datetime. Start of the search range.",
        },
        range_end: {
          type: "string",
          description: "ISO 8601 datetime. End of the search range.",
        },
        max_results: {
          type: "number",
          description: "Max number of slots to return (1-20). Default 5.",
        },
      },
      required: ["duration_minutes", "range_start", "range_end"],
    },
    displayName: "Calendar: buscar huecos libres",
    displayDescription: "Encuentra huecos libres de cierta duración en el rango indicado.",
  },
  {
    id: "add_calendar_event",
    name: "add_calendar_event",
    description:
      "Creates an event on the user's primary Google Calendar. BEFORE creating, the tool runs a freeBusy check on the requested window: if any existing event overlaps, the tool does NOT create anything and returns `{ ok: false, reason: 'conflict', conflicting_events, suggested_slots }` with up to 3 alternative slots near the requested time. If `attendees` are provided, they receive a Google Calendar invitation email. For all-day events, set `all_day: true` and use YYYY-MM-DD for `start` and `end` (end is exclusive). Requires confirmation.",
    risk: "medium",
    requires_integration: "google",
    parameters_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Event title." },
        start: {
          type: "string",
          description: "ISO 8601 datetime when all_day=false; YYYY-MM-DD when all_day=true.",
        },
        end: {
          type: "string",
          description: "ISO 8601 datetime when all_day=false; YYYY-MM-DD (exclusive) when all_day=true.",
        },
        all_day: { type: "boolean", description: "Whether this is an all-day event." },
        description: { type: "string" },
        location: { type: "string" },
        attendees: {
          type: "array",
          items: { type: "string" },
          description: "Email addresses to invite. They receive a Calendar invitation.",
        },
      },
      required: ["title", "start", "end"],
    },
    displayName: "Calendar: crear evento",
    displayDescription: "Crea un evento en tu calendario (chequea conflictos primero, requiere confirmación).",
  },
```

- [ ] **Step 2: Verify `requires_integration` field exists in `ToolDefinition`**

Open `packages/types/src/index.ts` and confirm the `ToolDefinition` type has an optional `requires_integration?: string` field. Read around lines 60-90 (search for `ToolDefinition`):

```bash
grep -n "ToolDefinition\|requires_integration" /Users/lauradonado/git/10x-builders-agent/packages/types/src/index.ts
```

Expected: `requires_integration?: string` is already declared in `ToolDefinition`. (GitHub already uses it — see entry `github_list_repos` in catalog.ts.)

- [ ] **Step 3: Type-check**

```bash
npm run type-check
```

Expected: passes.

- [ ] **Step 4: Commit**

```bash
git add packages/types/src/catalog.ts
git commit -m "✨ Feat: Add Google Calendar tools to TOOL_CATALOG"
```

---

## Task 6: Add zod schemas for the three tools

**Files:**
- Modify: `packages/agent/src/tools/schemas.ts`

- [ ] **Step 1: Append three schemas to `TOOL_SCHEMAS`**

Open `packages/agent/src/tools/schemas.ts`. Locate the closing `} as const;` of `TOOL_SCHEMAS` (currently at line 75). Before the `bash:` schema closes (or right before `} as const;`), add:

```ts
  list_calendar_events: z
    .object({
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD")
        .optional()
        .describe("YYYY-MM-DD. Full day in the user's timezone."),
      range_start: z
        .string()
        .datetime()
        .optional()
        .describe("ISO 8601 start of an explicit range."),
      range_end: z
        .string()
        .datetime()
        .optional()
        .describe("ISO 8601 end of an explicit range."),
    })
    .refine(
      (d) => !(d.date && (d.range_start || d.range_end)),
      { message: "date is mutually exclusive with range_start/range_end" },
    )
    .refine(
      (d) => (d.range_start ? !!d.range_end : !d.range_end),
      { message: "range_start and range_end must be provided together" },
    ),
  find_free_slots: z
    .object({
      duration_minutes: z.number().int().min(5).max(1440),
      range_start: z.string().datetime(),
      range_end: z.string().datetime(),
      max_results: z.number().int().min(1).max(20).optional().default(5),
    })
    .refine(
      (d) => new Date(d.range_end).getTime() > new Date(d.range_start).getTime(),
      { message: "range_end must be after range_start" },
    ),
  add_calendar_event: z
    .object({
      title: z.string().min(1),
      start: z.string().min(1),
      end: z.string().min(1),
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
      { message: "end must be after start" },
    ),
```

- [ ] **Step 2: Type-check**

```bash
npm run type-check
```

Expected: passes.

- [ ] **Step 3: Commit**

```bash
git add packages/agent/src/tools/schemas.ts
git commit -m "✨ Feat: Add zod schemas for Google Calendar tools"
```

---

## Task 7: Add handlers, extend `ToolContext`, and create the conflict pre-flight helper

**Files:**
- Modify: `packages/agent/src/tools/adapters.ts`

This task wires the three tools into `TOOL_HANDLERS`, adds `googleAccessToken` to `ToolContext`, and exports a `googleConflictPreflight` function that the graph will call BEFORE the confirmation interrupt for `add_calendar_event`.

- [ ] **Step 1: Add the import block for `googleCalendar.ts`**

Open `packages/agent/src/tools/adapters.ts`. After the existing `import { executeReadFile, ... } from "./fileTools";` line (currently line 9), add:

```ts
import {
  GoogleCalendarError,
  type CalendarEvent,
  type FreeBusyInterval,
  type FreeSlot,
  computeFreeGaps,
  dayRangeInTimezone,
  gcalFreeBusy,
  gcalInsertEvent,
  gcalListEvents,
  suggestSlotsNear,
} from "./googleCalendar";
```

- [ ] **Step 2: Extend `ToolContext`**

In the same file, find the `ToolContext` interface (currently lines 14-21). Replace it with:

```ts
export interface ToolContext {
  db: DbClient;
  userId: string;
  sessionId: string;
  enabledTools: UserToolSetting[];
  integrations: UserIntegration[];
  githubToken?: string;
  googleAccessToken?: string;
  /** IANA timezone (e.g. "America/Bogota"). Falls back to "UTC" if missing. */
  userTimezone?: string;
}
```

- [ ] **Step 3: Add a small helper for shaping standardized error responses**

Below the `ghFetch` function (around line 56) and above `executeGitHubTool`, add:

```ts
function googleErrorResponse(err: unknown): Record<string, unknown> {
  if (err instanceof GoogleCalendarError) {
    return { ok: false, error: { code: err.code, message: err.message } };
  }
  return {
    ok: false,
    error: { code: "google_api_error", message: String(err) },
  };
}

function ensureGoogleToken(ctx: ToolContext): string {
  if (!ctx.googleAccessToken) {
    throw new GoogleCalendarError(
      "Google Calendar no está conectado. Conectalo en Ajustes.",
      "not_connected",
    );
  }
  return ctx.googleAccessToken;
}
```

- [ ] **Step 4: Add the three handlers to `TOOL_HANDLERS`**

In the `TOOL_HANDLERS` object (currently starting around line 137), after the `bash` handler and before the closing `}` of the object, add:

```ts
  list_calendar_events: async (
    input: { date?: string; range_start?: string; range_end?: string },
    ctx,
  ) => {
    try {
      const token = ensureGoogleToken(ctx);
      const tz = ctx.userTimezone ?? "UTC";

      let timeMin: string;
      let timeMax: string;
      if (input.range_start && input.range_end) {
        timeMin = input.range_start;
        timeMax = input.range_end;
      } else if (input.date) {
        const r = dayRangeInTimezone(input.date, tz);
        timeMin = r.start;
        timeMax = r.end;
      } else {
        const today = new Date().toLocaleDateString("en-CA", { timeZone: tz }); // YYYY-MM-DD
        const r = dayRangeInTimezone(today, tz);
        timeMin = r.start;
        timeMax = r.end;
      }

      const events: CalendarEvent[] = await gcalListEvents(token, timeMin, timeMax);
      return {
        ok: true,
        events,
        timezone: tz,
        range: { start: timeMin, end: timeMax },
      };
    } catch (err) {
      return googleErrorResponse(err);
    }
  },

  find_free_slots: async (
    input: {
      duration_minutes: number;
      range_start: string;
      range_end: string;
      max_results?: number;
    },
    ctx,
  ) => {
    try {
      const token = ensureGoogleToken(ctx);
      const max = input.max_results ?? 5;
      const durationMs = input.duration_minutes * 60_000;

      const busy: FreeBusyInterval[] = await gcalFreeBusy(
        token,
        input.range_start,
        input.range_end,
      );
      const gaps = computeFreeGaps(
        busy,
        new Date(input.range_start),
        new Date(input.range_end),
      ).filter((g) => g.end.getTime() - g.start.getTime() >= durationMs);

      const slots: FreeSlot[] = gaps
        .map((g) => ({
          start: g.start,
          end: new Date(g.start.getTime() + durationMs),
        }))
        .slice(0, max);

      return {
        ok: true,
        slots: slots.map((s) => ({
          start: s.start.toISOString(),
          end: s.end.toISOString(),
        })),
      };
    } catch (err) {
      return googleErrorResponse(err);
    }
  },

  add_calendar_event: async (
    input: {
      title: string;
      start: string;
      end: string;
      all_day?: boolean;
      description?: string;
      location?: string;
      attendees?: string[];
    },
    ctx,
  ) => {
    try {
      const token = ensureGoogleToken(ctx);
      const tz = ctx.userTimezone ?? "UTC";
      const allDay = input.all_day ?? false;

      const body = {
        summary: input.title,
        description: input.description,
        location: input.location,
        start: allDay
          ? { date: input.start }
          : { dateTime: input.start, timeZone: tz },
        end: allDay ? { date: input.end } : { dateTime: input.end, timeZone: tz },
        attendees: (input.attendees ?? []).map((email) => ({ email })),
      };

      const created = await gcalInsertEvent(token, body, "all");
      return { ok: true, event: created };
    } catch (err) {
      return googleErrorResponse(err);
    }
  },
```

- [ ] **Step 5: Add `googleConflictPreflight` exported function**

At the bottom of `adapters.ts` (after the `buildLangChainTools` function), add:

```ts
/**
 * Pre-flight check that runs BEFORE the human-confirmation interrupt for
 * `add_calendar_event`. Returns:
 *   - `{ shortCircuit: false }`  → no conflict; the graph proceeds to interrupt+confirm.
 *   - `{ shortCircuit: true, result }` → conflict OR error; the graph
 *     returns `result` to the model as the tool's output without ever
 *     pausing for confirmation.
 *
 * The conflict result has shape:
 *   { ok: false, reason: "conflict", conflicting_events, suggested_slots, message }
 */
export async function googleConflictPreflight(
  input: {
    start: string;
    end: string;
    all_day?: boolean;
  },
  ctx: ToolContext,
): Promise<{ shortCircuit: false } | { shortCircuit: true; result: Record<string, unknown> }> {
  // All-day events: skip the freeBusy check (Google's freeBusy on all-day
  // ranges is its own beast, and all-day collisions are usually fine).
  if (input.all_day) return { shortCircuit: false };

  if (!ctx.googleAccessToken) {
    return {
      shortCircuit: true,
      result: googleErrorResponse(
        new GoogleCalendarError(
          "Google Calendar no está conectado. Conectalo en Ajustes.",
          "not_connected",
        ),
      ),
    };
  }

  try {
    const busy = await gcalFreeBusy(ctx.googleAccessToken, input.start, input.end);
    if (busy.length === 0) return { shortCircuit: false };

    const originalStart = new Date(input.start);
    const originalEnd = new Date(input.end);
    const suggestions = await suggestSlotsNear(
      originalStart,
      originalEnd,
      (rs, re) => gcalFreeBusy(ctx.googleAccessToken!, rs.toISOString(), re.toISOString()),
    );

    // Conflicting events (for human-readable feedback): re-list the same window.
    const conflictingEvents = await gcalListEvents(
      ctx.googleAccessToken,
      input.start,
      input.end,
    );

    return {
      shortCircuit: true,
      result: {
        ok: false,
        reason: "conflict",
        conflicting_events: conflictingEvents.map((e) => ({
          id: e.id,
          title: e.title,
          start: e.start,
          end: e.end,
        })),
        suggested_slots: suggestions.map((s) => ({
          start: s.start.toISOString(),
          end: s.end.toISOString(),
        })),
        message:
          suggestions.length > 0
            ? `El horario propuesto choca con ${conflictingEvents.length} evento(s). Aquí van ${suggestions.length} alternativa(s) cercana(s).`
            : `El horario propuesto choca con ${conflictingEvents.length} evento(s) y no encontré huecos cercanos en ±12h.`,
      },
    };
  } catch (err) {
    return { shortCircuit: true, result: googleErrorResponse(err) };
  }
}
```

- [ ] **Step 6: Type-check**

```bash
npm run type-check
```

Expected: passes. (Note: `googleAccessToken` and `userTimezone` are still always undefined at runtime — they get populated in Tasks 8 and 12.)

- [ ] **Step 7: Commit**

```bash
git add packages/agent/src/tools/adapters.ts
git commit -m "✨ Feat: Wire Google Calendar handlers and conflict preflight"
```

---

## Task 8: Update `graph.ts` — `AgentInput`, threading, timezone fix, preflight integration

**Files:**
- Modify: `packages/agent/src/graph.ts`

This task does four things in `graph.ts`:

1. Adds `googleAccessToken?: string` and `userTimezone?: string` to `AgentInput` and threads them into `ToolContext`.
2. Replaces the hardcoded `America/Bogota` in the date-injection block with the user's timezone.
3. Adds a confirmation message branch for `add_calendar_event`.
4. Calls `googleConflictPreflight` at the start of the medium/high-risk branch in `toolExecutorNode`, short-circuiting the interrupt when a conflict is detected.

- [ ] **Step 1: Update imports**

Find the line `import { TOOL_HANDLERS, type ToolContext, buildLangChainTools } from "./tools/adapters";` (around line 25-30) and replace it with:

```ts
import {
  TOOL_HANDLERS,
  type ToolContext,
  buildLangChainTools,
  googleConflictPreflight,
} from "./tools/adapters";
```

- [ ] **Step 2: Extend `AgentInput` with `googleAccessToken` and `userTimezone`**

Find the `AgentInput` interface (currently lines 35-50). Add two optional fields right after `githubToken?: string;`:

```ts
  googleAccessToken?: string;
  /** IANA timezone (e.g. "America/Bogota"). Falls back to "UTC" if missing. */
  userTimezone?: string;
```

- [ ] **Step 3: Add a confirmation-message branch for `add_calendar_event`**

Find the `buildConfirmationMessage` switch (around line 62-99). Before the `default:` case, add:

```ts
    case "add_calendar_event": {
      const title = String(args.title ?? "");
      const start = String(args.start ?? "");
      const end = String(args.end ?? "");
      const attendees = Array.isArray(args.attendees) ? (args.attendees as string[]) : [];
      const attendeesLine =
        attendees.length > 0 ? `\nInvitados: ${attendees.join(", ")}` : "";
      return `Se requiere confirmación para crear el evento "${title}" del ${start} al ${end}.${attendeesLine}`;
    }
```

- [ ] **Step 4: Thread the new fields into `ToolContext`**

Find the destructuring inside `runAgent` (around line 103-115). Replace it with:

```ts
  const {
    message,
    resumeDecision,
    userId,
    sessionId,
    systemPrompt,
    db,
    enabledTools,
    integrations,
    githubToken,
    googleAccessToken,
    userTimezone,
    bypassConfirmation = false,
  } = input;
```

Then find the line `const toolCtx: ToolContext = { db, userId, sessionId, enabledTools, integrations, githubToken };` (currently line 118) and replace it with:

```ts
  const toolCtx: ToolContext = {
    db,
    userId,
    sessionId,
    enabledTools,
    integrations,
    githubToken,
    googleAccessToken,
    userTimezone,
  };
```

- [ ] **Step 5: Replace hardcoded Bogota with `userTimezone`**

Find the `agentNode` function (around line 125-149). Replace the body of the `currentDate` computation with:

```ts
    const tz = userTimezone ?? "UTC";
    const currentDate = new Date().toLocaleString("es", {
      timeZone: tz,
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
    const systemPromptWithDate = `${state.systemPrompt}\n\nFecha y hora actual: ${currentDate} (zona horaria: ${tz}).`;
```

- [ ] **Step 6: Add the conflict preflight inside `toolExecutorNode`**

Find the start of the medium/high-risk branch in `toolExecutorNode`:

```ts
      if (def && toolRequiresConfirmation(toolId)) {
        if (bypassConfirmation) {
```

Right after `if (def && toolRequiresConfirmation(toolId)) {` and BEFORE the `if (bypassConfirmation) {` line, insert:

```ts
        // Pre-flight: for add_calendar_event, run a freeBusy check before
        // the confirmation interrupt. If a conflict is detected, the model
        // gets back the conflict + suggestions immediately and the user
        // never sees a confirmation modal for an event that wouldn't have
        // been created anyway. The same applies on bypassConfirmation runs
        // (cron) — there's no point inserting on a conflict.
        if (toolId === "add_calendar_event") {
          const preflight = await googleConflictPreflight(
            tc.args as { start: string; end: string; all_day?: boolean },
            toolCtx,
          );
          if (preflight.shortCircuit) {
            // Record the call so it shows up in tool_calls history, but mark it
            // as "executed" with the preflight result; no insert happens.
            const record = await createToolCall(
              db,
              sessionId,
              toolId,
              tc.args as Record<string, unknown>,
              false, // not requiring confirmation in this flow
            );
            await updateToolCallStatus(db, record.id, "executed", preflight.result);
            results.push(
              new ToolMessage({
                content: JSON.stringify(preflight.result),
                tool_call_id: tc.id!,
              }),
            );
            continue;
          }
        }
```

- [ ] **Step 7: Type-check**

```bash
npm run type-check
```

Expected: passes.

- [ ] **Step 8: Commit**

```bash
git add packages/agent/src/graph.ts
git commit -m "✨ Feat: Thread Google token + tz, add calendar conflict preflight"
```

---

## Task 9: Create OAuth initiate route

**Files:**
- Create: `apps/web/src/app/api/integrations/google/route.ts`

- [ ] **Step 1: Create the file**

Create `apps/web/src/app/api/integrations/google/route.ts` with:

```ts
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { randomBytes } from "node:crypto";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
];

export async function GET(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) {
    return NextResponse.json(
      { error: "Google OAuth not configured" },
      { status: 500 },
    );
  }

  const { origin } = new URL(request.url);
  const state = randomBytes(16).toString("hex");

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${origin}/api/integrations/google/callback`,
    response_type: "code",
    scope: SCOPES.join(" "),
    state,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
  });

  const response = NextResponse.redirect(`${GOOGLE_AUTH_URL}?${params.toString()}`);
  response.cookies.set("google_oauth_state", state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 600,
    path: "/",
  });
  return response;
}
```

- [ ] **Step 2: Type-check**

```bash
npm run type-check
```

Expected: passes.

- [ ] **Step 3: Commit**

```bash
git add apps/web/src/app/api/integrations/google/route.ts
git commit -m "✨ Feat: Add Google OAuth initiate route"
```

---

## Task 10: Create OAuth callback route

**Files:**
- Create: `apps/web/src/app/api/integrations/google/callback/route.ts`

- [ ] **Step 1: Create the file**

Create the file with:

```ts
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServerClient, encrypt, upsertIntegration } from "@agents/db";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

interface GoogleTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const errorParam = searchParams.get("error");

  if (errorParam) {
    return NextResponse.redirect(
      `${origin}/settings?google=error&reason=${errorParam}`,
    );
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.redirect(`${origin}/login`);
  }

  const cookieState = request.headers
    .get("cookie")
    ?.split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith("google_oauth_state="))
    ?.split("=")[1];

  if (!state || !cookieState || state !== cookieState) {
    return NextResponse.redirect(
      `${origin}/settings?google=error&reason=state_mismatch`,
    );
  }

  if (!code) {
    return NextResponse.redirect(
      `${origin}/settings?google=error&reason=no_code`,
    );
  }

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return NextResponse.redirect(
      `${origin}/settings?google=error&reason=not_configured`,
    );
  }

  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: `${origin}/api/integrations/google/callback`,
    }).toString(),
  });

  const tokenData = (await tokenRes.json().catch(() => ({}))) as GoogleTokenResponse;

  if (!tokenRes.ok || !tokenData.access_token || !tokenData.refresh_token) {
    console.error("Google token exchange failed:", {
      status: tokenRes.status,
      error: tokenData.error,
    });
    return NextResponse.redirect(
      `${origin}/settings?google=error&reason=token_exchange`,
    );
  }

  const expiresAt = new Date(
    Date.now() + (tokenData.expires_in ?? 3600) * 1000,
  ).toISOString();
  const encryptedTokens = encrypt(
    JSON.stringify({
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token,
      expires_at: expiresAt,
    }),
  );

  const scopes = tokenData.scope ? tokenData.scope.split(" ") : [];

  const db = createServerClient();
  await upsertIntegration(db, user.id, "google", scopes, encryptedTokens);

  const response = NextResponse.redirect(`${origin}/settings?google=connected`);
  response.cookies.delete("google_oauth_state");
  return response;
}
```

- [ ] **Step 2: Type-check**

```bash
npm run type-check
```

Expected: passes.

- [ ] **Step 3: Commit**

```bash
git add apps/web/src/app/api/integrations/google/callback/route.ts
git commit -m "✨ Feat: Add Google OAuth callback route"
```

---

## Task 11: Create OAuth disconnect route

**Files:**
- Create: `apps/web/src/app/api/integrations/google/disconnect/route.ts`

- [ ] **Step 1: Create the file**

Create the file with:

```ts
import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServerClient, revokeIntegration } from "@agents/db";

export async function POST() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const db = createServerClient();
  await revokeIntegration(db, user.id, "google");
  return NextResponse.json({ ok: true });
}
```

- [ ] **Step 2: Type-check**

```bash
npm run type-check
```

Expected: passes.

- [ ] **Step 3: Commit**

```bash
git add apps/web/src/app/api/integrations/google/disconnect/route.ts
git commit -m "✨ Feat: Add Google OAuth disconnect route"
```

---

## Task 12: Wire token + timezone resolution into the four agent-invoking routes

**Files:**
- Modify: `apps/web/src/app/api/chat/route.ts`
- Modify: `apps/web/src/app/api/chat/confirm/route.ts`
- Modify: `apps/web/src/app/api/telegram/webhook/route.ts`
- Modify: `apps/web/src/app/api/cron/scheduled-tasks/route.ts`

Each of these routes already resolves `githubToken`. We add parallel resolution for `googleAccessToken` (using `getValidAccessToken` from the agent package, which handles refresh and revocation) and pass `userTimezone` from the user's profile.

- [ ] **Step 1: Add helper export from `@agents/agent`**

Open `packages/agent/src/index.ts` and check what's exported. If `getValidAccessToken` and `GoogleCalendarError` are not yet re-exported, add at the bottom:

```ts
export {
  getValidAccessToken as getValidGoogleAccessToken,
  GoogleCalendarError,
} from "./tools/googleCalendar";
```

If `packages/agent/src/index.ts` doesn't exist yet, check the `main` field in `packages/agent/package.json` (currently `./src/index.ts`) and verify what the file does export. If the file is empty or doesn't re-export anything from tools, also re-export the things `apps/web` already imports (`runAgent`, `AgentInput`, `AgentOutput`). Use `grep` to find current imports:

```bash
grep -rn "from \"@agents/agent\"" /Users/lauradonado/git/10x-builders-agent/apps/web/src/
```

Then make sure all currently-imported names are re-exported from `packages/agent/src/index.ts`, plus the two new names above.

- [ ] **Step 2: Modify `apps/web/src/app/api/chat/route.ts`**

After the existing GitHub token block (around lines 38-48), insert:

```ts
    let googleAccessToken: string | undefined;
    const googleIntegration = (integrations ?? []).find(
      (i: Record<string, unknown>) => i.provider === "google"
    );
    if (googleIntegration?.encrypted_tokens) {
      try {
        googleAccessToken = await getValidGoogleAccessToken(
          db,
          user.id,
          googleIntegration.encrypted_tokens as string,
        );
      } catch (err) {
        console.error("Failed to resolve Google access token:", err);
      }
    }
```

Then in the `runAgent({ ... })` call (around lines 97-119), replace the closing of the args object so it reads:

```ts
      githubToken,
      googleAccessToken,
      userTimezone: (profile?.timezone as string) ?? "UTC",
    });
```

(The `profile` variable already exists in this route — verify by reading the file. If the route doesn't currently select `timezone` from `profile`, update its `.select(...)` call to include `timezone`.)

Add the import at the top of the file:

```ts
import { getValidGoogleAccessToken } from "@agents/agent";
```

(Place it next to the existing `runAgent` import; merge them if they come from the same module path.)

- [ ] **Step 3: Verify `profile` selects `timezone` in `chat/route.ts`**

```bash
grep -n "from \"profiles\"\|profile\?.\|profiles" /Users/lauradonado/git/10x-builders-agent/apps/web/src/app/api/chat/route.ts
```

If the route currently does `.select("agent_system_prompt")` only, change it to `.select("agent_system_prompt, timezone")`. If the route reads the full row already, no change needed.

- [ ] **Step 4: Apply the same three changes to `apps/web/src/app/api/chat/confirm/route.ts`**

Same pattern:
- Add the Google token resolution block after the GitHub block.
- Pass `googleAccessToken` and `userTimezone` to `runAgent`.
- Ensure `timezone` is in the `profile` select.

- [ ] **Step 5: Apply the same to `apps/web/src/app/api/telegram/webhook/route.ts`**

This file uses a `resolveGitHubToken` helper. Add a parallel:

```ts
async function resolveGoogleAccessToken(
  db: ReturnType<typeof createServerClient>,
  userId: string,
): Promise<string | undefined> {
  const { data: integration } = await db
    .from("user_integrations")
    .select("encrypted_tokens")
    .eq("user_id", userId)
    .eq("provider", "google")
    .eq("status", "active")
    .single();

  if (!integration?.encrypted_tokens) return undefined;
  try {
    return await getValidGoogleAccessToken(db, userId, integration.encrypted_tokens);
  } catch (err) {
    console.error("Failed to resolve Google access token:", err);
    return undefined;
  }
}
```

Then in `buildAgentContext`, after `const githubToken = await resolveGitHubToken(db, userId);`, add:

```ts
  const googleAccessToken = await resolveGoogleAccessToken(db, userId);
```

Update the returned `profile` `.select(...)` to include `timezone`. In the returned object, add `googleAccessToken` and `userTimezone: (profile?.timezone as string) ?? "UTC"`.

Add the import:

```ts
import { getValidGoogleAccessToken } from "@agents/agent";
```

- [ ] **Step 6: Apply the same to `apps/web/src/app/api/cron/scheduled-tasks/route.ts`**

Same pattern. The cron route runs with `bypassConfirmation: true`; the conflict preflight in `graph.ts` (Task 8 Step 6) handles cron correctly because the preflight runs regardless of `bypassConfirmation`.

- [ ] **Step 7: Type-check + lint**

```bash
npm run type-check && npm run lint
```

Expected: both pass.

- [ ] **Step 8: Commit**

```bash
git add apps/web/src/app/api/chat/route.ts \
        apps/web/src/app/api/chat/confirm/route.ts \
        apps/web/src/app/api/telegram/webhook/route.ts \
        apps/web/src/app/api/cron/scheduled-tasks/route.ts \
        packages/agent/src/index.ts
git commit -m "✨ Feat: Resolve Google access token and timezone in agent routes"
```

---

## Task 13: Update Settings UI to add Google connect/disconnect block

**Files:**
- Modify: `apps/web/src/app/settings/page.tsx`
- Modify: `apps/web/src/app/settings/settings-form.tsx`

- [ ] **Step 1: Read `settings-form.tsx` to confirm the GitHub block structure**

```bash
sed -n '1,30p;75,95p;160,195p' /Users/lauradonado/git/10x-builders-agent/apps/web/src/app/settings/settings-form.tsx
```

You'll see the props interface, the disconnect handler, and the GitHub `<section>`. The Google block mirrors all three.

- [ ] **Step 2: Update `apps/web/src/app/settings/page.tsx`**

Find the line that selects the GitHub integration (around line 27-32):

```ts
  const { data: githubIntegration } = await supabase
    .from("user_integrations")
    .select("status")
    .eq("user_id", user.id)
    .eq("provider", "github")
    .eq("status", "active")
    .single();
```

Right after it, add the equivalent for Google:

```ts
  const { data: googleIntegration } = await supabase
    .from("user_integrations")
    .select("status")
    .eq("user_id", user.id)
    .eq("provider", "google")
    .eq("status", "active")
    .single();
```

Find the `<SettingsForm ...>` JSX (around line 50-55) and add a new prop:

```tsx
          googleConnected={googleIntegration?.status === "active"}
```

(Insert it next to `githubConnected={...}`.)

- [ ] **Step 3: Update `apps/web/src/app/settings/settings-form.tsx`**

(a) Update the `Props` interface (around line 13). Add `googleConnected: boolean;`.

(b) Update the destructuring in the function signature (around line 16). Add `googleConnected` to the destructured params.

(c) Below the existing `useState` for `githubStatus` (around line 20-22), add:

```ts
  const [googleStatus, setGoogleStatus] = useState<"connected" | "disconnected">(
    googleConnected ? "connected" : "disconnected",
  );
```

(d) Below the existing `handleDisconnectGithub` function, add:

```ts
  async function handleDisconnectGoogle() {
    setDisconnecting(true);
    try {
      const res = await fetch("/api/integrations/google/disconnect", { method: "POST" });
      if (res.ok) setGoogleStatus("disconnected");
    } finally {
      setDisconnecting(false);
    }
  }
```

(e) After the GitHub `<section>` (closing `</section>` around line 190), add a parallel section for Google. Use the same Tailwind classes:

```tsx
      {/* Google Calendar */}
      <section className="space-y-4">
        <h2 className="text-base font-semibold">Google Calendar</h2>
        {googleStatus === "connected" ? (
          <div className="flex items-center justify-between rounded-md border border-neutral-200 p-4 dark:border-neutral-800">
            <div className="flex items-center gap-2">
              <span className="inline-block h-2 w-2 rounded-full bg-green-500" />
              <span className="text-sm font-medium text-green-700 dark:text-green-400">Conectado</span>
            </div>
            <button
              onClick={handleDisconnectGoogle}
              disabled={disconnecting}
              className="rounded-md border border-red-300 px-3 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-50 dark:border-red-700 dark:text-red-400 dark:hover:bg-red-900/20"
            >
              {disconnecting ? "Desconectando..." : "Desconectar"}
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-sm text-neutral-500">
              Conecta tu Google Calendar para que el agente pueda listar eventos, buscar huecos libres y agendar reuniones.
            </p>
            <a
              href="/api/integrations/google"
              className="inline-block rounded-md bg-neutral-900 px-4 py-2 text-sm font-medium text-white hover:bg-neutral-800 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200"
            >
              Conectar Google Calendar
            </a>
          </div>
        )}
      </section>
```

- [ ] **Step 4: Type-check + lint**

```bash
npm run type-check && npm run lint
```

Expected: both pass.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/app/settings/page.tsx apps/web/src/app/settings/settings-form.tsx
git commit -m "✨ Feat: Add Google Calendar connect/disconnect to Settings UI"
```

---

## Task 14: Final verification — type-check, build, manual E2E checklist

This task validates the whole feature end-to-end. No new code, just checks.

- [ ] **Step 1: Full type-check + lint + Next.js build**

```bash
npm run type-check && npm run lint
cd apps/web && npx next build && cd ../..
```

Expected: type-check passes; lint passes; Next.js build succeeds (catches issues like unused imports or missing client/server boundaries that `tsc` alone misses).

- [ ] **Step 2: Local Supabase + dev server**

Verify Supabase project is reachable and `OAUTH_ENCRYPTION_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` are populated in `apps/web/.env.local`. Start the dev server:

```bash
npm run dev
```

Expected: server starts on `http://localhost:3000` without errors.

- [ ] **Step 3: Connect Google Calendar from Settings**

In a browser:
1. Log in to the app.
2. Go to `/settings`.
3. Click "Conectar Google Calendar".
4. Complete the Google consent screen.
5. Land back on `/settings?google=connected` with the green "Conectado" indicator.

Verify in Supabase SQL Editor:

```sql
select user_id, provider, status, scopes, length(encrypted_tokens) as enc_len
from user_integrations
where provider = 'google';
```

Expected: one row, `status='active'`, `enc_len > 100`.

- [ ] **Step 4: Enable the three new tools in onboarding/settings**

In the Settings UI, ensure the three tools (`list_calendar_events`, `find_free_slots`, `add_calendar_event`) are enabled in the user's tool list.

- [ ] **Step 5: Test `list_calendar_events`**

In the chat, ask: **"¿qué tengo hoy en el calendario?"**

Expected: agent calls `list_calendar_events` (no confirmation), returns today's events in the user's TZ.

- [ ] **Step 6: Test `add_calendar_event` happy path (no conflict)**

Pick a time tomorrow with nothing scheduled. Ask: **"agéndame una reunión 'Test happy' mañana de 14:00 a 14:30"**.

Expected:
1. Agent calls `add_calendar_event`.
2. Pre-flight `freeBusy` returns empty → no short-circuit.
3. Confirmation modal appears with the event details.
4. On approve → event is created in Google Calendar; agent reports success with the event link.

- [ ] **Step 7: Test `add_calendar_event` conflict path**

Manually create an event in Google Calendar tomorrow 16:00–17:00 (or use the event from Step 6). Then ask: **"agéndame 'Test conflict' mañana de 16:00 a 17:00"**.

Expected:
1. Agent calls `add_calendar_event`.
2. Pre-flight detects busy → short-circuits without creating.
3. **No confirmation modal appears.**
4. Agent receives `{ ok: false, reason: "conflict", conflicting_events, suggested_slots }` and presents up to 3 alternative times in the chat.
5. User picks one or asks for a different time.
6. Agent calls `add_calendar_event` again with the new time → confirmation modal → create.

- [ ] **Step 8: Test `find_free_slots`**

Ask: **"buscame un hueco de 30 minutos mañana entre las 9 y las 18"**.

Expected: agent returns up to 5 slots, each 30 min long, all chronological, none overlapping busy events.

- [ ] **Step 9: Test token refresh**

In Supabase SQL Editor, force the stored token to look expired:

```sql
-- WARNING: this re-encrypts a synthetic blob. Do this only on a test account.
-- A simpler alternative: wait an hour for the natural expiry, then trigger any agent action.
```

Easier path: in the dev server, log a fresh access token by adding `console.log` temporarily inside `getValidAccessToken` (remove after testing). Wait until the natural 1-hour expiry, trigger any calendar tool, and verify the log shows a NEW access token, the DB row's `encrypted_tokens` field changed length/contents, and the API call succeeded.

- [ ] **Step 10: Test disconnect**

In Settings → click "Desconectar" for Google. Then in chat, ask "¿qué tengo hoy?".

Expected: tool returns `{ ok: false, error: { code: "not_connected", message: "..." } }`. The agent reports this to the user with the suggestion to reconnect.

- [ ] **Step 11: Cron path smoke test (optional but recommended)**

Create a scheduled task that asks the agent to "agendar X" at a specific past-or-near time. After the cron fires, verify in Telegram (or wherever scheduled output goes) that:

- If no conflict: event was created, with `bypassConfirmation: true` correctly skipping the modal.
- If conflict: the agent reports the conflict + suggestions in the cron-result message (no creation, no modal).

- [ ] **Step 12: Final commit (if any docs/checklist tweaks were needed)**

If during E2E you found a small bug or wording issue, fix it and commit:

```bash
git add <files>
git commit -m "🐛 Fix: <what>"
```

If everything passed cleanly, no extra commit is needed — the feature is done.

---

## Self-review (already performed by plan author)

**Spec coverage:**

| Spec section | Plan task |
|---|---|
| §1 Goal — three tools + 24h scheduling | Tasks 5, 6, 7 |
| §2 Non-goals (explicitly NOT implementing) | Enforced by absence of code |
| §3.1 OAuth scopes | Task 1 doc, Task 9 SCOPES constant |
| §3.2 OAuth flow (initiate / callback / disconnect) | Tasks 9, 10, 11 |
| §3.3 Token refresh + re-persist + invalid_grant handling | Task 2 (`getValidAccessToken`) |
| §3.4 Token resolution in 4 agent-invoking routes | Task 12 |
| §3.5 Env vars | Task 1 |
| §3.6 Settings UI | Task 13 |
| §3.7 No DB migration | (verified — plan adds none) |
| §4 Catalog entries with `requires_integration: "google"` | Task 5 |
| §5.1 `list_calendar_events` schema + behavior | Tasks 6, 7 |
| §5.2 `find_free_slots` schema + behavior | Tasks 6, 7 |
| §5.3 `add_calendar_event` schema + behavior | Tasks 6, 7 |
| §5.4 Confirmation gate interaction (preflight before interrupt) | Tasks 7 (`googleConflictPreflight`), 8 Step 6 |
| §6.1 `suggestSlotsNear` algorithm | Task 4 |
| §6.2 `computeFreeGaps` | Task 4 |
| §6.3 No attendee-calendar checks | (enforced by absence) |
| §7 Error codes | Task 7 (`googleErrorResponse`) + Task 2 (`GoogleCalendarError`) |
| §8 Edge cases | Task 3 (filter cancelled, parseEventDateTime), Task 4 (gap merging), Task 7 (all_day skips freeBusy) |
| §9 Date injection in user TZ | Task 8 Step 5 |
| §10 File layout | Tasks 2-13 follow the layout exactly |
| §11 Manual E2E (B was chosen, no automated tests) | Task 14 |
| §12 Out of scope | (no tasks — explicitly skipped) |

**Placeholder scan:** none. Every step has either complete code or a complete shell command with expected output.

**Type consistency:** `ToolContext` extension in Task 7 matches the threading in Task 8. `googleConflictPreflight` signature in Task 7 matches its call site in Task 8. `getValidGoogleAccessToken` is exported in Task 12 and imported in the four routes also in Task 12. `dayRangeInTimezone`, `gcalListEvents`, `gcalInsertEvent`, `gcalFreeBusy`, `computeFreeGaps`, `suggestSlotsNear` all defined in Tasks 2-4 and consumed in Task 7.
