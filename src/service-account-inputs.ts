import * as z from "zod";
import { workspaceRoles } from "./workspace-roles.ts";
import { scopes } from "./customer-permissions.ts";

export const serviceAccountInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    role: z.enum(workspaceRoles).default("operator"),
  })
  .strict();
export const serviceTokenInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    scopes: z.array(z.enum(scopes)).min(1).max(scopes.length),
    expiresInDays: z.number().int().min(1).max(90),
    replaceTokenId: z.uuid().optional(),
  })
  .strict();
export type ServiceAccountSummary = {
  id: string;
  name: string;
  role: string;
  purpose: string | null;
  createdAt: string;
  revokedAt: string | null;
};
// Someone a service token can be traced back to, and whether they are an
// administrator now.
export type TokenCreator = {
  memberId: string;
  email: string | null;
  administrator: boolean;
};
export type ServiceTokenSummary = {
  id: string;
  name: string;
  serviceAccountId: string;
  scopes: string[];
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  creators: TokenCreator[];
  // An admin token stops when its creator is no longer an administrator.
  stopped: boolean;
};
