import * as z from "zod";

export const githubFixesPage = z.object({
  kind: z.enum(["agent", "finding", "project"]),
  id: z.string().uuid(),
});

export function fixesPageFromQuery(query: URLSearchParams) {
  return githubFixesPage.safeParse({
    kind: query.get("fixesFrom"),
    id: query.get("fixesId"),
  }).data;
}

export function fixesDestination(page: z.infer<typeof githubFixesPage>) {
  return page.kind === "project"
    ? {
        search: "?github=fixes&fixProjectId=" + page.id,
        hash: "workspace/general",
      }
    : { search: "?github=fixes", hash: page.kind + "/" + page.id };
}

// Only fixed dashboard pages and validated record IDs may be return targets.
export function githubPage(target?: string | null) {
  if (target === "connections")
    return "workspace/connections?detail=deployments";
  if (target === "first-findings") return "findings";
  if (target === "first-agents") return "agents";

  const match = /^(issues|access|fixes)-(.+)$/.exec(target ?? "");
  if (!match || !z.uuid().safeParse(match[2]).success) return;
  return (
    (match[1] === "issues"
      ? "workspace/issue-tracking?detail="
      : match[1] === "access"
        ? "agent/"
        : "workspace/automatic-fixes?detail=") + match[2]
  );
}
