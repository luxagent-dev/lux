import type { Pool, PoolClient, QueryResult } from "pg";
import { log } from "./operational-logs.ts";
import { bookkeeping, noteChangedRows } from "./dispatch-pacing.ts";

// Read-only CTEs and SELECT ... FOR UPDATE are not mutations. Ignore SQL
// literals/comments so polling cannot turn string values into audit events.
// Data-modifying CTEs still use the same transaction and audit boundary.
export function mutatesRows(sql: string) {
  const statement = sql
    .replace(/'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\//g, " ")
    .replace(/"(?:""|[^"])*"/g, "identifier")
    .trim();
  return (
    /^(INSERT|UPDATE|DELETE|MERGE)\b/i.test(statement) ||
    (/^WITH\b/i.test(statement) &&
      /\b(?:INSERT\s+INTO|DELETE\s+FROM|MERGE\s+INTO|UPDATE\s+(?!OF\b|SKIP\b|NOWAIT\b)[a-z_])/i.test(
        statement,
      ))
  );
}
const sqlText = (query: unknown) =>
  typeof query === "string"
    ? query
    : typeof (query as { text?: unknown })?.text === "string"
      ? (query as { text: string }).text
      : "";
// Calls count(rows) when a statement that changes rows finishes.
function countingQuery<T extends (...args: never[]) => unknown>(
  query: T,
  count: (rows: number) => void,
) {
  return ((...args: Parameters<T>) => {
    const result = query(...args);
    if (
      result instanceof Promise &&
      mutatesRows(sqlText((args as unknown[])[0]))
    )
      return result.then((done: QueryResult) => {
        count(done?.rowCount || 0);
        return done;
      });
    return result;
  }) as T;
}
// One connection runs one statement at a time, and pg 9 refuses overlapping
// calls. Callers may still start reads together: each waits for the one before.
function oneAtATime(query: PoolClient["query"]) {
  let previous: Promise<unknown> = Promise.resolve();
  return ((...args: Parameters<PoolClient["query"]>) => {
    const result = previous.then(() => query(...args));
    previous = result.catch(() => {});
    return result;
  }) as PoolClient["query"];
}
// A statement on the pool commits when it finishes. Statements on a checked-out
// client count when the client is released, after its transaction ends.
export function countChangedRows(pool: Pool) {
  pool.query = countingQuery(pool.query.bind(pool), noteChangedRows);
  return pool;
}

// Pool listeners cover idle sockets only. Keep a listener while a client is
// checked out, including time spent awaiting external work between queries.
export async function withDatabaseClient<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
  options: { close?: boolean } = {},
): Promise<T> {
  const client = await pool.connect();
  let changed = 0;
  // A transaction reports its rows when it ends, so leave out bookkeeping
  // statements as they finish.
  client.query = countingQuery(
    oneAtATime(client.query.bind(client)),
    (rows) => {
      if (!bookkeeping()) changed += rows;
    },
  );
  let disconnected: Error | undefined;
  let failed = false;
  const onError = (error: Error) => {
    disconnected = error;
    log.error("Database connection closed during an operation.");
  };
  client.on("error", onError);
  try {
    const result = await work(client);
    if (disconnected) throw disconnected;
    return result;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    // Restore the client's own method before it returns to the pool.
    delete (client as { query?: unknown }).query;
    client.release(failed || !!disconnected || options.close);
    client.off("error", onError);
    noteChangedRows(changed);
  }
}
