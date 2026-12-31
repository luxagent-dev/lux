import { clerkReply, nativeIdentityActive } from "./enterprise-identity.ts";

// Answers Clerk account lookups for tests that sign in as made-up people, so
// no request leaves the computer. Import this before anything in src, because
// outside test mode Clerk keeps the fetch it finds when it loads. In test
// mode it uses the current fetch, so later guards need the same reply.
export const blockedAccounts = new Set<string>();
export const deletedAccounts = new Set<string>();
// Addresses other than <id>@example.test, or a lookup that fails.
export const savedAddresses = new Map<string, string[] | "unavailable">();
// Addresses with the status "unverified".
export const unverifiedAddresses = new Set<string>();
export const externalAccounts = new Map<string, unknown[]>();
process.env.CLERK_SECRET_KEY ||= "sk_test_offline";
const upstream = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  return clerkAccountReply(url) ?? upstream(input, init);
};
export function clerkAccountReply(url: URL) {
  const id = url.pathname.match(/^\/v1\/users\/(user_[A-Za-z0-9_-]+)$/)?.[1];
  if (nativeIdentityActive || url.hostname !== "api.clerk.com" || !id) return;
  if (deletedAccounts.has(id))
    return clerkReply(
      { errors: [{ code: "resource_not_found", message: "not found" }] },
      404,
    );
  const addresses = savedAddresses.get(id) ?? [`${id}@example.test`];
  if (addresses === "unavailable") return clerkReply({ errors: [] }, 500);
  return clerkReply({
    object: "user",
    id,
    banned: blockedAccounts.has(id),
    locked: false,
    primary_email_address_id: "idn_fixture",
    email_addresses: addresses.map((address, index) => ({
      object: "email_address",
      id: index ? `idn_${index}` : "idn_fixture",
      linked_to: [],
      email_address: address,
      verification: {
        status: unverifiedAddresses.has(address) ? "unverified" : "verified",
      },
    })),
    external_accounts: externalAccounts.get(id) ?? [],
    enterprise_accounts: [],
    phone_numbers: [],
    web3_wallets: [],
    passkeys: [],
    saml_accounts: [],
    public_metadata: {},
    private_metadata: {},
    unsafe_metadata: {},
  });
}
