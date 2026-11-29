import { z } from "zod";
export const providerKeyIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/);
export const savedProviderKeySchema = z
  .object({
    provider: z.enum(["openai", "anthropic", "google"]),
    id: providerKeyIdSchema,
    name: z.string().trim().min(1).max(80),
    apiKey: z.string().trim().min(1).max(512).optional(),
  })
  .strict();
export const providerKeyChoiceSchema = savedProviderKeySchema.pick({
  provider: true,
  id: true,
});
