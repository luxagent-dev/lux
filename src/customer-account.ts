import {
  requireIdentityEnabled,
  identityProvider,
} from "./identity-provider.ts";
import { ensure } from "./domain.ts";
import { authenticateCustomer } from "./customer-access.ts";

export async function requireActiveAccount(owner: string) {
  ensure(
    /^clerk:user_[A-Za-z0-9_-]+$/.test(owner),
    "Account access is invalid.",
    401,
  );
  try {
    const user = await identityProvider().users.getUser(owner.slice(6));
    requireIdentityEnabled(user);
    return user;
  } catch (error) {
    if ((error as { status?: number }).status === 404)
      ensure(false, "Account access is disabled.", 403);
    throw error;
  }
}
// The primary address only, and only once the user has verified it.
export async function verifiedAccountEmail(owner: string) {
  const user = await identityProvider().users.getUser(owner.slice(6));
  return user.emailAddresses.find(
    (email) =>
      email.id === user.primaryEmailAddressId &&
      email.verification?.status === "verified",
  )?.emailAddress;
}
export async function customerAccount(request: Request) {
  const access = await authenticateCustomer(request);
  if (!access.serviceAccountId)
    await requireActiveAccount(access.actor || access.owner);
  return access;
}
