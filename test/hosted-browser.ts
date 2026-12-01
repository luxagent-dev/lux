import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { caseValues } from "../scripts/test-cases.mjs";
import { openManualAgentEditor } from "./agent-actions.ts";
import { verifyNamedKeys } from "./named-keys-journey.ts";
import { verifyModelCommands } from "./model-command-journey.ts";
import { checkPage } from "./ui-audit.ts";
import { verifyApiTokenJourney } from "./api-token-journey.ts";
import { historicalWorker } from "./historical-worker.ts";
import assert from "node:assert/strict";
import { lookup } from "node:dns/promises";
import { spawn } from "node:child_process";
import {
  randomBytes,
  randomUUID,
  generateKeyPairSync,
  sign,
  createHmac,
} from "node:crypto";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { Pool } from "pg";
import { chromium, type Locator } from "playwright";
import { migrate } from "../scripts/migrate.ts";
import { freePort } from "../scripts/local.ts";
import { PostgresStore } from "../src/postgres.ts";
import { settleReservation } from "../src/account-allowances.ts";
import { verifyAdmin } from "./admin-browser.ts";

const clerk = clerkBuildFixture();
const journey = caseValues("journey", [
  "all",
  "core",
  "token",
  "named",
  "admin",
  "public",
  "customer",
  "history",
])[0];
const url = process.env.LUX_TEST_DATABASE_URL;
assert(
  url && /^\/lux_test_[a-z0-9_]+$/.test(new URL(url).pathname),
  "Set LUX_TEST_DATABASE_URL to a disposable test database.",
);
const pool = new Pool({ connectionString: url });
await migrate(pool);
const secret = randomBytes(32).toString("hex"),
  port = await freePort(),
  origin = `http://localhost:${port}`,
  userId = `user_${randomUUID()}`,
  owner = `clerk:${userId}`;
