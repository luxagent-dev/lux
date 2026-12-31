// Release check for testing a private site from a self-hosted server. It starts
// the server image with compose.yaml, and the owner makes a company workspace
// with a private connector. The connector is installed and run with the built
// lux command, as a customer would on a machine inside their network. A test
// then runs against a shop that only that machine can reach: the connector
// starts a worker container from the worker image, the worker visits the shop
// and saves what it saw, and the finding appears in the workspace.
//
// Only the model provider is simulated, by this process. It hands the worker
// the tool calls a model would make, and reads evidence IDs from the results.
//
// Failures this catches: the published command can't install or run a
// connector; the security profile isn't installed where Podman reads it; the
// connector can't claim work from the server; a worker can't reach a server
// on the connector's own machine; a worker can't reach the private site; the
// finding or its evidence doesn't reach the server; workers are left behind.
//
// Needs the server image (LUX_SERVER_IMAGE), the worker image
// (LUX_WORKER_IMAGE), the built lux command in dist/cli, and Podman.
// `bun run test:self-hosted:connector` builds all three.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import {
  apiFor,
  hostFromContainer,
  json,
  listen,
  ownerEmail,
  pageErrors,
  providerKey,
  receipts,
  run,
  selfHostedServer,
  signIn,
  type ProviderHandler,
} from "./self-hosted-server.ts";

const output = resolve("test-results/self-hosted-connector");
const workerImage = process.env.LUX_WORKER_IMAGE || "localhost/lux-worker:dev";
const lux = resolve("dist/cli/lux.mjs");
const findingTitle = "Cart total ignores the second item";
const { step, save } = receipts(output);

// The private shop. Only the connector's machine reaches it: the worker
// container resolves this machine's name inside its network.
const shop = createServer((request, response) => {
  if (request.url === "/cart") {
    response.setHeader("content-type", "text/html");
    return response.end(
      "<h1>Cart</h1><ul><li>Mug $12</li><li>Tea $8</li></ul><p>Total: $12</p>",
    );
  }
  response.statusCode = 404;
  response.end();
});
const shopOrigin = `http://${hostFromContainer}:${await listen(shop, "0.0.0.0")}`;

// The model provider's agent sessions. Exploration and verification share
// one session: the worker runs each requested tool call and posts the result
// back, and the run enters verification once the candidate is saved. After
// the verdict the runner resumes exploration, so the shop test must finish.
interface Session {
  id: string;
  runId: string;
  step: number;
  status: "running" | "idle";
  outputs: string[];
}
const sessions = new Map<string, Session>();
const uuidAfter = (text: string | undefined, key: string) =>
  new RegExp(`"${key}":"([0-9a-f-]{36})"`).exec(text || "")?.[1];
const verifySteps = new Set([3, 4, 5]);

function nextCall(session: Session): [string, unknown] | undefined {
  const outputs = session.outputs;
  const found = uuidAfter(outputs[0], "id");
  const reproduced = uuidAfter(outputs[3], "id");
  const cart = {
    expected: "The total for a $12 mug and $8 tea is $20.",
    actual: "The cart shows Total: $12.",
    steps: "Add the mug and the tea to the cart, then open /cart.",
  };
  const calls: [string, unknown][] = [
    ["http_request", { url: "/cart", method: "GET" }],
    [
      "coverage",
      {
        key: "cart-total",
        description: "The cart total adds every item",
        status: "planned",
        evidenceIds: [found],
      },
    ],
    [
      "candidate",
      {
        title: findingTitle,
        severity: "high",
        surface: "/cart",
        basis: "A cart total is the sum of its items.",
        evidenceIds: [found],
        assertion: {
          field: "body",
          operator: "contains",
          value: "Total: $20",
        },
        ...cart,
      },
    ],
    ["http_request", { url: "/cart", method: "GET", identity: "verifier" }],
    ["known_findings", { surface: "/cart", query: "Cart total" }],
    [
      "verdict",
      {
        decision: "confirmed",
        explanation: "A fresh request shows the same wrong total.",
        actual: cart.actual,
        steps: cart.steps,
        evidenceIds: [reproduced],
        knownFindingsRevision: Number(
          /"revision":(\d+)/.exec(outputs[4] || "")?.[1] ?? 0,
        ),
      },
    ],
    ["finish", { summary: "Checked the two-item cart total on /cart." }],
  ];
  return calls[session.step];
}

function view(session: Session) {
  const call = session.status === "running" ? nextCall(session) : undefined;
  const tokens = 100 * (session.step + 1);
  return {
    id: session.id,
    object: "agent.session",
    status: session.status,
    agent: { model: "gpt-6.2-sol" },
    environment: { type: "none" },
    metadata: { lux_run: session.runId },
    created_at: Math.floor(Date.now() / 1000),
    required_actions: call
      ? [
          {
            type: "function_call",
            turn_id: `turn-${session.id}`,
            call_id: `${session.id}-${session.step}`,
            name: call[0],
            arguments: call[1],
          },
        ]
      : [],
    usage: {
      input_tokens: tokens,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: tokens / 2,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: tokens * 1.5,
    },
  };
}

