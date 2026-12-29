import { cache } from "react";
import { requireIdentity } from "../identity";
import { isOperator } from "../../src/operator-access.ts";
import { PostgresStore } from "../../src/postgres.ts";

// Shared by the layout and each tool before it loads protected data.
export const adminOwner = cache(async () => {
  const { owner } = await requireIdentity("/admin");
  return (await isOperator(new PostgresStore(owner))) ? owner : null;
});
