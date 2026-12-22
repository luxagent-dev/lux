import type { ProjectInput } from "./domain.ts";

// The revision covers only editable fields, so a new finding on the project
// does not invalidate an open edit.
export function projectRevision(project: ProjectInput) {
  const text = JSON.stringify([
    project.name,
    project.origin,
    project.notes,
    project.references,
    project.allowLocal,
    project.mcps,
    project.testAccount ?? "shared",
    project.sourceRepository ?? null,
  ]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++)
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `"${hash.toString(16).padStart(8, "0")}${text.length.toString(16)}"`;
}
