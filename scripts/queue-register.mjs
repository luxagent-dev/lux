import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { owner, repository } from "../src/repository.ts";

const directory =
  process.env.QUEUE_SETUP_DIR ||
  (await mkdtemp(join(tmpdir(), "lux-queue-setup-")));
await mkdir(directory, { recursive: true, mode: 0o700 });
await chmod(directory, 0o700);
const state = randomBytes(32).toString("hex");
let origin,
  registered = false;
const escape = (value) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;");
const valid = (value) =>
  typeof value === "string" &&
  value.length === state.length &&
  timingSafeEqual(Buffer.from(value), Buffer.from(state));
const page = (title, body) =>
  `<html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>:root{font:14px system-ui;color:#f2f2f2;background:#101010;color-scheme:dark}*{box-sizing:border-box}body{max-width:640px;margin:0 auto;padding:32px 16px}h1{font-size:24px;line-height:32px;margin:0 0 16px}p{line-height:24px;margin:0 0 16px}button{font:13px system-ui;min-height:36px;padding:8px 12px;border:1px solid #777;border-radius:6px;background:#242424;color:#fff;cursor:pointer}a{color:#9cc4ff;line-height:24px}button:focus-visible,a:focus-visible{outline:2px solid #bbb;outline-offset:4px}</style></head><body>${body}</body></html>`;
const server = createServer(async (request, response) => {
  const url = new URL(request.url, origin);
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader(
    "content-security-policy",
    "default-src 'none'; form-action https://github.com; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  );
  try {
    if (request.method !== "GET") {
      response.writeHead(405);
      response.end();
      return;
    }
    if (url.pathname === "/") {
      const manifest = {
        name: `Lux queue ${owner}`,
        url: `https://github.com/${repository}`,
        description: "Serial merge and production release control for Lux.",
        public: false,
        hook_attributes: { url: "https://luxagent.dev", active: false },
        redirect_url: origin + "/callback",
        setup_url: origin + "/installed?state=" + state,
        default_permissions: {
          contents: "write",
          pull_requests: "write",
          checks: "write",
          actions: "write",
          workflows: "write",
        },
        default_events: [],
        request_oauth_on_install: false,
      };
      response.end(
        page(
          "Register the Lux delivery queue",
          `<h1>Register the Lux delivery queue</h1><p>The app will merge checked changes and control their production releases. Install it only on ${repository}.</p><p>Permissions: contents, pull requests, checks, Actions, and workflows. No administration or secret-reading permission.</p><form action="https://github.com/organizations/${owner}/settings/apps/new?state=${state}" method="post"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest))}"><button>Review GitHub App registration</button></form>`,
        ),
      );
      return;
    }
    if (url.pathname === "/callback") {
      assert(
        valid(url.searchParams.get("state")) && !registered,
        "Invalid registration state",
      );
      const code = url.searchParams.get("code");
      assert(code && /^[a-zA-Z0-9_-]{1,200}$/.test(code));
      const result = await fetch(
        "https://api.github.com/app-manifests/" +
          encodeURIComponent(code) +
          "/conversions",
        {
          method: "POST",
          headers: { accept: "application/vnd.github+json" },
          signal: AbortSignal.timeout(20000),
          redirect: "error",
        },
      );
      assert(result.ok, "App registration failed");
      const app = await result.json();
      assert(
        Number.isSafeInteger(app.id) &&
          app.pem &&
          /^[a-z0-9-]+$/.test(app.slug),
      );
      await writeFile(
        join(directory, "app.json"),
        JSON.stringify({ id: app.id, slug: app.slug, pem: app.pem }, null, 2),
        { mode: 0o600, flag: "wx" },
      );
      registered = true;
      response.writeHead(302, { location: "/registered" });
      response.end();
      return;
    }
    if (url.pathname === "/registered" && registered) {
      const app = JSON.parse(
        await readFile(join(directory, "app.json"), "utf8"),
      );
      response.end(
        page(
          "Lux queue registered",
          `<h1>Lux queue registered</h1><p>The generated key is stored privately on this computer.</p><a href="https://github.com/apps/${app.slug}/installations/new">Review installation on Lux</a>`,
        ),
      );
      return;
    }
    if (
      url.pathname === "/installed" &&
      registered &&
      valid(url.searchParams.get("state"))
    ) {
      const id = Number(url.searchParams.get("installation_id"));
      assert(Number.isSafeInteger(id) && id > 0);
      await writeFile(
        join(directory, "installation.json"),
        JSON.stringify({ id }),
        { mode: 0o600 },
      );
      response.end(
        page(
          "Installation returned",
          "<h1>Installation returned</h1><p>The queue setup will verify repository access.</p>",
        ),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  } catch {
    response.writeHead(400);
    response.end(
      page(
        "Registration could not be verified",
        '<h1>Registration could not be verified</h1><p role="alert">The registration link is invalid or expired.</p>',
      ),
    );
  }
});
server.listen(0, "127.0.0.1", () => {
  origin = `http://127.0.0.1:${server.address().port}`;
  console.log(JSON.stringify({ url: origin, directory }));
});
const timer = setTimeout(() => server.close(), 3600000);
timer.unref();
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    clearTimeout(timer);
    server.close();
  });
