import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { chromium, type Page } from "playwright";
import { checkPage } from "./ui-audit.ts";

const output =
  process.env.LUX_AGENT_ACCESS_ARTIFACTS || "test-results/agent-access";
await mkdir(output, { recursive: true });
const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `import React,{useState}from'react';import{createRoot}from'react-dom/client';
      import{Button}from'@cloudflare/kumo/components/button';import{AgentConnectionDialog}from'./web/agent-connection.tsx';
      async function request(path,method='GET'){const r=await fetch(path+location.search,{method});if(!r.ok)throw new Error('Controlled fixture failure');return r.json();}
      function App(){const[open,setOpen]=useState(false);return <><Button onClick={()=>setOpen(true)} style={{visibility:open?'hidden':'visible'}}>Agent access</Button>{open?<AgentConnectionDialog request={request} close={()=>setOpen(false)}/>:null}</>;}
      createRoot(document.getElementById('root')).render(<App/>);`,
    resolveDir: process.cwd(),
    loader: "tsx",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
});
const [kumo, css, policy] = await Promise.all([
  readFile(require.resolve("@cloudflare/kumo/styles/standalone")),
  readFile("web/style.css"),
  readFile("ui-policy.json", "utf8").then(JSON.parse),
]);
const seed = {
  id: "66232154-ec5b-435a-8c8a-340496618c8c",
  name: "Codex",
  redirect_uri: "http://127.0.0.1:51016/callback",
  scopes: ["read", "write", "run", "credentials", "cleanup"],
  expires_at: "2027-03-01T12:09:00.000Z",
  revoked_at: null,
};
const deletions: string[] = [];
let releaseLoading: (() => void) | undefined;
let retryFailed = false;
const server = createServer(async (request, response) => {
  const url = new URL(request.url!, "http://localhost");
  const scenario = url.searchParams.get("scenario") || "one";
  const assets: Record<string, [string, Buffer | Uint8Array]> = {
    "/app.js": ["text/javascript", bundle.outputFiles[0]!.contents],
    "/kumo.css": ["text/css", kumo],
    "/style.css": ["text/css", css],
  };
  const asset = assets[url.pathname];
  if (asset) {
    response.writeHead(200, { "content-type": asset[0] }).end(asset[1]);
    return;
  }
  if (url.pathname.startsWith("/api/connections")) {
    if (request.method === "DELETE") {
      deletions.push(url.pathname);
      const fail = scenario === "disconnect-error" && !retryFailed;
      retryFailed ||= fail;
      response
        .writeHead(fail ? 503 : 200, { "content-type": "application/json" })
        .end(JSON.stringify({ revoked: !fail }));
      return;
    }
    if (scenario === "loading")
      await new Promise<void>((resolve) => {
        releaseLoading = resolve;
      });
    if (scenario === "load-error") {
      response.writeHead(503, { "content-type": "application/json" }).end("{}");
      return;
    }
    const rows: Record<string, unknown>[] =
      scenario === "empty" ? [] : [structuredClone(seed)];
    if (scenario === "long")
      Object.assign(rows[0]!, {
        name: "Codex for customer support and release verification across North America",
        redirect_uri: `https://${"a".repeat(60)}.agent-callback.example/return`,
        scopes: [...seed.scopes, "review"],
      });
    if (scenario === "mixed")
      rows.push({
        ...seed,
        id: "7f9e0460-ecaf-4c52-9cfa-bfbc93cb2a02",
        name: "Claude",
        revoked_at: "2026-12-01T11:30:00.000Z",
      });
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(rows));
    return;
  }
  response
    .writeHead(200, { "content-type": "text/html" })
    .end(
      `<!doctype html><html lang="en" data-mode="dark"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Lux agent access fixture</title><link rel="stylesheet" href="/kumo.css"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
    );
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const reports: unknown[] = [],
  errors: string[] = [];
async function capture(page: Page, name: string) {
  const report = await checkPage(page, policy);
  reports.push({ name, ...report });
  await page.screenshot({ path: `${output}/${name}.png` });
  assert.deepEqual(report.findings, [], name);
}
async function open(page: Page, scenario = "one") {
  await page.goto(`${origin}/?scenario=${scenario}`);
  await page.getByRole("button", { name: "Agent access", exact: true }).click();
  await page.locator("#agent-connections").waitFor();
  if (!["empty", "loading", "load-error", "long"].includes(scenario))
    await page.getByRole("heading", { name: "Codex", exact: true }).waitFor();
}
try {
  for (const viewport of [
    { width: 390, height: 676 },
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport,
        colorScheme,
        deviceScaleFactor: 2,
        isMobile: viewport.width < 600,
        hasTouch: viewport.width < 600,
        timezoneId: "America/New_York",
        permissions: ["clipboard-read", "clipboard-write"],
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      page.on("pageerror", (e) => errors.push(e.message));
      const id = `${viewport.width}x${viewport.height}-${colorScheme}`;
      await open(page);
      // The source app defaults to dark in both OS preferences. Check its explicit light tokens too.
      await page.evaluate((theme) => {
        document.documentElement.dataset.mode = theme;
        document.documentElement.style.colorScheme = theme;
      }, colorScheme);
      await capture(page, id + "-connected");
      const body = page.locator("#agent-connections .dialog-body"),
        record = page.getByRole("region", { name: "Codex", exact: true });
      assert.equal(
        await page.getByLabel("Lux MCP address").inputValue(),
        `${origin}/mcp`,
      );
      assert.equal(await record.locator("li").count(), seed.scopes.length);
      assert(
        await body.evaluate((e) => e.scrollHeight <= e.clientHeight + 1),
        "One connection must fit the first viewport, including 390x676.",
      );
      const copy = page.getByRole("button", {
        name: "Copy address",
        exact: true,
      });
      assert((await copy.boundingBox())!.width >= 44);
      assert((await copy.boundingBox())!.height >= 44);
      await page.getByLabel("Lux MCP address").focus();
      await page.keyboard.press("Tab");
      await page
        .getByRole("tooltip", { name: "Copy address", exact: true })
        .waitFor();
      await capture(page, id + "-keyboard");
      if (viewport.width < 600) await copy.tap();
      else await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "Copied", exact: true }).waitFor();
      assert.equal(
        await page.evaluate(() => navigator.clipboard.readText()),
        `${origin}/mcp`,
      );
      await capture(page, id + "-copied");
      await page.evaluate(() => {
        Object.defineProperty(navigator.clipboard, "writeText", {
          configurable: true,
          value: () =>
            Promise.reject(new Error("Controlled clipboard failure")),
        });
      });
      await page.getByRole("button", { name: "Copied", exact: true }).click();
      const error = page
        .getByRole("alert")
        .filter({ hasText: "Select and copy" });
      await error.waitFor();
      assert.equal(
        await page.getByRole("button", { name: "Copied", exact: true }).count(),
        0,
      );
      const fieldBox = (await page
          .getByLabel("Lux MCP address")
          .boundingBox())!,
        errorBox = (await error.boundingBox())!;
      assert(
        errorBox.y >= fieldBox.y + fieldBox.height &&
          errorBox.y - fieldBox.y - fieldBox.height <= 12,
      );
      await capture(page, id + "-copy-error");
      await page.evaluate(() => {
        delete (navigator.clipboard as unknown as { writeText?: unknown })
          .writeText;
      });
      await page
        .getByRole("button", { name: "Copy address", exact: true })
        .click();
      await page.getByRole("button", { name: "Copied", exact: true }).waitFor();
      assert.equal(await error.count(), 0);
      await record
        .getByRole("button", { name: "Disconnect", exact: true })
        .click();
      await record.getByText("Disconnected", { exact: true }).waitFor();
      assert.equal(
        await record
          .getByRole("button", { name: "Disconnect", exact: true })
          .count(),
        0,
      );
      assert.equal(
        await page.evaluate(() =>
          document.activeElement?.getAttribute("aria-label"),
        ),
        "Close Agent access",
      );
      await capture(page, id + "-disconnected");
      for (let i = 0; i < 6; i++) {
        await page.keyboard.press("Tab");
        assert(
          await page.evaluate(
            () => !!document.activeElement?.closest("#agent-connections"),
          ),
        );
      }
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await page
        .getByRole("button", { name: "Agent access", exact: true })
        .click();
      await page.getByRole("heading", { name: "Codex", exact: true }).waitFor();
      await page
        .getByRole("button", { name: "Close Agent access", exact: true })
        .click();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await context.close();
    }
  }
  for (const width of [390, 1440])
    for (const scenario of [
      "empty",
      "loading",
      "load-error",
      "long",
      "mixed",
      "disconnect-error",
    ]) {
      retryFailed = false;
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 900 },
        deviceScaleFactor: 2,
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      page.on("pageerror", (e) => errors.push(e.message));
      await open(page, scenario);
      if (scenario === "empty")
        await page.getByText("No agent applications are connected.").waitFor();
      if (scenario === "loading")
        await page.getByText("Loading connections…").waitFor();
      if (scenario === "load-error")
        await page
          .getByRole("alert")
          .filter({ hasText: "Could not load" })
          .waitFor();
      if (scenario === "long") {
        await page
          .getByRole("heading", { name: /^Codex for customer/ })
          .waitFor();
        assert.equal(
          await page.locator(".connection-permissions li").count(),
          6,
        );
      }
      if (scenario === "mixed") {
        await page
          .getByRole("region", { name: "Claude", exact: true })
          .getByText("Disconnected", { exact: true })
          .waitFor();
        assert.equal(
          await page
            .getByRole("button", { name: "Disconnect", exact: true })
            .count(),
          1,
        );
      }
      if (scenario === "disconnect-error") {
        const record = page.getByRole("region", {
          name: "Codex",
          exact: true,
        });
        await record
          .getByRole("button", { name: "Disconnect", exact: true })
          .click();
        await record.getByRole("alert").waitFor();
        await capture(page, `${width}-disconnect-failure`);
        await record
          .getByRole("button", { name: "Disconnect", exact: true })
          .click();
        await record.getByText("Disconnected", { exact: true }).waitFor();
        assert.equal(await record.getByRole("alert").count(), 0);
      }
      await capture(page, `${width}-${scenario}`);
      if (scenario === "loading") {
        releaseLoading?.();
        releaseLoading = undefined;
        await page
          .getByRole("heading", { name: "Codex", exact: true })
          .waitFor();
      }
      await context.close();
    }
  assert.deepEqual(errors, []);
  assert(deletions.length >= 10);
  console.log(
    "Agent access passed: inline copy, touch, keyboard, local errors and recovery, revocation, first-view phone layout, and all permission scopes.",
  );
} finally {
  releaseLoading?.();
  await browser.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        fixture:
          "Real AgentConnectionDialog and Kumo controls; synthetic local connection API; no production requests",
        seed,
        reports,
        errors,
        deletions,
        portraitReason:
          "The defect hides Disconnect below a short phone viewport",
      },
      null,
      2,
    ),
  );
}
