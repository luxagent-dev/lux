import * as z from "zod";
import { UserError } from "./domain.ts";
import { DatabaseMigrationError } from "./schema.ts";

export class DatabaseUnavailableError extends UserError {
  readonly code = "database_unavailable";
  constructor() {
    super("Lux can't reach its database right now. Try again later.", 503);
  }
}
// Only operators reach log queries, so the reason is safe to show them.
export class OperatorLogsError extends UserError {
  readonly code = "operator_logs_unavailable";
  constructor(message: string) {
    super(message, 503);
  }
}
// How PostgreSQL, the pg driver and Neon report that the database cannot take
// queries. Neon refuses new sessions this way when a plan quota is spent.
const unavailableStates = new Set(["53300", "57P01", "57P02", "57P03"]);
function databaseUnavailable(error: object) {
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (
    (typeof code === "string" &&
      (unavailableStates.has(code) || /^08[0-9A-Z]{3}$/.test(code))) ||
    (typeof message === "string" &&
      /^Connection terminated|^timeout exceeded when trying to connect|exceeded the (?:[a-z ]+ )?quota/i.test(
        message,
      ))
  );
}

// Only known request errors may declare a client status. An arbitrary thrown
// object with a status property must not hide an unexpected server failure.
export function httpFailure(error: unknown) {
  const cause =
    error === null || typeof error !== "object"
      ? error
      : "code" in error && error.code === "42P01"
        ? new DatabaseMigrationError()
        : databaseUnavailable(error)
          ? new DatabaseUnavailableError()
          : error;
  const status =
    cause instanceof UserError &&
    Number.isInteger(cause.status) &&
    cause.status >= 400 &&
    cause.status <= 599
      ? cause.status
      : cause instanceof z.ZodError
        ? 400
        : 500;
  return { cause, status };
}
