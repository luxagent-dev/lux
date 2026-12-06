import * as z from "zod";

export const auditQuery = z
  .object({
    cursor: z
      .string()
      .regex(/^\d{1,19}$/)
      .refine((value) => BigInt(value) <= 9223372036854775807n)
      .optional(),
    actor: z.string().trim().min(1).max(200).optional(),
    action: z.string().trim().min(1).max(200).optional(),
    direction: z.enum(["forward", "backward"]).default("forward"),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .strict();
export const auditStreamInput = z
  .object({
    url: z
      .url()
      .max(2048)
      .refine((value) => {
        const url = new URL(value);
        return (
          url.protocol === "https:" &&
          !url.username &&
          !url.password &&
          !url.hash
        );
      }, "Use an HTTPS URL without credentials or a fragment."),
    secret: z.string().min(32).max(512),
  })
  .strict();
export type AuditEvent = {
  id: string;
  owner: string;
  actor: string;
  action: string;
  resource_id: string | null;
  outcome: "succeeded" | "denied";
  resources: { kind: string; id: string; operation: string }[];
  resource_count: number;
  created_at: string;
};
