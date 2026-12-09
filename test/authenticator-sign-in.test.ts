import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import {
  agentSchema,
  loginCredentialsSchema,
  projectSchema,
} from "../src/domain.ts";
import { usesLogin } from "../src/scope.ts";
import { totp } from "../src/totp.ts";

// Ways authenticator sign-in can fail:
// 1. Lux computes the wrong code (time step, digits, base32 decoding).
// 2. A pasted secret with spaces, lower case or an otpauth:// link is refused
//    or decoded wrongly.
// 3. The code is made too early and expires before the site checks it.
// 4. The secret reaches evidence, a URL, or anything the agent can read.
// 5. {{login:totp}} without a saved secret fails without saying why.
// 6. Lux does not treat {{login:totp}} as a login reference.
const base32 = (bytes: Buffer) => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i < bits.length; i += 5)
    out += alphabet[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  return out;
};
// The site's own check, written separately from Lux's generator.
const siteCode = (key: Buffer, time: number) => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(time / 30000)));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[19]! & 15;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(
    6,
    "0",
  );
};

test("a saved authenticator secret signs in through a second step", async () => {
  // RFC 6238 test vector: SHA-1 key "12345678901234567890" at 59 seconds.
  const rfcKey = Buffer.from("12345678901234567890");
  assert.equal(totp(base32(rfcKey), 59_000), "287082");
  assert.equal(totp(base32(rfcKey), 1_111_111_109_000), "081804");

  const key = Buffer.from("lux-authenticator-test-key");
  const secret = base32(key);
  // Pasted forms normalize to the same secret.
  const spaced = secret
    .toLowerCase()
    .replace(/(.{4})/g, "$1 ")
    .trim();
  for (const pasted of [
    spaced,
    `otpauth://totp/Lux:tester@example.test?secret=${secret}&issuer=Lux`,
  ])
    assert.equal(
      loginCredentialsSchema.parse({
        username: "a",
        password: "b",
        totpSecret: pasted,
      }).totpSecret,
      secret,
    );
  for (const bad of ["not base32!", "ABC", "otpauth://totp/x?issuer=Lux"])
    assert.throws(() =>
      loginCredentialsSchema.parse({
        username: "a",
        password: "b",
        totpSecret: bad,
      }),
    );
  assert(usesLogin("Enter {{login:totp}} when asked for a code."));

  const login = {
    username: "tester@example.test",
    password: "Pass word&1",
    totpSecret: secret,
  };
  const read = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  };
  const html = (res: ServerResponse, body: string, headers = {}) => {
    res.writeHead(200, { "content-type": "text/html", ...headers });
    res.end(`<!doctype html><html><body>${body}</body></html>`);
  };
  const received: string[] = [];
  const site = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://site");
    const cookie = req.headers.cookie || "";
    const body = await read(req);
    if (url.pathname === "/login")
      return html(
        res,
        '<form method="post" action="/password"><input name="email"><input name="password" type="password"><button>Sign in</button></form>',
      );
    if (url.pathname === "/password" && req.method === "POST") {
      const fields = new URLSearchParams(body);
      return fields.get("email") === login.username &&
        fields.get("password") === login.password
        ? html(
            res,
            '<h1>Enter the code from your authenticator app</h1><form method="post" action="/code"><input name="code" autocomplete="one-time-code"><button>Verify</button></form>',
            { "set-cookie": "pending=1; Path=/; HttpOnly" },
          )
        : html(res, "<h1>Wrong password</h1>");
    }
    if (url.pathname === "/code" && req.method === "POST") {
      const code = new URLSearchParams(body).get("code") || "";
      received.push(code);
      const now = Date.now();
      const valid = [now - 30000, now, now + 30000].some(
        (time) => siteCode(key, time) === code,
      );
      return valid && cookie.includes("pending=1")
        ? html(res, '<h1 id="done">Dashboard</h1>', {
            "set-cookie": "session=ok; Path=/; HttpOnly",
          })
        : html(res, "<h1>Wrong code</h1>");
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const address = site.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const store = new Store(await mkdtemp("/tmp/lux-authenticator-"));
  const runner = new Runner(store);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin, allowLocal: true }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Sign in with a code",
        task: "Sign in with {{login:username}}, {{login:password}} and {{login:totp}}.",
        rules: [{ path: "/*", methods: ["GET", "POST"], effect: "session" }],
      }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    run.state = "running";
    const browser = (action: string, args = {}) =>
      runner.executor.browserAction(run, { identity: "user", action, ...args });

    // Without a saved secret the placeholder says what is missing.
    runner.executor.login = {
      projectId: project.id,
      username: login.username,
      password: login.password,
    };
    await browser("navigate", { url: origin + "/login" });
    await assert.rejects(
      () =>
        browser("fill", { selector: "[name=email]", value: "{{login:totp}}" }),
      /authenticator secret/,
    );

    runner.executor.login = { projectId: project.id, ...login };
    await browser("fill", {
      selector: "[name=email]",
      value: "{{login:username}}",
    });
    await browser("fill", {
      selector: "[name=password]",
      value: "{{login:password}}",
    });
    await browser("click", { selector: "button" });
    await browser("wait", { selector: "[name=code]" });
    await browser("fill", { selector: "[name=code]", value: "{{login:totp}}" });
    const signedIn = await browser("click", { selector: "button" });
    await browser("wait", { selector: "#done" });
    assert.equal(received.length, 1);
    assert.match(received[0]!, /^\d{6}$/);

    // The secret never reaches evidence or what the agent sees.
    const seen = JSON.stringify([store.list("evidence"), signedIn]);
    assert(!seen.includes(secret));
    assert(!seen.includes(received[0]!));
    await mkdir("test-results", { recursive: true });
    await writeFile(
      "test-results/authenticator-sign-in.json",
      JSON.stringify(
        {
          signedIn: signedIn.observation.url,
          codesSent: received.length,
          secretInEvidence: seen.includes(secret),
          codeInEvidence: seen.includes(received[0]!),
        },
        null,
        2,
      ),
    );
  } finally {
    await runner.executor.browser?.close();
    site.close();
  }
});

