import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";
import type { Storage } from "./storage.ts";
import { Store } from "./sqlite-store.ts";
import { nativeApiTokens } from "./native-api-tokens.ts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import * as z from "zod";
import * as Effect from "effect/Effect";
import { Executor } from "./executor.ts";
import { executionTask } from "./execution-scope.ts";
import { remoteConnection, remoteStore } from "./remote.ts";
import type { RPC } from "./remote.ts";
import { ensure, redact } from "./domain.ts";
import type { Run, Evidence } from "./domain.ts";
import { screenshotSchema } from "./finding-report.ts";
import {
  BrowserObservationPresenter,
  withoutRepeats,
} from "./browser-observation.ts";
import { schemas, cleanupSchema, descriptions } from "./tools.ts";

const outputDirectory = resolve(
  process.env.LUX_BROWSER_OUTPUT_DIR || "/workspace/outputs/browser",
);
// A long response would fill the agent's context, and every later request pays
// to read it again. Show the start and keep every full text in a file.
const SHOWN_BODY_CHARACTERS = 4000;
const SHOWN_PAGE_CHARACTERS = 6000;
async function main() {
  // Provider images may use Node 22, which does not enable proxy-aware fetch
  // through NODE_USE_ENV_PROXY. Control RPCs use the sandbox's egress proxy.
  if (
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    process.env.https_proxy ||
    process.env.http_proxy
  )
    setGlobalDispatcher(new EnvHttpProxyAgent());
  if (process.argv.includes("--check")) {
    await mkdir(outputDirectory, { recursive: true });
    let browser;
    try {
      const { chromium } = await import("playwright");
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
    const localDirectory = process.env.LUX_LOCAL_RUN_DIRECTORY;
    ensure(
      runId && (localDirectory || (origin && token)),
      "Browser run authorization is missing.",
    );
    const connection = localDirectory
      ? undefined
      : remoteConnection(origin, runId, token);
    const rpc: RPC = (operation, method, args, signal) => {
      ensure(connection, "This local run has no hosted connection.");
      return connection("native-browser", method, args, signal);
    };
    const store: Storage = localDirectory
      ? new Store(localDirectory)
      : remoteStore(rpc);
    const executor = new Executor(store);
    let startup: { ready: boolean; error?: string; exitCode?: number } = {
      ready: true,
    };
    if (process.env.LUX_BROWSER_STARTUP_STATUS) {
      try {
        startup = z
          .object({
            ready: z.boolean(),
            error: z.string().optional(),
            exitCode: z.number().int().optional(),
          })
          .parse(
            JSON.parse(
              await readFile(process.env.LUX_BROWSER_STARTUP_STATUS, "utf8"),
            ),
          );
      } catch (error) {
        startup = {
          ready: false,
          error: "Browser startup status is unavailable. " + String(error),
        };
      }
    }
    const initial = localDirectory
      ? await store.get("run", runId)
      : await rpc<Run>(
          "store",
          startup.ready && process.env.LUX_BROWSER_LAZY_START !== "1"
            ? "bootstrap"
            : "get",
          startup.ready && process.env.LUX_BROWSER_LAZY_START !== "1"
            ? []
            : ["run", runId],
        );
    executor.useRunAccess(initial.snapshot.project.id, {
      ...(process.env.LUX_TEST_USERNAME && process.env.LUX_TEST_PASSWORD
        ? {
            login: {
              username: process.env.LUX_TEST_USERNAME,
              password: process.env.LUX_TEST_PASSWORD,
            },
          }
        : {}),
      apiTokens: nativeApiTokens(process.env),
    });
    if (!startup.ready) {
      await mkdir(outputDirectory, { recursive: true });
      startup.error = executor.redact(
        startup.error || "Browser startup failed.",
      );
      await writeFile(
        process.env.LUX_BROWSER_STARTUP_STATUS!,
        JSON.stringify(startup),
      );
      try {
        const log = resolve(outputDirectory, "setup.log");
        await writeFile(log, executor.redact(await readFile(log, "utf8")));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await writeFile(
        resolve(outputDirectory, "failure-context.json"),
        JSON.stringify({
          operation: "browser_setup",
          exitCode: startup.exitCode,
          requestedUrl: initial.snapshot.project.origin,
          error: executor.redact(startup.error || "Browser startup failed."),
          timestamp: new Date().toISOString(),
        }),
      );
    }
    const server = new McpServer({ name: "lux-browser", version: "1.0.0" });
    const shutdown = new AbortController();
    let pendingActions: Promise<void> = Promise.resolve();
    const browserObservations = new BrowserObservationPresenter();
    const responses = new Map<string, { path: string; length: number }>();
    let responseDirectory: Promise<string> | undefined;
    const saveText = async (evidenceId: string, body: string) => {
      responseDirectory ??= mkdtemp(resolve(tmpdir(), "lux-responses-"));
      const path = resolve(await responseDirectory, `${evidenceId}.txt`);
      await writeFile(path, body, { mode: 0o600 });
      return path;
    };
    executor.onResponse = async (evidenceId, body) => {
      const path = await saveText(evidenceId, body);
      responses.set(evidenceId, { path, length: body.length });
    };
    // An inspect with a selector asked for that part, so it stays complete.
    const presentPage = async (evidence: Evidence) => {
      const view = browserObservations.present(evidence);
      const { body } = view.observation;
      if (
        (evidence.action.selector &&
          ["inspect", "accessibility"].includes(
            String(evidence.action.action),
          )) ||
        typeof body !== "string" ||
        body.length <= SHOWN_PAGE_CHARACTERS
      )
        return view;
      return {
        ...view,
        observation: {
          ...view.observation,
          body: body.slice(0, SHOWN_PAGE_CHARACTERS),
          bodyTruncated: true,
          bodyCharacters: body.length,
          bodyFile: await saveText(evidence.id, body),
        },
      };
    };
    let browserStarted = process.env.LUX_BROWSER_LAZY_START !== "1";
    const perform = async (
      task: () => Promise<unknown>,
      signal: AbortSignal,
      full = false,
    ) => {
      try {
        ensure(
          startup.ready,
          "Browser setup failed: " +
            executor.redact(startup.error || "Browser startup failed."),
          503,
        );
        const operation = pendingActions.then(async () => {
          if (!browserStarted && connection) {
            await rpc("store", "bootstrap", []);
            browserStarted = true;
          }
          return Effect.runPromise(executionTask(task), {
            signal: AbortSignal.any([signal, shutdown.signal]),
          });
        });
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
        const response = full ? undefined : responses.get(evidence.id);
        const presented =
          evidence.kind === "browser" && !full
            ? await presentPage(evidence)
            : response
              ? {
                  ...evidence,
                  observation: {
                    ...evidence.observation,
                    ...(response.length > SHOWN_BODY_CHARACTERS
                      ? {
                          body: String(evidence.observation.body).slice(
                            0,
                            SHOWN_BODY_CHARACTERS,
                          ),
                          bodyTruncated: true,
                          bodyCharacters: response.length,
                        }
                      : {}),
                    bodyFile: response.path,
                  },
                }
              : evidence;
        const said =
          full || !evidence.observation ? presented : withoutRepeats(presented);
        const content: (
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        )[] = [
          {
            type: "text",
            text: JSON.stringify(
              redact({
                ...said,
                observation: evidence.observation
                  ? {
                      ...said.observation,
                      screenshot: undefined,
                      // The saved evidence keeps the video. As text it would fill
                      // the agent's context.
                      ...(evidence.observation.recording
                        ? {
                            recording: {
                              mediaType:
                                evidence.observation.recording.mediaType,
                              bytes: Buffer.byteLength(
                                evidence.observation.recording.data,
                                "base64",
                              ),
                            },
                          }
                        : {}),
                    }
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
        description: descriptions.browser,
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
      "read_evidence",
      {
        description: descriptions.read_evidence,
        inputSchema: schemas.read_evidence,
      },
      (args, extra) =>
        perform(
          async () => {
            const evidence = await store.get("evidence", args.evidenceId);
            ensure(
              evidence.runId === runId && evidence.kind !== "trace",
              "Evidence is outside this run.",
              403,
            );
            return evidence;
          },
          extra.signal,
          true,
        ),
    );
    server.registerTool(
      "http_request",
      {
        description: `Send an HTTP request through Lux scope and credential enforcement and save its evidence. bodyFile holds the full body, so a script can read it without another request. A body over ${SHOWN_BODY_CHARACTERS} characters is cut short here. Read only the parts you need from it, for example with node or python, instead of printing it all. If you cannot open that file, use read_evidence with the evidence id.`,
        inputSchema: schemas.http_request,
      },
      (args, extra) =>
        perform(
          async () => executor.http(await store.get("run", runId), args),
          extra.signal,
        ),
    );
    if (localDirectory) {
      if (initial.snapshot.agent.software)
        server.registerTool(
          "computer",
          {
            description:
              "Run a command from the approved software plan and save its evidence.",
            inputSchema: schemas.computer,
          },
          (args, extra) =>
            perform(
              async () =>
                executor.computer(await store.get("run", runId), args),
              extra.signal,
            ),
        );
      if (initial.snapshot.agent.mcpTools.length)
        server.registerTool(
          "mcp",
          {
            description:
              "Call a selected target MCP tool through Lux scope and credential enforcement.",
            inputSchema: schemas.mcp,
          },
          (args, extra) =>
            perform(
              async () => executor.mcp(await store.get("run", runId), args),
              extra.signal,
            ),
        );
    }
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
        if (localDirectory) await store.close();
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