const toolCalls: string[] = [];
const provider: ProviderHandler = async (request, reply) => {
  const path = new URL(request.url || "/", "http://provider").pathname;
  if (path === "/v1/agents/sessions" && request.method === "POST") {
    const body = (await json(request)) as {
      metadata: Record<string, string>;
    };
    const session: Session = {
      id: `sess_${randomUUID()}`,
      runId: body.metadata.lux_run!,
      step: 0,
      status: "running",
      outputs: [],
    };
    sessions.set(session.id, session);
    return reply(view(session));
  }
  const [, , , , id = "", part] = path.split("/");
  const session = sessions.get(id);
  if (!session) return reply({ error: { message: "No such session" } }, 404);
  if (part === "events" && request.method === "POST") {
    const { events } = (await json(request)) as {
      events: {
        type: string;
        call_id?: string;
        output?: string;
        error?: string;
      }[];
    };
    for (const event of events) {
      if (event.type === "agent.session.input.cancel") session.status = "idle";
      if (event.type !== "agent.session.input.tool_result") continue;
      const call = nextCall(session);
      toolCalls.push(
        `${verifySteps.has(session.step) ? "verify" : "explore"}:${call?.[0]}`,
      );
      assert(event.output, `The ${call?.[0]} tool failed: ${event.error}`);
      session.outputs.push(event.output);
      session.step++;
    }
    return reply({ data: [] });
  }
  if (part === "turns" || part === "items")
    return reply({ data: [], has_more: false });
  if (!part && request.method === "DELETE") {
    sessions.delete(id);
    return reply({ id, deleted: true });
  }
  if (!part) return reply(view(session));
  reply({ error: { message: "Unknown simulated provider request" } }, 404);
};

const server = await selfHostedServer(output, provider);
const browser = await chromium.launch({ headless: true });
const errors = pageErrors();
const configDirectory = await mkdtemp(join(tmpdir(), "lux-connector-test-"));
const config = join(configDirectory, "connector.json");
let connector: ReturnType<typeof spawn> | undefined;
let instance: string | undefined;
const connectorCommand = (args: string[], token?: string) =>
  run(process.execPath, [lux, "connector", ...args, "--config", config], {
    env: { ...process.env, ...(token ? { LUX_CONNECTOR_TOKEN: token } : {}) },
  });
