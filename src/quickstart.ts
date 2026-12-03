import { z } from "zod";
import { ensure, projectSchema, agentDraftSchema } from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { requireBillingCard } from "./billing.ts";
export const quickstartInput = z
  .object({ prompt: z.string().trim().min(8).max(11500) })
  .strict();

export function referenceUrls(prompt: string) {
  return [
    ...new Set(
      (prompt.match(/https?:\/\/[^\s<>"']+/g) || [])
        .map((value) => value.replace(/[.,;!?)}\]]+$/, ""))
        .filter((value) => {
          try {
            const url = new URL(value);
            return (
              ["http:", "https:"].includes(url.protocol) &&
              !url.username &&
              !url.password
            );
          } catch {
            return false;
          }
        }),
    ),
  ].slice(0, 5);
}

export async function planQuickstart(store: PostgresStore, input: unknown) {
  const { prompt } = quickstartInput.parse(input);
  await requireBillingCard(store);
  const references = referenceUrls(prompt);
  ensure(
    references.length,
    "Include the URL of the app or software documentation to test.",
  );
  const project = projectSchema.parse({ origin: references[0], references });
  const agent = agentDraftSchema.parse({
    // Name a new agent after its site; the review step lets people rename it.
    name: new URL(project.origin).host,
    ...(prompt === references[0] ? {} : { task: prompt }),
    mode: "first",
    maxFindings: 1,
  });
  return { prompt, project, agent };
}
