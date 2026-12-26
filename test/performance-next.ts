import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { resolve } from "node:path";
import { freePort } from "../scripts/local.ts";
import { performanceDatabase } from "./performance-database.ts";

export async function performanceNext(
  directory: string,
  serverTimeZone?: string,
) {
  const clerk = clerkBuildFixture(directory);
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const database = await performanceDatabase();
  const child = spawn(
    process.execPath,
    [
      "--import",
      new URL("./clerk-accounts.ts", import.meta.url).href,
      "node_modules/next/dist/bin/next",
      "start",
      "-p",
      String(port),
      "-H",
      "localhost",
    ],
    {
      cwd: resolve(directory),
      env: {
        ...process.env,
        TZ: serverTimeZone || process.env.TZ,
        NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: clerk.publishableKey,
        LUX_DEPLOYMENT_ID: clerk.deploymentId,
        CLERK_SECRET_KEY: "sk_live_local_only",
        CLERK_JWT_KEY: publicKey
          .export({ type: "spki", format: "pem" })
          .toString(),
        APP_ORIGIN: origin,
        DATABASE_URL: database.url,
        LUX_RUNTIME_DATABASE_URL: "",
        LUX_MIGRATION_DATABASE_URL: "",
        LUX_CSRF_SECRET: "local-performance-csrf-secret",
        LUX_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString("base64"),
      },
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        if (
          (await fetch(`${origin}/home`, { signal: AbortSignal.timeout(1000) }))
            .ok
        )
          break;
      } catch {
        // Not ready yet; poll again.
      }
      if (attempt === 99) throw new Error("The production app did not start.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(
      JSON.stringify({ alg: "RS256", typ: "JWT", kid: "local-test" }),
    ).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        v: 2,
        sub: "user_performance",
        sid: "sess_performance",
        iss: clerk.issuer,
        azp: origin,
        iat: now,
        nbf: now - 5,
        exp: now + 1800,
        sts: "active",
        fva: [0, -1],
      }),
    ).toString("base64url");
    const data = `${header}.${payload}`;
    return {
      origin,
      clerkIssuer: clerk.issuer,
      issuedAt: now,
      pool: database.pool,
      token: `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`,
      close: async () => {
        if (child.exitCode === null) {
          child.kill("SIGTERM");
          await new Promise<void>((resolve) =>
            child.once("exit", () => resolve()),
          );
        }
        await database.close();
      },
    };
  } catch (error) {
    child.kill("SIGTERM");
    await database.close();
    throw error;
  }
}