try {
  step("server started from empty volumes", { project: server.project });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
  });
  errors.watch(context);
  const page = await context.newPage();
  await page.goto(server.origin);
  await signIn(page, ownerEmail, server.ownerPassword);
  await page.waitForURL(`${server.origin}/`);
  const api = apiFor(page);
  const created = await api("/workspaces", "POST", { name: "Shop team" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const workspace = created.body.owner as string;
  const inWorkspace = (path: string, method = "GET", body?: unknown) =>
    api(path, method, body, workspace);
  const key = await inWorkspace("/account/openai-key", "PUT", {
    apiKey: providerKey,
  });
  assert.equal(key.status, 200, JSON.stringify(key.body));
  step("owner made a company workspace with a model key");

  const imageId = `sha256:${(
    await run("podman", [
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      workerImage,
    ])
  ).stdout
    .trim()
    .replace(/^sha256:/, "")}`;
  // The page loaded its workspace list before the API made Shop team.
  await page.reload();
  await page.waitForLoadState("networkidle");
  // Switch to the company workspace the way a person does; the page reloads.
  await page.getByRole("button", { name: "Personal" }).first().click();
  await page
    .getByRole("menuitem", { name: "Switch workspace", exact: true })
    .click();
  await page.getByRole("menuitemradio", { name: /Shop team/ }).click();
  await page.getByRole("button", { name: "Shop team" }).first().waitFor();
  await page.goto(`${server.origin}/#workspace/connectors`);
  await page.getByRole("button", { name: "Add connector" }).click();
  await page.getByLabel("Connector name").fill("Shop network");
  await page.getByLabel("Approved target origins").fill(shopOrigin);
  await page.getByLabel("Worker image ID").fill(imageId);
  await page.getByRole("button", { name: "Create connector" }).click();
  const tokenField = page.getByLabel("Connector token (shown once)");
  await tokenField.waitFor();
  const token = await tokenField.inputValue();
  await page
    .locator("button:not([disabled])", { hasText: "Copy token" })
    .waitFor();
  // The token is masked so the saved screenshots hold no credential.
  await page.screenshot({
    path: `${output}/connector-token-desktop.png`,
    mask: [tokenField],
    maskColor: "#8a8a8a",
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({
    path: `${output}/connector-token-phone-dark.png`,
    mask: [tokenField],
    maskColor: "#8a8a8a",
  });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.getByRole("button", { name: "Done" }).click();
  await connectorCommand(
    [
      "init",
      "--origin",
      server.origin,
      "--image",
      workerImage,
      "--allow-origin",
      shopOrigin,
    ],
    token,
  );
  const saved = JSON.parse(await readFile(config, "utf8")) as {
    image: string;
    seccomp: string;
    installationId: string;
  };
  assert.equal(saved.image, imageId, "init resolves the image name to its ID");
  instance = `lux-local-${saved.installationId.replaceAll("-", "").slice(0, 16)}`;
  await connectorCommand(["run", "--once"]);
  const listed = (await inWorkspace("/workspace/connectors")).body as {
    id: string;
    name: string;
    healthy: boolean;
  }[];
  const shopConnector = listed.find((item) => item.name === "Shop network");
  assert.equal(shopConnector?.healthy, true, JSON.stringify(listed));
  step("lux connector installed the connector, which reported healthy", {
    seccomp: saved.seccomp,
  });

  const setup = await inWorkspace("/setup", "POST", {
    project: { name: "Private shop", origin: shopOrigin },
    agent: { task: "Check that the cart total adds every item." },
  });
  assert.equal(setup.status, 201, JSON.stringify(setup.body));
  const agentId = setup.body.agent.id;
  const configured = await inWorkspace(`/agents/${agentId}`, "PATCH", {
    execution: "local_worker",
    connectorId: shopConnector.id,
  });
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  const preflight = await inWorkspace(
    `/agents/${agentId}/preflight`,
    "POST",
    {},
  );
  assert.equal(preflight.status, 200, JSON.stringify(preflight.body));
  const started = await inWorkspace(`/agents/${agentId}/runs`, "POST", {});
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const runId = started.body.id;

  connector = spawn(
    process.execPath,
    [lux, "connector", "run", "--config", config],
    {
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  let state = "";
  const end = Date.now() + 300000;
  while (Date.now() < end && state !== "completed") {
    state = (await inWorkspace(`/runs/${runId}`)).body.run?.state;
    if (["failed", "stopped", "blocked"].includes(state))
      throw new Error(`The run ended as ${state}.`);
    await new Promise((done) => setTimeout(done, 5000));
  }
  assert.equal(
    state,
    "completed",
    `The run is still ${state}. Tool calls: ${toolCalls.join(", ") || "none"}.`,
  );
  assert.deepEqual(toolCalls, [
    "explore:http_request",
    "explore:coverage",
    "explore:candidate",
    "verify:http_request",
    "verify:known_findings",
    "verify:verdict",
    "explore:finish",
  ]);
  step("the connector's worker tested the private shop", { runId, toolCalls });

  const feed = (await inWorkspace("/findings/search", "POST", {})).body;
  const finding = feed.items[0];
  assert.equal(finding?.title, findingTitle, JSON.stringify(feed));
  assert.equal(finding.status, "confirmed");
  const evidence = (await inWorkspace(`/evidence/${finding.evidenceIds[0]}`))
    .body;
  assert.match(evidence.observation.body, /Total: \$12/);
  assert.equal(new URL(evidence.observation.url).origin, shopOrigin);
  await page.goto(`${server.origin}/#finding/${finding.id}`);
  await page.getByText(findingTitle).first().waitFor();
  await page.getByText(/Loading evidence/).waitFor({ state: "hidden" });
  await page.screenshot({ path: `${output}/finding-desktop.png` });
  step("the finding and its evidence from the private shop reached the server");

  const workers = async () =>
    (
      await run("podman", [
        "ps",
        "-aq",
        "--filter",
        `label=lux_instance=${instance}`,
        "--filter",
        "label=lux_role=worker",
      ])
    ).stdout.trim();
  const removedBy = Date.now() + 120000;
  while ((await workers()) && Date.now() < removedBy)
    await new Promise((done) => setTimeout(done, 5000));
  assert.equal(await workers(), "", "The worker container was left behind.");
  step("the connector removed the worker container");
  errors.assertNone();
} catch (error) {
  if (errors.errors.length) console.error("Page errors:", errors.errors);
  console.error(await server.logs());
  throw error;
} finally {
  connector?.kill("SIGTERM");
  await browser.close();
  await server.stop();
  shop.close();
  // Remove anything the connector made on this machine.
  if (instance) {
    const owned = (
      await run("podman", [
        "ps",
        "-aq",
        "--filter",
        `label=lux_instance=${instance}`,
      ])
    ).stdout.trim();
    if (owned) await run("podman", ["rm", "-f", ...owned.split(/\s+/)]);
    await run("podman", ["network", "rm", `${instance}-workers`]).catch(
      () => {},
    );
    await run("podman", ["volume", "rm", `${instance}-security`]).catch(
      () => {},
    );
  }
  await rm(configDirectory, { recursive: true, force: true });
  await save();
}
console.log("Self-hosted connector check passed.");
