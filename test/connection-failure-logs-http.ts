import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { performanceDatabase } from "./performance-database.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
// Failures: an agent cannot finish connecting to Lux, or a provider's webhook
// or sign-in return is refused, and the platform logs hold no line that says
// why; the line repeats the code, token, or signature that was sent; wrapping
// a route changes its status, body, redirect, or cookies.
const database = await performanceDatabase();
process.env.LUX_TEST_DATABASE_URL = database.url;
let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
const lines: Record<string, any>[] = [];
try {
  app = await createHostedHTTPFixture(
    {
      GITHUB_APP_WEBHOOK_SECRET: randomBytes(24).toString("hex"),
      LINEAR_WEBHOOK_SECRET: randomBytes(24).toString("hex"),
    },
    (line) => {
      try {
        lines.push(JSON.parse(line));
      } catch {
        // Framework output, not a Lux log line.
      }
    },
  );
  const secret = `private-${randomBytes(16).toString("hex")}`;
  const form = (fields: Record<string, string>) => ({
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  const cases: {
    name: string;
    path: string;
    init: RequestInit;
    status: number;
    reason: RegExp;
  }[] = [
    {
      name: "agent exchanges an unknown code",
      path: "/oauth/token",
      init: form({
        grant_type: "authorization_code",
        client_id: "unknown",
        code: secret,
        redirect_uri: "http://127.0.0.1/callback",
        code_verifier: secret,
      }),
      status: 400,
      reason: /./,
    },
    {
      name: "agent registers with an invalid address",
      path: "/oauth/register",
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["ftp://example.test"] }),
      },
      status: 400,
      reason: /./,
    },
    {
      name: "consent is sent while signed out",
      path: "/oauth/consent",
      init: form({ ticket: secret, decision: "allow" }),
      status: 403,
      reason: /Sign in to Lux/,
    },
    {
      name: "GitHub webhook has a wrong signature",
      path: "/api/integrations/github/webhook",
      init: {
        method: "POST",
        headers: { "x-hub-signature-256": `sha256=${secret}` },
        body: "{}",
      },
      status: 401,
      reason: /Invalid GitHub signature/,
    },
    {
      name: "Linear webhook has a wrong signature",
      path: "/api/integrations/linear/webhook",
      init: {
        method: "POST",
        headers: { "linear-signature": secret },
        body: "{}",
      },
      status: 401,
      reason: /Invalid Linear signature/,
    },
    {
      name: "account webhook has a wrong signature",
      path: "/api/clerk-webhook",
      init: { method: "POST", body: "{}" },
      status: 400,
      reason: /Invalid webhook signature/,
    },
    {
      name: "Linear returns a signed-out person",
      path: `/api/integrations/linear/callback?code=${secret}&state=${secret}`,
      init: {},
      status: 401,
      reason: /Sign in to connect Linear/,
    },
  ];
  const receipt: { name: string; status: number; reason?: string }[] = [];
  for (const item of cases) {
    const response: Response = await fetch(app.origin + item.path, {
      ...item.init,
      redirect: "manual",
    });
    const body = await response.text();
    assert.equal(response.status, item.status, `${item.name}: ${body}`);
    const id = response.headers.get("x-lux-request-id");
    assert(id, `${item.name} has a request ID`);
    let found: Record<string, any>[] = [];
    for (let attempt = 0; attempt < 50 && !found.length; attempt++) {
      found = lines.filter((line) => line.requestId === id);
      if (!found.length) await delay(50);
    }
    assert.equal(found.length, 1, `${item.name}: ${JSON.stringify(found)}`);
    assert.equal(found[0]!.level, "warn", item.name);
    assert.equal(found[0]!.detail.status, item.status, item.name);
    assert.match(found[0]!.error?.message || "", item.reason, item.name);
    receipt.push({
      name: item.name,
      status: response.status,
      reason: found[0]!.error.message,
    });
  }
  // Someone who says no on GitHub, or whose request ran out, is back in Lux on
  // the page that asked, and can try again.
  for (const [path, outcome] of [
    ["callback?error=access_denied", "cancelled"],
    [`callback?code=${secret}&state=${secret}`, "failed"],
    [`setup?installation_id=7&state=${secret}`, "failed"],
  ]) {
    const signedIn = app.headers(app.operatorUserId);
    const response: Response = await fetch(
      `${app.origin}/api/integrations/github/${path}`,
      {
        redirect: "manual",
        headers: {
          ...signedIn,
          cookie: `${signedIn.cookie}; lux_github_return=repositories`,
        },
      },
    );
    assert.equal(response.status, 307, `${path}: ${await response.text()}`);
    const target = new URL(response.headers.get("location")!);
    assert.equal(target.searchParams.get("github"), outcome);
    assert.match(target.pathname, /\/findings$/);
    receipt.push({
      name: `GitHub ${path!.split("?")[0]} ${outcome}`,
      status: 307,
    });
  }
  // Someone whose session ended meanwhile signs in first, and then comes back.
  for (const path of ["callback?code=x&state=y", "setup?installation_id=7"]) {
    const response: Response = await fetch(
      `${app.origin}/api/integrations/github/${path}`,
      {
        redirect: "manual",
        headers: { cookie: "lux_github_return=repositories" },
      },
    );
    assert.equal(response.status, 307, `${path}: ${await response.text()}`);
    const target = new URL(response.headers.get("location")!);
    assert.equal(target.pathname, "/sign-in");
    assert.equal(
      target.searchParams.get("redirect_url"),
      "/?github=failed#findings",
    );
  }
  assert(!JSON.stringify(lines).includes(secret), "No sent value is logged.");
  await mkdir("test-results", { recursive: true });
  await writeFile(
    "test-results/connection-failure-logs-http.json",
    JSON.stringify(
      { command: "node test/connection-failure-logs-http.ts", receipt },
      null,
      2,
    ),
  );
} finally {
  await app?.close();
  await database.close();
}
