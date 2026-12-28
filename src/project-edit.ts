import { isDeepStrictEqual } from "node:util";
import {
  duplicateMcpConnectionMessage,
  ensure,
  projectAccessFields,
  requireRepositoryProject,
  savedProjectSchema,
  uniqueMcpConnectionNames,
  validateAgentProject,
} from "./domain.ts";
import { projectRepository, sameProjectOrigin } from "./repository-address.ts";
import type { Agent, ProjectInput } from "./domain.ts";
import type * as z from "zod";
import type { projectPatchSchema } from "./domain.ts";

// Applies a project edit. The caller checks the revision and, when
// accessChanged is true, that the project has no active runs.
export function editProject(
  current: ProjectInput,
  patch: z.infer<typeof projectPatchSchema>,
  others: readonly ProjectInput[],
  agents: readonly Agent[],
) {
  // Defaults a saved project lacks are not a change.
  const saved = savedProjectSchema.parse({
    name: current.name,
    origin: current.origin,
    notes: current.notes,
    references: current.references,
    allowLocal: current.allowLocal,
    testAccount: current.testAccount,
    sourceRepository: current.sourceRepository,
    mcps: current.mcps,
  });
  const next = savedProjectSchema.parse({ ...saved, ...patch });
  ensure(
    isDeepStrictEqual(saved.mcps, next.mcps) ||
      uniqueMcpConnectionNames(next.mcps),
    duplicateMcpConnectionMessage,
  );
  requireRepositoryProject(next);
  next.name ||= next.origin.slice(0, 200);
  ensure(
    !others.some((p) => sameProjectOrigin(p.origin, next.origin)),
    `A project already exists for this ${projectRepository(next) ? "repository" : "application URL"}.`,
    409,
  );
  ensure(
    !others.some((p) => p.name.toLowerCase() === next.name.toLowerCase()),
    "Another project already uses this name.",
    409,
  );
  const accessChanged = projectAccessFields.some(
    (field) => !isDeepStrictEqual(saved[field], next[field]),
  );
  if (accessChanged)
    for (const agent of agents) validateAgentProject(agent, next);
  return { next, accessChanged };
}
