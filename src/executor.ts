import { chromium } from "playwright";
import type { Browser, BrowserContext, Page } from "playwright";
import { CookieJar } from "tough-cookie";
import { randomUUID, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ensure, inScope, matches, redact } from "./domain.ts";
import type { Run, Evidence, Observation } from "./domain.ts";
import { safeRequest } from "./network.ts";
import { Store } from "./store.ts";

interface Identity {
  id: string;
  jar: CookieJar;
  context?: BrowserContext;
  page?: Page;
  secrets: Map<string, string>;
  blocked: string[];
}
export class Executor {
  store: Store;
  browser?: Browser;
  identities = new Map<string, Identity>();
  constructor(store: Store) {
    this.store = store;
  }
  identity(run: Run, name: string): Identity {
    const key = `${run.id}:${run.phase}:${run.phase === "verify" ? run.candidateId || "" : ""}:${name}`;
    let identity = this.identities.get(key);
    if (!identity) {
      ensure(
        [...this.identities.keys()].filter((k) => k.startsWith(run.id + ":"))
          .length < 12,
        "Identity limit reached.",
      );
      identity = {
        id: randomUUID(),
        jar: new CookieJar(),
        secrets: new Map(),
        blocked: [],
      };
      this.identities.set(key, identity);
    }
    return identity;
  }
  resolve(value: string, identity: Identity, run: Run): string {
    return value.replace(
      /\{\{(secret|env):([A-Za-z0-9_-]+)\}\}/g,
      (_match, kind: string, name: string) => {
        if (kind === "env") {
          ensure(
            name === run.snapshot.project.credentialEnv && process.env[name],
            "Target credential is unavailable for this project.",
          );
          return process.env[name]!;
        }
        if (!identity.secrets.has(name))
          identity.secrets.set(name, randomBytes(20).toString("base64url"));
        return identity.secrets.get(name)!;
      },
    );
  }
  guard(run: Run, url: string, method: string, asset = false, cleanup = false) {
    const current = this.store.get("run", run.id);
    ensure(
      cleanup
        ? current.state === "cleaning"
        : ["running", "verifying"].includes(current.state),
      "Run is not accepting test actions.",
    );
    if (!cleanup) {
      ensure(Date.now() < current.deadline, "Time limit reached.");
      ensure(
        current.actions < current.snapshot.agent.maxActions,
        "Request limit reached.",
      );
      this.store.update("run", run.id, { actions: current.actions + 1 });
    }
    const u = new URL(url, run.snapshot.project.origin);
    const dashboardPort = process.env.PORT || "3100";
    ensure(
      !(
        u.port === dashboardPort &&
        ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
      ),
      "The Lux control server cannot be a test target.",
    );
    ensure(
      inScope(u.href, method, run.snapshot) ||
        (asset && method === "GET" && u.origin === run.snapshot.project.origin),
      `Outside scope: ${method} ${u.pathname}`,
    );
    if (!cleanup && !["GET", "HEAD", "OPTIONS"].includes(method)) {
      const sessionWrite = run.snapshot.agent.rules.some(
        (r) =>
          r.effect === "session" &&
          r.methods.includes(method as (typeof r.methods)[number]) &&
          matches(u.pathname, r.path),
      );
      ensure(
        sessionWrite ||
          this.store
            .forRun("resource", run.id)
            .some(
              (r) =>
                r.state === "pending" &&
                r.phase === run.phase &&
                r.candidateId === run.candidateId,
            ),
        "Register disposable resource cleanup before a write, or declare this endpoint as a session operation.",
      );
    }
    return u.href;
  }
  evidence(
    run: Run,
    kind: string,
    action: Record<string, unknown>,
    observation: Observation,
    identity: Identity,
    cleanup = false,
  ): Evidence {
    return this.store.insert(
      "evidence",
      redact(
        {
          runId: run.id,
          phase: cleanup ? "cleanup" : run.phase,
          kind,
          action,
          observation,
          contextId: identity.id,
        },
        [...identity.secrets.values()],
      ),
    );
  }
  uncertain(run: Run, method: string) {
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
      const current = this.store.get("run", run.id);
      this.store.update("run", run.id, {
        uncertainWrite: true,
        state: current.state === "cleaning" ? "cleaning" : "blocked",
        error:
          "An external write has an unknown result. Inspect the evidence and stop this run.",
        remainingMs: Math.max(0, current.deadline - Date.now()),
      });
    }
  }
  async http(
    run: Run,
    args: {
      url: string;
      method: string;
      body?: string;
      identity: string;
      headers?: Record<string, string>;
    },
    cleanup = false,
  ): Promise<Evidence> {
    const identity = this.identity(run, args.identity);
    const url = this.guard(run, args.url, args.method, false, cleanup);
    const headers: Record<string, string> = {
      accept: "application/json",
      ...args.headers,
    };
    for (const key of Object.keys(headers)) {
      ensure(
        !/^(host|cookie|authorization|proxy-authorization|connection|transfer-encoding|content-length)$/i.test(
          key,
        ),
        "Use the project credential or the identity session for authentication.",
      );
      headers[key] = this.resolve(headers[key]!, identity, run);
    }
    if (identity.context)
      for (const cookie of await identity.context.cookies(url)) {
        await identity.jar.setCookie(
          `${cookie.name}=${cookie.value}; Domain=${cookie.domain}; Path=${cookie.path}${cookie.secure ? "; Secure" : ""}${cookie.httpOnly ? "; HttpOnly" : ""}`,
          url,
        );
      }
    const cookie = await identity.jar.getCookieString(url);
    if (cookie) headers.cookie = cookie;
    const env = run.snapshot.project.credentialEnv;
    if (env) {
      ensure(process.env[env], "Project credential is missing.");
      headers.authorization = `Bearer ${process.env[env]}`;
    }
    if (args.body && !headers["content-type"])
      headers["content-type"] = "application/json";
    const resolvedBody = args.body
      ? this.resolve(args.body, identity, run)
      : undefined;
    const response = await safeRequest(url, {
      method: args.method,
      headers,
      body: resolvedBody,
      allowLocal: run.snapshot.project.allowLocal,
    }).catch((error) => {
      this.uncertain(run, args.method);
      throw error;
    });
    for (const cookie of response.cookies)
      await identity.jar.setCookie(cookie, url);
    const body = response.bytes.toString("utf8");
    return this.evidence(
      run,
      "http",
      { ...args, headers: args.headers, url },
      {
        status: response.status,
        url,
        body: body.slice(0, 30000),
        bodyTruncated: body.length > 30000,
        headers: response.headers,
      },
      identity,
      cleanup,
    );
  }
  async page(
    run: Run,
    name: string,
  ): Promise<{ page: Page; identity: Identity }> {
    const identity = this.identity(run, name);
    if (!identity.page) {
      this.browser ||= await chromium.launch({ headless: true });
      const context = await this.browser.newContext({
        serviceWorkers: "block",
        acceptDownloads: false,
      });
      identity.context = context;
      await context.routeWebSocket("**/*", (route) => route.close());
      await context.route("**/*", async (route) => {
        const request = route.request();
        try {
          const asset = [
            "stylesheet",
            "image",
            "font",
            "script",
            "media",
          ].includes(request.resourceType());
          const url = this.guard(run, request.url(), request.method(), asset);
          const headers = await request.allHeaders();
          for (const key of ["host", "connection", "content-length"])
            delete headers[key];
          const response = await safeRequest(url, {
            method: request.method(),
            headers,
            body: request.postDataBuffer() || undefined,
            allowLocal: run.snapshot.project.allowLocal,
          }).catch((error) => {
            this.uncertain(run, request.method());
            throw error;
          });
          if (response.cookies.length)
            response.headers["set-cookie"] = response.cookies.join("\n");
          if (!asset) {
            const body = response.bytes.toString("utf8");
            this.evidence(
              run,
              "browser_network",
              { url, method: request.method() },
              {
                status: response.status,
                url,
                body: body.slice(0, 15000),
                bodyTruncated: body.length > 15000,
              },
              identity,
            );
          }
          await route.fulfill({
            status: response.status,
            headers: response.headers,
            body: response.bytes,
          });
        } catch (error) {
          const message = redact(
            error instanceof Error ? error.message : "Request failed",
          );
          identity.blocked.push(message);
          this.store.event(run.id, `Browser request blocked: ${message}`);
          await route.abort().catch(() => {});
        }
      });
      const page = await context.newPage();
      identity.page = page;
      const cookies = await identity.jar.getCookies(
        run.snapshot.project.origin,
      );
      await context.addCookies(
        cookies.map((cookie) => ({
          name: cookie.key,
          value: cookie.value,
          domain:
            cookie.domain || new URL(run.snapshot.project.origin).hostname,
          path: cookie.path || "/",
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
        })),
      );
      context.on("page", (popup) => {
        if (popup !== page) void popup.close();
      });
      page.on("dialog", (dialog) => void dialog.dismiss());
      page.setDefaultTimeout(8000);
    }
    return { page: identity.page, identity };
  }
  async browserAction(
    run: Run,
    args: {
      identity: string;
      action: string;
      url?: string;
      selector?: string;
      value?: string;
      key?: string;
    },
  ): Promise<Evidence> {
    const { page, identity } = await this.page(run, args.identity);
    identity.blocked = [];
    if (args.action === "navigate") {
      ensure(args.url, "Navigation URL is required.");
      const url = this.guard(run, args.url, "GET");
      await page.goto(url, { waitUntil: "domcontentloaded" });
    } else {
      this.guard(run, page.url(), "GET");
      if (args.action === "fill") {
        ensure(
          args.selector && args.value !== undefined,
          "Fill needs a selector and value.",
        );
        if (
          (await page.locator(args.selector).getAttribute("type")) ===
            "password" &&
          !args.value.startsWith("{{")
        )
          identity.secrets.set("typed-password", args.value);
        await page
          .locator(args.selector)
          .fill(this.resolve(args.value, identity, run));
      } else if (args.action === "click") {
        ensure(args.selector, "Click needs a selector.");
        await page.locator(args.selector).click();
      } else if (args.action === "press") {
        ensure(
          args.key &&
            [
              "Tab",
              "Enter",
              "Escape",
              "Space",
              "ArrowDown",
              "ArrowUp",
              "Shift+Tab",
            ].includes(args.key),
          "Unsupported key.",
        );
        await page.keyboard.press(args.key);
      } else if (args.action === "reload")
        await page.reload({ waitUntil: "domcontentloaded" });
      else ensure(args.action === "inspect", "Unsupported browser action.");
    }
    // Accessible structure includes input labels but never input values.
    const controls = await page
      .locator("input,button,a,select,textarea")
      .evaluateAll((elements) =>
        elements.slice(0, 100).map((el) => ({
          tag: el.tagName.toLowerCase(),
          id: el.id,
          name: el.getAttribute("name"),
          type: el.getAttribute("type"),
          text:
            el.tagName === "TEXTAREA" || el.tagName === "INPUT"
              ? el.getAttribute("aria-label") ||
                el.getAttribute("placeholder") ||
                ""
              : (el.textContent || "").trim().slice(0, 100),
        })),
      );
    const body = await page
      .locator("body")
      .innerText()
      .catch(() => "Page has no readable body.");
    return this.evidence(
      run,
      "browser",
      args,
      {
        url: page.url(),
        body: body.slice(0, 20000),
        bodyTruncated: body.length > 20000,
        controls,
        blocked: identity.blocked,
      },
      identity,
    );
  }
  async mcp(
    run: Run,
    args: {
      connection: string;
      tool?: string;
      arguments?: Record<string, unknown>;
    },
  ): Promise<Evidence> {
    const connection = run.snapshot.project.mcps.find(
      (c) => c.name === args.connection,
    );
    ensure(connection, "MCP connection is not configured.");
    if (args.tool) {
      ensure(
        connection.tools.includes(args.tool) &&
          run.snapshot.agent.mcpTools.includes(
            `${connection.name}/${args.tool}`,
          ),
        "MCP tool is outside this agent’s scope.",
      );
      ensure(
        connection.readOnlyTools.includes(args.tool) ||
          this.store
            .forRun("resource", run.id)
            .some(
              (r) =>
                r.state === "pending" &&
                r.phase === run.phase &&
                r.candidateId === run.candidateId,
            ),
        "Register an HTTP cleanup operation before an MCP write.",
      );
    }
    ensure(
      run.snapshot.agent.mcpTools.some((t) =>
        t.startsWith(connection.name + "/"),
      ),
      "MCP connection is outside this agent’s scope.",
    );
    const identity = this.identity(run, "mcp");
    const current = this.store.get("run", run.id);
    ensure(
      ["running", "verifying"].includes(current.state) &&
        Date.now() < current.deadline &&
        current.actions < current.snapshot.agent.maxActions,
      "Run limit reached or run is paused.",
    );
    this.store.update("run", run.id, { actions: current.actions + 1 });
    const endpoint = new URL(connection.url);
    const client = new Client({ name: "lux", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(endpoint, {
      fetch: async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        ensure(
          url.href === endpoint.href,
          "MCP attempted a different destination.",
        );
        const headers = Object.fromEntries(
          new Headers(init?.headers).entries(),
        );
        if (connection.credentialEnv) {
          ensure(
            process.env[connection.credentialEnv],
            "MCP credential is missing.",
          );
          headers.authorization = `Bearer ${process.env[connection.credentialEnv]}`;
        }
        const response = await safeRequest(url.href, {
          method: init?.method,
          headers,
          body: typeof init?.body === "string" ? init.body : undefined,
          allowLocal: run.snapshot.project.allowLocal,
        });
        ensure(
          response.status < 300 || response.status >= 400,
          "MCP redirects are not permitted.",
        );
        return new Response(
          response.status === 204 ? null : new Uint8Array(response.bytes),
          { status: response.status, headers: response.headers },
        );
      },
    });
    try {
      await client.connect(transport);
      const result = args.tool
        ? await client
            .callTool(
              { name: args.tool, arguments: args.arguments || {} },
              undefined,
              { timeout: 15000 },
            )
            .catch((error) => {
              if (!connection.readOnlyTools.includes(args.tool!))
                this.uncertain(run, "POST");
              throw error;
            })
        : await client.listTools();
      const visible =
        !args.tool && "tools" in result
          ? {
              tools: (result.tools as { name: string }[]).filter(
                (t) =>
                  connection.tools.includes(t.name) &&
                  run.snapshot.agent.mcpTools.includes(
                    `${connection.name}/${t.name}`,
                  ),
              ),
            }
          : result;
      const body = JSON.stringify(visible);
      return this.evidence(
        run,
        "mcp",
        args,
        {
          body: body.slice(0, 30000),
          bodyTruncated: body.length > 30000,
          url: `mcp:${connection.name}/${args.tool || "discovery"}`,
        },
        identity,
      );
    } finally {
      await client.close().catch(() => {});
    }
  }
  async closeRun(runId: string) {
    for (const [key, identity] of this.identities)
      if (key.startsWith(runId + ":")) {
        await identity.context?.close();
        this.identities.delete(key);
      }
  }
  async close() {
    await this.browser?.close();
    this.identities.clear();
  }
}
