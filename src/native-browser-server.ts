import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import * as Effect from "effect/Effect";
import { chromium } from "playwright";
import { Executor } from "./executor.ts";
import { executionTask } from "./execution-scope.ts";
import { remoteConnection, remoteStore } from "./remote.ts";
import type { RPC } from "./remote.ts";
import { ensure, redact } from "./domain.ts";
import type { Run, Evidence } from "./domain.ts";
import { screenshotSchema } from "./finding-report.ts";
import { schemas, cleanupSchema } from "./tools.ts";

const outputDirectory = resolve(
  process.env.LUX_BROWSER_OUTPUT_DIR || "/workspace/outputs/browser",
);
async function main() {
  if (process.argv.includes("--check")) {
    await mkdir(outputDirectory, { recursive: true });
    let browser;
    try {
      browser = await chromium.launch({
        headless: true,
        chromiumSandbox: process.platform === "linux",
      });
      const page = await browser.newPage();
      await page.setContent("<h1>Lux browser ready</h1>");
      ensure(
        (await page.locator("h1").textContent()) === "Lux browser ready",
        "Browser startup check failed.",
      );
      await writeFile(
        resolve(outputDirectory, "browser-startup.json"),
        JSON.stringify({ ready: true, version: browser.version() }),
      );
    } catch (error) {
      await writeFile(
        resolve(outputDirectory, "browser-startup.json"),
        JSON.stringify({
          ready: false,
          error: redact(error instanceof Error ? error.message : String(error)),
        }),
      );
      throw error;
    } finally {
      await browser?.close();
    }
  } else {
    const origin = process.env.LUX_BROWSER_ORIGIN!;
    const runId = process.env.LUX_BROWSER_RUN_ID!;
    const token = process.env.LUX_BROWSER_TOKEN!;
    ensure(origin && runId && token, "Browser run authorization is missing.");
    const connection = remoteConnection(origin, runId, token);
    const rpc: RPC = (operation, method, args = [], signal) =>
      connection("native-browser", method, args, signal);
    const store = remoteStore(rpc);
    const executor = new Executor(store);
    const initial = await rpc<Run>("store", "bootstrap");
    if (process.env.LUX_TEST_USERNAME && process.env.LUX_TEST_PASSWORD)
      executor.login = {
        projectId: initial.snapshot.project.id,
        username: process.env.LUX_TEST_USERNAME,
        password: process.env.LUX_TEST_PASSWORD,
      };
    const server = new McpServer({ name: "lux-browser", version: "1.0.0" });
    const shutdown = new AbortController();
    let pendingActions: Promise<void> = Promise.resolve();
    const perform = async (
      task: () => Promise<Evidence | unknown>,
      signal: AbortSignal,
    ) => {
      try {
        const operation = pendingActions.then(() =>
          Effect.runPromise(executionTask(task), {
            signal: AbortSignal.any([signal, shutdown.signal]),
          }),
        );
        pendingActions = operation.then(
          () => undefined,
          () => undefined,
        );
        const output = await operation;
        const evidence = output as Evidence;
        const screenshot = evidence.observation?.screenshot
          ? screenshotSchema.parse(evidence.observation.screenshot)
          : undefined;
        let artifactPath: string | undefined;
        if (screenshot) {
          artifactPath = resolve(
            outputDirectory,
            "browser-" + evidence.id + ".jpg",
          );
          await mkdir(outputDirectory, { recursive: true });
          await writeFile(artifactPath, Buffer.from(screenshot.data, "base64"));
        }
        const content: (
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        )[] = [
          {
            type: "text",
            text: JSON.stringify(
              redact({
                ...evidence,
                observation: evidence.observation
                  ? { ...evidence.observation, screenshot: undefined }
                  : undefined,
                artifactPath,
              }),
            ),
          },
        ];
        if (screenshot)
          content.push({
            type: "image",
            data: screenshot.data,
            mimeType: screenshot.mediaType,
          });
        return { content };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: executor.redact(
                error instanceof Error ? error.message : String(error),
              ),
            },
          ],
        };
      }
    };
    server.registerTool(
      "browser",
      {
        description:
          "Use the isolated headless browser to test the approved target. Navigate, inspect controls, fill, click, and capture masked screenshots. Screenshot results include a saved file path. Use {{login:username}} and {{login:password}} for saved login fields. Register target cleanup before writes and verify deletion before finishing.",
        inputSchema: schemas.browser,
      },
      (args, extra) =>
        perform(
          async () =>
            executor.browserAction(await store.get("run", runId), args),
          extra.signal,
        ),
    );
    server.registerTool(
      "register_cleanup",
      {
        description:
          "Register an in-scope target resource and its absence check before creating disposable data.",
        inputSchema: cleanupSchema,
      },
      (args, extra) =>
        perform(
          async () =>
            executor.registerCleanup(await store.get("run", runId), args),
          extra.signal,
        ),
    );
    server.registerTool(
      "verify_cleanup",
      {
        description:
          "After deleting a registered target resource, verify its absence with the same identity and save the cleanup result. This does not repeat a delete.",
        inputSchema: z.object({ resourceId: z.string().uuid() }),
      },
      (args, extra) =>
        perform(async () => {
          const run = await store.get("run", runId);
          const resource = await store.get("resource", args.resourceId);
          ensure(
            resource.runId === runId,
            "Resource is outside this run.",
            403,
          );
          const evidence = await executor.http(run, {
            url: resource.verifyUrl,
            method: "GET",
            identity: resource.identity,
          });
          ensure(
            evidence.observation.status === resource.absentStatus,
            "Target resource deletion is not verified.",
          );
          await store.update("resource", resource.id, {
            state: "complete",
            error: undefined,
          });
          return evidence;
        }, extra.signal),
    );
    let closing: Promise<void> | undefined;
    const close = () =>
      (closing ||= (async () => {
        shutdown.abort();
        await pendingActions;
        await executor.close();
        await mkdir(outputDirectory, { recursive: true });
        await writeFile(
          resolve(outputDirectory, "browser-closed.json"),
          JSON.stringify({ runId, closed: true }),
        );
      })());
    const stop = () => {
      void close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    };
    server.server.onclose = () => {
      void close().catch((error) =>
        console.error(executor.redact(String(error))),
      );
    };
    process.stdin.once("end", stop);
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    await server.connect(new StdioServerTransport());
  }
}
void main().catch((error) => {
  console.error(redact(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
