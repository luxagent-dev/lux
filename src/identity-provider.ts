import { createClerkClient } from "@clerk/backend";
// Backend identity operations also run in worker and offline-test processes.
// Keep Next request state out of the shared identity boundary.
export const identityProvider = () =>
  createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
