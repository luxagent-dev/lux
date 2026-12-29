import * as z from "zod";

// Shared by the server and the Admins page. No server imports.
export const operatorRoles = ["owner", "admin", "viewer"] as const;
export type OperatorRole = (typeof operatorRoles)[number];
export const operatorRoleLabels: Record<OperatorRole, string> = {
  owner: "Owner",
  admin: "Admin",
  viewer: "Viewer",
};

const email = z.email().trim().toLowerCase().max(320);
const reason = z.string().trim().min(1).max(1000);

export const operatorMatchSchema = z.object({ email }).strict();
export const operatorChangeSchema = z
  .object({
    role: z.enum(operatorRoles),
    reason,
    // Needed to add someone. The address must belong to the account in the path.
    email: email.optional(),
    // Makes this person an owner and the caller an admin in one step.
    transfer: z.boolean().default(false),
  })
  .strict()
  .refine((input) => !input.transfer || input.role === "owner", {
    message: "Transfer ownership with the owner role.",
    path: ["transfer"],
  });
export const operatorRemovalSchema = z.object({ reason }).strict();
