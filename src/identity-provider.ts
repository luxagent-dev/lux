import * as z from "zod";
import { ensure } from "./domain.ts";
import { createClerkClient } from "@clerk/backend";
// Backend identity operations also run in worker and offline-test processes.
// Keep Next request state out of the shared identity boundary.
export const identityProvider = () =>
  createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });

// This SDK version preserves deprovisioned in raw JSON but omits its typed field.
export function requireIdentityEnabled(user: {
  banned: boolean;
  locked: boolean;
  raw: unknown;
}) {
  const state = z
    .object({ deprovisioned: z.boolean().optional() })
    .parse(user.raw || {});
  ensure(
    !user.banned && !user.locked && !state.deprovisioned,
    "Account access is disabled.",
    403,
  );
}
