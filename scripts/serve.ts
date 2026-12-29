import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { prepareEvidenceBucket } from "../src/evidence-bucket.ts";
import { missingServices } from "../src/hosted-runs.ts";
import { identityKind } from "../src/identity.ts";
import { emailInput, MINIMUM_PASSWORD_LENGTH } from "../src/local-accounts.ts";
import { ssoSettingProblems } from "../src/local-sso.ts";
import { migrationDatabase } from "../src/postgres.ts";
import { migrate } from "./migrate.ts";

// Starts a self-hosted Lux server. It checks the settings, updates the
// database, prepares evidence storage, then serves the app and runs the
// scheduled work once a minute. The container image runs this command. The
// release check sets LUX_SCHEDULE_MS, so it doesn't have to wait a minute.
// "serve.ts env" prints a settings file with new secrets for compose.yaml.

const SCHEDULE_MS = Number(process.env.LUX_SCHEDULE_MS) || 60000;
// Matches the cron route's maximum duration, plus time to respond.
const SCHEDULED_WORK_TIMEOUT_MS = 75000;

export function startupProblems(env = process.env) {
  const problems = missingServices().map((name) => `${name} is not set.`);
  if (env.APP_ORIGIN) {
    let origin: URL | undefined;
    try {
      origin = new URL(env.APP_ORIGIN);
    } catch {
      problems.push(
        "APP_ORIGIN must be a full address, such as https://lux.example.com.",
      );
    }
    if (origin && origin.origin !== env.APP_ORIGIN)
      problems.push(
        `APP_ORIGIN must be only the address, without a path: ${origin.origin}`,
      );
  }
  if (identityKind() === "local") {
    if (
      env.LUX_OWNER_EMAIL &&
      !emailInput.safeParse(env.LUX_OWNER_EMAIL).success
    )
      problems.push("LUX_OWNER_EMAIL must be an email address.");
    if (
      env.LUX_OWNER_PASSWORD &&
      env.LUX_OWNER_PASSWORD.length < MINIMUM_PASSWORD_LENGTH
    )
      problems.push(
        `LUX_OWNER_PASSWORD must be at least ${MINIMUM_PASSWORD_LENGTH} characters.`,
      );
    problems.push(...ssoSettingProblems(env));
  }
  return problems;
}

async function retry(task: string, action: () => Promise<unknown>) {
  const end = Date.now() + 120000;
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if (Date.now() > end)
        throw new Error(`${task} did not become ready.`, { cause: error });
      console.log(`Waiting for ${task}…`);
      await new Promise((done) => setTimeout(done, 2000));
    }
  }
}

async function prepare() {
  const problems = startupProblems();
  if (problems.length) {
    console.error(["Lux cannot start.", ...problems].join("\n"));
    process.exit(1);
  }
  if (!process.env.APP_ORIGIN!.startsWith("https://"))
    console.warn(
      "APP_ORIGIN is not an https:// address. Model providers run tests in their own cloud and must reach this server at a public https:// address.",
    );
  await retry("the database", async () => {
    const pool = migrationDatabase();
    try {
      const { applied } = await migrate(pool);
      console.log(
        applied.length
          ? `Applied database migrations ${applied.join(", ")}.`
          : "The database schema is current.",
      );
    } finally {
      await pool.end();
    }
  });
  await retry("evidence storage", () => prepareEvidenceBucket());
}

// Calls the scheduled-work route once a minute, the way Vercel Cron does in
// the hosted service. A slow run is never overlapped by the next one.
function schedule(port: number) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/cron`, {
        headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
        signal: AbortSignal.timeout(SCHEDULED_WORK_TIMEOUT_MS),
      });
      if (!response.ok)
        console.error(`Scheduled work failed with status ${response.status}.`);
    } catch (error) {
      console.error("Scheduled work could not run.", error);
    } finally {
      running = false;
    }
  };
  return setInterval(() => void tick(), SCHEDULE_MS);
}

export async function serve() {
  await prepare();
  const port = Number(process.env.PORT) || 3000;
  const app = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "start",
      "-p",
      String(port),
      "-H",
      "0.0.0.0",
    ],
    { stdio: "inherit" },
  );
  const scheduler = schedule(port);
  const stop = () => {
    clearInterval(scheduler);
    app.kill("SIGTERM");
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  app.once("exit", (code, signal) => {
    clearInterval(scheduler);
    process.exit(code ?? (signal ? 0 : 1));
  });
}

// A new compose.yaml settings file. Each run makes new secrets, so write it
// once and keep it with the data volumes.
export function settingsFile() {
  const hex = () => randomBytes(32).toString("hex");
  return `${[
    "# The public https:// address of this server.",
    "APP_ORIGIN=https://lux.example.com",
    "# Your email. You sign in with it and this password as the server owner.",
    "LUX_OWNER_EMAIL=",
    "# Changing the owner's password signs the owner out everywhere.",
    `LUX_OWNER_PASSWORD=${randomBytes(18).toString("base64url")}`,
    "# Saved keys and credentials cannot be read without this key.",
    `LUX_ENCRYPTION_KEY=${randomBytes(32).toString("base64")}`,
    `LUX_CSRF_SECRET=${hex()}`,
    `CRON_SECRET=${hex()}`,
    `LUX_DATABASE_PASSWORD=${hex()}`,
    `LUX_STORAGE_PASSWORD=${hex()}`,
    `LUX_STORAGE_KEY=${randomBytes(32).toString("base64")}`,
    "# Lux emails invited people a code to confirm their address.",
    "# Without email, only the server owner's own invitations can create new",
    "# password accounts. Single sign-on and existing accounts still work.",
    "RESEND_API_KEY=",
    "LUX_EMAIL_FROM=",
    "# Optional single sign-on through your OpenID Connect identity provider.",
    "# Register Lux there with the redirect address APP_ORIGIN/sso/callback.",
    "LUX_OIDC_ISSUER=",
    "LUX_OIDC_CLIENT_ID=",
    "LUX_OIDC_CLIENT_SECRET=",
    "# The provider's name on the sign-in button, such as Okta.",
    "LUX_OIDC_NAME=",
    "# true: only the server owner may sign in with a password.",
    "LUX_REQUIRE_SSO=false",
    "# A certificate file for an identity provider on an internal certificate authority.",
    "LUX_CA_CERTIFICATES=",
  ].join("\n")}\n`;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv[2] === "env") process.stdout.write(settingsFile());
  else await serve();
}
