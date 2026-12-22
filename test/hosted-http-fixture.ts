import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import assert from "node:assert/strict";
import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { Pool } from "pg";
import { migrate } from "../scripts/migrate.ts";
import { freePort } from "../scripts/local.ts";

// Real production Next and Clerk JWT verification with an isolated disposable
// database. Vendor transports are preloaded fixtures; no paid credentials enter it.
export async function createHostedHTTPFixture(
  settings:
    | Record<string, string>
    | ((databaseURL: string) => Record<string, string>) = {},
  // Receives the server's warning and error log lines.
  onLogLine?: (line: string) => void,
) {
  const clerk = clerkBuildFixture();
  const input = process.env.LUX_TEST_DATABASE_URL;
  assert(
    input && /^\/lux_test_[a-z0-9_]+$/.test(new URL(input).pathname),
    "Use a disposable test database.",
  );
  const url = new URL(input),
    admin = new Pool({ connectionString: input }),
    databaseName = `lux_test_http_${randomUUID().replaceAll("-", "")}`;
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
  } catch (error) {
    await admin.end();
    throw error;
  }
  url.pathname = `/${databaseName}`;
  url.searchParams.delete("options");
  const pool = new Pool({ connectionString: url.toString() });
  let child: ReturnType<typeof spawn> | undefined;
  const close = async () => {
    const running = child;
    if (running?.pid) {
      running.kill("SIGTERM");
      const force = setTimeout(() => running.kill("SIGKILL"), 5000);
      if (running.exitCode === null && running.signalCode === null)
        await new Promise<void>((resolve) =>
          running.once("exit", () => resolve()),
        );
      clearTimeout(force);
    }
    await pool.end();
    await admin.query(`DROP DATABASE ${databaseName}`);
    await admin.end();
  };
  try {
    await migrate(pool);
    const port = await freePort(),
      origin = `http://localhost:${port}`,
      encryption = randomBytes(32).toString("base64"),
      cronSecret = randomBytes(32).toString("hex"),
      operatorUserId = `user_operator_${randomUUID()}`;
    Object.assign(process.env, {
      LUX_ENCRYPTION_KEY: encryption,
      APP_ORIGIN: origin,
      LUX_TEST_TRANSPORT: "1",
      LUX_HOSTED_ANTHROPIC_API_KEY: "",
    });
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const token = (sub: string, claims: Record<string, unknown> = {}) => {
      const now = Math.floor(Date.now() / 1000),
        header = Buffer.from(
          JSON.stringify({ alg: "RS256", typ: "JWT", kid: "local-http" }),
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
          ...claims,
        }),
      ).toString("base64url");
      const data = `${header}.${payload}`;
      return `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`;
    };
    const headers = (
      sub = operatorUserId,
      claims: Record<string, unknown> = {},
    ) => ({
      cookie: `__client_uat=${Math.floor(Date.now() / 1000)}; __session=${token(sub, claims)}`,
      origin,
    });
    child = spawn(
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
        // Browsers resend a request lost on a closed idle connection; test
        // clients do not. Keep idle connections open across slow test steps.
        "--keepAliveTimeout",
        "65000",
      ],
      {
        env: {
          ...process.env,
          DATABASE_URL: url.toString(),
          OPENAI_API_KEY: "local-test-not-real",
          S3_BUCKET: process.env.S3_BUCKET || "lux-test",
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
          CRON_SECRET: cronSecret,
          LUX_OPERATOR_USER_IDS: operatorUserId,
          ...(typeof settings === "function"
            ? settings(url.toString())
            : settings),
        },
        stdio: ["ignore", "ignore", onLogLine ? "pipe" : "inherit"],
      },
    );
    if (onLogLine && child.stderr)
      createInterface({ input: child.stderr }).on("line", onLogLine);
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
    return {
      pool,
      origin,
      encryption,
      cronSecret,
      operatorUserId,
      token,
      headers,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
