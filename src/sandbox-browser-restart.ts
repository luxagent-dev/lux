// A sandbox can restart during a run. It keeps its files and loses its
// processes, so the browser server is gone. Start it again, once.
//
// Agents send commands together, so several can find the same dead server. The
// first to claim it starts the new one and the others wait. The claim stays: a
// server that does not start is not tried again by every later command.
import { spawn } from "node:child_process";
import { openSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { bridgeConfigPath as configPath } from "./sandbox-browser-bridge-config.ts";
const START_MS = 40000;

export async function restartServer(dead: string) {
  const changed = async () => (await readFile(configPath, "utf8")) !== dead;
  // Each server writes this file once, so its time names the dead server.
  const claim = `${configPath}.${(await stat(configPath)).mtimeMs}.restarted`;
  if (await changed()) return true;
  let exited = false;
  try {
    await writeFile(claim, "", { flag: "wx" });
    const log = openSync("/workspace/outputs/browser/bridge.log", "a");
    const server = spawn(
      "/bin/sh",
      [
        "-c",
        '. /workspace/lux-env.sh; exec "$0" "$1" serve',
        process.execPath,
        process.argv[1]!,
      ],
      { detached: true, stdio: ["ignore", log, log] },
    );
    server.once("exit", () => (exited = true));
    server.once("error", () => (exited = true));
    server.unref();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const until = (await stat(claim)).mtimeMs + START_MS;
  while (!exited && Date.now() < until) {
    if (await changed()) return true;
    if (await readFile(claim, "utf8")) return false;
    await wait(50);
  }
  // Other commands waiting for this server must not wait for the full time.
  if (exited) await writeFile(claim, "failed");
  return false;
}
