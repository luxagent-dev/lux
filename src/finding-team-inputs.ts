import * as z from "zod";
export const findingTeamInviteSchema = z
  .object({
    email: z.string().trim().email().max(320),
    role: z.enum(["admin", "member"]).default("member"),
  })
  .strict();
export const findingTeamInviteAcceptSchema = z
  .object({ token: z.string().min(20).max(200) })
  .strict();
