import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Page } from "playwright";
import { clerkBuildFixture } from "./clerk-build-fixture.ts";
import { createHostedHTTPFixture } from "./hosted-http-fixture.ts";
import { performanceDatabase } from "./performance-database.ts";
import { auditAccountPage } from "./account-page-audit.ts";
import { checkPage } from "./ui-audit.ts";
import { reviewUnmeasuredContrast } from "./ui-contrast.ts";

// /admin on a real Next production server, with Clerk session checks,
// PostgreSQL and Chromium. A local server stands in for Clerk's accounts.
export type Account = {
  id: string;
  name: string;
  email: string;
  verified: boolean;
  banned: boolean;
};
export const accounts = new Map<string, Account>();
/** Opens a page. The server sends its buttons before React can answer a click. */
export async function openReady(page: Page, url: string) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() =>
    [...document.querySelectorAll("main button")].every((button) =>
      Object.keys(button).some((key) => key.startsWith("__reactProps")),
    ),
  );
}
export function account(name: string, change: Partial<Account> = {}) {
  const id = `user_${name.toLowerCase()}_${randomUUID().replaceAll("-", "")}`;
  const saved = {
    id,
    name,
    email: `${name.toLowerCase()}@example.test`,
    verified: true,
    banned: false,
    ...change,
  };
  accounts.set(id, saved);
  return saved;
}
export const clerkState = {
  down: false,
  requests: 0,
  // Any other Clerk object, by its path after /v1.
  objects: new Map<string, unknown>(),
};
const clerkUser = (user: Account) => ({
  id: user.id,
  object: "user",
  first_name: user.name,
  last_name: "Example",
  banned: user.banned,
  locked: false,
  primary_email_address_id: "idn_fixture",
  email_addresses: [
    {
      id: "idn_fixture",
      object: "email_address",
      email_address: user.email,
      verification: { status: user.verified ? "verified" : "unverified" },
      linked_to: [],
    },
  ],
  phone_numbers: [],
  web3_wallets: [],
  external_accounts: [],
  saml_accounts: [],
  passkeys: [],
  organization_memberships: [],
  public_metadata: {},
  private_metadata: {},
  unsafe_metadata: {},
});

