// Which API addresses pass through sign-in, using Next's own matcher.
// Failure modes: an address no route serves skips sign-in, so the catch-all
// route crashes and logs a server error instead of refusing the request; a
// removed route keeps its exception; a worker, scheduled job or webhook, which
// has its own credentials, is sent through sign-in.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";

const require = createRequire(import.meta.url);
const { unstable_doesMiddlewareMatch: matches } =
  // SAFETY: Next publishes this CommonJS entry with these types.
  require("next/experimental/testing/server") as typeof import("next/experimental/testing/server.js");

test("only routes with their own credentials skip sign-in", async () => {
  // Only the address list matters here, and these packages load only in Next.
  const hooks = registerHooks({
    resolve: (specifier, context, next) =>
      ["@clerk/nextjs/server", "next/server"].includes(specifier)
        ? {
            url: "data:text/javascript,export const clerkMiddleware=()=>{},NextResponse={}",
            shortCircuit: true,
          }
        : next(specifier, context),
  });
  const { config } = await import("../proxy.ts");
  hooks.deregister();
  const signIn = (url: string) =>
    matches({ config, nextConfig: {}, url: `https://lux.test${url}` });
  const unknown = [
    "/api/integrations/discord/logs",
    "/api/integrations/discord/actions",
    "/api/integrations/slack/actions/extra",
    "/api/integrations/github/webhook/extra",
    "/api/health/extra",
    "/api/cron/extra",
    "/api/connector/extra",
    "/api/release/migrate/extra",
    "/api/clerk-webhook/extra",
    "/api/worker",
    "/api/worker/heartbeat/extra",
    "/api/check-picture",
    "/api/projects",
  ];
  const own = [
    "/api/integrations/slack/actions",
    "/api/integrations/slack/events",
    "/api/integrations/github/webhook",
    "/api/integrations/linear/webhook",
    "/api/health",
    "/api/cron",
    "/api/connector",
    "/api/release/migrate",
    "/api/release/discord",
    "/api/clerk-webhook",
    "/api/worker/heartbeat",
    "/api/check-picture/run/evidence/signature",
    "/api/v1",
    "/api/v1/projects/one",
  ];
  assert.deepEqual(
    unknown.filter((url) => !signIn(url)),
    [],
  );
  assert.deepEqual(own.filter(signIn), []);
  await mkdir("test-results/unknown-api-address", { recursive: true });
  await writeFile(
    "test-results/unknown-api-address/receipt.json",
    JSON.stringify({ passed: true, unknown, own }, null, 2),
  );
});
