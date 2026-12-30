// Single sign-on on a self-hosted server, end to end with a real identity
// provider protocol.
//
// The identity provider here serves OpenID Connect over https with a
// certificate from a certificate authority made for this run, so the server
// trusts it only through LUX_CA_CERTIFICATES. It checks every request the
// server makes: client secret, redirect address, PKCE, and one use per code.
//
// Fails when: the sign-in page doesn't offer single sign-on; the server
// can't reach or trust the provider; the code exchange, ID token, nonce or
// state checks break; an invited person can't join with single sign-on; an
// uninvited, unverified or removed person gets in; a callback without a
// started sign-in is accepted; or LUX_REQUIRE_SSO doesn't limit passwords
// to the server owner.
// Also fails when sign-in drops the severity filter or keeps search words.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { chromium, type BrowserContext, type Page } from "playwright";
import {
  enginesInVirtualMachine,
  installEngineFile,
} from "../src/podman-engine-files.ts";
import {
  apiFor,
  hostFromContainer,
  image,
  joinWorkspace,
  listen,
  ownerEmail,
  pageErrors,
  receipts,
  run,
  selfHostedServer,
  signIn,
} from "./self-hosted-server.ts";

const output = resolve("test-results/self-hosted-sso");
const { step, save } = receipts(output);
const providerName = "Acme ID";
const clientId = "lux-self-hosted";
const clientSecret = randomBytes(24).toString("base64url");
const aliceEmail = "alice@shop.test";

// --- A certificate authority and the identity provider's certificate ---------

await mkdir(output, { recursive: true });
const pem = (name: string) => resolve(output, name);
await run("openssl", [
  "req",
  "-x509",
  "-newkey",
  "rsa:2048",
  "-nodes",
  "-days",
  "1",
  "-subj",
  "/CN=Lux test certificate authority",
  "-addext",
  "basicConstraints=critical,CA:TRUE",
  "-addext",
  "keyUsage=critical,keyCertSign",
  "-keyout",
  pem("ca.key"),
  "-out",
  pem("ca.pem"),
]);
await run("openssl", [
  "req",
  "-newkey",
  "rsa:2048",
  "-nodes",
  "-subj",
  "/CN=identity provider",
  "-keyout",
  pem("idp.key"),
  "-out",
  pem("idp.csr"),
]);
const names = ["localhost", "host.containers.internal", hostFromContainer];
await writeFile(
  pem("idp.ext"),
  `subjectAltName=${[...new Set(names)].map((name) => (/^[\d.]+$/.test(name) ? `IP:${name}` : `DNS:${name}`)).join(",")},IP:127.0.0.1\n`,
);
await run("openssl", [
  "x509",
  "-req",
  "-days",
  "1",
  "-in",
  pem("idp.csr"),
  "-CA",
  pem("ca.pem"),
  "-CAkey",
  pem("ca.key"),
  "-CAcreateserial",
  "-extfile",
  pem("idp.ext"),
  "-out",
  pem("idp.pem"),
]);

// --- The identity provider -----------------------------------------------------

interface Person {
  sub: string;
  email: string;
  verified: boolean;
}
const people: Person[] = [
  { sub: "acme-owner", email: ownerEmail, verified: true },
  { sub: "acme-alice", email: aliceEmail, verified: true },
  { sub: "acme-bob", email: "bob@shop.test", verified: true },
  { sub: "acme-carol", email: "carol@shop.test", verified: false },
];
const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "acme-1", use: "sig" };
const requests = new Map<
  string,
  { redirect: string; state: string; nonce: string; challenge: string }
>();
const codes = new Map<
  string,
  { person: Person; nonce: string; challenge: string; redirect: string }
>();
const tokenExchanges: string[] = [];
let appOrigin = "";

async function form(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString());
}