const adminId = `user_admin_${randomUUID()}`;
const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
function sessionToken(sub: string, claims: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid: "local-test" }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      v: 2,
      sub,
      sid: `sess_${sub}`,
      iss: clerk.issuer,
      azp: origin,
      iat: now,
      nbf: now - 5,
      exp: now + 300,
      sts: "active",
      fva: [0, -1],
      ...claims,
    }),
  ).toString("base64url");
  const data = `${header}.${payload}`;
  return `${data}.${sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url")}`;
}
const encryptionKey = randomBytes(32).toString("base64");
process.env.LUX_ENCRYPTION_KEY = encryptionKey;
const child = spawn(
  process.execPath,
  [
    "--import",
    "./test/openai-fixture.ts",
    "node_modules/next/dist/bin/next",
    "start",
    "-p",
    String(port),
    "-H",
    "localhost",
  ],
  {
    env: {
      ...process.env,
      DATABASE_URL: url,
      OPENAI_API_KEY: "local-test-not-real",
      FLY_APP: "lux-test",
      FLY_API_TOKEN: "local-test",
      FLY_IMAGE: "registry.fly.io/lux-test@sha256:" + "a".repeat(64),
      S3_BUCKET: process.env.S3_BUCKET || "lux-test",
      AWS_REGION: "us-east-1",
      LUX_CSRF_SECRET: secret,
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: clerk.publishableKey,
      CLERK_SECRET_KEY: "sk_live_local_only",
      CLERK_WEBHOOK_SIGNING_SECRET:
        "whsec_" + Buffer.alloc(32, 3).toString("base64"),
      CLERK_JWT_KEY: publicKey
        .export({ type: "spki", format: "pem" })
        .toString(),
      APP_ORIGIN: origin,
      LUX_OPERATOR_USER_IDS: adminId,
      AXIOM_QUERY_TOKEN:
        process.env.LUX_ADMIN_BROWSER_NO_QUERY === "1"
          ? ""
          : "local-query-only",
      LUX_LOG_PROJECT_ID: "prj_localAdmin",
      LUX_ENCRYPTION_KEY: encryptionKey,
      CRON_SECRET: randomBytes(32).toString("hex"),
      GITHUB_APP_WEBHOOK_SECRET: "local-github-webhook-test",
    },
    stdio: ["ignore", "ignore", "inherit"],
  },
);
// Next binds the first Node-resolved localhost address. Pin Chromium to that
// same address so DNS cache failures cannot interrupt a local navigation.
const loopback = (await lookup("localhost")).address;
const resolverAddress = loopback.includes(":") ? `[${loopback}]` : loopback;
const browser = await chromium.launch({
  headless: true,
  args: [`--host-resolver-rules=MAP localhost ${resolverAddress}`],
});
let releaseSDK!: () => void;
const externalSDK = new Promise<void>((resolve) => {
  releaseSDK = resolve;
});
async function verify() {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      if (
        (
          await fetch(`${origin}/api/state`, {
            signal: AbortSignal.timeout(2000),
          })
        ).status === 401
      ) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert(ready, "Next server did not start.");
  // This test checks Clerk's real server verifier with a local signing key.
  // Hold the external browser SDK: real Clerk sign-in, renewal and sign-out
  // require a configured Clerk instance and a separate live acceptance check.
  const holdClerk = async (context: import("playwright").BrowserContext) => {
    await context.route(`${clerk.issuer}/**`, async (route) => {
      await externalSDK;
      await route.abort();
    });
  };
  const signedInContext = async (
    sub = userId,
    claims: Record<string, unknown> = {},
  ) => {
    const context = await browser.newContext();
    await holdClerk(context);
    const issuedAt = String(Math.floor(Date.now() / 1000));
    const jwt = sessionToken(sub, claims);
    await context.addCookies([
      {
        name: "__session",
        value: jwt,
        url: origin,
        httpOnly: true,
        sameSite: "Lax",
      },
      {
        name: "__client_uat",
        value: issuedAt,
        url: origin,
      },
    ]);
    return context;
  };
  if (process.env.LUX_NAMED_KEYS_ONLY === "1" || journey === "named")
    return verifyNamedKeys({ origin, pool, context: signedInContext });
  // The full hosted workflow runs in the first pass. Local mode repeats only
  // its distinct private-network contract, with the same real app and verifier.
  if (process.env.LUX_TOKEN_JOURNEY_ONLY === "1" || journey === "token")
    return verifyApiTokenJourney({ origin, pool, context: signedInContext });
  if (process.env.LUX_BROWSER_LOCAL === "1") {
    const context = await signedInContext();
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page
      .getByRole("menuitem", { name: "Add project", exact: true })
      .click();
    await page.getByRole("button", { name: /^Project options/ }).click();
    const privateNetwork = page.getByRole("checkbox", {
      name: "Allow this target on a local or private network (optional)",
    });
    await privateNetwork.waitFor({ state: "visible" });
    assert.equal(await privateNetwork.isChecked(), false);
    await page.getByLabel("Project name").fill("Local network project");
    await page.getByLabel("Application URL").fill("http://127.0.0.1:8080");
    await privateNetwork.check();
    const saved = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/projects") &&
        response.request().method() === "POST",
    );
    await page.locator("#save-editor").click();
    const response = await saved;
    assert.equal(response.status(), 201);
    const project = await response.json();
    assert.equal(project.allowLocal, true);
    assert.equal(project.origin, "http://127.0.0.1:8080");
    assert.deepEqual(errors, []);
    await mkdir("test-results", { recursive: true });
    await page.screenshot({
      path: "test-results/local-browser.png",
      fullPage: true,
    });
    await writeFile(
      "test-results/local-browser.json",
      JSON.stringify(
        {
          passed: true,
          privateNetworkVisible: true,
          privateNetworkSaved: true,
          projectId: project.id,
        },
        null,
        2,
      ) + "\n",
    );
    console.log(
      "Local browser checks passed: private-network visibility and project admission.",
    );
    return;
  }
  if (journey === "history") return;
  if (["all", "core", "admin"].includes(journey))
    await verifyAdmin({
      origin,
      configured: process.env.LUX_ADMIN_BROWSER_NO_QUERY !== "1",
      admin: () => signedInContext(adminId),
      customer: () =>
        signedInContext(userId, {
          email: "gholtzap@gmail.com",
          metadata: { role: "admin" },
        }),
      resetQuota: () =>
        pool.query("DELETE FROM lux_operational_limits WHERE owner='search'"),
    });
  if (process.env.LUX_ADMIN_BROWSER_ONLY === "1" || journey === "admin") return;
  if (["all", "core", "public"].includes(journey)) {
    const anonymous = await browser.newPage();
    await holdClerk(anonymous.context());
    await anonymous.goto(origin, { waitUntil: "domcontentloaded" });
    await anonymous
      .getByRole("link", { name: "Sign in", exact: true })
      .waitFor();
    await anonymous.getByRole("link", { name: "Create an agent" }).waitFor();
    for (const width of [1440, 390]) {
      await anonymous.setViewportSize({ width, height: 900 });
      await mkdir("test-results/browser-verification/public", {
        recursive: true,
      });
      for (const [path, heading] of [
        ["/", "Find bugs in your web app."],
        ["/home", "Find bugs in your web app."],
        ["/pricing", "Pricing"],
        ["/privacy", "Privacy"],
        ["/terms", "Beta terms"],
        ["/support", "Support"],
      ] as const) {
        const response = await anonymous.goto(origin + path, {
          waitUntil: "domcontentloaded",
        });
        assert.equal(response?.status(), 200);
        await anonymous
          .getByRole("heading", { name: heading, exact: true })
          .waitFor();
        const links = anonymous.getByRole("navigation", {
          name: "Lux information",
        });
        for (const [name, href] of [
          ["Pricing", "/pricing"],
          ["Privacy", "/privacy"],
          ["Terms", "/terms"],
          ["Support", "/support"],
        ] as const) {
          assert.equal(
            await links
              .getByRole("link", { name, exact: true })
              .getAttribute("href"),
            href,
          );
        }
        if (path === "/support") {
          const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
          await anonymous
            .getByRole("heading", { name: "Prepare a first run", exact: true })
            .waitFor();
          for (const systemColorScheme of ["light", "dark"] as const) {
            await anonymous.emulateMedia({ colorScheme: systemColorScheme });
            const audit = await checkPage(anonymous, policy);
            assert.deepEqual(audit.findings, []);
            await mkdir("test-results/readiness-f07-contract", {
              recursive: true,
            });
            await anonymous.screenshot({
              path: `test-results/readiness-f07-contract/${width}-${systemColorScheme}.png`,
              fullPage: true,
            });
            await writeFile(
              `test-results/readiness-f07-contract/${width}-${systemColorScheme}.json`,
              JSON.stringify(audit, null, 2),
            );
          }
        }
        if (path === "/support")
          assert.equal(
            await anonymous
              .getByRole("link", { name: "holtzapplegavin@gmail.com" })
              .getAttribute("href"),
            "mailto:holtzapplegavin@gmail.com",
          );
        if (path === "/pricing") {
          assert.equal(await anonymous.locator("main li").count(), 4);
          const pricing = await anonymous.locator("main").innerText();
          assert.match(pricing, /That provider bills your account directly/);
          assert.match(pricing, /not a hard billing cap/);
          assert.doesNotMatch(pricing, /30%|Buy credits/);
        }
        if (path === "/privacy")
          assert.equal(await anonymous.locator("main ul").count(), 3);
        assert(
          await anonymous.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        );
        await anonymous.screenshot({
          path: `test-results/browser-verification/public/${path.slice(1) || "home"}-${width}.png`,
          fullPage: true,
        });
        await links.getByRole("link", { name: "Support", exact: true }).click();
        await anonymous
          .getByRole("heading", { name: "Support", exact: true })
          .waitFor();
        if (path !== "/" && path !== "/home") {
          await anonymous.goto(origin + path, {
            waitUntil: "domcontentloaded",
          });
          await anonymous
            .getByRole("link", { name: "Lux home", exact: true })
            .click();
          await anonymous.waitForURL(`${origin}/home`, {
            waitUntil: "domcontentloaded",
          });
          await anonymous
            .getByRole("heading", {
              name: "Find bugs in your web app.",
              exact: true,
            })
            .waitFor();
        }
      }
      const unknown = await anonymous.goto(`${origin}/unknown-public-page`, {
        waitUntil: "domcontentloaded",
      });
      assert.equal(unknown?.status(), 404);
      const reviewPath = "/reviews/gholtzap/hexmix/pull/2";
      await anonymous.goto(origin + reviewPath, {
        waitUntil: "domcontentloaded",
      });
      assert.equal(new URL(anonymous.url()).pathname, "/sign-in");
      assert.equal(
        new URL(anonymous.url()).searchParams.get("redirect_url"),
        reviewPath,
      );
      for (const path of ["/sign-in", "/sign-up", "/sign-in/factor-one"]) {
        await anonymous.goto(`${origin}${path}`, {
          waitUntil: "domcontentloaded",
        });
        const logo = anonymous.getByRole("link", {
          name: "Lux home",
          exact: true,
        });
        await logo.waitFor();
        await anonymous
          .getByRole("navigation", { name: "Lux information" })
          .getByRole("link", { name: "Privacy", exact: true })
          .waitFor();
        assert.equal(await logo.getAttribute("href"), "/");
        assert.equal(
          await anonymous
            .locator("main")
            .evaluate((element) => getComputedStyle(element).backgroundColor),
          "rgb(16, 26, 44)",
        );
        assert(
          await anonymous.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        );
      }
    }
    await anonymous
      .getByRole("link", { name: "Lux home", exact: true })
      .click();
    await anonymous
      .getByRole("link", { name: "Sign in", exact: true })
      .waitFor();
  }
  if (journey === "public") return;
  assert.equal((await fetch(`${origin}/api`)).status, 401);
  assert.equal((await fetch(`${origin}/api/cron`)).status, 401);
  assert.equal(
    (
      await fetch(`${origin}/api/integrations/github/webhook`, {
        method: "POST",
        headers: {
          "x-github-event": "deployment_status",
          "x-hub-signature-256": "sha256=invalid",
        },
        body: "{}",
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fetch(`${origin}/api/worker/bootstrap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          runId: randomUUID(),
          requestId: randomUUID(),
          method: "get",
          args: [],
        }),
      })
    ).status,
    401,
  );
  for (const token of [
    "invalid",
    sessionToken(userId).split(".").slice(0, 2).join(".") +
      "." +
      Buffer.alloc(256).toString("base64url"),
    sessionToken(userId, { exp: 1 }),
    sessionToken(userId, { azp: "https://attacker.test" }),
    sessionToken(userId, { sts: "pending" }),
  ]) {
    const response = await fetch(`${origin}/api/state`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 401, "Invalid sessions must be denied.");
  }
  assert.equal(
    (
      await fetch(`${origin}/api/state`, {
        headers: {
          "x-clerk-auth-status": "signed-in",
          "x-clerk-auth-token": sessionToken(userId),
        },
      })
    ).status,
    401,
    "Client-supplied middleware headers must not authenticate a request.",
  );
  const context = await signedInContext();
  const guideResponse = await context.request.get(`${origin}/api`);
  assert.equal(guideResponse.status(), 200);
  const browserGuide = await guideResponse.json();
  assert(
    browserGuide.operations.some(
      (operation: string[]) => operation[0] === "GET" && operation[1] === "/",
    ),
  );
  assert.equal(guideResponse.headers()["cache-control"], "no-store");
  await mkdir("test-results/queue/readiness/f06-guide", { recursive: true });
  await writeFile(
    "test-results/queue/readiness/f06-guide/http.json",
    JSON.stringify(
      {
        passed: true,
        anonymous: 401,
        signedIn: 200,
        operations: browserGuide.operations.length,
        scope:
          "Production Next HTTP and Clerk JWT verification; no paid provider calls",
      },
      null,
      2,
    ),
  );
  const page = await context.newPage(),
    errors: string[] = [];
  const refreshVisiblePage = () =>
    page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const waitForMotion = () =>
    page.waitForFunction(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      return document
        .getAnimations()
        .filter((animation) =>
          Number.isFinite(
            Number(animation.effect?.getComputedTiming().iterations),
          ),
        )
        .every((animation) => animation.playState === "finished");
    });
  const choose = async (control: Locator, option: string) => {
    await waitForMotion();
    await control.click();
    await waitForMotion();
    await page.getByRole("option", { name: option, exact: true }).click();
  };
  const openSetting = async (name: string) => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page
      .getByRole("menuitem", {
        name: name === "AI provider keys" ? /^AI provider keys(?:\s|$)/ : name,
        exact: true,
      })
      .click();
  };
  page.on("pageerror", (e) => errors.push(e.message));
  let initialStateReads = 0;
  await page.route("**/api/state", async (route) => {
    initialStateReads++;
    await route.continue();
  });
  await page.goto(`${origin}/pricing`, { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "Lux home", exact: true }).click();
  await page.waitForURL(`${origin}/home`, { waitUntil: "domcontentloaded" });
  await page
    .getByRole("heading", { name: "Find bugs in your web app.", exact: true })
    .waitFor();
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Settings", exact: true }).waitFor();
  assert.equal(initialStateReads, 0, "The first view uses server state.");
  assert(await page.getByText(/Loading your Lux workspace/).isHidden());
  assert(await page.getByText("Your workspace", { exact: true }).isHidden());
  assert(
    await page.getByText("API key configured", { exact: true }).isHidden(),
  );
  assert(await page.getByText("Warning", { exact: true }).isHidden());
  assert(await page.locator("#usage-warning").isHidden());
  await page.unroute("**/api/state");
  // The server-rendered controls can be visible before routing mounts.
  // Its default hash is an observable readiness boundary for this interaction.
  await page.waitForURL(`${origin}/#feed`, { waitUntil: "domcontentloaded" });
  await page.locator("#agents-nav").click();
  await page
    .getByRole("region", { name: "Start a test from context" })
    .getByRole("button", { name: "Set up manually", exact: true })
    .waitFor();
  assert.equal(
    await page.getByRole("heading", { name: "No matching agents" }).count(),
    0,
  );
  await page.route("**/api/quickstart/plan", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        prompt: "Find a bug in Directory https://docs.example.test/directory",
        project: {
          name: "Directory",
          origin: "https://docs.example.test",
          references: ["https://docs.example.test/directory"],
        },
        agent: {
          name: "Directory",
          task: "Find a bug in Directory https://docs.example.test/directory",
          role: "Customer",
          rules: [],
          mode: "first",
          maxFindings: 1,
          maxMinutes: 30,
          maxCostCents: 25,
          maxActions: 120,
          intervalMinutes: 0,
          software: {
            packages: [{ name: "example-cli", version: "1.2.3" }],
            setup: [],
            commands: [
              {
                program: "example",
                prefix: ["search"],
                purpose: "Read-only search",
              },
            ],
            credentials: [],
          },
        },
      }),
    }),
  );
  await page.goto(`${origin}/#agents`, { waitUntil: "domcontentloaded" });
  await page
    .getByRole("region", { name: "Start a test from context" })
    .getByLabel("What should Lux test?")
    .fill("Find a bug in Directory https://docs.example.test/directory");
  await page.getByRole("button", { name: "Prepare test" }).click();
  await page.getByRole("heading", { name: "Review test plan" }).waitFor();
  const review = await page.locator("#quickstart-review").innerText();
  assert(review.includes("Projected cost limit: $0.25"));
  assert(
    review.includes("Lux stops the run at this cost. Late usage can add more."),
  );
  assert(!review.includes("NaN"));
  await page.getByText("example-cli@1.2.3").waitFor();
  await page.getByText("example search …").waitFor();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.unroute("**/api/quickstart/plan");
  let limitCase = "minutes";
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    if (limitCase === "minutes") data.usage.remainingMinutes = 0;
    else data.usage.activeWorkers = data.usage.concurrentRuns;
    await route.fulfill({ response, json: data });
  });
  const minutesResponse = page.waitForResponse("**/api/state");
  await refreshVisiblePage();
  await (await minutesResponse).finished();
  assert.equal(await page.locator("#usage-warning").count(), 0);
  limitCase = "slots";
  const slotsResponse = page.waitForResponse("**/api/state");
  await refreshVisiblePage();
  await (await slotsResponse).finished();
  assert.equal(await page.locator("#usage-warning").count(), 0);
  await page.unrouteAll({ behavior: "wait" });
  await refreshVisiblePage();
  await page.locator("#usage-warning").waitFor({ state: "hidden" });
  await openSetting("Usage and billing");
  await page
    .getByRole("heading", { name: "Usage and billing", exact: true })
    .waitFor();
  assert.match(
    await page.locator("#usage-ledger").innerText(),
    /Available minutes/,
  );
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).waitFor();
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("role") === "menu",
  );
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.waitForFunction(
    () => document.activeElement?.textContent === "Sign out",
  );
  assert(
    await page
      .getByRole("menuitem", { name: "Sign out", exact: true })
      .evaluate((el) => el === document.activeElement),
  );
  await page.keyboard.press("Escape");
  await pool.query(
    "INSERT INTO lux_allowances(owner,monthly_minutes) VALUES($1,3000)",
    [owner],
  );
  await openSetting("Workspace");
  await page.waitForFunction(
    () =>
      document.querySelector<HTMLInputElement>("#account-minutes")?.max ===
      "3000",
  );
  assert.equal(
    await page
      .getByRole("spinbutton", { name: "Monthly minutes", exact: true })
      .getAttribute("max"),
    "3000",
  );
  for (const minutes of [2500, 2900]) {
    await page
      .getByRole("spinbutton", { name: "Monthly minutes", exact: true })
      .fill(String(minutes));
    const saved = page.waitForResponse(
      (r) => r.url().endsWith("/api/account") && r.request().method() === "PUT",
    );
    const reloaded = page.waitForResponse(
      (r) => r.url().endsWith("/api/account") && r.request().method() === "GET",
    );
    // Keep the post-save reload pending so a second edit cannot race the
    // response that restores the saved limit. This failed on hosted CI.
    let finishReload!: () => void;
    const reloadGate = new Promise<void>((resolve) => {
      finishReload = resolve;
    });
    let reloadHandled: Promise<void> | undefined;
    const deferReload = (route: import("playwright").Route) => {
      if (route.request().method() !== "GET") return route.continue();
      reloadHandled = (async () => {
        const response = await route.fetch();
        await reloadGate;
        await route.fulfill({ response });
      })();
      return reloadHandled;
    };
    await page.route("**/api/account", deferReload);
    await page
      .getByRole("button", { name: "Save limits", exact: true })
      .click();
    try {
      assert.equal((await saved).status(), 200);
      assert.equal(
        await page
          .getByRole("spinbutton", { name: "Monthly minutes", exact: true })
          .isDisabled(),
        true,
      );
      assert.equal(
        await page
          .getByRole("button", { name: "Save limits", exact: true })
          .isDisabled(),
        true,
      );
    } finally {
      finishReload();
      await reloadHandled;
      await page.unroute("**/api/account", deferReload);
    }
    assert.equal((await reloaded).status(), 200);
    await page.waitForFunction((expected) => {
      const input =
        document.querySelector<HTMLInputElement>("#account-minutes");
      return input?.value === String(expected);
    }, minutes);
  }
  assert.equal(
    (
      await pool.query(
        "SELECT monthly_minutes FROM lux_limits WHERE owner=$1",
        [owner],
      )
    ).rows[0].monthly_minutes,
    2900,
  );
  // New agents follow the account default model. Other launch defaults stay.
  await pool.query(
    "INSERT INTO lux_launch_defaults(owner,settings) VALUES($1,$2)",
    [owner, JSON.stringify({ maxMinutes: 5 })],
  );
  const defaultModel = page.getByLabel("Default model", { exact: true });
  await page.waitForFunction(() =>
    document
      .querySelector("#workspace-dialog")
      ?.textContent?.includes("GPT-6.2 Sol (OpenAI)"),
  );
  await choose(defaultModel, "Claude Sonnet 5.5 (Anthropic)");
  const modelSaved = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/account/launch-defaults") &&
      r.request().method() === "PATCH",
  );
  await page
    .getByRole("button", { name: "Save default model", exact: true })
    .click();
  assert.equal((await modelSaved).status(), 200);
  assert.deepEqual(
    (
      await pool.query(
        "SELECT settings FROM lux_launch_defaults WHERE owner=$1",
        [owner],
      )
    ).rows[0].settings,
    { maxMinutes: 5, model: "claude-sonnet-5-5" },
  );
  await page.getByText("Default model saved.", { exact: true }).waitFor();
  assert.equal(
    (await page.evaluate(async () => (await fetch("/api/state")).json()))
      .defaultModel,
    "claude-sonnet-5-5",
  );
  await choose(defaultModel, "GPT-6.2 Sol (OpenAI)");
  const openaiSaved = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/account/launch-defaults") &&
      r.request().method() === "PATCH",
  );
  await page
    .getByRole("button", { name: "Save default model", exact: true })
    .click();
  assert.equal((await openaiSaved).status(), 200);
  assert.deepEqual(
    (
      await pool.query(
        "SELECT settings FROM lux_launch_defaults WHERE owner=$1",
        [owner],
      )
    ).rows[0].settings,
    { maxMinutes: 5, model: "gpt-6.2-sol" },
  );
  await mkdir("test-results", { recursive: true });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert(
      await page
        .getByRole("button", { name: "Save limits", exact: true })
        .isVisible(),
    );
    await page.screenshot({
      path: `test-results/account-allowance-${width}.png`,
    });
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await page
    .getByRole("button", { name: "Close Workspace", exact: true })
    .click();
  await page.waitForFunction(() =>
    document.querySelector("#usage-ledger")?.textContent?.includes("0 / 2,900"),
  );
  await verifyModelCommands(page, new PostgresStore(owner, pool));
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await openSetting("Connections");
  await page.locator(".chat-destination").nth(3).waitFor();
  assert.equal(await page.locator(".chat-destination").count(), 4);
  await page.getByRole("heading", { name: "Run after deployment" }).waitFor();
  await waitForMotion();
  await page.getByText("Other destinations").click();
  await choose(page.getByLabel("Destination", { exact: true }), "Slack URL");
  await page
    .getByLabel("Slack URL", { exact: true })
    .fill("https://hooks.slack.com/services/team/channel/private");
  const webhookSaved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/account/webhook") &&
      response.request().method() === "PUT",
  );
  await page
    .getByRole("button", { name: "Save destination", exact: true })
    .click();
  assert.equal((await webhookSaved).status(), 200);
  await page
    .locator(".chat-destination")
    .first()
    .getByText("Connected to hooks.slack.com.")
    .waitFor();
  assert.equal(
    (await page.locator("body").textContent())?.includes(
      "/services/team/channel/private",
    ),
    false,
    "The saved webhook path must stay hidden.",
  );
  const slackCard = page.locator(".chat-destination").first();
  const discordCard = page.locator(".chat-destination").nth(1);
  await slackCard.getByText("Manage Slack alerts").click();
  await choose(
    slackCard.getByLabel("Notification choice"),
    "Mention another person",
  );
  await page.getByLabel("Slack member ID").fill("U012AB3CD");
  const mentionSaved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/account/webhook/mention") &&
      response.request().method() === "PUT",
  );
  await slackCard.getByRole("button", { name: "Save person" }).click();
  assert.equal((await mentionSaved).status(), 200);
  const channelSaved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/account/webhook/mention") &&
      response.request().method() === "PUT",
  );
  await choose(slackCard.getByLabel("Notification choice"), "Post in channel");
  assert.equal((await channelSaved).status(), 200);
  assert.equal(
    await slackCard.getByRole("button", { name: "Save choice" }).count(),
    0,
  );
  await choose(
    slackCard.getByLabel("Notification choice"),
    "Mention another person",
  );
  await page.setViewportSize({ width: 390, height: 900 });
  assert(
    await slackCard
      .getByRole("button", { name: "Send test message" })
      .isVisible(),
  );
  assert(await page.getByLabel("Slack member ID").isVisible());
  await page.screenshot({ path: "test-results/webhook-choice-mobile.png" });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.route("**/api/account/webhook/test?kind=slack", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: '{"sent":true}',
    });
  });
  await slackCard.getByRole("button", { name: "Send test message" }).click();
  await page.getByText("Test message sent to Slack.").waitFor();
  await page.unroute("**/api/account/webhook/test?kind=slack");
  await choose(page.getByLabel("Destination", { exact: true }), "Discord URL");
  await page
    .getByLabel("Discord URL", { exact: true })
    .fill("https://discord.com/api/webhooks/123456/private");
  await page
    .getByRole("button", { name: "Save destination", exact: true })
    .click();
  await discordCard.getByText("Connected to discord.com.").waitFor();
  await discordCard.getByText("Manage Discord alerts").click();
  await discordCard.getByRole("button", { name: "Disconnect" }).click();
  await discordCard
    .getByText("Choose a Discord channel for new confirmed bugs.")
    .waitFor();
  await slackCard.getByRole("button", { name: "Stop Lux alerts" }).click();
  await slackCard
    .getByText("Choose a Slack channel for new confirmed bugs.")
    .waitFor();
  await page
    .getByRole("button", { name: "Close Connections", exact: true })
    .click();
  await openSetting("Lux API tokens");
  await page.getByRole("button", { name: "New token", exact: true }).click();
  await page
    .getByLabel("Token name", { exact: true })
    .fill("Browser access test");
  await page.getByRole("button", { name: "Create token", exact: true }).click();
  await page.waitForFunction(() =>
    (
      document.getElementById("new-token") as HTMLTextAreaElement
    )?.value.startsWith("lux_"),
  );
  const customerToken = await page
    .getByLabel("New token (shown once)")
    .inputValue();
  assert.match(customerToken, /^lux_[A-Za-z0-9_-]{43}$/);
  const tokenList = await context.request.get(`${origin}/api/tokens`);
  assert(!(await tokenList.text()).includes(customerToken));
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await openSetting("Lux API tokens");
  const browserToken = page
    .locator(".token-row")
    .filter({ hasText: "Browser access test" });
  await browserToken
    .getByRole("button", { name: "Revoke", exact: true })
    .click();
  await browserToken.getByText("Revoked", { exact: true }).waitFor();
  assert.equal(
    (
      await fetch(`${origin}/api/v1/account`, {
        headers: { authorization: `Bearer ${customerToken}` },
      })
    ).status,
    401,
  );
  await page
    .getByRole("button", { name: "Close Lux API tokens", exact: true })
    .click();
  assert.equal(await page.getByLabel("New token (shown once)").count(), 0);
  await openSetting("Add project");
  await page.getByRole("button", { name: /^Project options/ }).click();
  await page.getByLabel("Project name").fill("Hosted project");
  await page.getByLabel("Application URL").fill("https://example.test");
  await page.getByLabel("API credential variable").fill("LUX_TARGET_API_TOKEN");
  assert.equal(
    await page
      .getByRole("checkbox", {
        name: "Allow this target on a local or private network (optional)",
      })
      .isVisible(),
    process.env.LUX_BROWSER_LOCAL === "1",
  );
  let releaseOldState!: () => void, oldStateReady!: () => void;
  const oldStateHeld = new Promise<void>((resolve) => {
    releaseOldState = resolve;
  });
  const oldStateFetched = new Promise<void>((resolve) => {
    oldStateReady = resolve;
  });
  await page.route(
    "**/api/state",
    async (route) => {
      const response = await route.fetch();
      oldStateReady();
      await oldStateHeld;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await refreshVisiblePage();
  await oldStateFetched;
  const projectSaved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/projects") &&
      response.request().method() === "POST",
  );
  await page.locator("#save-editor").click();
  assert.equal((await projectSaved).status(), 201);
  releaseOldState();
  await page.locator("#editor").waitFor({ state: "hidden" });
  await openSetting("Credentials");
  await page.getByLabel("Test username").fill("browser-login@example.test");
  await page.getByLabel("Test password").fill("browser-login-password");
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  await openSetting("Credentials");
  assert.equal(await page.getByLabel("Test password").inputValue(), "");
  assert.equal(await page.getByLabel("Test username").inputValue(), "");
  await page
    .getByText("A test login is saved. Enter both fields to replace it.", {
      exact: true,
    })
    .waitFor();
  await page.getByLabel("Test username").fill("replacement@example.test");
  await page.getByLabel("Test password").fill("replacement-login-password");
  await page.setViewportSize({ width: 390, height: 844 });
  assert(
    await page
      .locator("#editor")
      .evaluate((element) => element.scrollWidth <= element.clientWidth),
  );
  await page.screenshot({ path: "test-results/login-credentials-mobile.png" });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  await openSetting("Credentials");
  await page
    .getByRole("button", { name: "Remove test login", exact: true })
    .click();
  await page
    .getByRole("alertdialog", { name: "Remove test login?" })
    .getByRole("button", { name: "Remove test login", exact: true })
    .click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  await openSetting("Credentials");
  await page.getByText("No test login is saved.", { exact: true }).waitFor();
  await choose(page.getByLabel("Credential type"), "Configured credential");
  await page
    .getByLabel("Configured credential variable")
    .fill("LUX_TARGET_API_TOKEN");
  await page.getByLabel("Credential value").fill("private-browser-test-value");
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  const state = await context.request.get(`${origin}/api/state`);
  assert.equal(state.status(), 200);
  assert(!(await state.text()).includes("private-browser-test-value"));
  await page.route("**/api/integrations/notifications/slack/start?*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: "Channel picker opened.",
    }),
  );
  await page.goto(`${origin}/#agents`, { waitUntil: "domcontentloaded" });
  await openManualAgentEditor(page);
  await page.getByRole("button", { name: "More options", exact: true }).click();
  await page.getByLabel("Agent name").fill("Alert setup");
  await page
    .locator("#editor")
    .getByLabel("What should Lux test?")
    .fill("Check the home page.");
  await page.locator("#save-editor").click();
  await page.locator("#connections-dialog").waitFor();
  await page.getByRole("button", { name: "Connect Slack" }).click();
  await page.waitForURL((url) =>
    url.pathname.endsWith("/api/integrations/notifications/slack/start"),
  );
  const savedForAlerts = new URL(page.url()).searchParams.get("agentId");
  assert.match(savedForAlerts ?? "", /^[0-9a-f-]{36}$/);
  assert(
    (
      (await (await context.request.get(`${origin}/api/state`)).json()) as {
        agents: { id: string }[];
      }
    ).agents.some((agent) => agent.id === savedForAlerts),
  );
  await page.unroute("**/api/integrations/notifications/slack/start?*");
  await page.goto(`${origin}/#agents`, { waitUntil: "domcontentloaded" });
  await page.locator("#new-agent").waitFor();
  assert.equal(await page.locator("#usage-ledger").count(), 0);
  await openManualAgentEditor(page);
  await page.getByRole("button", { name: "More options", exact: true }).click();
  await page.getByLabel("Agent name").fill("Hosted login");
  await page
    .locator("#editor")
    .getByLabel("What should Lux test?")
    .fill("Invalid credentials must return 401.");
  await page.getByRole("button", { name: /^Agent options/ }).click();
  await page.getByLabel("Maximum findings").fill("1");
  await page.getByRole("button", { name: /^Limit test scope/ }).click();
  // The opening panel moves this button; use the same motion barrier as the
  // standalone browser workflow before clicking it.
  await waitForMotion();
  await page.getByRole("button", { name: "Add scope rule" }).click();
  const rule = page.locator(".scope-row").first();
  await choose(rule.getByLabel("Request method"), "POST");
  await rule.getByLabel("Request path").fill("/api/login");
  await rule.getByRole("button", { name: "Options", exact: true }).click();
  await choose(rule.getByLabel("Write effect"), "Session");
  await page.getByLabel("User role").fill("");
  await page.getByLabel("Time limit (minutes)").fill("");
  await page.getByLabel("Action limit").fill("");
  await choose(page.getByLabel("Run frequency"), "Hourly");
  assert.equal(
    await page
      .locator("#editor")
      .getByRole("button", { name: "Connect Slack" })
      .count(),
    0,
  );
  await page
    .getByRole("group", { name: "Send notifications for" })
    .scrollIntoViewIfNeeded();
  await page.screenshot({ path: "test-results/agent-alert-setup-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("group", { name: "Send notifications for" })
    .scrollIntoViewIfNeeded();
  assert(
    await page
      .locator("#editor")
      .evaluate((element) => element.scrollWidth <= element.clientWidth),
  );
  await page.screenshot({ path: "test-results/agent-alert-setup-mobile.png" });
  await page.setViewportSize({ width: 1440, height: 960 });
  await pool.query(
    "INSERT INTO lux_limits(owner,monthly_minutes) VALUES($1,30) ON CONFLICT(owner) DO UPDATE SET monthly_minutes=30",
    [owner],
  );
  const editorSaved = page.waitForRequest(
    (r) => r.url().endsWith("/api/agents") && r.method() === "POST",
  );
  await page.locator("#save-editor").click();
  await page
    .getByRole("button", { name: "Schedule agent", exact: true })
    .click();
  const editorRequest = (await editorSaved).postDataJSON();
  await page.locator("#editor").waitFor({ state: "hidden" });
  await page
    .getByText(
      "Your agent is ready. Choose where new confirmed bugs from your agents go.",
    )
    .waitFor();
  assert.match(new URL(page.url()).hash, /^#agent\/[0-9a-f-]{36}$/);
  await page
    .getByRole("button", { name: "Close Connections", exact: true })
    .click();
  // The editor omits the model, so the server applies the saved default.
  assert.equal(editorRequest.model, undefined);
  assert.equal(
    (
      await pool.query(
        "SELECT data->>'model' AS model FROM lux_records WHERE owner=$1 AND kind='agent' AND id=$2",
        [owner, new URL(page.url()).hash.slice("#agent/".length)],
      )
    ).rows[0]?.model,
    "gpt-6.2-sol",
  );
  await page.getByRole("button", { name: "Run now", exact: true }).click();
  await page
    .getByRole("heading", { name: "AI provider keys", exact: true })
    .waitFor();
  await page
    .getByText("Usage is billed to your OpenAI account.", { exact: true })
    .waitFor();
  assert.equal(
    (await pool.query("SELECT 1 FROM lux_jobs WHERE owner=$1", [owner]))
      .rowCount,
    0,
  );
  await page.getByLabel(/OpenAI API key/).fill("sk-test-invalid-openai");
  await page.getByLabel("Key name", { exact: true }).fill("Personal");
  await page.getByRole("button", { name: "Validate and save" }).click();
  await page
    .locator("#openai-error")
    .filter({ hasText: "Your OpenAI key was rejected" })
    .waitFor();
  assert.equal(
    await page.getByLabel(/OpenAI API key/).inputValue(),
    "sk-test-invalid-openai",
  );
  await page.getByLabel(/OpenAI API key/).fill("sk-test-browser-openai");
  await page.getByRole("button", { name: "Validate and save" }).click();
  await page.locator("#openai-editor").waitFor({ state: "hidden" });
  assert(
    !(await (await context.request.get(`${origin}/api/state`)).text()).includes(
      "sk-test-browser-openai",
    ),
  );
  await pool.query("UPDATE lux_limits SET monthly_minutes=25 WHERE owner=$1", [
    owner,
  ]);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page
    .getByRole("heading", { name: "Hosted login", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "Run now", exact: true }).click();
  await page.getByRole("button", { name: "Pause", exact: true }).waitFor();
  // New browser admissions are native; retain a historical allocation below to
  // exercise the migration's worker cleanup and continuation compatibility.
  const fixtureStore = new PostgresStore(owner, pool);
  const admitted = (await fixtureStore.list("run"))[0]!;
  assert.equal(admitted.execution, "openai_hosted");
  assert.equal(
    (await pool.query("SELECT 1 FROM lux_jobs WHERE run_id=$1", [admitted.id]))
      .rowCount,
    0,
  );
  await historicalWorker(fixtureStore, admitted);
  await page.reload({ waitUntil: "domcontentloaded" });

  assert(await page.locator("#preflight-dialog").isHidden());
  await page
    .getByRole("heading", { name: "Hosted login", exact: true })
    .waitFor();
  await pool.query("UPDATE lux_limits SET monthly_minutes=25 WHERE owner=$1", [
    owner,
  ]);
  await openSetting("Credentials");
  await page.getByLabel("Test username").fill("blocked@example.test");
  await page.getByLabel("Test password").fill("blocked-login-password");
  await page.locator("#save-editor").click();
  await page
    .locator("#form-error")
    .filter({ hasText: "Stop this project's runs" })
    .waitFor();
  await page
    .getByRole("button", { name: "Close Save target credential", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Stop and clean up", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Stop and clean up", exact: true })
    .click();
  assert(
    await page.getByText("Model sessions started", { exact: true }).isHidden(),
  );
  if (
    (await page
      .getByRole("button", { name: "Run details", exact: true })
      .getAttribute("aria-pressed")) !== "true"
  )
    await page
      .getByRole("button", { name: "Run details", exact: true })
      .click();
  await page.getByText("Model sessions started", { exact: true }).waitFor();
  await page.getByText("Worker expiry", { exact: true }).waitFor();
  await refreshVisiblePage();
  assert.match(
    await page
      .locator(".facts")
      .allTextContents()
      .then((items) => items.join(" ")),
    /0 \/ 1000/,
  );
  const stoppingRunUrl = page.url();
  let releaseUsage!: () => void, usageRequested!: () => void;
  const usageHeld = new Promise<void>((resolve) => {
    releaseUsage = resolve;
  });
  const usageStarted = new Promise<void>((resolve) => {
    usageRequested = resolve;
  });
  await page.route(
    "**/api/state",
    async (route) => {
      const response = await route.fetch();
      usageRequested();
      await usageHeld;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await openSetting("Usage and billing");
  await page.locator("#usage-ledger").waitFor();
  assert.equal(
    await page
      .getByRole("meter", { name: "Monthly minutes", exact: true })
      .getAttribute("aria-valuemax"),
    "25",
  );
  assert.equal(
    await page
      .getByRole("meter", { name: "Monthly minutes", exact: true })
      .getAttribute("aria-valuenow"),
    "25",
  );
  assert.equal(
    await page
      .locator(".metric")
      .filter({ hasText: "Available minutes" })
      .locator("strong")
      .innerText(),
    "0",
  );
  await usageStarted;
  const refreshedRun = page.waitForResponse(
    (response) =>
      response
        .url()
        .endsWith(`/api/runs/${new URL(stoppingRunUrl).hash.split("/")[1]}`) &&
      response.request().method() === "GET",
  );
  await page.goto(stoppingRunUrl, { waitUntil: "domcontentloaded" });
  // A completed Usage refresh may already have removed the cached run. Let
  // that navigation load; otherwise retain the menu across the delayed read.
  if (!(await page.getByText("Stopping", { exact: true }).isVisible())) {
    releaseUsage();
    await (await refreshedRun).finished();
  }
  await page.getByText("Stopping", { exact: true }).waitFor();
  await page.getByRole("button", { name: "More", exact: true }).click();
  assert(
    await page
      .getByRole("button", { name: "Stop and clean up", exact: true })
      .isHidden(),
  );
  try {
    await page.getByRole("menuitem", { name: "Export", exact: true }).waitFor();
    releaseUsage();
    await (await refreshedRun).finished();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    assert(
      await page
        .getByRole("menuitem", { name: "Export", exact: true })
        .isVisible(),
      "An older Usage response must not replace the current run or close its menu.",
    );
  } catch (error) {
    await page.screenshot({ path: "test-results/hosted-run-menu-failure.png" });
    await writeFile(
      "test-results/hosted-run-menu-failure.html",
      await page.content(),
    );
    throw error;
  }
  await page.keyboard.press("Escape");
  await openSetting("AI provider keys");
  assert.equal(await page.getByLabel(/OpenAI API key/).inputValue(), "");
  await page.getByRole("button", { name: "Remove key", exact: true }).click();
  await page
    .locator("#openai-error")
    .filter({ hasText: "Stop OpenAI runs" })
    .waitFor();
  await page
    .getByRole("button", { name: "Close AI provider keys", exact: true })
    .click();
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await page.locator("a.row-link").first().click();
  await page.getByText(/^Schedule disabled:/).waitFor();
  await page.locator("a.run-row").first().click();
  if (
    (await page
      .getByRole("button", { name: "Run details", exact: true })
      .getAttribute("aria-pressed")) !== "true"
  )
    await page
      .getByRole("button", { name: "Run details", exact: true })
      .click();
  await page.getByText("Worker expiry", { exact: true }).waitFor();
  await page.getByRole("tab", { name: "Findings", exact: true }).click();
  const records = await pool.query(
    "SELECT data FROM lux_records WHERE owner=$1 AND kind='run'",
    [owner],
  );
  assert.equal(records.rows.length, 1);
  assert.equal(records.rows[0]!.data.state, "stopping");
  const cleanupCard = page.locator(".cleanup-disclosure");
  await cleanupCard.getByText(/Cleanup pending/).waitFor();
  await pool.query(
    "UPDATE lux_records SET data=jsonb_set(data,'{state}',to_jsonb('stopped'::text)) WHERE owner=$1 AND kind='run'",
    [owner],
  );
  await refreshVisiblePage();
  await page
    .getByRole("heading", { name: "Testing stopped", exact: true })
    .waitFor();
  await cleanupCard.getByText(/Cleanup pending/).waitFor();
  await pool.query("UPDATE lux_jobs SET state='blocked' WHERE owner=$1", [
    owner,
  ]);
  await refreshVisiblePage();
  await cleanupCard.getByText(/Cleanup needs attention/).waitFor();
  await pool.query("UPDATE lux_jobs SET state='retired' WHERE owner=$1", [
    owner,
  ]);
  await refreshVisiblePage();
  await cleanupCard.getByText(/Cleanup complete/).waitFor();
  const continuedId = records.rows[0]!.data.id;
  await pool.query(
    "UPDATE lux_records SET data=data || '{\"state\":\"blocked\"}'::jsonb WHERE owner=$1 AND kind='run' AND id=$2",
    [owner, continuedId],
  );
  await pool.query(
    "UPDATE lux_jobs SET state='retired' WHERE owner=$1 AND run_id=$2",
    [owner, continuedId],
  );
  const retiredJob = (
    await pool.query(
      "SELECT attempt_id FROM lux_jobs WHERE owner=$1 AND run_id=$2",
      [owner, continuedId],
    )
  ).rows[0]!;
  await settleReservation(
    new PostgresStore(owner, pool),
    continuedId,
    retiredJob.attempt_id,
  );
  await pool.query("UPDATE lux_limits SET monthly_minutes=10 WHERE owner=$1", [
    owner,
  ]);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page
    .getByRole("button", { name: "Continue with more allowance", exact: true })
    .click();
  await page.getByLabel("Additional actions", { exact: true }).fill("20");
  await page.getByLabel("Additional minutes", { exact: true }).fill("2");
  assert(
    await page
      .getByRole("button", { name: "Continue run", exact: true })
      .isDisabled(),
  );
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await pool.query(
    "UPDATE lux_limits SET monthly_minutes=3000 WHERE owner=$1",
    [owner],
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  await page
    .getByRole("button", { name: "Continue with more allowance", exact: true })
    .click();
  await page.getByLabel("Additional actions", { exact: true }).fill("20");
  await page.getByLabel("Additional minutes", { exact: true }).fill("2");
  await page.getByText(/This reserves 12 minutes/).waitFor();
  const continuationResponse = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/runs/${continuedId}/continue`) &&
      r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Continue run", exact: true }).click();
  const continuedResponse = await continuationResponse;
  assert.equal(continuedResponse.status(), 201);
  const continuedBody = await continuedResponse.json();
  assert.equal(continuedBody.id, continuedId);
  assert.equal(continuedBody.continuation.actionLimit, 20);
  assert.deepEqual(
    continuedBody.snapshot.project,
    records.rows[0]!.data.snapshot.project,
  );
  assert.equal(
    continuedBody.snapshot.agent.task,
    records.rows[0]!.data.snapshot.agent.task,
  );
  assert.equal(continuedBody.execution, "openai_hosted");
  await writeFile(
    "/tmp/lux-blocked-continuation-browser.json",
    JSON.stringify({
      passed: true,
      runId: continuedId,
      priorState: "blocked",
      priorWorker: "retired",
      sameAssignment: true,
      costBudgetCents: continuedBody.snapshot.agent.maxCostCents,
      actionLimit: continuedBody.continuation.actionLimit,
    }) + "\n",
  );
  await page.locator("#continue-run-dialog").waitFor({ state: "hidden" });

  await openSetting("Add project");
  await page.getByRole("button", { name: /^Project options/ }).click();
  await page.getByLabel("Project name").fill("Staging");
  await page.getByLabel("Application URL").fill("https://staging.example.test");
  await page.locator("#save-editor").click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Agents", exact: true }).click();
  await page.locator("a.row-link").first().click();
  await page.getByRole("button", { name: "Copy agent", exact: true }).click();
  await choose(
    page.getByRole("combobox", { name: "Project" }),
    "Staging · https://staging.example.test",
  );
  await page.getByRole("button", { name: "Create copy", exact: true }).click();
  await page.locator("#editor").waitFor({ state: "hidden" });
  await page
    .getByRole("button", { name: "Close Connections", exact: true })
    .click();
  await page
    .getByRole("heading", { name: "Hosted login (copy)", exact: true })
    .waitFor();
  await page.getByText("No runs yet.", { exact: true }).waitFor();
  const copiedState = await (
    await context.request.get(`${origin}/api/state`)
  ).json();
  assert.equal(copiedState.agents.length, 3);
  assert.equal(copiedState.runs.length, 1);
  const copy = copiedState.agents.find(
    (a: { name: string }) => a.name === "Hosted login (copy)",
  );
  assert.equal(copy.intervalMinutes, 0);
  assert.equal(copy.nextRunAt, undefined);
  assert.notEqual(
    copy.projectId,
    records.rows[0]!.data.snapshot.agent.projectId,
  );
  const other = await browser.newContext();
  const otherIssuedAt = String(Math.floor(Date.now() / 1000));
  const otherJWT = sessionToken(`user_${randomUUID()}`);
  await other.addCookies([
    {
      name: "__session",
      value: otherJWT,
      url: origin,
      httpOnly: true,
      sameSite: "Lax",
    },
    {
      name: "__client_uat",
      value: otherIssuedAt,
      url: origin,
    },
  ]);
  assert.equal(
    (
      await other.request.get(`${origin}/api/runs/${records.rows[0]!.data.id}`)
    ).status(),
    404,
  );
  assert.equal(
    (
      await other.request.get(
        `${origin}/api/runs/${records.rows[0]!.data.id}/export`,
      )
    ).status(),
    404,
  );
  await mkdir("test-results", { recursive: true });
  await page.screenshot({
    path: "test-results/hosted-desktop.png",
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-sidebar="sidebar"][data-mobile="true"]').waitFor();
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await page.screenshot({
    path: "test-results/hosted-mobile.png",
    fullPage: true,
  });
  assert.deepEqual(errors, []);
  const deletedUser = `user_deleted_${randomUUID()}`;
  await pool.query(
    "INSERT INTO lux_openai_keys(owner,value,validated) VALUES($1,'encrypted-test-value',true)",
    [`clerk:${deletedUser}`],
  );
  const webhookBody = JSON.stringify({
    type: "user.deleted",
    data: { id: deletedUser, deleted: true },
    object: "event",
  });
  assert.equal(
    (
      await fetch(`${origin}/api/clerk-webhook`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: webhookBody,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await pool.query("SELECT value FROM lux_openai_keys WHERE owner=$1", [
        `clerk:${deletedUser}`,
      ])
    ).rows[0]!.value,
    "encrypted-test-value",
  );
  const webhookId = randomUUID(),
    timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", Buffer.alloc(32, 3))
    .update(`${webhookId}.${timestamp}.${webhookBody}`)
    .digest("base64");
  assert.equal(
    (
      await fetch(`${origin}/api/clerk-webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": webhookId,
          "svix-timestamp": timestamp,
          "svix-signature": `v1,${signature}`,
        },
        body: webhookBody,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await pool.query("SELECT value FROM lux_openai_keys WHERE owner=$1", [
        `clerk:${deletedUser}`,
      ])
    ).rows[0]!.value,
    null,
  );
  console.log(
    "Hosted browser checks passed: session verification, project, credential, agent, run, stop, account isolation, and layout.",
  );
  // Each journey owns distinct accounts, contexts, provider fixtures and receipts.
  // Await both cleanup paths before the shared browser and database pool close.
  const journeys = await Promise.allSettled(
    journey !== "all"
      ? []
      : [
          verifyApiTokenJourney({ origin, pool, context: signedInContext }),
          verifyNamedKeys({ origin, pool, context: signedInContext }),
        ],
  );
  for (const journey of journeys)
    if (journey.status === "rejected") throw journey.reason;
}
try {
  await verify();
  if (
    process.env.LUX_NAMED_KEYS_ONLY !== "1" &&
    process.env.LUX_TOKEN_JOURNEY_ONLY !== "1" &&
    ["all", "core", "history"].includes(journey) &&
    process.env.LUX_BROWSER_LOCAL !== "1" &&
    process.env.LUX_ADMIN_BROWSER_ONLY !== "1"
  ) {
    const historyUser = `user_history_${randomUUID()}`,
      historyOwner = `clerk:${historyUser}`,
      project = randomUUID(),
      agent = randomUUID();
    try {
      await pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,'project',$2,$3),($1,'agent',$4,$5)",
        [
          historyOwner,
          project,
          JSON.stringify({
            id: project,
            name: "Archived project",
            origin: "https://history.example.test",
          }),
          agent,
          JSON.stringify({
            id: agent,
            name: "Archived agent",
            projectId: project,
            task: "Keep this assignment",
            mode: "vanilla",
          }),
        ],
      );
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data) SELECT $1,'run',id,jsonb_build_object('id',id,'agentId',$2::text,'state','completed','createdAt',now(),'actions',0,'snapshot',jsonb_build_object('project',jsonb_build_object('id',$3::text),'agent',jsonb_build_object('name','Archived agent')),'privatePayload',repeat('x',1000)) FROM (SELECT gen_random_uuid() id FROM generate_series(1,10000)) x`,
        [historyOwner, agent, project],
      );
      await pool.query(
        `INSERT INTO lux_records(owner,kind,id,data) SELECT $1,'finding',id,jsonb_build_object('id',id,'runId',$2::text,'projectId',$3::text,'title','Archived report','status','suspected','createdAt',now(),'surface','/history') FROM (SELECT gen_random_uuid() id FROM generate_series(1,10000)) x`,
        [historyOwner, randomUUID(), project],
      );
      const headers = {
        cookie: `__client_uat=${Math.floor(Date.now() / 1000)}; __session=${sessionToken(historyUser)}`,
        origin,
      };
      const samples = [];
      let state;
      for (let index = 0; index < 3; index++) {
        const started = performance.now(),
          response = await fetch(`${origin}/api/state`, { headers }),
          text = await response.text();
        assert.equal(response.status, 200);
        state = JSON.parse(text);
        assert(state.bounded);
        assert(Buffer.byteLength(text) < 2 * 1024 * 1024);
        samples.push({
          bytes: Buffer.byteLength(text),
          localNextHttpMs: performance.now() - started,
        });
      }
      const searchHeaders = {
        ...headers,
        origin,
        "content-type": "application/json",
        "x-lux-csrf": state.csrf,
      };
      const page = await (
        await fetch(`${origin}/api/history/search`, {
          method: "POST",
          headers: searchHeaders,
          body: JSON.stringify({ kind: "run", pageSize: 25 }),
        })
      ).json();
      assert.equal(page.items.length, 25);
      assert(page.nextCursor);
      await mkdir("test-results/readiness-f03-consumers", { recursive: true });
      await writeFile(
        "test-results/readiness-f03-consumers/next-http.json",
        JSON.stringify(
          {
            passed: true,
            runs: 10000,
            findings: 10000,
            samples,
            environment:
              "Local production Next server with real Clerk JWT verification and PostgreSQL; not deployed capacity",
          },
          null,
          2,
        ),
      );
    } finally {
      await pool.query("DELETE FROM lux_records WHERE owner=$1", [
        historyOwner,
      ]);
    }
  }
} catch (error) {
  const page = browser.contexts().at(-1)?.pages().at(-1);
  if (page) {
    await mkdir("test-results", { recursive: true }).catch(() => {});
    await page
      .screenshot({
        path: "test-results/local-browser.png",
        fullPage: true,
        timeout: 2000,
      })
      .catch(() => {});
    await writeFile(
      "test-results/local-browser.json",
      JSON.stringify(
        {
          passed: false,
          error: error instanceof Error ? error.message : String(error),
          url: page.url(),
          title: await page.title().catch(() => "Unavailable"),
          text: (
            await page
              .locator("body")
              .innerText({ timeout: 2000 })
              .catch(() => "Unavailable")
          ).slice(0, 4000),
        },
        null,
        2,
      ),
    ).catch(() => {});
  }
  throw error;
} finally {
  releaseSDK();
  await browser.close();
  child.kill("SIGTERM");
  const forceStop = setTimeout(() => child.kill("SIGKILL"), 5000);
  if (child.exitCode === null && child.signalCode === null)
    await new Promise<void>((r) => child.once("exit", () => r()));
  clearTimeout(forceStop);
  await pool.end();
}
