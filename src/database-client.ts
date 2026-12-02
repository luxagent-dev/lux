import type { Pool, PoolClient } from "pg";
import { log } from "./operational-logs.ts";

// Pool listeners cover idle sockets only. Keep a listener while a client is
// checked out, including time spent awaiting external work between queries.
export async function withDatabaseClient<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
  options: { close?: boolean } = {},
): Promise<T> {
  const client = await pool.connect();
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
    client.release(failed || !!disconnected || options.close);
    client.off("error", onError);
  }
}
