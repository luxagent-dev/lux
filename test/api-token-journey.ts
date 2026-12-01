import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { retainNativeArtifacts } from "../src/native-artifacts.ts";
import { checkPage } from "./ui-audit.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import type { Pool } from "pg";
import type { BrowserContext, Locator } from "playwright";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PostgresStore } from "../src/postgres.ts";
import { createToken } from "../src/customer-access.ts";
import { AgentsAPI } from "../src/provider.ts";
import { reconcileVanillaRun } from "../src/vanilla.ts";
import { command } from "../src/hosted-runs.ts";
import {
  requestAccountDeletion,
  eraseDeletedAccountKey,
} from "../src/account-openai.ts";

// Exercise the actual Next routes, browser forms, REST authentication and MCP.
// Only the provider is synthetic; the separate live qualification owns its proof.
export async function verifyApiTokenJourney({
  origin,
  pool,
  context: signedInContext,
}: {
  origin: string;
  pool: Pool;
  context: (id: string) => Promise<BrowserContext>;
}) {
  const receipts = [];
  await mkdir("test-results/api-token-journey", { recursive: true });
  for (const width of [1440, 390]) {
    const user = `user_token_journey_${randomUUID()}`;
    const store = new PostgresStore(`clerk:${user}`, pool);
    const stranger = new PostgresStore(
      `clerk:user_token_other_${randomUUID()}`,
      pool,
    );
    const access = {
      name: "Token journey",
      expiresInDays: 1,
      scopes: ["read", "write", "run", "credentials", "cleanup"],
    };
    const token = await createToken(store, access);
    const otherToken = await createToken(stranger, access);
    const context = await signedInContext(user);
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 960 });
    const call = (
      method: string,
      path: string,
      body?: unknown,
      bearer = token.token,
    ) =>
      fetch(origin + "/api/v1" + path, {
        method,
        headers: {
          authorization: "Bearer " + bearer,
          "content-type": "application/json",
          ...(method === "GET"
            ? {}
            : {
                "Idempotency-Key":
                  "journey_" + randomUUID().replaceAll("-", ""),
              }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const json = async (method: string, path: string, body?: unknown) => {
      const response = await call(method, path, body);
      const result = await response.json();
      assert(
        response.ok,
        JSON.stringify({ path, status: response.status, result }),
      );
      return result;
    };
    const choose = async (control: Locator, name: string) => {
      await control.click();
      await page.getByRole("option", { name, exact: true }).click();
    };
    const settings = async (name: string) => {
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByText(name, { exact: true }).click();
    };
    const vaults = new Set<string>(),
      sessions = new Map<string, any>();
    const delivered: string[] = [],
      configurations: unknown[] = [];
    const provider = createServer(async (request, response) => {
      const path = new URL(request.url!, "http://fixture.test").pathname;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = chunks.length
        ? JSON.parse(Buffer.concat(chunks).toString())
        : undefined;
      const reply = (value: unknown) => {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(value));
      };
      if (path === "/v1/vaults" && request.method === "POST") {
        const id = "vault_" + randomUUID();
        vaults.add(id);
        return reply({ id, metadata: body.metadata });
      }
      if (/\/vaults\/[^/]+\/credentials$/.test(path)) {
        delivered.push(body.auth.secret_value);
        assert.deepEqual(body.auth.networking, {
          type: "limited",
          allowed_hosts: ["httpbingo.org"],
        });
        return reply({ id: "credential_" + randomUUID() });
      }
      if (path.startsWith("/v1/vaults/") && request.method === "DELETE") {
        vaults.delete(path.split("/").at(-1)!);
        return reply({ deleted: true });
      }
      if (path === "/v1/agents/sessions" && request.method === "POST") {
        assert.deepEqual(body.vault_ids, [...vaults]);
        configurations.push(body);
        const session = {
          id: "sess_" + randomUUID(),
          status: "idle",
          usage: null,
          metadata: body.metadata,
          environment: { type: "openai_hosted", id: "env_fixture" },
        };
        sessions.set(session.id, session);
        return reply(session);
      }
      const artifactSession = path.split("/")[4] || "";
      if (path.endsWith("/artifacts"))
        return reply({
          data: sessions.has(artifactSession)
            ? [
                {
                  id: `artifact_export_${artifactSession}`,
                  session_id: artifactSession,
                  turn_id: "turn_file_export",
                  path: "/workspace/outputs/files/customers-export.csv",
                  size_bytes: 15,
                },
              ]
            : [],
          has_more: false,
        });
      if (path.endsWith("/content") && path.includes("/artifacts/")) {
        response.setHeader("content-type", "application/octet-stream");
        response.setHeader("content-length", 15);
        return response.end(Buffer.from("name\nAlice\nBob\n"));
      }
      if (/\/(turns|items|artifacts|traces|files)$/.test(path))
        return reply({ data: [], has_more: false });
      if (path.startsWith("/v1/agents/sessions/")) {
        const id = path.split("/")[4]!;
        if (request.method === "DELETE") {
          sessions.delete(id);
          return reply({ id, deleted: true });
        }
        if (sessions.has(id)) return reply(sessions.get(id));
      }
      response.statusCode = 404;
      reply({ error: { message: "Unknown synthetic provider request" } });
    });
    await new Promise<void>((resolve) =>
      provider.listen(0, "127.0.0.1", resolve),
    );
    const api = new AgentsAPI("sk-test-browser-openai");
    api.client.baseURL = `http://127.0.0.1:${(provider.address() as import("node:net").AddressInfo).port}/v1`;
    const mcp = new Client({ name: "token-journey", version: "1.0.0" });
    try {
      const project = await json("POST", "/projects", {
        name: "Token journey",
        origin: "https://httpbingo.org",
      });
      const csv = Buffer.from("name\nAlice\nBob\n");
      const file = await json("PUT", `/projects/${project.id}/files`, {
        fileId: randomUUID(),
        name: "customers.csv",
        contentBase64: csv.toString("base64"),
      });
      await page.goto(origin + "/#agents", { waitUntil: "domcontentloaded" });
      await page
        .getByRole("heading", { name: "Agents", exact: true })
        .waitFor();
      await settings("AI provider keys");
      await page.getByLabel("Key name", { exact: true }).fill("Personal");
      await page.getByLabel(/OpenAI API key/).fill("sk-test-browser-openai");
      await page
        .getByRole("button", { name: "Validate and save", exact: true })
        .click();
      await page.locator("#openai-editor").waitFor({ state: "hidden" });
      await settings("Credentials");
      await choose(
        page.getByLabel("Credential type", { exact: true }),
        "API token",
      );
      const name = "Echo test",
        secret = "journey_" + randomUUID(),
        replacement = "replaced_" + randomUUID();
      await page.getByLabel("Token name").fill(name);
      await page.getByLabel("Allowed API hosts").fill("httpbingo.org");
      await page.getByLabel("Credential value").fill(secret);
      await page.locator("#save-editor").click();
      await page.locator("#editor").waitFor({ state: "hidden" });
      assert(
        !JSON.stringify(
          await json("GET", `/projects/${project.id}/api-tokens`),
        ).includes(secret),
      );
      assert.equal(
        (
          await call(
            "GET",
            `/projects/${project.id}/api-tokens`,
            undefined,
            otherToken.token,
          )
        ).status,
        404,
      );
      await json("PUT", `/projects/${project.id}/api-tokens`, {
        name: "Not selected",
        value: "must-not-deliver",
        hosts: ["httpbingo.org"],
      });
      await page.locator("#new-agent").click();
      await page
        .locator("#editor")
        .getByLabel("What should Lux test?")
        .fill("Read the test API using Echo test.");
      await page.getByRole("checkbox", { name, exact: true }).check();
      await page
        .getByRole("button", { name: "More options", exact: true })
        .click();
      for (const label of ["gh 2.106.0", "Stripe CLI 1.55.15", "jq 1.8.2"])
        await page.getByRole("checkbox", { name: label, exact: true }).check();
      assert.equal(
        await page
          .locator("#editor")
          .getByLabel("What should Lux test?")
          .inputValue(),
        "Read the test API using Echo test.",
      );
      await page
        .getByRole("button", { name: "More options", exact: true })
        .evaluate((button) => button.scrollIntoView({ block: "start" }));
      const cliAudit = await checkPage(
        page,
        JSON.parse(await readFile("ui-policy.json", "utf8")),
      );
      await writeFile(
        `test-results/api-token-journey/cli-${width}.json`,
        JSON.stringify(cliAudit, null, 2),
      );
      await page.screenshot({
        path: `test-results/api-token-journey/cli-${width}.png`,
      });
      assert.equal(
        cliAudit.findings.length,
        0,
        JSON.stringify(cliAudit.findings),
      );
      if (width === 1440) {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 720,
          height: 480,
          deviceScaleFactor: 2,
          mobile: false,
        });
        await page
          .getByRole("checkbox", { name: "jq 1.8.2", exact: true })
          .scrollIntoViewIfNeeded();
        const zoomAudit = await checkPage(
          page,
          JSON.parse(await readFile("ui-policy.json", "utf8")),
        );
        assert.equal(
          zoomAudit.findings.length,
          0,
          JSON.stringify(zoomAudit.findings),
        );
        await writeFile(
          "test-results/api-token-journey/cli-zoom.json",
          JSON.stringify(zoomAudit, null, 2),
        );
        await page.screenshot({
          path: "test-results/api-token-journey/cli-zoom.png",
        });
        await cdp.send("Emulation.clearDeviceMetricsOverride");
        await cdp.detach();
        await page.setViewportSize({ width, height: 960 });
      }

      assert.equal(await page.locator("#agent-file-upload").count(), 0);
      await page
        .getByRole("checkbox", { name: "customers.csv", exact: true })
        .check();
      assert(
        await page
          .getByRole("checkbox", { name: "customers.csv", exact: true })
          .isChecked(),
      );
      assert(
        (await json("GET", `/projects/${project.id}/files`)).some(
          (item: { id: string }) => item.id === file.id,
        ),
      );
      assert.equal(
        (await call("GET", `/files/${file.id}`, undefined, otherToken.token))
          .status,
        404,
      );
      assert.deepEqual(
        Buffer.from(
          (await json("GET", `/files/${file.id}`)).contentBase64,
          "base64",
        ),
        csv,
      );
      await json("PUT", `/projects/${project.id}/files`, {
        fileId: randomUUID(),
        name: "not-selected.csv",
        contentBase64: Buffer.from("not delivered").toString("base64"),
      });
      await page.screenshot({
        path: `test-results/api-token-journey/selected-${width}.png`,
      });
      await page.locator("#save-editor").click();
      await page.locator("#editor").waitFor({ state: "hidden" });
      const closeConnections = page.getByRole("button", {
        name: "Close Connections",
        exact: true,
      });
      await closeConnections.click();
      await closeConnections.waitFor({ state: "hidden" });
      const agent = (await store.list("agent"))[0]!;
      assert.deepEqual(agent.apiCredentials, [name]);
      assert.deepEqual(agent.software?.clis, [
        "gh@2.106.0",
        "stripe@1.55.15",
        "jq@1.8.2",
      ]);
      assert.deepEqual(agent.inputFiles, [file.id]);
      for (const extra of [
        { packages: [{ name: "not-approved", version: "1.0.0" }] },
        { setup: [{ program: "node", args: ["-e", "process.exit(0)"] }] },
        {
          commands: [
            { program: "node", prefix: ["-e"], purpose: "Custom code" },
          ],
        },
        { credentials: [{ label: "Custom", variable: "CUSTOM_TOKEN" }] },
      ]) {
        assert.equal(
          (
            await call("PATCH", `/agents/${agent.id}`, {
              software: { clis: ["gh@2.106.0"], ...extra },
            })
          ).status,
          403,
        );
      }
      await json("PATCH", `/agents/${agent.id}`, {
        mode: "vanilla",
        maxMinutes: 1,
        maxCostCents: 25,
      });
      const runs: string[] = [];
      for (const value of [secret, replacement]) {
        const run = await json("POST", `/agents/${agent.id}/runs`, {});
        runs.push(run.id);
        await reconcileVanillaRun(store, run.id, api);
        assert.equal((await store.get("run", run.id)).state, "running");
        assert.equal(delivered.at(-1), value);
        const cliConfig = configurations.at(-1) as any;
        assert.match(cliConfig.input, /GH_TOKEN/);
        assert.match(cliConfig.input, /--request-header/);
        const selection = cliConfig.environment.files.find(
          (item: any) => item.path === "/workspace/lux-cli/selection.json",
        );
        assert.deepEqual(
          JSON.parse(Buffer.from(selection.data, "base64").toString()),
          ["gh@2.106.0", "stripe@1.55.15", "jq@1.8.2"],
        );
        assert.match(
          cliConfig.environment.setup_commands[0].command,
          /^env -i /,
        );
        assert(!JSON.stringify(cliConfig).includes(value));

        await retainNativeArtifacts(
          store,
          await store.get("run", run.id),
          api,
          "turn_file_export",
          [secret, replacement],
          false,
        );
        const output = (await json("GET", `/runs/${run.id}/files`))[0];
        assert.equal(output.name, "customers-export.csv");
        assert.equal(
          (
            await call(
              "GET",
              `/evidence/${output.id}/file`,
              undefined,
              otherToken.token,
            )
          ).status,
          404,
        );
        const inputs = (configurations.at(-1) as any).environment.files.filter(
          (item: any) => item.path.startsWith("/workspace/inputs/"),
        );
        assert.equal(inputs.length, 1);
        assert.equal(
          inputs[0].path,
          `/workspace/inputs/${file.id}/customers.csv`,
        );
        assert.deepEqual(Buffer.from(inputs[0].data, "base64"), csv);
        assert.equal(
          (
            await call("DELETE", `/projects/${project.id}/files`, {
              fileId: file.id,
            })
          ).status,
          409,
        );
        assert.equal(
          (await call("DELETE", `/projects/${project.id}/api-tokens`, { name }))
            .status,
          409,
        );
        assert.equal(
          (
            await call("PUT", `/projects/${project.id}/api-tokens`, {
              name,
              value: replacement,
              hosts: ["httpbingo.org"],
            })
          ).status,
          409,
        );
        await json("POST", `/runs/${run.id}/control`, { command: "stop" });
        for (
          let attempt = 0;
          attempt < 3 && (await store.get("run", run.id)).state !== "stopped";
          attempt++
        )
          await reconcileVanillaRun(store, run.id, api);
        assert.equal((await store.get("run", run.id)).state, "stopped");
        assert.equal(vaults.size, 0);
        assert.equal(sessions.size, 0);
        assert.deepEqual(
          Buffer.from(
            (await json("GET", `/evidence/${output.id}/file`)).contentBase64,
            "base64",
          ),
          csv,
        );
        await page.goto(origin + `/#run/${run.id}`, {
          waitUntil: "domcontentloaded",
        });
        const downloadButton = page.getByRole("button", {
          name: "Download customers-export.csv",
          exact: true,
        });
        await downloadButton.waitFor();
        await page.screenshot({
          path: `test-results/api-token-journey/output-before-${width}.png`,
        });
        const [download] = await Promise.all([
          page.waitForEvent("download"),
          downloadButton.click(),
        ]);
        assert.deepEqual(await readFile((await download.path())!), csv);
        const audit = await checkPage(
          page,
          JSON.parse(await readFile("ui-policy.json", "utf8")),
        );
        assert.equal(audit.findings.length, 0, JSON.stringify(audit.findings));
        await writeFile(
          `test-results/api-token-journey/output-audit-${width}.json`,
          JSON.stringify(audit, null, 2),
        );
        await page.screenshot({
          path: `test-results/api-token-journey/output-${width}.png`,
        });
        if (value === secret)
          await json("PUT", `/projects/${project.id}/api-tokens`, {
            name,
            value: replacement,
            hosts: ["httpbingo.org"],
          });
      }
      await page.goto(origin + `/#agent/${agent.id}`, {
        waitUntil: "domcontentloaded",
      });
      await page
        .getByRole("button", { name: "Edit agent settings", exact: true })
        .click();
      const ghChoice = page.getByRole("checkbox", {
        name: "gh 2.106.0",
        exact: true,
      });
      const moreOptions = page.getByRole("button", {
        name: "More options",
        exact: true,
      });
      if ((await moreOptions.getAttribute("aria-expanded")) !== "true")
        await moreOptions.click();
      await ghChoice.waitFor({ state: "visible" });
      assert(await ghChoice.isChecked());
      await ghChoice.focus();
      await page.keyboard.press("Space");
      assert(!(await ghChoice.isChecked()));
      for (const label of ["Stripe CLI 1.55.15", "jq 1.8.2"])
        await page
          .getByRole("checkbox", { name: label, exact: true })
          .uncheck();
      assert.equal(
        await page
          .locator("#editor")
          .getByLabel("What should Lux test?")
          .inputValue(),
        "Read the test API using Echo test.",
      );
      await page.locator("#save-editor").click();
      await page.locator("#editor").waitFor({ state: "hidden" });
      assert.equal((await store.get("agent", agent.id)).software, undefined);
      assert.equal(delivered.length, 2);
      for (const value of [secret, replacement, "must-not-deliver"]) {
        assert(!JSON.stringify(configurations).includes(value));
        assert(
          !JSON.stringify(
            await page.evaluate(() => ({
              local: { ...localStorage },
              session: { ...sessionStorage },
            })),
          ).includes(value),
        );
      }
      await mcp.connect(
        new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
          requestInit: { headers: { authorization: "Bearer " + token.token } },
        }),
      );
      const generated = (await json("GET", `/runs/${runs.at(-1)}/files`))[0];
      const generatedRead = await mcp.callTool({
        name: "lux_get_evidence_by_id_file",
        arguments: { id: generated.id },
      });
      assert(!generatedRead.isError, JSON.stringify(generatedRead));
      const generatedResult = JSON.parse(
        (generatedRead.content as { text: string }[])[0]!.text,
      ).result;
      assert.deepEqual(
        Buffer.from(generatedResult.contentBase64, "base64"),
        csv,
      );
      const cli = await promisify(execFile)(
        process.execPath,
        ["scripts/lux.mjs", "GET", `/evidence/${generated.id}/file`],
        {
          env: { ...process.env, LUX_URL: origin, LUX_API_TOKEN: token.token },
        },
      );
      assert.deepEqual(
        Buffer.from(JSON.parse(cli.stdout).contentBase64, "base64"),
        csv,
      );
      const fileRead = await mcp.callTool({
        name: "lux_get_files_by_id",
        arguments: { id: file.id },
      });
      assert(!fileRead.isError, JSON.stringify(fileRead));
      const fileResult = JSON.parse(
        (fileRead.content as { text: string }[])[0]!.text,
      ).result;
      assert.deepEqual(Buffer.from(fileResult.contentBase64, "base64"), csv);
      const fileRemoved = await mcp.callTool({
        name: "lux_delete_projects_by_id_files",
        arguments: { id: project.id, body: { fileId: file.id } },
      });
      assert(!fileRemoved.isError, JSON.stringify(fileRemoved));
      assert.equal((await call("GET", `/files/${file.id}`)).status, 404);
      const removed = await mcp.callTool({
        name: "lux_delete_projects_by_id_api_tokens",
        arguments: { id: project.id, body: { name } },
      });
      assert(!removed.isError, JSON.stringify(removed));
      assert.equal(
        (await json("GET", `/projects/${project.id}/api-tokens`)).some(
          (item: { name: string }) => item.name === name,
        ),
        false,
      );
      assert.equal(
        (await call("POST", `/agents/${agent.id}/runs`, {})).status,
        409,
      );
      receipts.push({
        width,
        passed: true,
        runs,
        browserSaveAndSelection: true,
        cliSelectionPersistedAndCleared: true,
        cliKeyboardSelection: true,
        restReplacement: true,
        mcpRemoval: true,
        otherAccountDenied: true,
        mutationsWaitedForCleanup: true,
        selectedOnly: true,
        inputFileBytesMatched: true,
        mcpFileReadAndRemoval: true,
        generatedExportRetrievedAfterSessionDeletion: true,
        plaintextAbsentFromSessionAndBrowserStorage: true,
        providerCopiesRemoved: true,
      });
    } catch (error) {
      await page
        .screenshot({
          path: `test-results/api-token-journey/failure-${width}.png`,
          fullPage: true,
        })
        .catch(() => {});
      await writeFile(
        `test-results/api-token-journey/failure-${width}.json`,
        JSON.stringify(
          {
            error: String(error),
            url: page.url(),
            text: await page
              .locator("body")
              .innerText()
              .catch(() => "Unavailable"),
          },
          null,
          2,
        ),
      );
      throw error;
    } finally {
      try {
        for (const run of await store.list("run")) {
          if (
            !run.completedAt &&
            !["completed", "stopped", "failed"].includes(run.state)
          ) {
            await command(store, run.id, "stop");
            for (
              let attempt = 0;
              attempt < 3 &&
              (await store.get("run", run.id)).state !== "stopped";
              attempt++
            )
              await reconcileVanillaRun(store, run.id, api);
          }
        }
        assert.equal(vaults.size, 0);
        assert.equal(sessions.size, 0);
        for (const account of [store, stranger]) {
          await requestAccountDeletion(account);
          await eraseDeletedAccountKey(account);
          assert.equal(
            (
              await account.query("SELECT 1 FROM lux_files WHERE owner=$1", [
                account.owner,
              ])
            ).rowCount,
            0,
          );
        }
      } finally {
        await mcp.close();
        await context.close();
        provider.closeAllConnections();
        await new Promise<void>((resolve) => provider.close(() => resolve()));
      }
    }
  }
  await writeFile(
    "test-results/api-token-journey/receipt.json",
    JSON.stringify(
      {
        passed: true,
        provider: "synthetic; live header substitution is verified separately",
        receipts,
      },
      null,
      2,
    ) + "\n",
  );
}
