import * as z from "zod";
import { findingDateFields, validFindingDates } from "./finding-dates.ts";
import { findingTagSchema } from "./finding-tags.ts";

export const findingQueueQueryBaseSchema = z
  .object({
    ...findingDateFields,
    sort: z
      .enum(["default", "newest", "oldest", "severity", "priority"])
      .default("default"),
    search: z.string().trim().max(200).default(""),
    state: z.string().max(40).optional(),
    priority: z.enum(["urgent", "high", "normal", "low"]).optional(),
    severity: z.enum(["low", "medium", "high", "critical"]).optional(),
    projectId: z.string().uuid().optional(),
    site: z.string().trim().min(1).max(300).optional(),
    assigneeId: z.string().max(200).optional(),
    tag: findingTagSchema.optional(),
    // Findings assigned to the person reading the list.
    assignedToMe: z.boolean().default(false),
    page: z.number().int().min(1).max(10000).default(1),
    pageSize: z.number().int().min(1).max(100).default(50),
    includeClosed: z.boolean().default(false),
    actionableOnly: z.boolean().default(false),
    unreadOnly: z.boolean().default(false),
    snooze: z.enum(["active", "snoozed", "all"]).default("active"),
    feedStatus: z.enum(["needs_review", "reviewed"]).optional(),
    workspaceOwner: z.string().max(200).optional(),
  })
  .strict();

export const findingQueueQuerySchema = findingQueueQueryBaseSchema
  .extend({
    selectedIds: z.array(z.string().uuid()).max(50).optional(),
  })
  .refine(validFindingDates, "Choose a valid created date range.");
