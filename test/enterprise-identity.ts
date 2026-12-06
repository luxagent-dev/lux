export function nativeIdentityFixture(user: string) {
  const fetchOriginal = globalThis.fetch;
  const state = {
    active: true,
    identityActive: true,
    sessionCreated: Date.now() - 60000,
    connectionOwner: "",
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
    if (path === "/v1/enterprise_connections/ent_fixture")
      return Response.json({
        object: "enterprise_connection",
        id: "ent_fixture",
        organization_id: "org_fixture",
        active: state.active,
        disable_additional_identifications: true,
        authenticatable: true,
        domains: ["example.test"],
        provider: "saml_custom",
        name: "Company SSO",
      });
    if (path === "/v1/organizations/org_fixture")
      return Response.json({
        object: "organization",
        id: "org_fixture",
        name: "Company",
        private_metadata: { luxWorkspaceOwner: state.connectionOwner },
        public_metadata: {},
      });
    if (path === `/v1/users/${user}`)
      return Response.json({
        object: "user",
        id: user,
        banned: false,
        locked: false,
        primary_email_address_id: "idn_fixture",
        linked_to: [],
        email_addresses: [
          {
            object: "email_address",
            id: "idn_fixture",
            linked_to: [],
            email_address: `${user}@example.test`,
            verification: { status: "verified" },
          },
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
      return Response.json({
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
      globalThis.fetch = fetchOriginal;
    },
  };
}
