import * as z from "zod";
export const providerKeyAliasRule =
  "Start with a lowercase letter. Use lowercase letters, numbers, hyphens, or underscores.";
export const providerKeyIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,39}$/, providerKeyAliasRule)
  .refine(
    (id) => id !== "reset",
    "The alias reset is reserved. Choose another alias.",
  );
export const savedProviderKeySchema = z
  .object({
    provider: z.enum(["openai", "anthropic", "google"]),
    id: providerKeyIdSchema,
    name: z.string().trim().min(1).max(80),
    apiKey: z.string().trim().min(1).max(512).optional(),
    createOnly: z.boolean().optional(),
  })
  .strict();
export const providerKeyChoiceSchema = savedProviderKeySchema.pick({
  provider: true,
  id: true,
});

export function providerKeyAlias(name: string) {
  const slug = name
    // Fold accented letters to their base letter: "Ünïcode" becomes "unicode".
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) return "";
  const alias = (/^[a-z]/.test(slug) ? slug : "key-" + slug).slice(0, 40);
  return ["default", "reset"].includes(alias) ? alias + "-key" : alias;
}

// The alias for a new key named `name`: its suggested alias, numbered when
// another key of the same provider already uses it.
export function availableProviderKeyAlias(name: string, taken: string[]) {
  const base = providerKeyAlias(name) || "key";
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n++) {
    const alias = `${base.slice(0, 39 - String(n).length)}-${n}`;
    if (!taken.includes(alias)) return alias;
  }
}
