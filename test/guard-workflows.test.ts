import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createLux } from "./local-server.ts";
import { schemas } from "../src/tools.ts";
import type { Agent, Project } from "../src/domain.ts";

// Failure cases: approved API/login hosts lose credentials; unapproved hosts gain
// them; anonymous or invalid-token tests receive saved authentication; dialog
// actions hang, dismiss by default, or run after Stop; same paths on different
// hosts share evidence; a 24-hour run has an early worker timeout.
test("approved hosts, authentication tests, and dialogs retain run guards", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lux-guards-"));
  const app = await createLux({ directory, port: 0, worker: false });
  const requests: {
    origin: string;
    path: string;
    authorization?: string;
    cookie?: string;
  }[] = [];
  let home = "";
  const login = {
    username: "account@example.test",
    password: "private-login-value",
  };
  const serve = async (api = false) => {
    const server = createServer(async (req, res) => {
      requests.push({
        origin: req.headers.host!,
        path: req.url!,
        authorization: req.headers.authorization,
        cookie: req.headers.cookie,
      });
      if (api && req.url === "/login" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const fields = new URLSearchParams(Buffer.concat(chunks).toString());
        assert.equal(fields.get("password"), login.password);
        res.writeHead(302, {
          location: home,
          "set-cookie": "session=private-session; HttpOnly; Path=/",
        });
        res.end();
      } else if (req.url === "/echo") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            authorization: req.headers.authorization ?? null,
            cookie: req.headers.cookie ?? null,
          }),
        );
      } else {
        res.setHeader("content-type", "text/html");
        res.end(
          api
            ? '<form method="post" action="/login"><input name="username"><input name="password" type="password"><button>Sign in</button></form>'
            : `<button id="confirm" onclick="document.querySelector('#result').textContent=confirm('Delete disposable record?')?'accepted':'dismissed'">Confirm</button>
             <button id="prompt" onclick="document.querySelector('#result').textContent=prompt('Record name','default')??'cancelled'">Prompt</button>
             <button id="alert" onclick="alert('Read this message');document.querySelector('#result').textContent='alert closed'">Alert</button><div id="result">ready</div>`,
        );
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, api ? "::" : "127.0.0.1", resolve),
    );
    const port = (server.address() as { port: number }).port;
    return {
      server,
      origin: `http://${api ? "localhost" : "127.0.0.1"}:${port}`,
    };
  };
  const main = await serve(),
    api = await serve(true),
    outside = await serve();
  home = main.origin;
  const previousCredential = process.env.LUX_TARGET_GUARD_TOKEN;
  process.env.LUX_TARGET_GUARD_TOKEN = "private-project-token";
  try {
    const state = (await fetch(app.origin + "/api/state").then((r) =>
      r.json(),
    )) as { csrf: string };
    const post = async <T>(path: string, input: object): Promise<T> => {
      const response = await fetch(app.origin + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lux-csrf": state.csrf,
        },
        body: JSON.stringify(input),
      });
      const body = await response.text();
      assert.equal(response.status, 201, body);
      return JSON.parse(body) as T;
    };
    const project = await post<Project>("/api/projects", {
      origin: main.origin,
      allowLocal: true,
      credentialEnv: "LUX_TARGET_GUARD_TOKEN",
    });
    const agent = await post<Agent>("/api/agents", {
      projectId: project.id,
      name: "Guard workflows",
      task: "Test the approved application and sign-in.",
      additionalOrigins: [api.origin],
      maxMinutes: 1440,
      maxCostCents: 100,
    });
    assert.deepEqual(agent.additionalOrigins, [api.origin]);
    const run = await app.runner.startRun(agent.id);
    assert(run.deadline >= Date.now() + 1439 * 60000);
    assert.equal(run.snapshot.agent.maxCostCents, 100);
    app.store.update("run", run.id, { state: "running" });
    run.state = "running";
    const executor = app.runner.executor;
    executor.login = { ...login, projectId: project.id };
    const http = (url: string, extra: object = {}) =>
      executor.http(
        run,
        schemas.http_request.parse({
          url,
          method: "GET",
          identity: "api",
          ...extra,
        }),
      );
    const normal = await http(api.origin + "/echo");
    assert(normal.observation.body?.includes("[redacted]"));
    const invalid = await http(api.origin + "/echo", {
      headers: {
        Authorization: "Bearer invalid-secret-value",
        Cookie: "session=invalid-cookie-value",
      },
    });
    assert(invalid.observation.body?.includes("[redacted]"));
    assert(!JSON.stringify(invalid).includes("invalid-secret-value"));
    assert(!JSON.stringify(invalid).includes("invalid-cookie-value"));
    const sent = requests.at(-1)!;
    assert.equal(sent.authorization, "Bearer invalid-secret-value");
    assert.equal(sent.cookie, "session=invalid-cookie-value");
    const candidate = {
      title: "Invalid token receives a success response",
      severity: "medium",
      surface: main.origin + "/echo",
      expected: "HTTP 401",
      basis: "The fixture requires invalid tokens to return HTTP 401.",
      actual: "HTTP 200",
      steps: "Send an invalid bearer token to the approved API.",
      evidenceIds: [invalid.id],
      assertion: { field: "status", operator: "equals", value: 401 },
    };
    await assert.rejects(
      () => app.runner.tool(run, "candidate", candidate),
      /different page|does not violate/,
    );
    await app.runner.tool(run, "coverage", {
      key: "invalid-token",
      description: "Invalid token response",
      status: "planned",
      evidenceIds: [invalid.id],
    });
    await app.runner.tool(run, "candidate", {
      ...candidate,
      surface: api.origin + "/echo",
    });
    const anonymous = await http(api.origin + "/echo", {
      useCredentials: false,
    });
    assert.deepEqual(JSON.parse(anonymous.observation.body!), {
      authorization: null,
      cookie: null,
    });
    for (const headers of [
      { Host: "other.test" },
      { "Proxy-Authorization": "Bearer invalid" },
    ])
      await assert.rejects(
        () => http(api.origin + "/echo", { headers }),
        /header|transport/i,
      );
    const beforeOutside = requests.length;
    await assert.rejects(() => http(outside.origin + "/echo"), /Outside scope/);
    assert.equal(requests.length, beforeOutside);
    const browser = (action: string, extra: object = {}) =>
      executor.browserAction(
        run,
        schemas.browser.parse({ identity: "browser", action, ...extra }),
      );
    await browser("navigate", { url: api.origin + "/login" });
    await browser("fill", {
      selector: "[name=username]",
      value: "{{login:username}}",
    });
    await browser("fill", {
      selector: "[name=password]",
      value: "{{login:password}}",
    });
    await browser("click", { selector: "button" });
    assert.equal((await browser("inspect")).observation.url, main.origin + "/");
    await browser("navigate", { url: api.origin + "/echo" });
    assert(requests.at(-1)?.cookie?.includes("session=private-session"));
    await assert.rejects(
      () => browser("navigate", { url: outside.origin }),
      /Outside scope/,
    );
    await browser("navigate", { url: main.origin });
    for (const [action, expected] of [
      ["dismiss_dialog", "dismissed"],
      ["accept_dialog", "accepted"],
    ]) {
      const opened = await browser("click", { selector: "#confirm" });
      assert.deepEqual(opened.observation.dialog, {
        type: "confirm",
        message: "Delete disposable record?",
        defaultValue: "",
      });
      assert.deepEqual(
        (await browser("inspect")).observation.dialog,
        opened.observation.dialog,
      );
      assert((await browser(action!)).observation.body?.includes(expected!));
    }
    await browser("click", { selector: "#prompt" });
    await assert.rejects(
      () => browser("accept_dialog", { value: "{{login:password}}" }),
      /login reference/,
    );
    assert.equal(
      ((await browser("inspect")).observation.dialog as { type: string }).type,
      "prompt",
    );
    assert(
      (
        await browser("accept_dialog", { value: "disposable" })
      ).observation.body?.includes("disposable"),
    );
    await browser("click", { selector: "#prompt" });
    assert(
      (await browser("dismiss_dialog")).observation.body?.includes("cancelled"),
    );
    await browser("click", { selector: "#alert" });
    assert(
      (await browser("accept_dialog")).observation.body?.includes(
        "alert closed",
      ),
    );
    await assert.rejects(() => browser("accept_dialog"), /No.*dialog/i);
    const otherProject = app.store.insert("project", {
      ...project,
      origin: api.origin,
    });
    const otherAgent = app.store.insert("agent", {
      ...agent,
      projectId: otherProject.id,
      additionalOrigins: [],
    });
    await assert.rejects(() => app.runner.startRun(otherAgent.id), /overlaps/);
    await browser("click", { selector: "#confirm" });
    await app.runner.control(run.id, "stop");
    await assert.rejects(
      () => browser("accept_dialog"),
      /not accepting|paused|Run/,
    );
    await writeFile(
      "/tmp/lux-guard-workflows.json",
      JSON.stringify(
        {
          command: "node --test test/guard-workflows.test.ts",
          approvedOrigins: [main.origin, api.origin],
          browserLogin: "Completed",
          dialogChoices: "Accept, dismiss, prompt input, and alert",
          anonymousAuthentication: JSON.parse(anonymous.observation.body!),
          unapprovedOriginRejected: true,
          stopBlocksDialog: true,
          evidenceRequiresSameOrigin: true,
          maxMinutes: agent.maxMinutes,
          maxCostCents: agent.maxCostCents,
        },
        null,
        2,
      ),
    );
  } finally {
    if (previousCredential === undefined)
      delete process.env.LUX_TARGET_GUARD_TOKEN;
    else process.env.LUX_TARGET_GUARD_TOKEN = previousCredential;
    await app.close();
    for (const { server } of [main, api, outside]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await rm(directory, { recursive: true, force: true });
  }
});
