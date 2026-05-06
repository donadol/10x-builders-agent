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
