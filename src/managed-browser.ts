import { Sandbox } from "@vercel/sandbox";
import { randomBytes } from "node:crypto";
import { ensure, redact } from "./domain.ts";
import type { AgentsAPI } from "./provider.ts";
import { log } from "./operational-logs.ts";
import { managedSandbox } from "./managed-sandbox.ts";
export type BrowserAllocation = {
  name: string;
  token: string;
  url: string;
  created: number;
  expires: number;
  path: string;
};
export function browserSandboxAuth() {
  if (process.env.VERCEL_TOKEN) {
    ensure(
      process.env.VERCEL_TEAM_ID && process.env.VERCEL_PROJECT_ID,
      "Set Vercel Sandbox project and team IDs.",
      503,
    );
    return {
      token: process.env.VERCEL_TOKEN,
      teamId: process.env.VERCEL_TEAM_ID,
      projectId: process.env.VERCEL_PROJECT_ID,
    };
  }
  return {};
}
export const getManagedBrowser = (name: string) =>
  Sandbox.get({ ...browserSandboxAuth(), name });
const missing = (error: unknown) =>
  !!error &&
  typeof error === "object" &&
  (("status" in error && error.status === 404) ||
    ("response" in error &&
      !!error.response &&
      typeof error.response === "object" &&
      "status" in error.response &&
      error.response.status === 404));
