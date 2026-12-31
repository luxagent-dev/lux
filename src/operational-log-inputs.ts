import * as z from "zod";

export const logSearchSchema = z
  .object({
    start: z.iso.datetime().optional(),
    end: z.iso.datetime().optional(),
    text: z.string().trim().max(200).optional(),
    runId: z.string().uuid().optional(),
    requestId: z
      .string()
      .regex(/^[A-Za-z0-9_:.-]{1,160}$/)
      .optional(),
    level: z.enum(["debug", "info", "warn", "error"]).optional(),
    service: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,80}$/)
      .optional(),
    environment: z
      .enum(["production", "preview", "development", "local"])
      .optional(),
    limit: z.number().int().min(1).max(200).default(100),
  })
  .strict();

// Each window has a fixed bucket size so a chart always has 60-96 buckets, and
// a cache lifetime that bounds Axiom and database work however many people look.
export const OVERVIEW_WINDOWS = {
  "15m": { minutes: 15, bucket: 15, ttl: 10 },
  "1h": { minutes: 60, bucket: 60, ttl: 15 },
  "6h": { minutes: 360, bucket: 300, ttl: 60 },
  "24h": { minutes: 1440, bucket: 900, ttl: 60 },
  "7d": { minutes: 10080, bucket: 7200, ttl: 300 },
} as const;
export type OverviewWindow = keyof typeof OVERVIEW_WINDOWS;
export const overviewQuery = z
  .object({
    window: z
      .enum(Object.keys(OVERVIEW_WINDOWS) as [OverviewWindow])
      .default("1h"),
  })
  .strict();

export const ciRunsQuery = z
  .object({ limit: z.coerce.number().int().min(1).max(500).default(200) })
  .strict();

export const operatorRunsQuery = z
  .object({
    state: z
      .enum([
        "queued",
        "running",
        "verifying",
        "pausing",
        "paused",
        "stopping",
        "stopped",
        "cleaning",
        "completed",
        "blocked",
        "failed",
      ])
      .optional(),
    owner: z
      .string()
      .regex(/^[A-Za-z0-9:_.-]{1,200}$/)
      .optional(),
    since: z.iso.datetime().optional(),
    problems: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z
      .string()
      .regex(/^\d{1,18}$/)
      .optional(),
  })
  .strict();

export const operatorAccountsQuery = z
  .object({
    step: z
      .enum([
        "needs_provider_key",
        "provider_key_rejected",
        "needs_project",
        "needs_run",
        "no_completed_run",
        "active",
      ])
      .optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
  })
  .strict();