const provider = createServer(
  {
    key: await readFile(pem("idp.key")),
    cert: await readFile(pem("idp.pem")),
  },
  async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url || "/", issuer);
    const send = (status: number, body: unknown, type = "application/json") => {
      response.writeHead(status, { "content-type": type });
      response.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/openid-configuration")
      return send(200, {
        issuer,
        // The browser runs on this machine; the server runs in a container.
        authorization_endpoint: `https://localhost:${port}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
      });
    if (url.pathname === "/jwks") return send(200, { keys: [jwk] });
    if (url.pathname === "/authorize") {
      const query = url.searchParams;
      const problems = [
        query.get("client_id") !== clientId && "client_id",
        query.get("redirect_uri") !== `${appOrigin}/sso/callback` &&
          "redirect_uri",
        query.get("response_type") !== "code" && "response_type",
        !query.get("scope")?.split(" ").includes("openid") && "scope",
        query.get("code_challenge_method") !== "S256" && "PKCE",
        !query.get("state") && "state",
        !query.get("nonce") && "nonce",
      ].filter(Boolean);
      if (problems.length)
        return send(400, `Bad request: ${problems.join(", ")}`, "text/plain");
      const id = randomUUID();
      requests.set(id, {
        redirect: query.get("redirect_uri")!,
        state: query.get("state")!,
        nonce: query.get("nonce")!,
        challenge: query.get("code_challenge")!,
      });
      return send(
        200,
        `<!doctype html><title>Acme ID</title><h1>Sign in to Acme ID</h1><ul>${people
          .map(
            (person) =>
              `<li><a href="/approve?request=${id}&amp;sub=${person.sub}">${person.email}</a></li>`,
          )
          .join("")}</ul>`,
        "text/html",
      );
    }
    if (url.pathname === "/approve") {
      const pending = requests.get(url.searchParams.get("request") || "");
      const person = people.find(
        (item) => item.sub === url.searchParams.get("sub"),
      );
      if (!pending || !person)
        return send(400, "Unknown request", "text/plain");
      requests.delete(url.searchParams.get("request")!);
      const code = randomBytes(24).toString("base64url");
      codes.set(code, { person, ...pending });
      const back = new URL(pending.redirect);
      back.search = new URLSearchParams({
        code,
        state: pending.state,
      }).toString();
      response.writeHead(302, { location: back.href });
      return response.end();
    }
    if (url.pathname === "/token" && request.method === "POST") {
      const body = await form(request);
      const expected = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
      const grant = codes.get(body.get("code") || "");
      codes.delete(body.get("code") || "");
      const verifier = body.get("code_verifier") || "";
      const problems = [
        request.headers.authorization !== expected && "client secret",
        !grant && "code",
        grant && body.get("redirect_uri") !== grant.redirect && "redirect_uri",
        grant &&
          createHash("sha256").update(verifier).digest("base64url") !==
            grant.challenge &&
          "PKCE verifier",
      ].filter(Boolean);
      tokenExchanges.push(problems.length ? problems.join(", ") : "ok");
      if (problems.length || !grant)
        return send(400, { error: "invalid_grant" });
      const idToken = await new SignJWT({
        email: grant.person.email,
        email_verified: grant.person.verified,
        nonce: grant.nonce,
      })
        .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
        .setIssuer(issuer)
        .setAudience(clientId)
        .setSubject(grant.person.sub)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
      return send(200, {
        access_token: randomBytes(16).toString("hex"),
        token_type: "Bearer",
        expires_in: 300,
        id_token: idToken,
      });
    }
    send(404, { error: "not_found" });
  },
);
const port = await listen(provider, "0.0.0.0");
const issuer = `https://${hostFromContainer}:${port}`;

// --- The server, trusting the certificate authority -----------------------------

// This check drives Podman on this machine, as a local Lux does.
process.env.LUX_RUNTIME = "local";
const project = `lux-sso-${randomBytes(4).toString("hex")}`;
const caVolume = `${project}-trust`;
const certificates = enginesInVirtualMachine()
  ? await installEngineFile({
      instance: project,
      volume: caVolume,
      source: pem("ca.pem"),
      file: "ca.pem",
      helperImage: image,
    })
  : pem("ca.pem");
const server = await selfHostedServer(
  output,
  async (_request, reply) => reply({ error: { message: "Not used" } }, 404),
  {
    LUX_OIDC_ISSUER: issuer,
    LUX_OIDC_CLIENT_ID: clientId,
    LUX_OIDC_CLIENT_SECRET: clientSecret,
    LUX_OIDC_NAME: providerName,
    LUX_CA_CERTIFICATES: certificates,
  },
);
const { origin } = server;
appOrigin = origin;
const browser = await chromium.launch({ headless: true });
const errors = pageErrors();
const contexts: BrowserContext[] = [];
async function newPage(viewport = { width: 1440, height: 960 }) {
  // The identity provider's certificate is for the server, not the browser.
  const context = await browser.newContext({
    viewport,
    ignoreHTTPSErrors: true,
  });
  contexts.push(context);
  errors.watch(context);
  return context.newPage();
}

// Signs in with the identity provider as `email`, from a Lux page offering it.
async function continueWithSso(page: Page, email: string) {
  await page
    .getByRole("link", { name: `Continue with ${providerName}` })
    .click();
  await page.getByRole("heading", { name: "Sign in to Acme ID" }).waitFor();
  await page.getByRole("link", { name: email, exact: true }).click();
}

const refusal = (page: Page, text: string) =>
  page.getByRole("alert").filter({ hasText: text }).waitFor();

try {
  step("server started with single sign-on", { issuer });

  const owner = await newPage();
  await owner.goto(`${origin}/#findings?severity=high&search=words`);
  await owner.waitForURL(/\/sign-in\?/);
  await owner
    .getByRole("link", { name: `Continue with ${providerName}` })
    .waitFor();
  await owner.screenshot({ path: `${output}/sign-in-desktop.png` });
  const phone = await newPage({ width: 390, height: 844 });
  await phone.goto(`${origin}/sign-in`);
  await phone
    .getByRole("link", { name: `Continue with ${providerName}` })
    .waitFor();
  await phone.screenshot({ path: `${output}/sign-in-phone.png` });
  await owner.waitForLoadState("networkidle");
  await continueWithSso(owner, ownerEmail);
  await owner.waitForURL(
    (url) => url.origin === origin && url.pathname.endsWith("/findings"),
  );
  await owner.waitForLoadState("networkidle");
  const landing = new URL(owner.url());
  assert.equal(landing.searchParams.get("severity"), "high");
  assert.equal(landing.searchParams.has("search"), false);
  assert.equal(landing.hash, "");
  const ownerApi = apiFor(owner);
  assert.equal((await ownerApi("/state")).body.operator, true);
  step(
    "owner signed in with single sign-on through a private certificate authority",
  );

  const created = await ownerApi("/workspaces", "POST", { name: "Shop team" });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const workspace = created.body.owner as string;
  const invited = await ownerApi(
    "/workspace/invitations",
    "POST",
    { email: aliceEmail, role: "operator" },
    workspace,
  );
  assert.equal(invited.status, 201, JSON.stringify(invited.body));
  const alice = await newPage({ width: 390, height: 844 });
  await alice.goto(invited.body.inviteUrl);
  await alice.waitForURL(/\/sign-up\?/);
  await alice.getByText("To join Shop team").waitFor();
  await alice.screenshot({ path: `${output}/create-account-phone.png` });
  await continueWithSso(alice, aliceEmail);
  await joinWorkspace(alice, "Shop team");
  const joined = (await apiFor(alice)("/workspaces")).body.workspaces as {
    owner: string;
  }[];
  assert.ok(joined.some((item) => item.owner === workspace));
  step("an invited person made an account and joined with single sign-on");

  const bob = await newPage();
  await bob.goto(`${origin}/sign-in`);
  await continueWithSso(bob, "bob@shop.test");
  await refusal(bob, "There's no account for this address on this server.");
  await bob.screenshot({ path: `${output}/sign-in-no-account-desktop.png` });
  const carol = await newPage();
  await carol.goto(`${origin}/sign-in`);
  await continueWithSso(carol, "carol@shop.test");
  await refusal(carol, "didn't confirm your email address");
  const exchanges = tokenExchanges.length;
  const forged = await newPage();
  await forged.goto(`${origin}/sso/callback?code=forged&state=forged`);
  await refusal(forged, "Sign-in took too long.");
  assert.equal(
    tokenExchanges.length,
    exchanges,
    "A forged code reached the provider.",
  );
  step("uninvited, unverified and forged sign-ins were refused");

  await owner.goto(`${origin}/admin/people`);
  const aliceRow = owner.getByRole("row").filter({ hasText: aliceEmail });
  await aliceRow.getByRole("cell", { name: providerName }).waitFor();
  await owner.screenshot({ path: `${output}/people-desktop.png` });
  const ownerPhone = await owner.context().newPage();
  await ownerPhone.setViewportSize({ width: 390, height: 844 });
  await ownerPhone.goto(`${origin}/admin/people`);
  await ownerPhone.getByRole("cell", { name: aliceEmail }).waitFor();
  await ownerPhone.screenshot({ path: `${output}/people-phone.png` });
  await ownerPhone.close();
  step("the people list shows who signs in with single sign-on");

  await server.updateSettings({ LUX_REQUIRE_SSO: "true" });
  const required = await newPage();
  await required.goto(`${origin}/sign-in`);
  await required
    .getByRole("link", { name: `Continue with ${providerName}` })
    .waitFor();
  assert.equal(await required.getByLabel("Password").count(), 0);
  await required.screenshot({ path: `${output}/sign-in-required-desktop.png` });
  await required.getByRole("link", { name: "Sign in with a password" }).click();
  await signIn(required, aliceEmail, "any-password-at-all");
  await refusal(required, `Continue with ${providerName} to sign in.`);
  await signIn(required, ownerEmail, server.ownerPassword);
  await required.waitForURL(`${origin}/`);
  await alice.goto(`${origin}/account/password`);
  await alice
    .getByText(
      `You sign in with ${providerName}, so there's no Lux password to change.`,
    )
    .waitFor();
  step("with passwords off, only the server owner used a password");

  await owner.goto(`${origin}/admin/people`);
  await owner
    .getByRole("row")
    .filter({ hasText: aliceEmail })
    .getByRole("button", { name: "Remove" })
    .click();
  await owner
    .getByRole("alertdialog")
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  await owner
    .getByRole("row")
    .filter({ hasText: aliceEmail })
    .waitFor({ state: "detached" });
  await alice.goto(origin);
  await alice.waitForURL(/\/sign-in(?:\?|$)/);
  await continueWithSso(alice, aliceEmail);
  await refusal(alice, "There's no account for this address on this server.");
  step("a removed person was signed out and couldn't sign in again");

  assert.ok(
    tokenExchanges.every((result) => result === "ok"),
    `Token exchanges: ${tokenExchanges.join("; ")}`,
  );
  errors.assertNone();
} catch (error) {
  if (errors.errors.length) console.error("Page errors:", errors.errors);
  console.error(await server.logs());
  throw error;
} finally {
  for (const context of contexts) await context.close();
  await browser.close();
  await server.stop();
  provider.close();
  if (enginesInVirtualMachine())
    await run("podman", ["volume", "rm", "--force", caVolume]).catch((error) =>
      console.error("Could not remove the certificate volume.", error),
    );
  await save();
}
console.log("Self-hosted single sign-on check passed.");
