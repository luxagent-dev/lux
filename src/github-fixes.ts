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