export type AdminFixture = Awaited<ReturnType<typeof adminFixture>>;
// Writes its screenshots to test-results/<name>. Operators are the people in the
// server setting, who start as owners.
export async function adminFixture(
  name: string,
  operators: Account[],
  settings: Record<string, string> = {},
) {
  const output = `test-results/${name}`;
  await mkdir(output, { recursive: true });
  const policy = JSON.parse(await readFile("ui-policy.json", "utf8"));
  const checks: string[] = [];
  const check = (text: string) => {
    checks.push(text);
    console.log(`ok - ${text}`);
  };
  const directory = createServer((request, response) => {
    clerkState.requests++;
    const url = new URL(request.url!, "http://127.0.0.1");
    const answer = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (clerkState.down) return answer(500, { errors: [] });
    const object = clerkState.objects.get(url.pathname.replace("/v1", ""));
    if (object) return answer(200, object);
    const id = url.pathname.match(/^\/v1\/users\/(user_\w+)$/)?.[1];
    if (id) {
      const user = accounts.get(id);
      return user
        ? answer(200, clerkUser(user))
        : answer(404, {
            errors: [{ code: "resource_not_found", message: "not found" }],
          });
    }
    const values = (name: string) =>
      [...url.searchParams]
        .filter(([key]) => key.replace("[]", "") === name)
        .map(([, value]) => value);
    const emails = values("email_address");
    const ids = values("user_id");
    assert(emails.length || ids.length, `Unexpected Clerk request ${url.href}`);
    // Returns similar addresses too, so Lux has to compare them itself.
    const found = [...accounts.values()].filter((user) =>
      emails.length
        ? emails.some((email) => user.email.includes(email))
        : ids.includes(user.id),
    );
    return url.pathname === "/v1/users/count"
      ? answer(200, { object: "total_count", total_count: found.length })
      : answer(200, found.map(clerkUser));
  });
  await new Promise<void>((resolve) =>
    directory.listen(0, "127.0.0.1", resolve),
  );
  const database = await performanceDatabase();
  process.env.LUX_TEST_DATABASE_URL = database.url;
  process.env.LUX_OPERATOR_USER_IDS = operators
    .map((user) => user.id)
    .join(", ");
  const browser = await chromium.launch();
  let app: Awaited<ReturnType<typeof createHostedHTTPFixture>> | undefined;
  let releaseSDK!: () => void;
  const externalSDK = new Promise<void>((resolve) => {
    releaseSDK = resolve;
  });
  const close = async () => {
    releaseSDK();
    for (const context of browser.contexts())
      await context.unrouteAll({ behavior: "ignoreErrors" });
    await browser.close();
    await app?.close();
    await database.close();
    directory.close();
  };
  try {
    app = await createHostedHTTPFixture({
      LUX_OPERATOR_USER_IDS: process.env.LUX_OPERATOR_USER_IDS,
      LUX_TEST_CLERK_ORIGIN: `http://127.0.0.1:${(directory.address() as AddressInfo).port}`,
      ...settings,
    });
  } catch (error) {
    await close();
    throw error;
  }
  const { origin, pool } = app;
  const url = (path: string) => `${origin}/api${path}`;
  const csrfs = new Map<string, string>();
  const call = async (
    user: Account,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    if (!csrfs.has(user.id)) {
      const state = await fetch(url("/state"), {
        headers: app.headers(user.id),
      });
      assert.equal(state.status, 200);
      csrfs.set(user.id, (await state.json()).csrf);
    }
    const response = await fetch(url(path), {
      method,
      redirect: "manual",
      headers: {
        ...app.headers(user.id),
        "content-type": "application/json",
        "x-lux-csrf": csrfs.get(user.id)!,
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text.startsWith("{") ? JSON.parse(text) : text,
    };
  };
  const expect = async (
    result: Promise<{ status: number; body: { error?: string } }>,
    status: number,
    message?: RegExp,
  ) => {
    const { status: actual, body } = await result;
    assert.equal(actual, status, JSON.stringify(body));
    if (message) assert.match(body.error || "", message);
  };
  const clerk = clerkBuildFixture();
  const errors: string[] = [];
  const signedIn = async (user: Account) => {
    const context = await browser.newContext({ deviceScaleFactor: 2 });
    await context.route(`${clerk.issuer}/**`, async (route) => {
      await externalSDK;
      await route.abort();
    });
    // Read before the session is signed. Clerk sends a browser to its own site
    // when the session is older than this.
    const signedInAt = String(Math.floor(Date.now() / 1000));
    await context.addCookies([
      {
        name: "__session",
        value: app.token(user.id),
        url: origin,
        httpOnly: true,
        sameSite: "Lax",
      },
      { name: "__client_uat", value: signedInAt, url: origin },
    ]);
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    return page;
  };
  const audit = async (page: Page, name: string) => {
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        // Colors fade to the other scheme.
        await page.evaluate(async () => {
          await new Promise(requestAnimationFrame);
          await Promise.allSettled(
            document.getAnimations().map((fade) => fade.finished),
          );
        });
        const file = `${output}/${name}-${width}-${colorScheme}`;
        await page.screenshot({ path: `${file}.png` });
        const report = await checkPage(page, policy);
        // A wrapped account ID can't be measured there, so read its colors.
        const contrast = await reviewUnmeasuredContrast(page, report.findings);
        await writeFile(
          `${file}.json`,
          JSON.stringify({ ...report, contrast }, null, 2),
        );
        assert.deepEqual(
          report.findings.filter(
            (finding) =>
              finding.rule !== "text-contrast" ||
              finding.status !== "unresolved",
          ),
          [],
          file,
        );
        assert.equal(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
          ),
          0,
          `${file} scrolls sideways`,
        );
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  // An approval looks like sign-in, not like the dashboard.
  const auditApproval = async (page: Page, name: string) => {
    await auditAccountPage(page, policy, `${output}/${name}`);
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  return {
    auditApproval,
    output,
    checks,
    check,
    origin,
    pool,
    url,
    csrfs,
    call,
    expect,
    signedIn,
    audit,
    errors,
    token: app.token,
    headers: app.headers,
    close,
  };
}
