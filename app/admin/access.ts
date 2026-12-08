import { cache } from "react";
import { requireIdentity } from "../identity";
import { isOperator } from "../../src/account-allowances.ts";

// Shared by the layout and each tool before it loads protected data.
export const adminOwner = cache(async () => {
  const { owner } = await requireIdentity("/admin");
  return isOperator(owner) ? owner : null;
});
