// A self-hosted Lux server for release checks: the server image started with
// compose.yaml and empty volumes, as an operator would, plus a simulated
// model provider. The image runs unchanged; a fetch preload sends the
// server's OpenAI calls made with the test key to the provider here.
//
// Needs the image (LUX_SERVER_IMAGE) and Podman. Containers reach this
// machine at LUX_TEST_HOST_FROM_CONTAINER.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { BrowserContext, Page } from "playwright";
import { testPort } from "./test-port.ts";
import { settingsFile } from "../scripts/serve.ts";

export const run = promisify(execFile);
export const image = process.env.LUX_SERVER_IMAGE || "localhost/lux-server:dev";
export const hostFromContainer =
  process.env.LUX_TEST_HOST_FROM_CONTAINER || "host.containers.internal";
export const providerKey = "sk-test-release";
export const ownerEmail = "owner@release.test";

export type ProviderHandler = (
  request: IncomingMessage,
  reply: (value: unknown, status?: number) => void,
) => Promise<void> | void;

export function listen(server: ReturnType<typeof createServer>, host: string) {
  return new Promise<number>((done) =>
    server.listen(0, host, () => {
      const address = server.address();
      done(typeof address === "object" && address ? address.port : 0);
    }),
  );
}

export async function json(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString() || "{}");
}

// Records each step of a check and writes them to result.json.
export function receipts(output: string) {
  const steps: Record<string, unknown>[] = [];
  return {
    step(name: string, detail: Record<string, unknown> = {}) {
      steps.push({ step: name, at: new Date().toISOString(), ...detail });
      console.log(`ok - ${name}`);
    },
    save: () =>
      writeFile(
        `${output}/result.json`,
        `${JSON.stringify({ image, steps }, null, 2)}\n`,
      ),
  };
}

// Sets each setting in a settings file, replacing its line if present.
function withSettings(file: string, settings: Record<string, string>) {
  for (const [name, value] of Object.entries(settings)) {
    const line = new RegExp(`^${name}=.*$`, "m");
    file = line.test(file)
      ? file.replace(line, `${name}=${value}`)
      : `${file}${name}=${value}\n`;
  }
  return file;
}

// Starts the server. `provider` answers the OpenAI calls made with the test
// key; authentication and model lookups are handled here. `settings` adds to
// or replaces lines in the operator's settings file.
export async function selfHostedServer(
  output: string,
  provider: ProviderHandler,
  settings: Record<string, string> = {},
) {
  await mkdir(output, { recursive: true });
  const providerServer = createServer(
    async (request: IncomingMessage, response: ServerResponse) => {
      const reply = (value: unknown, status = 200) => {
        response.statusCode = status;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(value));
      };
      if (request.headers.authorization !== `Bearer ${providerKey}`)
        return reply({ error: { message: "Unknown key" } }, 401);
      const path = new URL(request.url || "/", "http://provider").pathname;
      if (path.startsWith("/v1/models") && request.method === "GET")
        return reply({
          id: path.split("/")[3] || "gpt-6.2-sol",
          object: "model",
          owned_by: "test",
        });
      try {
        await provider(request, reply);
      } catch (error) {
        console.error("The simulated provider failed.", error);
        if (!response.headersSent)
          reply({ error: { message: "Simulated provider failure" } }, 500);
      }
    },
  );
  const providerPort = await listen(providerServer, "0.0.0.0");

  const port = await testPort();
  const origin = `http://localhost:${port}`;
  const project = `lux-release-${randomBytes(4).toString("hex")}`;
  const envPath = resolve(output, ".env");
  const overridePath = resolve(output, "compose.test.yaml");
  let ownerPassword = randomBytes(18).toString("base64url");
  let envFile = withSettings(settingsFile(), {
    APP_ORIGIN: origin,
    LUX_OWNER_EMAIL: ownerEmail,
    LUX_OWNER_PASSWORD: ownerPassword,
    LUX_IMAGE: image,
    LUX_PORT: String(port),
    ...settings,
  });
  await writeFile(envPath, envFile, { mode: 0o600 });
  const preload = `const f=globalThis.fetch,o=process.env.LUX_TEST_PROVIDER_ORIGIN;globalThis.fetch=(i,n)=>{const r=new Request(i,n),u=new URL(r.url);return u.origin==="https://api.openai.com"&&r.headers.get("authorization")==="Bearer ${providerKey}"?f(new Request(o+u.pathname+u.search,r)):f(i,n)}`;
  await writeFile(
    overridePath,
    [
      "services:",
      "  lux:",
      "    environment:",
      `      NODE_OPTIONS: ${JSON.stringify(`--import=data:text/javascript,${encodeURIComponent(preload)}`)}`,
      `      LUX_TEST_PROVIDER_ORIGIN: http://${hostFromContainer}:${providerPort}`,
      `      LUX_SCHEDULE_MS: "10000"`,
      "",
    ].join("\n"),
  );
  const compose = (...args: string[]) =>
    run(
      "podman",
      [
        "compose",
        "-f",
        resolve("compose.yaml"),
        "-f",
        overridePath,
        "--env-file",
        envPath,
        "-p",
        project,
        ...args,
      ],
      { maxBuffer: 16 * 1024 * 1024 },
    );
  const logs = async () => {
    const result = await compose("logs", "--tail", "120", "lux").catch(
      (error: { stdout?: string; stderr?: string }) => error,
    );
    return `${result.stdout || ""}${result.stderr || ""}`;
  };
  async function healthy() {
    const end = Date.now() + 180000;
    while (Date.now() < end) {
      try {
        if ((await fetch(`${origin}/api/health`)).ok) return;
      } catch {
        // Starting.
      }
      await new Promise((done) => setTimeout(done, 1000));
    }
    throw new Error(`The server did not become healthy.\n${await logs()}`);
  }
  await compose("up", "-d");
  await healthy();
  return {
    origin,
    project,
    get ownerPassword() {
      return ownerPassword;
    },
    logs,
    // Restarts the server with changed settings, as an operator does.
    async updateSettings(changes: Record<string, string>) {
      envFile = withSettings(envFile, changes);
      ownerPassword = changes.LUX_OWNER_PASSWORD ?? ownerPassword;
      await writeFile(envPath, envFile, { mode: 0o600 });
      await compose("down");
      await compose("up", "-d");
      await healthy();
    },
    // Removes the containers and volumes. The settings file holds secrets
    // for containers that no longer exist, so it is emptied.
    async stop() {
      await compose("down", "-v").catch((error) =>
        console.error("Could not remove the test containers.", error),
      );
      providerServer.close();
      await writeFile(envPath, "");
    },
  };
}

