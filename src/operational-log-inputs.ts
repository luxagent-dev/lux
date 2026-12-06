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
