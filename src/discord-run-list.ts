import * as z from "zod";
import { ensure } from "./domain.ts";

export const DISCORD_RUN_PAGE_SIZE = 5;
export const runSearchSchema = z
  .object({
    query: z.string().trim().max(200).default(""),
    date: z
      .string()
      .trim()
      .max(10)
      .default("")
      .refine((value) => {
        if (!value) return true;
        const time = Date.parse(`${value}T00:00:00Z`);
        return (
          /^\d{4}-\d{2}-\d{2}$/.test(value) &&
          Number.isFinite(time) &&
          new Date(time).toISOString().slice(0, 10) === value
        );
      }, "Use a valid date in YYYY-MM-DD format."),
    timeZone: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .default("UTC")
      .refine((value) => {
        try {
          new Intl.DateTimeFormat("en-CA", { timeZone: value }).format(0);
          return true;
        } catch {
          return false;
        }
      }, "Use UTC or an IANA time zone, such as America/New_York."),
    page: z.number().int().min(0).max(100000).default(0),
  })
  .strict();
export type RunSearch = z.infer<typeof runSearchSchema>;
export function filterRunSummaries<
  T extends { id: string; agentName: string; createdAt: string },
>(runs: readonly T[], search?: RunSearch): T[] {
  const date = search?.date
    ? new Intl.DateTimeFormat("en-CA", {
        timeZone: search.timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      })
    : undefined;
  return runs
    .filter((run) => {
      const match =
        !search?.query ||
        `${run.agentName} ${run.id}`
          .toLowerCase()
          .includes(search.query.toLowerCase());
      const time = Date.parse(run.createdAt);
      return (
        match &&
        (!date || (Number.isFinite(time) && date.format(time) === search!.date))
      );
    })
    .sort(
      (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0),
    );
}
export function runSearchPageCommand(
  content: string | undefined,
  page: string | undefined,
) {
  const query = content?.startsWith("runs-search ")
    ? content.slice("runs-search ".length)
    : undefined;
  ensure(query !== undefined, "This search expired. Use Find a run again.");
  const parsed = runSearchSchema.parse(JSON.parse(query));
  return `runs-search ${JSON.stringify({ ...parsed, page: z.coerce.number().int().min(0).max(100000).parse(page) })}`;
}
