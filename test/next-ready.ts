import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";

// A different app may already answer on the requested port. Probe only
// after this child announces the socket it actually bound.
export async function nextReady(
  child: ChildProcess,
  expected: string | undefined,
  path = "/api/state",
  timeout = 30000,
  forwardErrors = true,
) {
  const lines = createInterface({ input: child.stdout! });
  let errors = "";
  const capture = (chunk: Buffer) => {
    errors = (errors + chunk.toString()).slice(-4096);
  };
  child.stderr!.on("data", capture);
  if (forwardErrors) child.stderr!.pipe(process.stderr, { end: false });
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(new Error(`Server did not start: ${expected ?? path}`)),
    timeout,
  );
  const failed = (error: Error) => controller.abort(error);
  const closed = (code: number | null, signal: string | null) =>
    failed(
      new Error(
        `Server exited during startup (${signal ?? code}): ${errors.trim()}`,
      ),
    );
  child.once("error", failed);
  child.once("close", closed);
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(controller.signal.reason),
        { once: true },
      );
      lines.on("line", (line) => {
        const local = /Local:\s+(http:\/\/(?:localhost|127\.0\.0\.1):\d+)/.exec(
          stripVTControlCharacters(line),
        );
        if (local) resolve(local[1]!);
      });
    });
    if (expected && origin !== expected)
      throw new Error(`Server started at ${origin}, expected ${expected}`);
    const response = await fetch(origin + path, { signal: controller.signal });
    if (path === "/api/state" ? response.status !== 401 : !response.ok)
      throw new Error(
        `Startup check for ${origin}${path} returned ${response.status}`,
      );
    return origin;
  } catch (error) {
    child.kill();
    throw controller.signal.reason ?? error;
  } finally {
    clearTimeout(timer);
    child.off("error", failed);
    child.off("close", closed);
    child.stderr!.off("data", capture);
    lines.close();
    child.stdout!.resume();
  }
}
