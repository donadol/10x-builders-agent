import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { DbClient } from "@agents/db";
import type { UserToolSetting, UserIntegration } from "@agents/types";
import { TOOL_CATALOG } from "@agents/types";
import { TOOL_SCHEMAS } from "./schemas";
import { withTracking } from "./withTracking";
import { executeBash } from "./bashExec";
import { executeReadFile, executeWriteFile, executeEditFile } from "./fileTools";
import {
  GoogleCalendarError,
  type CalendarEvent,
  type FreeBusyInterval,
  type FreeSlot,
  computeFreeGaps,
  dayRangeInTimezone,
  formatIsoInTimezone,
  gcalFreeBusy,
  gcalInsertEvent,
  gcalListEvents,
  suggestSlotsNear,
} from "./googleCalendar";

const GITHUB_API = "https://api.github.com";
const GITHUB_UA = "10x-builders-agent/1.0";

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

function isToolAvailable(toolId: string, ctx: ToolContext): boolean {
  const setting = ctx.enabledTools.find((t) => t.tool_id === toolId);
  if (!setting?.enabled) return false;

  const def = TOOL_CATALOG.find((t) => t.id === toolId);
  if (def?.requires_integration) {
    const hasIntegration = ctx.integrations.some(
      (i) => i.provider === def.requires_integration && i.status === "active"
    );
    if (!hasIntegration) return false;
  }
  return true;
}

function ghHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": GITHUB_UA,
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

async function ghFetch(token: string, path: string, init?: RequestInit) {
  const res = await fetch(`${GITHUB_API}${path}`, {
    ...init,
    headers: { ...ghHeaders(token), ...init?.headers },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`GitHub API ${res.status}: ${body}`);
  }
  return res.json();
}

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

export async function executeGitHubTool(
  toolName: string,
  args: Record<string, unknown>,
  token: string
): Promise<Record<string, unknown>> {
  switch (toolName) {
    case "github_list_repos": {
      const perPage = (args.per_page as number) || 10;
      const repos = await ghFetch(token, `/user/repos?per_page=${perPage}&sort=updated`);
      return {
        repos: (repos as Array<Record<string, unknown>>).map((r) => ({
          full_name: r.full_name,
          description: r.description,
          html_url: r.html_url,
          private: r.private,
          language: r.language,
          updated_at: r.updated_at,
        })),
      };
    }
    case "github_list_issues": {
      const state = (args.state as string) || "open";
      const issues = await ghFetch(
        token,
        `/repos/${args.owner}/${args.repo}/issues?state=${state}`
      );
      return {
        issues: (issues as Array<Record<string, unknown>>).map((i) => ({
          number: i.number,
          title: i.title,
          state: i.state,
          html_url: i.html_url,
          created_at: i.created_at,
          user: (i.user as Record<string, unknown>)?.login,
        })),
      };
    }
    case "github_create_issue": {
      const issue = await ghFetch(
        token,
        `/repos/${args.owner}/${args.repo}/issues`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: args.title, body: args.body ?? "" }),
        }
      );
      return {
        message: "Issue created",
        issue_number: (issue as Record<string, unknown>).number,
        issue_url: (issue as Record<string, unknown>).html_url,
      };
    }
    case "github_create_repo": {
      const repo = await ghFetch(token, "/user/repos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: args.name,
          description: args.description ?? "",
          private: args.isPrivate ?? false,
        }),
      });
      return {
        message: "Repository created",
        full_name: (repo as Record<string, unknown>).full_name,
        html_url: (repo as Record<string, unknown>).html_url,
      };
    }
    default:
      throw new Error(`Unknown GitHub tool: ${toolName}`);
  }
}

type ToolHandlers = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [K in string]: (input: any, ctx: ToolContext) => Promise<Record<string, unknown>>;
};

