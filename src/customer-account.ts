import { identityDirectory, requirePersonId } from "./identity.ts";
import { describeRequest } from "./observability.ts";
import { authenticateCustomer } from "./customer-access.ts";

export async function requireActiveAccount(owner: string) {
  requirePersonId(owner);
  return (await identityDirectory()).requireActiveAccount(owner);
}
// The primary address only, and only once the user has verified it.
export async function verifiedAccountEmail(owner: string) {
  return (await requireActiveAccount(owner)).verifiedEmail;
}
export async function customerAccount(request: Request) {
  const access = await authenticateCustomer(request);
  describeRequest({ owner: access.owner });
  if (!access.serviceAccountId)
    await requireActiveAccount(access.actor || access.owner);
  return access;
}