test(
  "an authenticator secret can be added to a saved login without its password",
  { skip: !process.env.LUX_TEST_DATABASE_URL },
  async () => {
    const { randomBytes, randomUUID } = await import("node:crypto");
    const { PostgresStore, database } = await import("../src/postgres.ts");
    const { migrate } = await import("../scripts/migrate.ts");
    const { hostedAPI } = await import("../src/hosted-api.ts");
    const { readLogin } = await import("../src/login-credentials.ts");
    const url = process.env.LUX_TEST_DATABASE_URL!;
    assert.match(new URL(url).pathname, /^\/lux_test_[a-z0-9_]+$/);
    process.env.DATABASE_URL = url;
    process.env.LUX_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
    await migrate(database());
    const store = new PostgresStore(`totp-${randomUUID()}`);
    const project = await store.insert(
      "project",
      projectSchema.parse({ origin: "https://example.test" }),
    );
    const api = async (method: string, body?: unknown) => {
      try {
        const response = await hostedAPI(
          new Request(
            `https://lux.test/api/v1/projects/${project.id}/login-credentials`,
            {
              method,
              headers: { "content-type": "application/json" },
              body: body === undefined ? undefined : JSON.stringify(body),
            },
          ),
          store.owner,
          { id: "test", owner: store.owner, scopes: ["credentials", "read"] },
        );
        return { status: response.status, body: await response.json() };
      } catch (error) {
        return {
          status: (error as { status?: number }).status ?? 400,
          body: String(error),
        };
      }
    };
    const secret = base32(Buffer.from("enrolled-through-the-api"));
    // Nothing to add to yet.
    const early = await api("PUT", { totpSecret: secret });
    assert.notEqual(early.status, 200);
    assert.match(String(early.body), /username and password/);
    assert.equal((await api("PUT", { username: "a" })).status, 400);

    await api("PUT", {
      username: "tester@example.test",
      password: "secret pass",
    });
    const added = await api("PUT", { totpSecret: secret.toLowerCase() });
    assert.equal(added.status, 200, JSON.stringify(added));
    const saved = await readLogin(store, project.id);
    assert.deepEqual(saved, {
      username: "tester@example.test",
      password: "secret pass",
      totpSecret: secret,
    });
    // Reading the login never returns the secret.
    const read = await api("GET");
    assert.deepEqual(read.body, { configured: true });
    // Replacing the whole login drops the old authenticator.
    await api("PUT", { username: "other@example.test", password: "new pass" });
    assert.equal((await readLogin(store, project.id))!.totpSecret, undefined);
  },
);
