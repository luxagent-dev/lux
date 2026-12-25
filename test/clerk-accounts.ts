import { nativeIdentityActive } from "./enterprise-identity.ts";

// Answers Clerk account lookups for tests that sign in as made-up people, so
// no request leaves the computer. Import this before anything in src, because
// Clerk's library keeps the fetch it finds when it loads. Every account is
// active until its ID is in blockedAccounts or deletedAccounts.
export const blockedAccounts = new Set<string>();
export const deletedAccounts = new Set<string>();
process.env.CLERK_SECRET_KEY ||= "sk_test_offline";
const upstream = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const id = url.pathname.match(/^\/v1\/users\/(user_[A-Za-z0-9_-]+)$/)?.[1];
  if (nativeIdentityActive || url.hostname !== "api.clerk.com" || !id)
    return upstream(input, init);
  if (deletedAccounts.has(id))
    return Response.json(
      { errors: [{ code: "resource_not_found", message: "not found" }] },
      { status: 404 },
    );
  return Response.json({
    object: "user",
    id,
    banned: blockedAccounts.has(id),
    locked: false,
    primary_email_address_id: "idn_fixture",
    email_addresses: [
      {
        object: "email_address",
        id: "idn_fixture",
        linked_to: [],
        email_address: `${id}@example.test`,
        verification: { status: "verified" },
      },
    ],
    external_accounts: [],
    enterprise_accounts: [],
    phone_numbers: [],
    web3_wallets: [],
    passkeys: [],
    saml_accounts: [],
    public_metadata: {},
    private_metadata: {},
    unsafe_metadata: {},
  });
};