export async function stopManagedBrowser(name: string) {
  try {
    const sandbox = await getManagedBrowser(name);
    await sandbox.stop();
    await sandbox.delete({ deleteOrphanSnapshots: true });
  } catch (error) {
    if (!missing(error)) throw error;
  }
}
export async function createManagedBrowser(
  name: string,
  request: ReturnType<AgentsAPI["vanillaRequest"]>,
  timeout: number,
  allowed: () => Promise<boolean> = async () => true,
): Promise<BrowserAllocation> {
  const created = Date.now() / 1000,
    token = randomBytes(32).toString("hex");
  const sandbox = await Sandbox.create({
    ...browserSandboxAuth(),
    name,
    region: "iad1",
    resources: { vcpus: 1 },
    timeout,
    persistent: false,
    ports: [8000],
    tags: {
      lux_run: request.metadata.lux_run,
      lux_attempt: request.metadata.lux_attempt,
    },
  });
  try {
    ensure(await allowed(), "Browser setup was cancelled.", 409);
    const run = async (cmd: string, args: string[], sudo = false) => {
      ensure(await allowed(), "Browser setup was cancelled.", 409);
      const result = await sandbox.runCommand({ cmd, args, sudo });
      ensure(
        result.exitCode === 0,
        `Isolated browser ${cmd} setup failed (${result.exitCode}): ${redact((await result.stderr()).slice(-3000), Object.values(request.environment.env || {}))}`,
        502,
      );
    };
    await run(
      "bash",
      [
        "-c",
        "mkdir -p /workspace /mnt/session/outputs && chown -R 1000:1000 /workspace /mnt/session",
      ],
      true,
    );
    await run(
      "npm",
      ["install", "-g", "--prefix", "/workspace/lux-npm", "playwright@1.63.0"],
      true,
    );
    const path =
      "/workspace/lux-npm/bin:" +
      (await (await sandbox.runCommand("printenv", ["PATH"])).stdout()).trim();
    const runtime = managedSandbox(request),
      config = JSON.parse(runtime.config);
    config.files = config.files.filter((f: { path: string }) =>
      f.path.startsWith("/workspace/lux-browser/"),
    );
    config.commands = config.commands.filter((c: { command: string }) =>
      c.command.includes("LUX_BROWSER_SETUP"),
    );
    config.bridgeMode = "prepare";
    config.env.NPM_CONFIG_PREFIX = "/workspace/lux-npm";
    config.env.PATH = path;
    config.env.LUX_BROWSER_MCP_TOKEN = token;
    await sandbox.writeFiles([
      {
        path: "lux-config.json",
        content: Buffer.from(JSON.stringify(config)),
        mode: 0o600,
      },
      {
        path: "lux-bootstrap.cjs",
        content: Buffer.from(runtime.bootstrap),
        mode: 0o600,
      },
    ]);
    await run("node", [
      sandbox.cwd + "/lux-bootstrap.cjs",
      sandbox.cwd + "/lux-config.json",
    ]);
    const status = await sandbox.readFileToBuffer({
      path: "/workspace/outputs/browser/browser-startup.json",
    });
    const ready = status ? JSON.parse(status.toString()) : null;
    ensure(
      ready?.ready === true,
      "Isolated browser startup failed: " +
        redact(
          String(ready?.error || "Readiness is unavailable"),
          Object.values(config.env),
        ),
      502,
    );
    ensure(await allowed(), "Browser setup was cancelled.", 409);
    return {
      name,
      path,
      token,
      url: sandbox.domain(8000) + "/mcp",
      created,
      expires: created + timeout / 1000,
    };
  } catch (error) {
    // Best-effort teardown; sandbox may already be stopped.
    await sandbox.stop().catch(() => {});
    // Best-effort teardown; sandbox may already be deleted.
    await sandbox
      .delete({ deleteOrphanSnapshots: true })
      .catch((cleanup: unknown) =>
        log.warn(
          "Browser could not be deleted and will end at its time limit",
          cleanup,
        ),
      );
    throw error;
  }
}
export async function managedBrowserArtifacts(browser: BrowserAllocation) {
  const sandbox = await getManagedBrowser(browser.name);
  const script = `const fs=require('node:fs'),path=require('node:path'),root='/workspace/outputs/browser',files=[];function walk(dir){if(files.length>=1000)throw Error('Browser file limit exceeded');for(const name of fs.readdirSync(dir)){const p=path.join(dir,name),s=fs.lstatSync(p);if(s.isDirectory())walk(p);else if(s.isFile())files.push({path:p,size_bytes:s.size,created_at:s.mtimeMs/1000});}}walk(root);process.stdout.write(JSON.stringify(files));`;
  const result = await sandbox.runCommand("node", ["-e", script]);
  ensure(
    result.exitCode === 0,
    "Browser artifact inventory is unavailable.",
    502,
  );
  return JSON.parse(await result.stdout()) as {
    path: string;
    size_bytes: number;
    created_at: number;
  }[];
}
export async function managedBrowserFile(
  browser: BrowserAllocation,
  path: string,
  maxBytes: number,
) {
  ensure(
    path.startsWith("/workspace/outputs/browser/") &&
      !path.split("/").includes(".."),
    "Invalid browser artifact path.",
  );
  const sandbox = await getManagedBrowser(browser.name),
    stream = await sandbox.readFile({ path });
  ensure(stream, "Browser artifact is unavailable.", 404);
  const parts: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      bytes += chunk.length;
      ensure(
        bytes <= maxBytes,
        "Browser artifact exceeds the storage limit.",
        409,
      );
      parts.push(Buffer.from(chunk));
    }
  } finally {
    if ("destroy" in stream && typeof stream.destroy === "function")
      stream.destroy();
  }
  return Buffer.concat(parts);
}

export async function activateManagedBrowser(
  browser: BrowserAllocation,
  env: Record<string, string>,
) {
  const sandbox = await getManagedBrowser(browser.name);
  await sandbox.runCommand({
    cmd: "node",
    args: ["/workspace/lux-browser/bridge.cjs", "http"],
    detached: true,
    env: {
      ...env,
      PATH: browser.path,
      NPM_CONFIG_PREFIX: "/workspace/lux-npm",
      LUX_BROWSER_MCP_TOKEN: browser.token,
      LUX_BROWSER_LAZY_START: "1",
    },
  });
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(browser.url.replace(/mcp$/, "health"), {
        headers: { authorization: "Bearer " + browser.token },
        signal: AbortSignal.timeout(3000),
        redirect: "error",
      });
      if (r.ok) {
        await r.body?.cancel();
        return;
      }
    } catch {
      // Not ready yet; poll again.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("Isolated browser did not become ready. Cleanup is pending.");
}
