// Offline provider boundary only. Lux routes, ownership checks, persistence and
// issue composition remain production code. No real Linear requests are sent.
import { randomBytes, randomUUID } from "node:crypto";
import { seal } from "../src/secrets.ts";
import type { findingFeatureFixture } from "./finding-feature-fixture.ts";

export async function installLinearFixture(
  app: Pick<
    Awaited<ReturnType<typeof findingFeatureFixture>>,
    "pool" | "owner"
  >,
) {
  process.env.LUX_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
  const team = {
    id: randomUUID(),
    name: "Engineering",
    key: "ENG",
    private: true,
  };
  const otherTeam = { id: randomUUID(), name: "Product", key: "PROD" };
  const existing = {
    id: randomUUID(),
    identifier: "ENG-81",
    title: "Checkout does not retain the selected address",
    url: "https://linear.app/fieldwork/issue/ENG-81",
    team: { id: team.id },
  };
  const privateIssue = {
    ...existing,
    id: randomUUID(),
    identifier: "PROD-7",
    title: "Checkout planning for Product",
    url: "https://linear.app/fieldwork/issue/PROD-7",
    team: { id: otherTeam.id },
  };
  const created: {
    id: string;
    identifier: string;
    title: string;
    url: string;
    description: string;
    team: { id: string };
  }[] = [];
  let lose = false;
  await app.pool.query(
    `INSERT INTO lux_linear_connections(owner,workspace_id,workspace_name,access_box,refresh_box,expires_at) VALUES($1,'fixture-workspace','Fieldwork',$2,$3,now()+interval '1 day')`,
    [
      app.owner,
      seal("offline-linear", `${app.owner}:linear:access`),
      seal("offline-refresh", `${app.owner}:linear:refresh`),
    ],
  );
  const transport = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "api.linear.app") return transport(input, init);
    if (url.pathname !== "/graphql")
      throw new Error("Unexpected mock Linear operation.");
    const request = new Request(input, init);
    const { query, variables = {} } = await request.json();
    let data;
    if (query.includes("issueCreate")) {
      const value = {
        id: randomUUID(),
        identifier: `ENG-${124 + created.length}`,
        title: variables.input.title,
        description: variables.input.description,
        team: { id: variables.input.teamId },
        url: `https://linear.app/fieldwork/issue/ENG-${124 + created.length}`,
      };
      created.push(value);
      if (lose) {
        lose = false;
        throw new Error("Synthetic lost response after creation.");
      }
      data = { issueCreate: { success: true, issue: value } };
    } else if (query.includes("teams("))
      data = { teams: { nodes: [team, otherTeam] } };
    else if (query.includes("issueSearch"))
      data = { issueSearch: { nodes: [existing] } };
    else if (query.includes("issues("))
      data = {
        issues: {
          nodes: variables.filter?.description
            ? created
                .filter(
                  (issue) =>
                    issue.team.id === variables.filter.team.id.eq &&
                    issue.description.includes(
                      variables.filter.description.contains,
                    ),
                )
                .slice(0, 1)
            : [existing, privateIssue, ...created].filter(
                (item) =>
                  !variables.filter?.team ||
                  variables.filter.team.id.in.includes(item.team.id),
              ),
        },
      };
    else if (query.includes("issue(id:"))
      data = {
        issue:
          created.find((issue) => issue.id === variables.id) ??
          (variables.id === privateIssue.id ? privateIssue : existing),
      };
    else throw new Error(`Unexpected mock query: ${query}`);
    return Response.json({ data });
  };
  return {
    team,
    otherTeam,
    existing,
    privateIssue,
    created,
    loseNextResponse: () => {
      lose = true;
    },
    restore: () => {
      globalThis.fetch = transport;
    },
  };
}
