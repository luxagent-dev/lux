import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { spawn } from "node:child_process";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { freePort } from "../scripts/local.ts";
import { verifyDeletionWebhook } from "./deletion-webhook.ts";

const clerk = clerkBuildFixture();
const url = process.env.LUX_TEST_DATABASE_URL;
assert(
  url && /^\/lux_test_[a-z0-9_]+$/.test(new URL(url).pathname),
  "Use a disposable test database.",
);
const pool = new Pool({ connectionString: url });
await migrate(pool);
const port = await freePort(),
  origin = `http://localhost:${port}`;
const encryption = randomBytes(32).toString("base64");
Object.assign(process.env, {
  LUX_ENCRYPTION_KEY: encryption,
  APP_ORIGIN: origin,
  LUX_TEST_TRANSPORT: "1",
  LUX_BILLING_MODE: "",
});
const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
let delayedFirstSignature = false;
function token(sub: string) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid: "local-deletion" }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      v: 2,
      sub,
      sid: `sess_${sub}`,
      iss: clerk.issuer,
      azp: origin,
      iat: now,
      nbf: now - 5,
      exp: now + 300,
      sts: "active",
      fva: [0, -1],
    }),
  ).toString("base64url");
  const data = `${header}.${payload}`;
  const signed = `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`;
  if (!delayedFirstSignature) {
    delayedFirstSignature = true;
    // Force the signing call across a clock second. Its cookie must still
    // authenticate so the deleted-account check, not Clerk, rejects access.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
  }
  return signed;
}
const server = spawn(
  process.execPath,
  [
    "--import",
    "./test/openai-fixture.ts",
    "node_modules/next/dist/bin/next",
    "start",
    "-p",
    String(port),
    "-H",
    "localhost",
  ],
  {
    env: {
      ...process.env,
      DATABASE_URL: url,
      OPENAI_API_KEY: "local-test-not-real",
      FLY_APP: "lux-test",
      FLY_API_TOKEN: "local-test",
      FLY_IMAGE: "registry.fly.io/lux-test@sha256:" + "a".repeat(64),
      S3_BUCKET: "lux-test",
      AWS_REGION: "us-east-1",
      LUX_CSRF_SECRET: randomBytes(32).toString("hex"),
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: clerk.publishableKey,
      LUX_DEPLOYMENT_ID: clerk.deploymentId,
      CLERK_SECRET_KEY: "sk_live_local_only",
      CLERK_JWT_KEY: publicKey
        .export({ type: "spki", format: "pem" })
        .toString(),
      CLERK_WEBHOOK_SIGNING_SECRET:
        "whsec_" + Buffer.alloc(32, 3).toString("base64"),
    },
    stdio: ["ignore", "ignore", "inherit"],
  },
);
try {
  let ready = false;
  for (let index = 0; index < 100; index++) {
    try {
      if (
        (
          await fetch(origin + "/api/state", {
            signal: AbortSignal.timeout(2000),
          })
        ).status === 401
      ) {
        ready = true;
        break;
      }
    } catch {
      // Not ready yet; poll again.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert(ready, "The production Next server did not start.");
  await verifyDeletionWebhook(pool, origin, token);
  console.log("Signed account deletion passed in five lifecycle states.");
} finally {
  server.kill("SIGTERM");
  const force = setTimeout(() => server.kill("SIGKILL"), 5000);
  if (server.exitCode === null && server.signalCode === null)
    await new Promise<void>((resolve) => server.once("exit", () => resolve()));
  clearTimeout(force);
  await pool.end();
}
