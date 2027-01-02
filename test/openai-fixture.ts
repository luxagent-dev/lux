// Preloaded only by the browser test child process. Production has no mock switch.
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  // A test can answer Clerk, Stripe or GitHub itself, with data it changes as it runs.
  const answers =
    url.hostname === "api.clerk.com"
      ? process.env.LUX_TEST_CLERK_ORIGIN
      : url.hostname === "api.stripe.com"
        ? process.env.LUX_TEST_STRIPE_ORIGIN
        : url.hostname === "api.github.com"
          ? process.env.LUX_TEST_GITHUB_ORIGIN
          : undefined;
  if (answers) {
    const origin = new URL(answers);
    if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1")
      throw Error("Use a local fixture.");
    return originalFetch(
      new Request(new URL(url.pathname + url.search, origin), request),
    );
  }
  if (
    url.hostname === "api.clerk.com" &&
    /^\/v1\/users\/user_(?:token_(?:journey|other|email)|closing)_[a-f0-9-]+$/.test(
      url.pathname,
    )
  ) {
    if (
      request.method !== "GET" ||
      request.headers.get("authorization") !== "Bearer sk_live_local_only"
    )
      throw Error("Unexpected Clerk request in hosted fixture.");
    const id = url.pathname.split("/").at(-1)!;
    // user_token_email_<uuid> has the verified address <uuid>@example.test.
    const verified = id.startsWith("user_token_email_");
    return Response.json({
      id,
      object: "user",
      banned: false,
      locked: false,
      primary_email_address_id: verified ? "idn_fixture" : null,
      email_addresses: verified
        ? [
            {
              id: "idn_fixture",
              object: "email_address",
              email_address: `${id.slice("user_token_email_".length)}@example.test`,
              verification: { status: "verified", strategy: "email_code" },
              linked_to: [],
            },
          ]
        : [],
      phone_numbers: [],
      web3_wallets: [],
      external_accounts: [],
      saml_accounts: [],
      passkeys: [],
      organization_memberships: [],
      public_metadata: {},
      private_metadata: {},
      unsafe_metadata: {},
    });
  }
  if (request.url.startsWith("https://us-east-1.aws.edge.axiom.co/")) {
    if (request.headers.get("authorization") !== "Bearer local-query-only")
      throw Error("Unexpected Axiom credential in browser test.");
    const body = await request.json();
    if (body.apl.includes("fixture-outage"))
      return new Response(null, { status: 503 });
    return Response.json({
      status: { isPartial: body.apl.includes("fixture-partial") },
      tables: [
        {
          fields: [{ name: "_time" }, { name: "message" }],
          columns: [
            body.apl.includes("fixture-empty") ? [] : ["2026-11-27T09:00:00Z"],
            body.apl.includes("fixture-empty")
              ? []
              : [
                  JSON.stringify({
                    level: "error",
                    service: "lux-worker",
                    message: "Worker connection failed",
                    runId: "11111111-1111-4111-8111-111111111111",
                    error: {
                      message: "Connection refused",
                      stack:
                        "Error: Connection refused\n    at connect (worker.ts:42:1)",
                    },
                  }),
                ],
          ],
        },
      ],
    });
  }
  if (
    ["api.anthropic.com", "generativelanguage.googleapis.com"].includes(
      url.hostname,
    )
  ) {
    if (request.method !== "GET")
      throw Error("Unexpected paid provider call in browser test.");
    return Response.json(
      url.pathname.includes("/models/")
        ? { id: "fixture" }
        : { data: [], models: [], next_page: null },
    );
  }
  if (
    url.hostname === "api.metronome.com" &&
    process.env.LUX_TEST_METRONOME_ORIGIN
  ) {
    const origin = new URL(process.env.LUX_TEST_METRONOME_ORIGIN);
    if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1")
      throw Error("Use the local Metronome fixture.");
    return originalFetch(
      new Request(new URL(url.pathname + url.search, origin), request),
    );
  }
  if (request.url.startsWith("https://api.openai.com/")) {
    if (
      process.env.LUX_TEST_PROVIDER_ORIGIN &&
      request.headers.get("authorization") === "Bearer sk-test-operations"
    ) {
      const origin = new URL(process.env.LUX_TEST_PROVIDER_ORIGIN);
      if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1")
        throw Error("Use the local operations provider fixture.");
      const remote = new URL(request.url);
      return originalFetch(
        new Request(new URL(remote.pathname + remote.search, origin), request),
      );
    }

    if (
      request.method !== "GET" ||
      (!/\/models\/[a-z0-9.-]+$/.test(request.url) &&
        !request.url.endsWith("/models"))
    )
      throw new Error("Unexpected OpenAI call in browser test.");
    const key = request.headers.get("authorization");
    return key === "Bearer sk-test-browser-openai" ||
      /^Bearer sk-test-named-[a-z-]+$/.test(key || "")
      ? Response.json({
          id: "gpt-6.2-sol",
          object: "model",
          owned_by: "test",
          created: 0,
        })
      : Response.json(
          {
            error: {
              message: `Rejected ${key}`,
              type: "authentication_error",
              code: "invalid_api_key",
            },
          },
          { status: 401 },
        );
  }
  return originalFetch(input, init);
};
