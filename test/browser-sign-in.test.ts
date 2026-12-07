import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Store } from "./sqlite-store.ts";
import { Runner } from "../src/runner.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

// Ways browser sign-in can fail:
// 1. Lux returns a 3xx to Chromium, which then requests the target directly and
//    skips scope checks, credential checks, evidence, and the sandbox proxy trust.
// 2. A redirect after sign-in lands on the wrong URL, so client routers misbehave.
// 3. Cookies set on a redirect response are lost before the next request.
// 4. A 307 or 308 after a POST loses its method or body.
// 5. A redirect loop never ends.
// 6. An email-first sign-in step puts the username in the URL and is blocked.
// 7. The password can be sent in a URL.
// 8. An action returns while the page is still redirecting.
test("browser sign-in works through redirects without leaving Lux's checks", async () => {
  const login = { username: "tester@example.test", password: "Pass word&1" };
  const hits: { server: "site" | "other"; method: string; url: string }[] = [];
  const read = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  };
  const html = (res: ServerResponse, body: string, headers = {}) => {
    res.writeHead(200, { "content-type": "text/html", ...headers });
    res.end(`<!doctype html><html><body>${body}</body></html>`);
  };
  const redirect = (
    res: ServerResponse,
    status: number,
    location: string,
    headers = {},
  ) => {
    res.writeHead(status, { location, ...headers });
    res.end();
  };
  const other = createServer((req, res) => {
    hits.push({ server: "other", method: req.method!, url: req.url! });
    html(res, "<h1>Other site</h1>");
  });
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const otherAddress = other.address();
  assert(otherAddress && typeof otherAddress === "object");
  const otherOrigin = `http://127.0.0.1:${otherAddress.port}`;
  const site = createServer(async (req, res) => {
    hits.push({ server: "site", method: req.method!, url: req.url! });
    const url = new URL(req.url!, "http://site");
    const cookie = req.headers.cookie || "";
    const signedIn = cookie.includes("session=ok");
    const body = await read(req);
    if (url.pathname === "/login")
      return html(
        res,
        '<form action="/login/password"><input name="email"><button>Continue</button></form>',
      );
    if (url.pathname === "/login/password")
      return html(
        res,
        `<form method="post" action="/session"><input type="hidden" name="email" value="${url.searchParams.get("email")}"><input name="password" type="password"><button>Sign in</button></form>`,
      );
    if (url.pathname === "/session" && req.method === "POST") {
      const fields = new URLSearchParams(body);
      return fields.get("email") === login.username &&
        fields.get("password") === login.password
        ? redirect(res, 302, "/", {
            "set-cookie": "session=ok; Path=/; HttpOnly",
          })
        : html(res, "<h1>Wrong password</h1>");
    }
    if (url.pathname === "/app")
      return html(
        res,
        `<input name="email"><input name="password" type="password"><button>Sign in</button>
        <script>document.querySelector("button").onclick = async () => {
          const r = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ email: document.querySelector("[name=email]").value, password: document.querySelector("[name=password]").value }) });
          if (r.ok) location.assign("/");
        };</script>`,
      );
    if (url.pathname === "/api/login" && req.method === "POST") {
      const fields = JSON.parse(body);
      res.writeHead(
        fields.email === login.username && fields.password === login.password
          ? 200
          : 401,
        { "set-cookie": "session=ok; Path=/; HttpOnly" },
      );
      return res.end("{}");
    }
    if (url.pathname === "/")
      return redirect(res, 307, signedIn ? "/dashboard" : "/login");
    if (url.pathname === "/dashboard")
      return signedIn
        ? html(
            res,
            `<h1>Dashboard</h1><p id="profile">Loading</p>
            <script>fetch("/api/profile").then(r => r.json()).then(p => { document.querySelector("#profile").textContent = p.name; });</script>`,
          )
        : redirect(res, 302, "/login");
    if (url.pathname === "/api/profile")
      return redirect(res, 302, "/api/profile/v2", {
        "set-cookie": "profile=v2; Path=/api",
      });
    if (url.pathname === "/api/profile/v2") {
      res.writeHead(signedIn && cookie.includes("profile=v2") ? 200 : 401, {
        "content-type": "application/json",
      });
      return res.end(JSON.stringify({ name: "Profile loaded" }));
    }
    if (url.pathname === "/leak")
      return redirect(res, 302, `${otherOrigin}/stolen`);
    if (url.pathname === "/loop") return redirect(res, 302, "/loop");
    if (url.pathname === "/post" && req.method === "GET")
      return html(
        res,
        '<form method="post" action="/submit"><input name="note"><button>Send</button></form>',
      );
    if (url.pathname === "/submit" && req.method === "POST")
      return redirect(res, 307, "/submit/next");
    if (url.pathname === "/submit/next")
      return html(res, `<p id="echo">${req.method} ${body}</p>`);
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const address = site.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const store = new Store(await mkdtemp("/tmp/lux-browser-sign-in-"));
  const runner = new Runner(store);
  try {
    const project = store.insert(
      "project",
      projectSchema.parse({ origin, allowLocal: true }),
    );
    const agent = store.insert(
      "agent",
      agentSchema.parse({
        mode: "first",
        projectId: project.id,
        name: "Sign in",
        task: "Sign in with {{login:username}} and {{login:password}}.",
        rules: [{ path: "/*", methods: ["GET", "POST"], effect: "session" }],
      }),
    );
    const run = await runner.startRun(agent.id);
    store.update("run", run.id, { state: "running" });
    run.state = "running";
    runner.executor.login = { projectId: project.id, ...login };
    const browser = (identity: string, action: string, args = {}) =>
      runner.executor.browserAction(run, { identity, action, ...args });

    // Email-first form, then password form, then two redirects to the dashboard.
    await browser("form", "navigate", { url: origin + "/login" });
    await browser("form", "fill", {
      selector: "[name=email]",
      value: "{{login:username}}",
    });
    await browser("form", "click", { selector: "button" });
    await browser("form", "wait", { selector: "[name=password]" });
    await browser("form", "fill", {
      selector: "[name=password]",
      value: "{{login:password}}",
    });
    const formSignIn = await browser("form", "click", { selector: "button" });
    assert.equal(formSignIn.observation.url, origin + "/dashboard");
    await browser("form", "wait", {
      selector: "#profile:text('Profile loaded')",
    });

    // Script sign-in with fetch, then a script navigation that redirects.
    await browser("script", "navigate", { url: origin + "/app" });
    await browser("script", "fill", {
      selector: "[name=email]",
      value: "{{login:username}}",
    });
    await browser("script", "fill", {
      selector: "[name=password]",
      value: "{{login:password}}",
    });
    await browser("script", "click", { selector: "button" });
    await browser("script", "wait", {
      selector: "#profile:text('Profile loaded')",
    });
    const scriptSignIn = await browser("script", "inspect");
    assert.equal(scriptSignIn.observation.url, origin + "/dashboard");

    // A redirect to another site stays outside scope.
    await browser("form", "navigate", { url: origin + "/leak" }).catch(
      () => undefined,
    );
    assert(!hits.some((hit) => hit.server === "other"));
    assert(
      runner.executor
        .identity(run, "form")
        .blocked.some((message) => message.includes("Outside scope")),
    );

    // A redirect loop stops.
    await browser("loop", "navigate", { url: origin + "/loop" }).catch(
      () => undefined,
    );
    assert(
      runner.executor
        .identity(run, "loop")
        .blocked.some((message) => message.includes("Too many redirects")),
    );
    assert(hits.filter((hit) => hit.url === "/loop").length <= 21);

    // A 307 after a form POST keeps the method and body.
    await browser("post", "navigate", { url: origin + "/post" });
    await browser("post", "fill", { selector: "[name=note]", value: "hello" });
    await browser("post", "click", { selector: "button" });
    await browser("post", "wait", { selector: "#echo" });
    const echo = await runner.executor
      .identity(run, "post")
      .page!.locator("#echo")
      .textContent();
    assert.equal(echo, "POST note=hello");

    // The password still cannot go in a URL.
    await assert.rejects(
      () =>
        browser("form", "navigate", {
          url: origin + "/?p=" + encodeURIComponent(login.password),
        }),
      /must not be sent in a URL/,
    );

    // Every request to the site went through Lux and left evidence.
    const evidence = store
      .list("evidence")
      .filter((item) => item.kind === "browser_network")
      .map((item) => String(item.observation.url));
    for (const path of ["/dashboard", "/api/profile/v2", "/submit/next"])
      assert(
        evidence.some((url) => new URL(url).pathname === path),
        `${path} has no evidence`,
      );
    assert(!JSON.stringify(store.list("evidence")).includes(login.password));
    assert(!JSON.stringify(store.list("evidence")).includes(login.username));

    await writeFile(
      "/tmp/lux-browser-sign-in.json",
      JSON.stringify(
        {
          command: "node --test test/browser-sign-in.test.ts",
          flows: {
            emailFirstForm: formSignIn.observation.url,
            scriptSignIn: scriptSignIn.observation.url,
            post307: echo,
          },
          otherSiteRequests: hits.filter((hit) => hit.server === "other")
            .length,
          loopRequests: hits.filter((hit) => hit.url === "/loop").length,
          requests: hits,
        },
        null,
        2,
      ),
    );
  } finally {
    await runner.executor.browser?.close();
    site.close();
    other.close();
  }
});
