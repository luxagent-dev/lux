import { allowanceChangeSchema } from "./allowance-inputs.ts";
import * as z from "zod";
export const projectLimitsInput = z
  .object({
    monthlyMinutes: z.number().int().min(0).max(1000000).nullable(),
    concurrentRuns: z.number().int().min(0).max(20).nullable(),
    thresholdCents: z.number().int().min(1).max(100000000).nullable(),
  })
  .strict();
export const revisionInput = z.string().regex(/^[a-f0-9]{64}$/);
export const projectLimitsUpdateInput = projectLimitsInput.extend({
  expectedRevision: revisionInput,
});
export const billingProfileInput = z
  .object({
    companyName: z.string().trim().max(150),
    email: z.union([z.email().max(512), z.literal("")]),
    purchaseOrder: z.string().trim().max(140),
  })
  .strict();
export const billingProfileUpdateInput = billingProfileInput.extend({
  expectedRevision: revisionInput,
});
export const billingBindingInput = z
  .object({
    workspace: z.string().regex(/^workspace:[a-f0-9-]{36}$/),
    customerId: z
      .string()
      .regex(/^cus_[a-zA-Z0-9]{1,100}$/)
      .nullable(),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
export const projectUsageQuery = z
  .object({
    cursor: z.string().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();
export const invoicesQuery = z
  .object({
    cursor: z
      .string()
      .regex(/^in_[a-zA-Z0-9]{1,100}$/)
      .optional(),
  })
  .strict();
export type ProjectLimits = z.infer<typeof projectLimitsInput>;
export type BillingProfile = z.infer<typeof billingProfileInput>;
export type ProjectUsage = {
  editable: boolean;
  projectId: string;
  name: string;
  usedMinutes: number;
  reservedMinutes: number;
  activeRuns: number;
  estimatedMicros: number;
  incomplete: boolean;
  limits: ProjectLimits;
  revision: string;
  alertedMonth: string | null;
};
export type BillingProfileView = BillingProfile & {
  connected: boolean;
  revision: string;
};
export type WorkspaceUsage = {
  month: string;
  projects: ProjectUsage[];
  nextCursor: string | null;
};
export type WorkspaceInvoice = {
  id: string;
  number: string | null;
  status: string | null;
  currency: string;
  total: number;
  amountPaid: number;
  dueDate: number | null;
  url: string | null;
  pdf: string | null;
};
export type WorkspaceInvoices = {
  connected: boolean;
  invoices: WorkspaceInvoice[];
  nextCursor: string | null;
};

export const workspaceAllowanceInput = allowanceChangeSchema.extend({
  workspace: billingBindingInput.shape.workspace,
});
