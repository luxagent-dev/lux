import type { PostgresStore } from "./postgres.ts";
import { stableRecordPath, type PageKind } from "./record-path.ts";

type Destination =
  | "slack"
  | "discord"
  | "linear"
  | "jira"
  | "webhook"
  | "export"
  | "email"
  | "cli";

// Look up only the records being sent. A queue export can have thousands of
// rows, so fetch their codes together. No titles go into sent addresses.
export async function messageLinks(
  origin: string,
  ...target:
    | [destination: "github"]
    | [destination: Destination, store: PostgresStore, ids: string[]]
) {
  const base = origin.replace(/\/$/, "");
  const keys = new Map<string, string>();
  let names: string[] = [];
  // GitHub posts always use IDs. They need no workspace lookup.
  const [destination, store, ids] = target;
  const valid = ids?.filter((id) =>
    /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id),
  );
  if (destination !== "github" && valid?.length) {
    const result = await store.query(
      `SELECT id,kind,number::text AS key FROM lux_page_numbers WHERE owner=$1 AND id=ANY($2::uuid[])
 UNION ALL SELECT id,kind,data->>'code' AS key FROM lux_records WHERE owner=$1 AND kind='finding' AND id=ANY($2::uuid[])`,
      [store.owner, valid],
    );
    for (const row of result.rows)
      if (row.key) keys.set(row.kind + "/" + row.id, row.key);
    if (keys.size) {
      const row = (
        await store.query(
          "SELECT lux_workspace_slug($1) AS slug,ARRAY(SELECT slug FROM lux_workspace_slugs WHERE owner=$1 AND NOT current) AS former",
          [store.owner],
        )
      ).rows[0];
      names = [row.slug, ...row.former];
    }
  }
  // Workers ship without the dashboard. Only include the stable record path.
  const paths = (kind: PageKind, id: string) => {
    const key = keys.get(kind + "/" + id);
    return [
      ...(key
        ? names.map((name) => stableRecordPath(name, { kind, key }))
        : []),
      "/#" + kind + "/" + id,
    ];
  };
  return {
    url: (kind: PageKind, id: string) => base + paths(kind, id)[0],
    paths,
  };
}

export async function messageLink(
  destination: Destination | "github",
  store: PostgresStore,
  origin: string,
  kind: PageKind,
  id: string,
) {
  const links =
    destination === "github"
      ? await messageLinks(origin, "github")
      : await messageLinks(origin, destination, store, [id]);
  return links.url(kind, id);
}

export type MessageLinks = Awaited<ReturnType<typeof messageLinks>>;

export function mentionsRun(text: string, paths: string[]) {
  return paths.some((path) => {
    let index = text.indexOf(path);
    while (index !== -1) {
      if (!/[0-9a-z-]/i.test(text[index + path.length] || "")) return true;
      index = text.indexOf(path, index + path.length);
    }
    return false;
  });
}
