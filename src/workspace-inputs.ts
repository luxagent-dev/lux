import { workspaceRoles } from "./workspace-roles.ts";
import * as z from "zod";

export const personalProfileInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    photo: z
      .string()
      .max(40000)
      .regex(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/)
      .nullable(),
  })
  .strict();
export type PersonalProfile = z.infer<typeof personalProfileInput>;
export const workspaceInput = z
  .object({ name: z.string().trim().min(1).max(100) })
  .strict();
export const workspaceInvitationInput = z
  .object({
    role: z.enum(workspaceRoles).default("operator"),
    email: z
      .email()
      .max(320)
      .transform((value) => value.toLowerCase()),
  })
  .strict();
export const workspaceRoleInput = z
  .object({ role: z.enum(workspaceRoles) })
  .strict();
export const workspaceAcceptInput = z
  .object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
  .strict();
export const workspaceTransferInput = z.object({ memberId: z.uuid() }).strict();

export type WorkspaceSummary = {
  owner: string;
  name: string;
  role: string;
  personal: boolean;
  // The workspace's name in addresses, and earlier ones that still work.
  slug: string;
  formerSlugs: string[];
};
export type WorkspaceDetails = {
  owner: string;
  name: string;
  ownerActor: string;
  ownerActive: boolean;
  directoryEnabled: boolean;
  emailsInvitations: boolean;
  // Someone without an account needs an invitation from the server owner.
  inviteesNeedAccount: boolean;
  role: string;
  permissions: string[];
  members: { id: string; actor: string; email: string | null; role: string }[];
  invitations: {
    id: string;
    email: string;
    role: string;
    expiresAt: string;
    invitedBy: string | null;
  }[];
};
export type WorkspaceInvitationPreview = {
  workspaceName: string;
  email: string;
  role: string;
  invitedBy: string | null;
  expiresAt: string;
  status: "pending" | "joined" | "accepted" | "expired";
  emailMatches: boolean;
};
