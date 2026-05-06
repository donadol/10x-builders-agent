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
    if (res.status === 401) {
      throw new GoogleCalendarError(
        "Access token rejected by Google",
        "integration_revoked",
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
      const { error: revokeErr } = await db
        .from("user_integrations")
        .update({ status: "revoked" })
        .eq("user_id", userId)
        .eq("provider", "google");
      if (revokeErr) {
        console.error("Failed to mark Google integration revoked:", revokeErr);
      }
    }
    throw err;
  }

  const updated: GoogleTokens = {
    access_token: refreshed.access_token,
    // Google may or may not return a new refresh_token on refresh; keep the old one if absent.
    refresh_token: refreshed.refresh_token ?? tokens.refresh_token,
    expires_at: new Date(now + refreshed.expires_in * 1000).toISOString(),
  };

  const { error: persistErr } = await db
    .from("user_integrations")
    .update({ encrypted_tokens: encrypt(JSON.stringify(updated)) })
    .eq("user_id", userId)
    .eq("provider", "google");
  if (persistErr) {
    throw new GoogleCalendarError(
      "Failed to persist refreshed Google tokens",
      "token_refresh_failed",
      persistErr,
    );
  }

  return updated.access_token;
}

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
  let cursor: Date = new Date(rangeStart);
  for (const m of merged) {
    if (m.start.getTime() > cursor.getTime()) {
      gaps.push({ start: cursor, end: new Date(m.start) });
    }
    cursor = new Date(m.end);
  }
  if (cursor.getTime() < rangeEnd.getTime()) {
    gaps.push({ start: cursor, end: new Date(rangeEnd) });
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
    if (top.length >= 3 || offsetHours === 12) return top;
  }

  return [];
}

/**
 * Formats a Date as a full ISO 8601 string with the given IANA timezone's offset
 * (e.g. "2026-05-06T12:00:00-05:00") instead of UTC `Z`. Use this when emitting
 * timestamps to the LLM so the wall-clock hour matches what the user expects in
 * their local timezone — `toISOString()` returns UTC and is unreliable when the
 * model translates back to local time without applying the offset.
 */
export function formatIsoInTimezone(date: Date, timezone: string): string {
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
  const parts = dtf.formatToParts(date);
  const lookup: Record<string, string> = {};
  for (const p of parts) lookup[p.type] = p.value;
  const hour = lookup.hour === "24" ? "00" : lookup.hour;

  const offsetMs = tzOffsetMs(timezone, date);
  const offsetMinutes = Math.round(offsetMs / 60_000);
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMinutes);
  const offH = String(Math.floor(absMin / 60)).padStart(2, "0");
  const offM = String(absMin % 60).padStart(2, "0");

  return `${lookup.year}-${lookup.month}-${lookup.day}T${hour}:${lookup.minute}:${lookup.second}${sign}${offH}:${offM}`;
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
