import type { PageKind, PageRecord } from "./page-address.ts";
import type { PostgresStore } from "./postgres.ts";

// The caller supplies a store for a workspace it can already read. Never
// accept a short key as the ID of an operation on the record itself.
export async function pageRecord(
  store: PostgresStore,
  kind: PageKind,
  value: string,
  by: "id" | "key",
): Promise<PageRecord | undefined> {
  const id = by === "id";
  if (id && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)) return;
  const found =
    kind === "finding"
      ? await store.query(
          `SELECT id,data->>'code' AS key,data->>'title' AS title FROM lux_records WHERE owner=$1 AND kind='finding' AND ${id ? "id=$2" : "data->>'code'=$2"}`,
          [store.owner, id ? value : value.toUpperCase()],
        )
      : await store.query(
          `SELECT p.id,p.number::text AS key,r.data->>'name' AS title FROM lux_page_numbers p
 LEFT JOIN lux_records r ON p.kind IN ('project','agent') AND r.owner=p.owner AND r.kind=p.kind AND r.id=p.id
 WHERE p.owner=$1 AND p.kind=$2 AND ${id ? "p.id=$3" : "p.number=$3"}`,
          [store.owner, kind, value],
        );
  const row = found.rows[0];
  if (!row && kind === "check" && id) {
    const check = (
      await store.query(
        "SELECT id FROM lux_preview_checks WHERE owner=$1 AND run_id=$2 LIMIT 1",
        [store.owner, value],
      )
    ).rows[0];
    if (check && check.id !== value)
      return pageRecord(store, kind, check.id, "id");
  }
  if (row?.key)
    return {
      kind,
      id: row.id,
      key: row.key,
      ...(row.title ? { title: row.title } : {}),
    };
}
