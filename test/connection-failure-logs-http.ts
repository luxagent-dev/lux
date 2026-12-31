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
      GITHUB_APP_SLUG: "fixture",
      GITHUB_APP_ID: "1",
      GITHUB_APP_CLIENT_ID: "fixture",
      GITHUB_APP_CLIENT_SECRET: "fixture",
      GITHUB_APP_PRIVATE_KEY: "fixture",
      LINEAR_CLIENT_ID: "fixture",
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
    [`callback?code=${secret}&state=${secret}`, "restart"],
    [`setup?installation_id=7&state=${secret}`, "restart"],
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
  await connectionReturns(app);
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

// Check each return address locally without following redirects to a provider.
async function connectionReturns(
  app: Awaited<ReturnType<typeof createHostedHTTPFixture>>,
) {
  const { pool, origin } = app;
  const admin = "user_token_email_" + crypto.randomUUID();
  const other = "user_token_email_" + crypto.randomUUID();
  const owner = "workspace:" + crypto.randomUUID();
  const actor = "clerk:" + admin;
  await pool.query(
    "INSERT INTO lux_workspaces(owner,name,owner_actor) VALUES($1,'Northwind',$2)",
    [owner, "clerk:" + other],
  );
  await pool.query(
    "INSERT INTO lux_workspace_members(id,owner,actor,role) VALUES(gen_random_uuid(),$1,$2,'admin'),(gen_random_uuid(),$1,$3,'admin')",
    [owner, actor, "clerk:" + other],
  );
  const slug = async (account: string) =>
    (await pool.query("SELECT lux_workspace_slug($1) AS slug", [account]))
      .rows[0].slug as string;
  const company = await slug(owner);
  const personal = await slug("clerk:" + other);
  const send = async (path: string, user: string, cookie = "") => {
    const headers = app.headers(user);
    return fetch(origin + "/api/integrations/" + path, {
      redirect: "manual",
      headers: {
        ...headers,
        cookie: headers.cookie + (cookie ? "; " + cookie : ""),
      },
    });
  };
  const cookies = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((item) => item.split(";")[0])
      .join("; ");
  for (const [provider, step, kind, fixes] of [
    ["github", "setup", "agent"],
    ["github", "callback", "agent"],
    ["github", "setup", "agent", true],
    ["github", "callback", "agent", true],
    ["github", "setup", "finding", true],
    ["github", "callback", "finding", true],
    ["linear", "callback", "finding"],
  ] as const) {
    await pool.query(
      "UPDATE lux_workspace_members SET role='admin', revoked_at=NULL WHERE owner=$1 AND actor=$2",
      [owner, actor],
    );
    const id = crypto.randomUUID();
    const start = async (record: string) => {
      const response = await send(
        provider +
          "/start?workspace=" +
          encodeURIComponent(owner) +
          (fixes
            ? "&restartFrom=" + kind + "&restartId="
            : "&" + kind + "Id=") +
          record,
        admin,
      );
      assert.equal(response.status, 307, await response.text());
      const state = new URL(response.headers.get("location")!).searchParams.get(
        "state",
      );
      assert(state);
      let cookie = cookies(response);
      assert(cookie);
      if (provider === "github" && step === "callback") {
        const setup = await send(
          "github/setup?installation_id=12&state=" + state,
          admin,
          cookie,
        );
        assert.equal(setup.status, 307);
        assert.equal(
          new URL(setup.headers.get("location")!).hostname,
          "github.com",
        );
        cookie = cookies(setup);
      }
      return { state, cookie };
    };
    const first = await start(id);
    const second = await start(crypto.randomUUID());
    const path =
      provider +
      "/" +
      step +
      "?state=" +
      first.state +
      (step === "setup" ? "&installation_id=12" : "&code=fixture");
    const expectReturn = async (
      user: string,
      cookie: string,
      workspace: string,
      suffix = "",
    ) => {
      const response = await send(path, user, cookie);
      assert.equal(response.status, 307);
      assert.equal(
        response.headers.get("location"),
        origin + "/" + workspace + "/agents?" + provider + "=restart" + suffix,
      );
      assert.equal(
        response.headers.has("set-cookie") &&
          /lux_(github_install|linear_oauth)=/.test(cookies(response)),
        false,
      );
    };
    const page = (fixes ? "&restartFrom=" + kind : "") + "#" + kind + "/" + id;
    await expectReturn(admin, second.cookie, company, page);
    await expectReturn(admin, "", company, page);
    await expectReturn(other, first.cookie, personal);
    if (fixes && step === "callback") {
      const invalid = await send(
        "github/start?workspace=" +
          encodeURIComponent(owner) +
          "&restartFrom=" +
          kind +
          "&restartId=invalid",
        admin,
      );
      assert.equal(invalid.status, 400);
      // A cancellation and a missing code both end this attempt.
      for (const [query, outcome] of [
        ["error=access_denied&", "cancelled"],
        ["", "failed"],
      ]) {
        const result = await send(
          "github/callback?" + query + "state=" + first.state,
          admin,
          first.cookie,
        );
        assert.equal(result.status, 307);
        assert.equal(
          result.headers.get("location"),
          origin + "/" + company + "/agents?github=" + outcome,
        );
      }
    }
    if (provider === "linear") {
      for (const [error, outcome] of [
        ["access_denied", "cancelled"],
        ["server_error", "failed"],
      ]) {
        const refused = await send(
          "linear/callback?error=" + error + "&state=" + first.state,
          admin,
          first.cookie,
        );
        assert.equal(refused.status, 307);
        assert.equal(
          refused.headers.get("location"),
          origin +
            "/" +
            company +
            "/agents?linear=" +
            outcome +
            "#finding/" +
            id,
        );
      }
      const denied = async () =>
        Number(
          (
            await pool.query(
              "SELECT count(*) FROM lux_workspace_audit WHERE owner=$1 AND actor=$2 AND outcome='denied'",
              [owner, actor],
            )
          ).rows[0].count,
        );
      await pool.query(
        `INSERT INTO lux_workspace_policies(owner,policy) VALUES($1,'{"credentialRoles":[]}')`,
        [owner],
      );
      const before = await denied();
      const blocked = await send(path, admin, first.cookie);
      assert.equal(blocked.status, 403);
      assert.equal(await denied(), before + 1);
      await pool.query("DELETE FROM lux_workspace_policies WHERE owner=$1", [
        owner,
      ]);
    }
    await pool.query(
      "UPDATE lux_workspace_members SET role='viewer' WHERE owner=$1 AND actor=$2",
      [owner, actor],
    );
    await expectReturn(admin, first.cookie, company);
    await pool.query(
      "UPDATE lux_workspace_members SET revoked_at=now() WHERE owner=$1 AND actor=$2",
      [owner, actor],
    );
    const removed = await send(path, admin, first.cookie);
    assert.equal(removed.status, 403);
    assert.equal(removed.headers.get("location"), null);
    assert(!(await removed.text()).toLowerCase().includes(company));
  }
}
