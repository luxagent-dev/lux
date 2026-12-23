// The command an agent runs for each Lux tool call. It starts a new process
// every time, so it loads only what one local request needs. The lasting server
// is in its own file.
import { shellToolText } from "./browser-observation.ts";
import { bridgeConfigPath as configPath } from "./sandbox-browser-bridge-config.ts";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { open, readFile, rm, writeFile } from "node:fs/promises";
// A fixed name lets an agent take a screenshot and open it in the same turn.
const latestScreenshot = "/workspace/screenshot.jpg";
function post(
  target: { port: number; path: string },
  token: string,
  body: string,
) {
  return new Promise<{ status?: number; body: string }>((resolve, reject) => {
    const call = request(
      {
        ...target,
        host: "127.0.0.1",
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        signal: AbortSignal.timeout(60000),
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (text += chunk));
        response.on("error", reject);
        response.on("end", () =>
          resolve({ status: response.statusCode, body: text }),
        );
      },
    );
    call.on("error", reject);
    call.end(body);
  });
}
type Connection = { port: number; token: string };
const connection = async () =>
  JSON.parse(await readFile(configPath, "utf8")) as Connection;
// A sandbox restart keeps the files and ends the server. The first command that
// cannot reach it starts it again; commands that fail with it wait for that one.
// The claim names the lost server, so each one is replaced once.
async function restartServer(lost: Connection) {
  const claim = `${configPath}.${lost.port}.restarting`;
  const claimed = await open(claim, "wx", 0o600).then(
    async (file) => {
      await file.close();
      return true;
    },
    (error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return false;
      throw error;
    },
  );
  const current = () => connection().catch(() => lost);
  if (claimed && (await current()).token === lost.token) {
    const log = await open("/workspace/outputs/browser/bridge.log", "a");
    // Only startup had the run's settings; it saved them in this file.
    spawn(
      "/bin/sh",
      [
        "-c",
        '. /workspace/lux-env.sh && exec "$0" /workspace/lux-browser/bridge.cjs serve',
        process.execPath,
      ],
      { detached: true, stdio: ["ignore", log.fd, log.fd] },
    ).unref();
    await log.close();
  }
  for (let wait = 0; wait < 200; wait++) {
    if ((await current()).token !== lost.token) {
      if (claimed) await rm(claim, { force: true });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  // Let a later command try again.
  await rm(claim, { force: true });
  throw new Error(
    "The Lux browser stopped and could not start again. Try once more; if it fails again, report it as a blocker. See /workspace/outputs/browser/bridge.log.",
  );
}
async function main() {
  if (!["serve", "http"].includes(process.argv[2] || "")) {
    const config = await connection();
    const operation = process.argv[2];
    const args = JSON.parse(process.argv[3] || "{}");
    const screenshot = operation === "browser" && args.action === "screenshot";
    // If this one fails, an older page must not pass for the current one.
    if (screenshot) await rm(latestScreenshot, { force: true });
    const response = await post(
      { port: config.port, path: operation === "tools" ? "/tools" : "/call" },
      config.token,
      JSON.stringify({
        name: operation,
        arguments: args,
      }),
    ).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNREFUSED") throw error;
      await restartServer(config);
      throw new Error(
        "The sandbox restarted, so this command did not run. Lux started the browser again: navigate again to continue. Sign-in, saved browser data and any recording in progress are gone. Saved evidence is kept. This is not a blocker.",
      );
    });
    if (response.status === 504)
      throw new Error(
        "This command took longer than 55 seconds, so Lux stopped it. If it used the browser, Lux restarted the browser: navigate again to continue. Sign-in, saved browser data and any recording in progress are gone.",
      );
    if (response.status !== 200)
      throw new Error(`Lux browser returned HTTP ${response.status}`);
    const result = JSON.parse(response.body);
    for (const [index, part] of (result.content || []).entries()) {
      if (part.type === "image") {
        const path = `/workspace/outputs/browser/observation-${Date.now()}-${index}.${part.mimeType === "image/jpeg" ? "jpg" : "png"}`;
        const image = Buffer.from(part.data, "base64");
        await writeFile(path, image);
        if (screenshot) await writeFile(latestScreenshot, image);
        result.content[index] = { type: "text", text: `Screenshot: ${path}` };
      }
    }
    console.log(shellToolText(result));
    if (result.isError) process.exitCode = 1;
    return;
  }
  const { serveBridge } = await import("./sandbox-browser-bridge-server.ts");
  await serveBridge();
}
void main().catch((error: unknown) => {
  let message = error instanceof Error ? error.message : "Unknown error";
  for (const [name, value] of Object.entries(process.env))
    if (value && /KEY|TOKEN|SECRET|PASSWORD/.test(name))
      message = message.replaceAll(value, "[redacted]");
  console.error("Lux browser bridge failed: " + message.slice(0, 1000));
  process.exitCode = 1;
});
