import { modelInput } from "./model-input.ts";
import * as z from "zod";
import { PROVIDERS, modelProvider } from "./models.ts";
import type { ProviderId } from "./models.ts";

export const discordModelSelectionSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("selected"), model: modelInput }).strict(),
  z
    .object({
      state: z.literal("needs-model"),
      provider: z.enum(Object.keys(PROVIDERS) as [ProviderId, ...ProviderId[]]),
    })
    .strict(),
]);
export type DiscordModelSelection = z.infer<typeof discordModelSelectionSchema>;

// Changing provider keeps a compatible selection; otherwise Save needs a model.
export function selectModelProvider(
  selection: DiscordModelSelection,
  provider: ProviderId,
): DiscordModelSelection {
  return selection.state === "selected" &&
    modelProvider(selection.model) === provider
    ? selection
    : { state: "needs-model", provider };
}
