import * as z from "zod";
import { UserError } from "./domain.ts";
import { DatabaseMigrationError } from "./schema.ts";

// Only known request errors may declare a client status. An arbitrary thrown
// object with a status property must not hide an unexpected server failure.
export function httpFailure(error: unknown) {
  const cause =
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "42P01"
      ? new DatabaseMigrationError()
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
