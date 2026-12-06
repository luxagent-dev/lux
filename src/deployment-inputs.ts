import * as z from "zod";

const id = z.coerce.number().int().positive().safe();
export const deploymentRuleSchema = z
  .object({
    installationId: id,
    repositoryId: id,
    repositoryName: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    agentId: z.string().uuid(),
    enabled: z.boolean().default(true),
    maxRunsPerDay: z.number().int().min(1).max(20).default(1),
  })
  .strict();