export async function signIn(page: Page, email: string, password: string) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

// Joining changes the address and then reloads the page. Waiting for the
// address alone lets the reload interrupt whatever the check does next.
export async function joinWorkspace(page: Page, name: string) {
  const join = page.getByRole("button", { name: `Join ${name}` });
  await join.waitFor();
  await page.evaluate(() => {
    document.documentElement.dataset.beforeJoining = "true";
  });
  await join.click();
  await page.waitForFunction(
    () =>
      !document.documentElement.dataset.beforeJoining &&
      document.readyState === "complete",
  );
  assert.ok(!page.url().includes("workspaceInvite"));
}

export type Api = (
  path: string,
  method?: string,
  body?: unknown,
  workspace?: string,
) => Promise<{ status: number; body: any }>;

// API requests as the browser's signed-in person. Each workspace has its own
// CSRF token, which the workspace state carries.
export function apiFor(page: Page): Api {
  const tokens = new Map<string, string>();
  return async (path, method = "GET", body, workspace) => {
    const key = workspace || "";
    if (!tokens.has(key)) tokens.set(key, await workspaceCsrf(page, workspace));
    return page.evaluate(
      async ({ path, method, body, csrf, workspace }) => {
        const response = await fetch(`/api${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            "x-lux-csrf": csrf,
            ...(workspace ? { "x-lux-workspace": workspace } : {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: response.status, body: await response.json() };
      },
      { path, method, body, csrf: tokens.get(key)!, workspace },
    );
  };
}

export async function workspaceCsrf(page: Page, workspace?: string) {
  return page.evaluate(async (workspace) => {
    const response = await fetch("/api/state", {
      headers: workspace ? { "x-lux-workspace": workspace } : {},
    });
    return ((await response.json()) as { csrf: string }).csrf;
  }, workspace);
}

// Collects uncaught page errors; a check fails if any were seen.
export function pageErrors() {
  const errors: string[] = [];
  return {
    errors,
    watch: (context: BrowserContext) =>
      context.on("weberror", (error) =>
        errors.push(
          `${error.page()?.url()}: ${error.error().stack || error.error().message}`,
        ),
      ),
    assertNone: () =>
      assert.deepEqual(errors, [], "Pages had uncaught errors."),
  };
}
