import { reviewUnmeasuredContrast } from "./ui-contrast.ts";
// Real browser -> Next/Clerk -> customer API -> PostgreSQL; only vendor HTTP is
// synthetic. Exercises named-key management, agent choice and a temporary run choice.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { BrowserContext } from "playwright";
import type { Pool } from "pg";
import { checkPage } from "./ui-audit.ts";
export async function verifyNamedKeys({
  origin,
  pool,
  context,
}: {
  origin: string;
  pool: Pool;
  context: (sub: string) => Promise<BrowserContext>;
}) {
  const output = "test-results/named-keys-browser";
  await mkdir(output, { recursive: true });
  await pool.query(
    "UPDATE lux_records SET data=data||jsonb_build_object('state','stopped','completedAt',now()::text) WHERE owner LIKE 'clerk:user_named_%' AND kind='run'",
  );
  const policy = JSON.parse(await readFile("ui-policy.json", "utf8")),
    receipts: unknown[] = [];
  for (const [provider, model, label] of [
    ["openai", "gpt-6-luna", "OpenAI"],
    ["anthropic", "claude-sonnet-5-5", "Anthropic"],
    ["google", "gemini-4-hydrogen", "Google"],
  ] as const)
    for (const width of [390, 1440])
      for (const theme of ["light", "dark"] as const) {
        const user = "user_named_" + randomUUID(),
          owner = "clerk:" + user,
          ctx = await context(user);
        const page = await ctx.newPage();
        let startPayload: Record<string, unknown> | undefined;
        page.on("request", (request) => {
          if (
            request.method() === "POST" &&
            /\/agents\/[^/]+\/runs$/.test(new URL(request.url()).pathname)
          )
            startPayload = request.postDataJSON();
        });
        page.setDefaultTimeout(15000);
        await page.setViewportSize({ width, height: 1050 });
        await page.emulateMedia({
          colorScheme: theme,
          reducedMotion: "reduce",
        });
        const csrf = (
          await (await ctx.request.get(origin + "/api/state")).json()
        ).csrf;
        const api = async (method: string, path: string, data?: unknown) => {
          const response = await ctx.request.fetch(origin + "/api" + path, {
            method,
            headers: { origin, "x-lux-csrf": csrf },
            ...(data === undefined ? {} : { data }),
          });
          const body = await response.json();
          assert(
            response.ok(),
            JSON.stringify({ path, status: response.status(), body }),
          );
          return body;
        };
        await api(
          "PUT",
          provider === "openai"
            ? "/account/openai-key"
            : `/account/provider-keys/${provider}`,
          { apiKey: "sk-test-browser-openai" },
        );
        await api("PATCH", "/account/launch-defaults", { model });
        await page.goto(origin + "/#feed", { waitUntil: "domcontentloaded" });
        await page
          .getByRole("button", {
            name: width === 390 ? "More" : "Settings",
            exact: true,
          })
          .waitFor();
        await page.evaluate((value) => {
          document.documentElement.dataset.mode = value;
        }, theme);
        const openKeys = async () => {
          if (width === 390)
            await page
              .getByRole("navigation", { name: "Mobile navigation" })
              .getByRole("button", { name: "More", exact: true })
              .click();
          await page
            .getByRole("button", { name: "Settings", exact: true })
            .click();
          await page
            .getByRole(width === 390 ? "button" : "menuitem", {
              name: /^Provider keys(?:\s|$)/,
            })
            .click();
          await page
            .getByLabel("Provider", { exact: true })
            .selectOption(provider);
          await page.getByLabel("Saved key", { exact: true }).waitFor();
        };
        const audit = async (state: string) => {
          await page.evaluate((mode) => {
            document.documentElement.dataset.mode = mode;
          }, theme);
          await page.mouse.move(0, 0);
          const report = await checkPage(page, policy);
          await writeFile(
            `${output}/${provider}-${width}-${theme}-${state}.json`,
            JSON.stringify(report, null, 2),
          );
          await page.screenshot({
            path: `${output}/${provider}-${width}-${theme}-${state}.png`,
            fullPage: true,
          });
          const contrastReview = await reviewUnmeasuredContrast(
            page,
            report.findings,
          );
          await writeFile(
            `${output}/${provider}-${width}-${theme}-${state}-contrast.json`,
            JSON.stringify(contrastReview, null, 2),
          );
          assert.deepEqual(
            report.findings.filter(
              (f) => !(f.rule === "text-contrast" && f.status === "unresolved"),
            ),
            [],
          );
          receipts.push({
            provider,
            width,
            theme,
            state,
            findings: report.findings,
          });
        };
        await openKeys();
        await page
          .getByLabel("Saved key", { exact: true })
          .selectOption("__new");
        await page
          .getByLabel("Key name", { exact: true })
          .fill("Acme production");
        await page.getByLabel("Key alias", { exact: true }).fill("acme");
        await page
          .getByLabel(new RegExp(`${label} API key`))
          .fill("sk-test-named-acme");
        assert.equal(
          await page
            .getByLabel(new RegExp(`${label} API key`))
            .getAttribute("type"),
          "password",
        );
        await audit("add-key");
        await page
          .getByRole("button", { name: "Validate and save", exact: true })
          .click();
        await page
          .getByRole("heading", { name: "Provider keys", exact: true })
          .waitFor({ state: "hidden" });
        await openKeys();
        await page
          .getByLabel("Saved key", { exact: true })
          .selectOption("acme");
        await page
          .getByRole("button", { name: "Use as default", exact: true })
          .click();
        await page
          .getByText("Default billing account.", { exact: true })
          .waitFor();
        await page
          .getByLabel("Key name", { exact: true })
          .fill("Acme workspace");
        await page
          .getByRole("button", { name: "Save name", exact: true })
          .click();
        await page
          .getByRole("heading", { name: "Provider keys", exact: true })
          .waitFor({ state: "hidden" });
        const catalog = await api("GET", "/account/provider-keys");
        assert(
          catalog.keys.some(
            (k: any) =>
              k.provider === provider &&
              k.id === "acme" &&
              k.name === "Acme workspace" &&
              k.isDefault,
          ),
        );
        assert(!JSON.stringify(catalog).includes("sk-test-named-acme"));
        await api("PUT", "/account/provider-keys", {
          provider,
          id: "personal",
          name: "Personal",
          apiKey: "sk-test-named-personal",
        });
        await page.goto(origin + "/#agents", { waitUntil: "domcontentloaded" });
        await page
          .getByRole("button", { name: "Set up manually", exact: true })
          .click();
        await page.locator("#f-projectOrigin").fill("https://example.com");
        await page.locator("#f-task").fill("Checkout tests");
        await page.getByLabel("Model", { exact: true }).selectOption(model);
        await page
          .getByLabel("Billing account", { exact: true })
          .selectOption("acme");
        await audit("create-agent");
        await page.locator("#save-editor").click();
        await page.locator("#editor").waitFor({ state: "hidden" });
        const connection = page.getByRole("button", {
          name: "Close Connections",
          exact: true,
        });
        await connection.waitFor();
        await connection.click();
        await page
          .getByRole("heading", { name: "Connections", exact: true })
          .waitFor({ state: "hidden" });
        const agentId = new URL(page.url()).hash.slice("#agent/".length);
        const agent = await api("GET", `/agents/${agentId}`);
        assert.equal(agent.providerKeyId, "acme");
        assert.equal(agent.model, model);
        await page
          .getByRole("button", { name: "Edit agent settings", exact: true })
          .click();
        const account = page.getByLabel("Billing account", { exact: true });
        await account.selectOption("acme");
        await account
          .locator('option[value="personal"]')
          .waitFor({ state: "attached" });
        assert.equal(await account.locator("option").count(), 4);
        await audit("agent-choice");
        await page
          .getByRole("button", { name: "Save settings", exact: true })
          .click();
        await page.locator("#agent-settings").waitFor({ state: "hidden" });
        assert.equal(
          (await api("GET", `/agents/${agent.id}`)).providerKeyId,
          "acme",
        );
        if (provider === "openai" && width === 1440 && theme === "light") {
          await pool.query(
            "UPDATE lux_saved_provider_keys SET validated=false WHERE owner=$1 AND provider=$2 AND id='acme'",
            [owner, provider],
          );
          await page
            .getByRole("button", { name: "Run now", exact: true })
            .click();
          await page
            .getByRole("heading", { name: "Cannot start run", exact: true })
            .waitFor();
          await page
            .getByLabel("Billing account", { exact: true })
            .selectOption("personal");
          await page
            .getByRole("heading", { name: "Start run", exact: true })
            .waitFor();
          assert.equal(
            (
              await pool.query(
                "SELECT 1 FROM lux_records WHERE owner=$1 AND kind='run'",
                [owner],
              )
            ).rowCount,
            0,
          );
          await audit("recover-key-choice");
        } else {
          await page
            .getByRole("button", { name: "Run with another key", exact: true })
            .click();
        }
        await page
          .getByRole("heading", { name: "Start run", exact: true })
          .waitFor();
        await page
          .getByLabel("Billing account", { exact: true })
          .selectOption("personal");
        await page
          .getByText("Billed through Personal.", { exact: true })
          .waitFor();
        await audit("run-override");
        await api("PUT", "/account/provider-key-default", {
          provider,
          id: "default",
        });
        if (provider === "openai" && width === 1440 && theme === "dark") {
          await api("PUT", "/account/provider-keys", {
            provider,
            id: "personal",
            name: "Personal",
            apiKey: "sk-test-named-rotated",
          });
          const rechecked = page.waitForResponse((response) =>
            response.url().endsWith(`/agents/${agent.id}/preflight`),
          );
          await page.locator("#confirm-start").click();
          await page
            .locator("#preflight-error")
            .filter({ hasText: /key changed/ })
            .waitFor();
          await rechecked;
          assert.equal(
            (
              await pool.query(
                "SELECT 1 FROM lux_records WHERE owner=$1 AND kind='run'",
                [owner],
              )
            ).rowCount,
            0,
          );
          await audit("changed-key-review");
        }
        await page.locator("#confirm-start").click();
        await page.locator("#preflight-dialog").waitFor({ state: "hidden" });
        const run = (
          await pool.query(
            "SELECT data FROM lux_records WHERE owner=$1 AND kind='run' ORDER BY data->>'createdAt' DESC LIMIT 1",
            [owner],
          )
        ).rows[0].data;
        assert.equal(run.providerKeyId, "personal");
        assert.equal(
          startPayload?.providerKeyRevision,
          run.providerKeyRevision,
        );
        assert.equal(run.providerKeyName, "Personal");
        assert.equal(
          (await api("GET", `/agents/${agent.id}`)).providerKeyId,
          "acme",
        );
        await openKeys();
        await page
          .getByLabel("Saved key", { exact: true })
          .selectOption("personal");
        await page
          .getByLabel(new RegExp(`${label} API key`))
          .fill("sk-test-named-replacement");
        await page
          .getByRole("button", { name: "Validate and save", exact: true })
          .click();
        await page
          .locator("#openai-error")
          .filter({ hasText: /Stop.*runs/ })
          .waitFor();
        assert.equal(
          await page.getByLabel(new RegExp(`${label} API key`)).inputValue(),
          "sk-test-named-replacement",
        );
        await audit("protected-key");
        await page
          .getByRole("button", { name: "Close Provider keys", exact: true })
          .click();
        await pool.query(
          "UPDATE lux_records SET data=data||jsonb_build_object('state','stopped','completedAt',now()::text) WHERE owner=$1 AND kind='run'",
          [owner],
        );
        await openKeys();
        await page
          .getByLabel("Saved key", { exact: true })
          .selectOption("personal");
        await page
          .getByRole("button", { name: "Remove key", exact: true })
          .click();
        await page
          .getByRole("heading", { name: "Provider keys", exact: true })
          .waitFor({ state: "hidden" });
        assert(
          !(await api("GET", "/account/provider-keys")).keys.some(
            (k: any) => k.provider === provider && k.id === "personal",
          ),
        );
        await ctx.close();
      }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        passed: true,
        command:
          "LUX_NAMED_KEYS_ONLY=1 LUX_TEST_DATABASE_URL=<disposable> node --import <bounded-S3-fixture> test/hosted-browser.ts",
        syntheticProvider: true,
        paidCalls: 0,
        receipts,
      },
      null,
      2,
    ),
  );
  console.log(
    `Named billing keys: ${receipts.length} real hosted browser states passed.`,
  );
}
