import { nextReady } from "./next-ready.ts";
import { existsSync, createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { generateThumbnails } from "../scripts/design-thumbnails.ts";

// These routes use in-memory data. No database, login, or worker is needed.
export async function startDesignServer(directory: string) {
  await mkdir(directory, { recursive: true });
  let origin = process.env.LUX_DESIGN_URL;
  let child: ReturnType<typeof spawn> | undefined;
  const log = createWriteStream(`${directory}/server.log`);
  const close = async () => {
    const running = child;
    if (
      running?.exitCode === null &&
      running.signalCode === null &&
      running.pid
    ) {
      running.kill("SIGTERM");
      const force = setTimeout(() => running.kill("SIGKILL"), 5000);
      await new Promise<void>((done) => running.once("close", () => done()));
      clearTimeout(force);
    }
    log.end();
  };
  try {
    if (!origin) {
      await generateThumbnails();
      child = spawn(
        process.execPath,
        [
          "node_modules/next/dist/bin/next",
          existsSync(".next/BUILD_ID") ? "start" : "dev",
          "-H",
          "127.0.0.1",
          "-p",
          "0",
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      child.stdout?.pipe(log, { end: false });
      child.stderr?.pipe(log, { end: false });
      origin = await nextReady(child, undefined, "/design", 60000, false);
      return { origin, close };
    }
    const deadline = Date.now() + 60_000;
    while (true) {
      try {
        if (
          (
            await fetch(`${origin}/design`, {
              signal: AbortSignal.timeout(1000),
            })
          ).ok
        )
          break;
      } catch {
        /* Wait for the owned server. */
      }
      if (Date.now() > deadline)
        throw new Error(
          `Design server did not start. See ${directory}/server.log.`,
        );
      await new Promise((done) => setTimeout(done, 200));
    }
    return { origin, close };
  } catch (error) {
    await close();
    throw error;
  }
}
