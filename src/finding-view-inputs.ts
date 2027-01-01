import * as z from "zod";
import { validFindingDates } from "./finding-dates.ts";
import { findingQueueQueryBaseSchema } from "./finding-query.ts";

export const findingViewQuerySchema = findingQueueQueryBaseSchema
  .omit({
    workspaceOwner: true,
    page: true,
    pageSize: true,
    includeClosed: true,
    site: true,
  })
  .extend({
    repositoryIds: z.string().optional(),
    snooze: z.enum(["active", "snoozed", "all"]).optional(),
  })
  .strict()
  .refine(validFindingDates, "Choose a valid created date range.")
  .refine(
    (query) => !query.feedStatus || !query.snooze || query.snooze === "active",
    "Reviewed and needs-review views use active findings.",
  );
export type FindingViewQuery = z.infer<typeof findingViewQuerySchema>;
export const findingViewWorkspaceSchema = z
  .object({ workspaceOwner: z.string().max(200).optional() })
  .strict();
export const findingViewInputSchema = findingViewWorkspaceSchema.extend({
  name: z.string().trim().min(1).max(80),
  query: findingViewQuerySchema,
});
export type FindingView = { id: string; name: string; query: FindingViewQuery };

// The link contains filters, never a view ID or an access grant. Each recipient's
// membership is checked by the existing finding search handler.
export function findingViewHash(
  query: FindingViewQuery,
  workspaceOwner: string,
) {
  const parsed = findingViewQuerySchema.parse(query);
  const params = new URLSearchParams({ workspaceOwner });
  for (const [key, value] of Object.entries(parsed))
    if (
      value !== undefined &&
      (value !== "" || key === "assigneeId") &&
      value !== false
    )
      params.set(key, String(value));
  return `#findings?${params}`;
}
export function findingViewLocation(
  hash: string,
): { query: FindingViewQuery; workspaceOwner?: string } | undefined {
  if (!hash.startsWith("#findings?")) return;
  const params = new URLSearchParams(hash.slice("#findings?".length));
  const raw: Record<string, unknown> = {};
  for (const [key, value] of params) {
    if (key === "workspaceOwner") continue;
    if (
      [
        "includeClosed",
        "unreadOnly",
        "actionableOnly",
        "assignedToMe",
      ].includes(key)
    ) {
      if (!["true", "false"].includes(value))
        throw new Error("This finding view link has invalid filters.");
      raw[key] = value === "true";
    } else raw[key] = value;
  }
  const result = findingViewQuerySchema.safeParse(raw);
  if (!result.success)
    throw new Error("This finding view link has invalid filters.");
  const workspace = findingViewWorkspaceSchema.parse({
    workspaceOwner: params.get("workspaceOwner") ?? undefined,
  });
  return { query: result.data, ...workspace };
}
