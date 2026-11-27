import { cache } from "react";
import { auth } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { isOperator } from "../../src/account-allowances.ts";
import { authUrl } from "../auth-redirect.ts";

// Shared by the layout and each tool before it loads protected data.
export const adminOwner = cache(async () => {
  const { userId } = await auth();
  if (!userId) redirect(authUrl("/sign-in", "/admin"));
  const owner = `clerk:${userId}`;
  return isOperator(owner) ? owner : null;
});
