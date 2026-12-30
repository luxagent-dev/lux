import { setTimeout as delay } from "node:timers/promises";

// A reply as Clerk sends it. Its library reads a body as JSON only when the type
// is exactly this, and Bun's Response.json adds a charset to it.
export const clerkReply = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "content-type": "application/json" },
  });

// Set while nativeIdentityFixture answers Clerk requests.
export let nativeIdentityActive = false;
export function nativeIdentityFixture(user: string) {
  nativeIdentityActive = true;
  const fetchOriginal = globalThis.fetch;
  const state = {
    active: true,
    identityActive: true,
    primaryVerified: true,
    // Another address on the account, not verified.
    otherAddress: "",
    deprovisioned: false as boolean | "unknown",
    membershipRole: "org:admin" as string | null,
    membershipFailureAfter: undefined as number | undefined,
    waitForMembership: undefined as (() => Promise<void>) | undefined,
    sessionCreated: Date.now() - 60000,
    connectionOwner: "",
    clerkRequests: 0,
    clerkDelayMs: 0,
  };
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (new URL(request.url).hostname !== "api.clerk.com") {
      const url = new URL(request.url);
      if (url.hostname === "127.0.0.1" || url.hostname === "localhost")
        return fetchOriginal(input, init);
      throw Error("Unexpected external request");
    }
    state.clerkRequests++;
    if (state.clerkDelayMs) await delay(state.clerkDelayMs);
    if (path === "/v1/enterprise_connections/ent_fixture")
      return clerkReply({
        object: "enterprise_connection",
        id: "ent_fixture",
        organization_id: "org_fixture",
        active: state.active,
        disable_additional_identifications: true,
        authenticatable: true,
        disable_jit_provisioning: true,
        domains: ["example.test"],
        provider: "saml_custom",
        name: "Company SSO",
      });
    if (path === "/v1/organizations/org_fixture")
      return clerkReply({
        object: "organization",
        id: "org_fixture",
        name: "Company",
        private_metadata: { luxWorkspaceOwner: state.connectionOwner },
        public_metadata: {},
      });
    const membership = path.match(
      /^\/v1\/organizations\/(org_fixture\d*)\/memberships$/,
    );
    if (membership) {
      await state.waitForMembership?.();
      if (
        state.membershipFailureAfter !== undefined &&
        state.membershipFailureAfter-- <= 0
      )
        return clerkReply(
          { errors: [{ code: "unavailable", message: "offline" }] },
          503,
        );
      return clerkReply({
        data: state.membershipRole
          ? [
              {
                object: "organization_membership",
                id: "orgmem_fixture",
                role: state.membershipRole,
                permissions: [],
                public_metadata: {},
                private_metadata: {},
                organization: {
                  object: "organization",
                  id: membership[1],
                  name: "Company",
                  public_metadata: {},
                  private_metadata: {},
                },
                public_user_data: {
                  user_id: user,
                  identifier: `${user}@example.test`,
                },
              },
            ]
          : [],
        total_count: state.membershipRole ? 1 : 0,
      });
    }
    if (path === `/v1/users/${user}`)
      return clerkReply({
        object: "user",
        id: user,
        banned: false,
        deprovisioned: state.deprovisioned,
        locked: false,
        primary_email_address_id: "idn_fixture",
        linked_to: [],
        email_addresses: [
          {
            object: "email_address",
            id: "idn_fixture",
            linked_to: [],
            email_address: `${user}@example.test`,
            verification: {
              status: state.primaryVerified ? "verified" : "unverified",
            },
          },
          ...(state.otherAddress
            ? [
                {
                  object: "email_address",
                  id: "idn_other",
                  linked_to: [],
                  email_address: state.otherAddress,
                  verification: { status: "unverified" },
                },
              ]
            : []),
        ],
        enterprise_accounts: [
          {
            object: "enterprise_account",
            id: "eac_fixture",
            last_authenticated_at: Date.now(),
            active: state.identityActive,
            email_address: `${user}@example.test`,
            enterprise_connection: { id: "ent_fixture", active: true },
          },
        ],
        external_accounts: [],
        saml_accounts: [],
        phone_numbers: [],
        web3_wallets: [],
        passkeys: [],
        public_metadata: {},
        private_metadata: {},
        unsafe_metadata: {},
      });
    if (path === "/v1/sessions/sess_fixture")
      return clerkReply({
        object: "session",
        id: "sess_fixture",
        user_id: user,
        status: "active",
        created_at: state.sessionCreated,
        expire_at: Date.now() + 60000,
        actor: null,
      });
    throw Error(`Unexpected Clerk request ${path}`);
  };
  return {
    state,
    close: () => {
      nativeIdentityActive = false;
      globalThis.fetch = fetchOriginal;
    },
  };
}
