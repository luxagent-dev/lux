import { groupingSchema } from "./finding-inputs.ts";
import { z } from "zod";
import {
  agentSchema,
  projectSchema,
  setupSchema,
  loginCredentialsSchema,
  continuationSchema,
} from "./domain.ts";
import { attachmentSelectionSchema } from "./finding-report.ts";
import { allowanceSchema } from "./account-allowances.ts";
import { webhookInputSchema } from "./outgoing-webhook.ts";
import { webhookMentionSchema } from "./outgoing-webhook.ts";

export const accountLimitsSchema = allowanceSchema;
export const customerTestSchema = z
  .object({ name: z.string().trim().min(1).max(100), project: projectSchema })
  .strict();
export const credentialSchema = z
  .object({ name: z.string(), value: z.string().min(1).max(12000) })
  .strict();
export const credentialNameSchema = z
  .object({ name: z.string().min(1).max(100) })
  .strict();
export const openAIKeySchema = z
  .object({ apiKey: z.string().trim().max(512) })
  .strict();
export const runControlSchema = z
  .object({
    command: z.enum(["pause", "resume", "stop", "message", "close"]),
    message: z.string().max(10000).optional(),
  })
  .strict();
const empty = z.object({}).strict();
export const customerInputSchemas: Record<string, z.ZodType> = {
  "PUT /account": accountLimitsSchema,
  "PUT /account/openai-key": openAIKeySchema,
  "PUT /account/webhook": webhookInputSchema,
  "PUT /account/webhook/mention": webhookMentionSchema,
  "POST /projects": projectSchema,
  "POST /setup": setupSchema,
  "PUT /projects/{id}/credentials": credentialSchema,
  "DELETE /projects/{id}/credentials": credentialNameSchema,
  "PUT /projects/{id}/login-credentials": loginCredentialsSchema,
  "POST /agents": agentSchema,
  "PUT /agents/{id}": agentSchema,
  "POST /agents/{id}/runs": empty,
  "POST /agents/{id}/preflight": empty,
  "POST /runs/{id}/control": runControlSchema,
  "POST /runs/{id}/continue": continuationSchema,
  "POST /findings/{id}/verify-fix": empty,
  "PUT /findings/{id}/group": groupingSchema,
  "PUT /findings/{id}/attachments": attachmentSelectionSchema,
  "POST /tests": customerTestSchema,
  "POST /tests/{id}/cleanup": empty,
};
