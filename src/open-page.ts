import { UserError } from "./domain.ts";
import { PostgresStore } from "./postgres.ts";
import { isPersonOwner } from "./identity.ts";
import { withWorkspaceRequest } from "./workspace-request.ts";
import { pageRecord } from "./page-records.ts";
import {
  clearConnectionResult,
  pagePath,
  type PageAddress,
  type PageKind,
} from "./page-address.ts";
import type { SignedIn } from "../app/identity.ts";

export class WorkspaceRefusal extends UserError {
  readonly owner: string;
  constructor(owner: string, error: UserError) {
    super(error.message, 403);
    this.owner = owner;
  }
}

export type OpenPage = {
  owner: string;
  slug: string;
  path: string;
  address: string;
  queue?: string;
};

// Resolve only names the person knows through their own memberships. Even
// after that, the selected company must pass the normal session and role checks.
export async function openPage(
  identity: SignedIn,
  page: PageAddress,
  by: "id" | "key" = "key",
): Promise<OpenPage | undefined> {
  const store = new PostgresStore(identity.owner);
  const person =
    page.workspace === "personal" || page.workspace === "new-workspace";
  const row = person
    ? { owner: identity.owner }
    : (
        await store.query(
          `SELECT s.owner FROM lux_workspace_slugs s WHERE s.slug=$1 AND
 (s.owner=$2 OR EXISTS (SELECT 1 FROM lux_workspace_members m JOIN lux_workspaces w USING(owner) WHERE w.deleted_at IS NULL AND m.owner=s.owner AND m.actor=$2 AND m.revoked_at IS NULL)
 OR EXISTS (SELECT 1 FROM lux_finding_team_members f WHERE f.owner=s.owner AND f.user_id=$3))`,
          [page.workspace, identity.owner, identity.personId],
        )
      ).rows[0];
  if (!row) return;
  const queue =
    isPersonOwner(row.owner) && row.owner !== identity.owner
      ? row.owner
      : undefined;
  if (queue && page.route !== "finding" && page.route !== "findings") return;
  const owner = queue ? identity.owner : row.owner;
  const request = new Request(
    "https://lux.invalid/api/" + (page.record ? "findings" : "state"),
    { headers: { "x-lux-workspace": owner } },
  );
  return withWorkspaceRequest(
    request,
    identity.owner,
    undefined,
    async () => {
      const workspace = new PostgresStore(row.owner);
      const slug = (
        await workspace.query("SELECT lux_workspace_slug($1) AS slug", [
          row.owner,
        ])
      ).rows[0].slug as string;
      const record =
        page.record &&
        (await pageRecord(workspace, page.record.kind, page.record.key, by));
      if (page.record && !record) return;
      const params = new URLSearchParams(page.query);
      params.delete("workspaceOwner");
      params.delete("mode");
      const route = page.route;
      let address = route;
      if (route === "project" || route === "findings") {
        params.set("workspaceOwner", row.owner);
        if (record) params.set("projectId", record.id);
        if (!params.has("snooze") && !params.has("feedStatus")) {
          params.set("snooze", "active");
          params.set("feedStatus", "needs_review");
        }
        address = "findings";
      } else if (record) address = route + "/" + record.id;
      const external = new URLSearchParams(params);
      params.delete("findingInvite");
      clearConnectionResult(params);
      const mode = page.query.get("mode");
      if (mode === "light" || mode === "dark") external.set("mode", mode);
      if (route === "logs" && params.has("finding")) {
        const finding = await pageRecord(
          workspace,
          "finding",
          params.get("finding")!,
          by,
        );
        if (!finding) return;
        params.set("finding", finding.id);
        external.set("finding", finding.key);
      }
      return {
        owner,
        slug,
        queue,
        path: pagePath(slug, route, external, record),
        address: address.startsWith("/")
          ? address
          : "#" + address + (params.size ? "?" + params : ""),
      };
    },
    identity.sessionId,
  ).catch((error: unknown) => {
    // Only a current member may see how to regain access to this workspace.
    if (
      error instanceof UserError &&
      error.status === 403 &&
      owner !== identity.owner
    )
      throw new WorkspaceRefusal(owner, error);
    throw error;
  });
}

// Old links contain only an ID. Restrict the search to the signed-in person's
// workspaces, then check the session and role again before opening the result.
export async function oldPageWorkspace(
  identity: SignedIn,
  kind: PageKind,
  id: string,
  preferred: string,
) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) return;
  const store = new PostgresStore(identity.owner);
  const found = await store.query(
    `WITH allowed AS (
 SELECT $1::text AS owner UNION SELECT owner FROM lux_workspace_members WHERE actor=$1 AND revoked_at IS NULL
 UNION SELECT owner FROM lux_finding_team_members WHERE user_id=$2 AND $3='finding')
 SELECT lux_workspace_slug(a.owner) AS slug FROM allowed a WHERE
 EXISTS (SELECT 1 FROM lux_records r WHERE r.owner=a.owner AND r.kind=$3 AND r.id=$4)
 OR ($3='check' AND EXISTS (SELECT 1 FROM lux_preview_checks c WHERE c.owner=a.owner AND (c.id=$4 OR c.run_id=$4)))
 ORDER BY (a.owner=$5) DESC,(a.owner=$1) DESC LIMIT 1`,
    [identity.owner, identity.personId, kind, id, preferred],
  );
  return found.rows[0]?.slug as string | undefined;
}
