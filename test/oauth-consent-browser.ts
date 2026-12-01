import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { chromium } from "playwright";
import { checkPage } from "./ui-audit.ts";

const output =
  process.env.LUX_CONSENT_ARTIFACTS || "test-results/oauth-consent";
await mkdir(output, { recursive: true });
const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {OAuthConsent} from './web/agent-connection.tsx';
      const p = new URLSearchParams(location.search);
      createRoot(document.getElementById('root')).render(<OAuthConsent
        name={p.get('name') || 'Codex'} callback={p.get('callback') || 'http://127.0.0.1:51016'}
        scopes={(p.get('scopes') || 'read write run credentials cleanup').split(' ')}
        prepaid={!p.has('provider')} ticket="test-consent-ticket" csrf="test-consent-csrf" />);`,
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
const [kumo, css, logo, policy] = await Promise.all([
  readFile(require.resolve("@cloudflare/kumo/styles/standalone")),
  readFile("web/style.css"),
  readFile("public/logo.png"),
  readFile("ui-policy.json", "utf8").then(JSON.parse),
]);
const submissions: Record<string, string>[] = [];
const server = createServer(async (request, response) => {
  const url = new URL(request.url!, "http://localhost");
  const assets: Record<string, [string, Buffer | Uint8Array]> = {
    "/app.js": ["text/javascript", bundle.outputFiles[0]!.contents],
    "/kumo.css": ["text/css", kumo],
    "/style.css": ["text/css", css],
    "/logo.png": ["image/png", logo],
  };
  const asset = assets[url.pathname];
  if (asset) {
    response.writeHead(200, { "content-type": asset[0] }).end(asset[1]);
  } else if (request.method === "POST" && url.pathname === "/oauth/consent") {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    submissions.push(
      Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString())),
    );
    response
      .writeHead(200, { "content-type": "text/html" })
      .end("<p>Submission recorded by the test fixture.</p>");
  } else {
    response.writeHead(200, { "content-type": "text/html" })
      .end(`<!doctype html>
      <html lang="en" data-mode="dark"><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Lux consent test</title><link rel="stylesheet" href="/kumo.css"><link rel="stylesheet" href="/style.css"></head>
      <body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`);
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const browser = await chromium.launch(
  process.platform === "darwin" ? { channel: "chrome" } : {},
);
const reports: unknown[] = [],
  errors: string[] = [];
const cases = [
  {
    name: "default",
    scopes: "read write run credentials cleanup",
    visible: [
      "Read and edit workspace data",
      "Start and control runs",
      "Manage credentials and delete data",
    ],
  },
  {
    name: "read",
    scopes: "read",
    visible: ["Read records and evidence"],
    absent: [
      "Create and edit",
      "Start and control",
      "credentials",
      "delete",
      "Runs use",
    ],
  },
  {
    name: "write",
    scopes: "write",
    visible: ["Create and edit projects and agents"],
    absent: [
      "Read records",
      "Start and control",
      "credentials",
      "delete",
      "Runs use",
    ],
  },
  {
    name: "run",
    scopes: "run",
    visible: ["Start and control runs", "prepaid credits"],
    absent: ["Create and edit", "Read records", "credentials", "delete"],
  },
  {
    name: "credentials",
    scopes: "credentials",
    visible: ["Manage credentials and repository access"],
    absent: ["delete", "Read records", "Start and control", "Runs use"],
  },
  {
    name: "cleanup",
    scopes: "cleanup",
    visible: ["delete projects and agents", "evidence retention"],
    absent: ["credentials", "Read records", "Start and control", "Runs use"],
  },
  {
    name: "review",
    scopes: "review",
    visible: ["Review and merge GitHub pull requests"],
    absent: ["credentials", "Read records", "Start and control", "Runs use"],
  },
  {
    name: "observe",
    scopes: "observe",
    visible: ["Read platform logs (operators only)"],
    absent: ["credentials", "Start and control", "Runs use"],
  },
  {
    name: "all",
    scopes: "read write run credentials cleanup review observe",
    visible: [
      "Read and edit workspace data",
      "Review and merge GitHub pull requests",
      "Read platform logs (operators only)",
    ],
  },
  {
    name: "provider",
    scopes: "run",
    provider: true,
    visible: ["selected provider key"],
    absent: ["prepaid credits"],
  },
  {
    name: "long",
    scopes: "read write run credentials cleanup",
    clientName:
      "Codex for customer support and release verification across the North America product workspace",
    callback: `https://${"a".repeat(60)}.agent-callback.example`,
    visible: ["Connect Codex for customer support", "evidence retention"],
  },
];
try {
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 900 },
        colorScheme,
        deviceScaleFactor: 2,
        hasTouch: width === 390,
        isMobile: width === 390,
      });
      page.setDefaultTimeout(5000);
      page.on("pageerror", (error) => errors.push(error.message));
      for (const scenario of cases) {
        const params = new URLSearchParams({ scopes: scenario.scopes });
        if (scenario.provider) params.set("provider", "1");
        if (scenario.clientName) params.set("name", scenario.clientName);
        if (scenario.callback) params.set("callback", scenario.callback);
        await page.goto("about:blank");
        await page.goto(`${origin}/?${params}`);
        await page
          .getByRole("heading", { level: 1, name: /^Connect .+ to Lux$/ })
          .waitFor();
        const text = await page.locator("main").innerText();
        assert(!text.includes("supplied this name"));
        for (const value of scenario.visible)
          assert(text.includes(value), `${scenario.name}: ${value}`);
        for (const value of scenario.absent || [])
          assert(
            !text.includes(value),
            `${scenario.name} must not imply ${value}`,
          );
        assert.equal(
          await page.locator("form").getAttribute("action"),
          "/oauth/consent",
        );
        assert.equal(await page.locator("form").getAttribute("method"), "post");
        assert.equal(
          await page.locator('input[name="csrf"]').inputValue(),
          "test-consent-csrf",
        );
        assert.equal(
          await page.locator('input[name="ticket"]').inputValue(),
          "test-consent-ticket",
        );
        assert(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          `${scenario.name}: no horizontal overflow`,
        );
        const report = await checkPage(page, policy);
        const prefix = `${width}-${colorScheme}-${scenario.name}`;
        reports.push({ state: prefix, ...report });
        await page.screenshot({
          path: `${output}/${prefix}.png`,
          fullPage: true,
        });
        assert.deepEqual(report.findings, [], prefix);
        if (scenario.name === "default") {
          assert(
            (await page
              .getByRole("button", { name: "Cancel", exact: true })
              .boundingBox())!.y < page.viewportSize()!.height,
          );
          await page.keyboard.press("Tab");
          assert.equal(await page.locator(":focus").textContent(), "Connect");
          await page.screenshot({ path: `${output}/${prefix}-focus.png` });
          await page.keyboard.press("Tab");
          assert.equal(await page.locator(":focus").textContent(), "Cancel");
          for (const decision of ["allow", "deny"]) {
            await page.goto(`${origin}/?${params}`);
            await page
              .getByRole("button", { name: "Connect", exact: true })
              .waitFor();
            if (width === 390)
              await page.locator(`button[value="${decision}"]`).tap();
            else {
              await page.keyboard.press("Tab");
              if (decision === "deny") await page.keyboard.press("Tab");
              await page.keyboard.press("Enter");
            }
            await page
              .getByText("Submission recorded by the test fixture.")
              .waitFor();
            assert.deepEqual(submissions.at(-1), {
              ticket: "test-consent-ticket",
              csrf: "test-consent-csrf",
              decision,
            });
          }
        }
      }
      await page.goto(origin);
      await page.getByRole("heading", { level: 1 }).waitFor();
      await page.evaluate(() => {
        document.documentElement.style.zoom = "2";
      });
      await page
        .getByRole("button", { name: "Cancel", exact: true })
        .scrollIntoViewIfNeeded();
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await page.screenshot({
        path: `${output}/${width}-${colorScheme}-zoom.png`,
        fullPage: true,
      });
      await page.close();
    }
  assert.deepEqual(errors, []);
  console.log(
    "Consent browser checks passed: exact requested access, both billing modes, phone and desktop, long data, keyboard, touch, zoom, and unchanged form submissions.",
  );
} finally {
  await writeFile(`${output}/lintapple.json`, JSON.stringify(reports, null, 2));
  await browser.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
