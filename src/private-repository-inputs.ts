import * as z from "zod";

export const privateRepositorySchema = z
  .object({
    installationId: z.number().int().positive().safe(),
    repositoryId: z.number().int().positive().safe(),
  })
  .strict();
