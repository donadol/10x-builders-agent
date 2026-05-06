import { z } from "zod";

export const TOOL_SCHEMAS = {
  get_user_preferences: z.object({}),
  list_enabled_tools: z.object({}),
  github_list_repos: z.object({
    per_page: z.number().max(30).optional().default(10),
  }),
  github_list_issues: z.object({
    owner: z.string(),
    repo: z.string(),
    state: z.enum(["open", "closed", "all"]).optional().default("open"),
  }),
  github_create_issue: z.object({
    owner: z.string(),
    repo: z.string(),
    title: z.string(),
    body: z.string().optional().default(""),
  }),
  github_create_repo: z.object({
    name: z.string(),
    description: z.string().optional().default(""),
    isPrivate: z.boolean().optional().default(false),
  }),
  read_file: z.object({
    path: z.string().describe("Absolute path or path relative to the server process working directory."),
    offset: z.number().int().min(1).optional().describe("1-based line number to start reading from. Defaults to 1."),
    limit: z.number().int().min(1).optional().describe("Maximum number of lines to return starting at offset."),
  }),
  write_file: z.object({
    path: z.string().describe("Absolute path or path relative to the server process working directory. The file must NOT exist yet."),
    content: z.string().max(500_000).describe("Full UTF-8 content to write into the new file."),
  }),
  edit_file: z.object({
    path: z.string().describe("Absolute path or path relative to the server process working directory. The file must already exist."),
    old_string: z.string().describe("Literal substring to find. Must appear exactly once in the file."),
    new_string: z.string().describe("Literal string that replaces the single occurrence of old_string."),
  }),
  bash: z.object({
    terminal: z.string().describe("Terminal identifier for correlation and logging"),
    prompt: z.string().max(4096).describe("Bash command to execute"),
  }),
  schedule_task: z
    .object({
      prompt: z.string().min(1).describe("The instruction the agent will run when the task fires."),
      schedule_type: z
        .enum(["one_time", "recurring"])
        .describe("Whether this is a single execution or a recurring one."),
      run_at: z
        .string()
        .optional()
        .describe("ISO 8601 datetime for one_time tasks (e.g. '2026-04-10T09:00:00Z')."),
      cron_expr: z
        .string()
        .optional()
        .describe(
          "5-field cron expression for recurring tasks (e.g. '0 9 * * 1' = every Monday 9 AM)."
        ),
      timezone: z
        .string()
        .optional()
        .describe("IANA timezone name (e.g. 'America/Bogota'). Defaults to user timezone."),
    })
    .refine(
      (data) => {
        if (data.schedule_type === "one_time") return !!data.run_at;
        if (data.schedule_type === "recurring") return !!data.cron_expr;
        return false;
      },
      {
        message:
          "one_time tasks require run_at; recurring tasks require cron_expr.",
      }
    ),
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
} as const;

export type ToolSchemas = typeof TOOL_SCHEMAS;
export type ToolId = keyof ToolSchemas;
