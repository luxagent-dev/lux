import * as z from "zod";
export const workspaceSsoInput = z.object({ required: z.boolean() }).strict();
export const ssoRecoveryInput = z
  .object({
    workspace: z.string().regex(/^workspace:[a-f0-9-]{36}$/),
    reason: z.string().trim().min(10).max(1000),
  })
  .strict();
export const ssoBindingInput = ssoRecoveryInput.extend({
  organizationId: z.string().regex(/^org_[A-Za-z0-9_-]+$/),
  connectionId: z.string().regex(/^ent_[A-Za-z0-9_-]+$/),
});

export const ssoSessionRevocationInput = z.object({}).strict();