export const TOOL_HANDLERS: ToolHandlers = {
  get_user_preferences: async (_input, ctx) => {
    const { getProfile } = await import("@agents/db");
    const profile = await getProfile(ctx.db, ctx.userId);
    return {
      name: profile.name,
      timezone: profile.timezone,
      language: profile.language,
      agent_name: profile.agent_name,
    };
  },

  list_enabled_tools: async (_input, ctx) => {
    const enabled = ctx.enabledTools.filter((t) => t.enabled).map((t) => t.tool_id);
    return { enabled };
  },

  github_list_repos: async (input, ctx) =>
    executeGitHubTool("github_list_repos", input, ctx.githubToken!),

  github_list_issues: async (input, ctx) =>
    executeGitHubTool("github_list_issues", input, ctx.githubToken!),

  github_create_issue: async (input, ctx) =>
    executeGitHubTool("github_create_issue", input, ctx.githubToken!),

  github_create_repo: async (input, ctx) =>
    executeGitHubTool("github_create_repo", input, ctx.githubToken!),

  read_file: async (input: { path: string; offset?: number; limit?: number }) => {
    const result = await executeReadFile(input);
    return result as unknown as Record<string, unknown>;
  },

  write_file: async (input: { path: string; content: string }) => {
    const result = await executeWriteFile(input);
    return result as unknown as Record<string, unknown>;
  },

  edit_file: async (input: { path: string; old_string: string; new_string: string }) => {
    const result = await executeEditFile(input);
    return result as unknown as Record<string, unknown>;
  },

  bash: async (input: { terminal: string; prompt: string }) => {
    const result = await executeBash(input.terminal, input.prompt);
    return result as unknown as Record<string, unknown>;
  },

  schedule_task: async (
    input: {
      prompt: string;
      schedule_type: "one_time" | "recurring";
      run_at?: string;
      cron_expr?: string;
      timezone?: string;
    },
    ctx: ToolContext
  ) => {
    const { Cron } = await import("croner");
    const { createScheduledTask } = await import("@agents/db");
    const { getProfile } = await import("@agents/db");

    const profile = await getProfile(ctx.db, ctx.userId);
    const tz = input.timezone ?? profile.timezone ?? "UTC";

    let nextRunAt: string;

    if (input.schedule_type === "one_time") {
      if (!input.run_at) throw new Error("run_at is required for one_time tasks");
      nextRunAt = new Date(input.run_at).toISOString();
    } else {
      if (!input.cron_expr) throw new Error("cron_expr is required for recurring tasks");
      const job = new Cron(input.cron_expr, { timezone: tz });
      const next = job.nextRun();
      if (!next) throw new Error("Could not compute next run from cron expression");
      nextRunAt = next.toISOString();
    }

    const task = await createScheduledTask(ctx.db, {
      userId: ctx.userId,
      prompt: input.prompt,
      scheduleType: input.schedule_type,
      runAt: input.run_at,
      cronExpr: input.cron_expr,
      timezone: tz,
      nextRunAt,
    });

    const readableTime = new Date(nextRunAt).toLocaleString("es", {
      timeZone: tz,
      dateStyle: "full",
      timeStyle: "short",
    });

    return {
      ok: true,
      task_id: task.id,
      schedule_type: task.schedule_type,
      next_run_at: nextRunAt,
      message:
        input.schedule_type === "one_time"
          ? `Tarea programada para el ${readableTime} (${tz}). Recibirás el resultado por Telegram.`
          : `Tarea recurrente creada con expresión "${input.cron_expr}". Próxima ejecución: ${readableTime} (${tz}).`,
    };
  },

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
        const today = new Date().toLocaleDateString("en-CA", { timeZone: tz });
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
      const tz = ctx.userTimezone ?? "UTC";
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
        timezone: tz,
        slots: slots.map((s) => ({
          start: formatIsoInTimezone(s.start, tz),
          end: formatIsoInTimezone(s.end, tz),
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
};

export function buildLangChainTools(ctx: ToolContext) {
  const tools = [];

  for (const def of TOOL_CATALOG) {
    if (!isToolAvailable(def.id, ctx)) continue;

    const schema = TOOL_SCHEMAS[def.id as keyof typeof TOOL_SCHEMAS];
    const handler = TOOL_HANDLERS[def.id];
    if (!schema || !handler) continue;

    const trackedHandler = withTracking(def.id, handler, ctx);

    tools.push(
      tool(trackedHandler, {
        name: def.name,
        description: def.description,
        schema: schema as z.ZodTypeAny,
      })
    );
  }

  return tools;
}

/**
 * Pre-flight check that runs BEFORE the human-confirmation interrupt for
 * `add_calendar_event`. Returns:
 *   - `{ shortCircuit: false }`  → no conflict; the graph proceeds to interrupt+confirm.
 *   - `{ shortCircuit: true, result }` → conflict OR error; the graph returns
 *     `result` to the model as the tool's output without ever pausing for
 *     confirmation.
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
): Promise<
  | { shortCircuit: false }
  | { shortCircuit: true; result: Record<string, unknown> }
> {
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
    const token = ctx.googleAccessToken;
    const tz = ctx.userTimezone ?? "UTC";
    const busy = await gcalFreeBusy(token, input.start, input.end);
    if (busy.length === 0) return { shortCircuit: false };

    const originalStart = new Date(input.start);
    const originalEnd = new Date(input.end);
    const suggestions = await suggestSlotsNear(
      originalStart,
      originalEnd,
      (rs, re) => gcalFreeBusy(token, rs.toISOString(), re.toISOString()),
    );

    const conflictingEvents = await gcalListEvents(token, input.start, input.end);

    return {
      shortCircuit: true,
      result: {
        ok: false,
        reason: "conflict",
        timezone: tz,
        conflicting_events: conflictingEvents.map((e) => ({
          id: e.id,
          title: e.title,
          start: e.start,
          end: e.end,
        })),
        suggested_slots: suggestions.map((s) => ({
          start: formatIsoInTimezone(s.start, tz),
          end: formatIsoInTimezone(s.end, tz),
        })),
        message:
          suggestions.length > 0
            ? `El horario propuesto choca con ${conflictingEvents.length} evento(s). Aquí van ${suggestions.length} alternativa(s) cercana(s) (timezone: ${tz}).`
            : `El horario propuesto choca con ${conflictingEvents.length} evento(s) y no encontré huecos cercanos en ±12h.`,
      },
    };
  } catch (err) {
    return { shortCircuit: true, result: googleErrorResponse(err) };
  }
}
