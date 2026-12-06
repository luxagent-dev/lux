import * as z from "zod";
import { workspaceRoles } from "./workspace-roles.ts";
export const directoryInput = z
  .object({
    enabled: z.boolean(),
    roles: z
      .record(
        z.string().regex(/^org:[a-z0-9_-]{1,80}$/),
        z.enum(workspaceRoles),
      )
      .refine(
        (roles) => Object.keys(roles).length <= 20,
        "Use at most 20 role mappings.",
      ),
  })
  .strict();
export const directorySyncInput = z
  .object({ offset: z.number().int().min(0).max(10000).default(0) })
  .strict();
export const defaultDirectoryRoles = {
  "org:admin": "admin",
  "org:member": "viewer",
} as const;
