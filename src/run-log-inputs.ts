import * as z from "zod";

export const RUN_LOG_TYPES = [
  "page",
  "network",
  "http",
  "agent",
  "report",
  "file",
  "other",
] as const;
export const RUN_LOG_STATUSES = ["2xx", "3xx", "4xx", "5xx"] as const;
export const RUN_LOG_PAGE = { default: 100, max: 200 } as const;

// A web address carries each filter as one comma-separated value. Tools send
// the same filter as a list.
const list = <T extends z.ZodType<unknown, string>>(item: T, max: number) =>
  z
    .union([z.string().max(2000), z.array(z.string().max(300)).max(max)])
    .transform((value) =>
      typeof value === "string" ? value.split(",").filter(Boolean) : value,
    )
    .pipe(z.array(item).max(max));

export const runLogQuery = z
  .object({
    search: z
      .string()
      .max(200)
      .optional()
      .describe("Text in the web address, action, target, status or summary."),
    type: list(z.enum(RUN_LOG_TYPES), RUN_LOG_TYPES.length).optional(),
    status: list(z.enum(RUN_LOG_STATUSES), RUN_LOG_STATUSES.length).optional(),
    host: list(z.string().min(1).max(255), 20).optional(),
    method: list(
      z
        .string()
        .regex(/^[A-Za-z]{1,12}$/)
        .transform((value) => value.toUpperCase()),
      10,
    ).optional(),
    findingId: z
      .string()
      .uuid()
      .optional()
      .describe("Only records this finding cites."),
    linked: z
      .union([z.boolean(), z.enum(["true", "false"])])
      .transform((value) => value === true || value === "true")
      .optional()
      .describe("Only records a finding cites."),
    cursor: z
      .string()
      .uuid()
      .optional()
      .describe("nextCursor from the previous page, with the same filters."),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(RUN_LOG_PAGE.max)
      .default(RUN_LOG_PAGE.default),
  })
  .strict();
export type RunLogQuery = z.input<typeof runLogQuery>;
export type RunLogFilter = Omit<
  z.output<typeof runLogQuery>,
  "cursor" | "limit"
>;

/** The status range a response falls in. This file is safe to load in a browser. */
export function runLogStatus(status: number | undefined) {
  if (status === undefined || status < 200 || status > 599) return undefined;
  return `${Math.floor(status / 100)}xx` as (typeof RUN_LOG_STATUSES)[number];
}
