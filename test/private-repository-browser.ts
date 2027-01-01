// Failure cases: a private repository can't be chosen by a person who may
// connect GitHub, or can be by one who may not; the form does not say where the
// code goes, or tells a person alone in a workspace about "everyone"; quoted
// lines are missing, or stay visible after access was lost; the agent does not
// say why it stopped, or offers a connection the server refuses; a workspace that
// uses Gemini can't save the form, or its code goes to Gemini; a title or a
// heading moves between the states; a phone page scrolls sideways.
// Built dashboard, real handlers and PostgreSQL; sign-in and GitHub are synthetic.
// Evidence: test-results/enterprise/private-repository-browser.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";
import {
  gitArchive,
  INSTALLATION_ID,
  privateGithub,
} from "./private-github.ts";
import { PostgresStore } from "../src/postgres.ts";
import {
  loseRepositoryAccess,
  savePrivateCode,
} from "../src/private-repositories.ts";
import { seal } from "../src/secrets.ts";

const COMMIT = "3f1c9a7e5b2d4c6f8091a2b3c4d5e6f708192a3b";
Object.assign(process.env, {
  LUX_PRIVATE_REPOSITORIES: "on",
  GITHUB_APP_SLUG: "lux-test",
  GITHUB_APP_ID: "1234",
  GITHUB_APP_CLIENT_ID: "client-test",
  GITHUB_APP_CLIENT_SECRET: "secret-test",
  GITHUB_APP_WEBHOOK_SECRET: "webhook-test",
  GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
});
const f = await enterpriseFixture("private-repository");
const github = privateGithub(gitArchive({ "README.md": "x" }), COMMIT);
const app = await enterpriseBrowser(f, "private-repository");

const LINES = [
  "  // Tax is rounded per invoice, as the tax office requires.",
  "  const tax = lines.reduce((sum, line) => sum + Math.round(line.cents * rate), 0);",
];
const connect = (owner: string, actor: string) =>
  f.pool.query(
    `INSERT INTO lux_github_installations(owner,installation_id,account_login,github_user_id,access_box,connected_by)
     VALUES($1,$2,'acme',99,$3,$4)`,
    [
      owner,
      INSTALLATION_ID,
      seal("user-token", `${owner}:${INSTALLATION_ID}:github:access`),
      actor,
    ],
  );

/** A finished run with one finding, saved the way a run saves it. */
async function saveFinding(store: PostgresStore, projectId: string) {
  const project = await store.get("project", projectId);
  const agent = (await store.list("agent")).find(
    (item) => item.projectId === projectId,
  )!;
  const at = new Date().toISOString();
  const run = await store.insert("run", {
    agentId: agent.id,
    state: "completed",
    execution: "openai_hosted",
    phase: "explore",
    completedAt: at,
    snapshot: { agent, project },
    investigation: {
      repository: github.name,
      branch: "main",
      commit: COMMIT,
      private: true,
    },
    verifierSessionIds: [],
    actions: 0,
    deadline: Date.now(),
  } as never);
  const place = {
    path: "src/totals.ts",
    startLine: 44,
    endLine: 45,
    url: `https://github.com/${github.name}/blob/${COMMIT}/src/totals.ts#L44-L45`,
  };
  const finding = await store.insert("finding", {
    runId: run.id,
    projectId,
    title: "Invoices with many lines charge too much tax",
    severity: "high",
    surface: `https://github.com/${github.name}/blob/main/src/totals.ts`,
    expected: "Tax is rounded once.",
    basis: "The comment in the code.",
    actual: "Each line is rounded, so cents add up.",
    impact: "Customers pay more tax than they owe.",
    rootCause: "`invoiceTotal` rounds inside the loop.",
    steps: "Create an invoice with 30 lines.\nCompare the tax with the total.",
    suggestedFix: "Round the sum instead of each line.",
    sourceCode: [place],
    evidenceIds: [],
    fingerprint: randomUUID(),
    status: "suspected",
    observedAt: at,
  } as never);
  await savePrivateCode(store, finding, [{ ...place, text: LINES.join("\n") }]);
  return finding;
}

/** How far the page scrolls sideways. A phone is measured at 320px too. */
async function sideways(page: Page) {
  const measure = () =>
    page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
  const size = page.viewportSize()!;
  if (size.width > 390) return measure();
  await page.setViewportSize({ ...size, width: 320 });
  const narrow = await measure();
  await page.setViewportSize(size);
  return Math.max(narrow, await measure());
}
const dialog = (page: Page) =>
  page.getByRole("dialog", { name: "New investigation" });
const left = (page: Page, selector: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect().left;
    });

async function openForm(page: Page) {
  await page.evaluate(() => {
    location.hash = "#agents";
  });
  await page
    .locator("#new-agent, [data-first-investigation] h2")
    .first()
    .waitFor();
  await page.goto(
    `${new URL(page.url()).origin}/?github=repositories#findings`,
  );
  await dialog(page).waitFor();
}

try {
  await Promise.all(
    (
      [
        ["personal", 1440, "dark"],
        ["personal", 390, "light"],
        ["company", 1440, "light"],
        ["company", 390, "dark"],
      ] as const
    ).map(async ([who, width, scheme]) => {
      const label = `${who}-${width}-${scheme}`;
      const suffix = randomUUID().slice(0, 8);
      const admin = `user_admin_${suffix}`;
      let workspace = "";
      const people: Record<string, string> = {};
      if (who === "company") {
        workspace = (
          await f.call(admin, "/workspaces", "POST", { name: "Northwind" })
        ).data.owner as string;
        for (const role of ["operator", "viewer"]) {
          people[role] = `user_${role}_${suffix}`;
          const invitation = await f.call(
            admin,
            "/workspace/invitations",
            "POST",
            { email: `${people[role]}@example.test`, role },
            workspace,
          );
          const joined = await f.call(
            people[role],
            "/workspace/invitations/accept",
            "POST",
            { token: invitation.data.token },
          );
          assert.equal(joined.status, 200);
        }
      }
      const owner = workspace || `clerk:${admin}`;
      await connect(owner, `clerk:${admin}`);
      const store = new PostgresStore(owner, f.pool);
      // Gemini can't read private code, so the form picks another model.
      const gemini = label === "personal-390-light";
      if (gemini)
        assert.equal(
          (
            await f.call(admin, "/account/launch-defaults", "PATCH", {
              model: "gemini-4-carbon",
            })
          ).status,
          200,
        );
      const { context, page } = await app.page(admin, workspace, width, scheme);
      page.setDefaultTimeout(15_000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const shot = (name: string, target = page) =>
        target.screenshot({ path: `${app.output}/${name}-${label}.png` });
      const audit = async (name: string) =>
        assert.deepEqual(
          (await app.audit(page, `${name}-${label}`)).findings,
          [],
        );

      // Someone who may not connect GitHub is told whom to ask.
      const operator =
        workspace &&
        (await app.page(people.operator!, workspace, width, scheme));
      if (operator) {
        operator.page.setDefaultTimeout(15_000);
        await openForm(operator.page);
        const form = dialog(operator.page);
        await form.getByRole("button", { name: /acme\/secret/ }).click();
        await form
          .getByText(
            "acme/secret is private. Ask someone who can connect GitHub in this workspace to add it.",
          )
          .waitFor();
        await shot("ask", operator.page);
      }

      await openForm(page);
      const form = dialog(page);
      await form.getByRole("button", { name: /acme\/secret/ }).click();
      await form.getByLabel("Branch").waitFor();
      const notice = form.getByText("Lux sends this code to");
      await notice.waitFor();
      assert.equal(
        (await notice.innerText()).includes("Everyone in this workspace"),
        who === "company",
      );
      assert.match(
        await notice.innerText(),
        /^Lux sends this code to OpenAI\./,
      );
      assert.equal(await sideways(page), 0);
      await notice.scrollIntoViewIfNeeded();
      await shot("form");
      await audit("form");
      // Nothing is added until the form is saved.
      assert.equal((await store.list("project")).length, 0);
      await form
        .getByRole("button", { name: "On a schedule", exact: true })
        .click();
      await form
        .getByRole("button", { name: "Schedule investigation" })
        .click();
      await form.waitFor({ state: "detached" });
      const [project] = await store.list("project");
      assert.deepEqual(project!.privateRepository, {});
      const [agent] = await store.list("agent");
      assert.equal(agent!.name, "acme/secret");
      if (gemini) assert.equal(agent!.model, "gpt-6.2-sol");

      // Once added, an operator can use it, and is told where the code goes.
      if (operator) {
        await operator.page.reload();
        await openForm(operator.page);
        const form = dialog(operator.page);
        // The dialog recenters when the GitHub list replaces its placeholders.
        // Wait for that row before clicking the copy saved in the workspace.
        await form
          .getByRole("region", { name: "On GitHub" })
          .getByRole("button", { name: /acme\/secret/ })
          .waitFor();
        await form
          .getByRole("region", { name: "In this workspace" })
          .getByRole("button", { name: /acme\/secret/ })
          .click();
        await form.getByText("Lux sends this code to").waitFor();
        await operator.context.close();
      }

      const finding = await saveFinding(store, project!.id);
      const readers = [
        page,
        ...(workspace
          ? [(await app.page(people.viewer!, workspace, width, scheme)).page]
          : []),
      ];
      const edges = new Map<Page, number>();
      for (const reader of readers) {
        reader.setDefaultTimeout(15_000);
        await reader.reload();
        await reader.evaluate((id) => {
          location.hash = `#finding/${id}`;
        }, finding.id);
        await reader.locator(".finding-code pre").waitFor();
        assert.equal(
          await reader.locator(".finding-code code").textContent(),
          `${LINES.join("\n")}\n`,
        );
        edges.set(reader, await left(reader, ".finding-code figcaption"));
        assert.equal(await sideways(reader), 0);
      }
      assert.equal(await page.getByText("Let Lux draft this fix").count(), 0);
      await page.locator(".finding-code").scrollIntoViewIfNeeded();
      await shot("finding");
      await audit("finding");

      // Access ends: no lines, one reason, and the way back for who may use it.
      await loseRepositoryAccess(store, project!.id);
      for (const reader of readers) {
        await reader.reload();
        await reader
          .getByText("Lux can no longer read this repository.")
          .first()
          .waitFor();
        await reader.locator(".finding-code figcaption").waitFor();
        assert.equal(await reader.locator(".finding-code pre").count(), 0);
        assert.equal(
          await left(reader, ".finding-code figcaption"),
          edges.get(reader),
        );
      }
      await page.locator(".finding-code").scrollIntoViewIfNeeded();
      await shot("finding-lost");
      for (const reader of readers) {
        await reader.evaluate((id) => {
          location.hash = `#agent/${id}`;
        }, agent!.id);
        const banner = reader.locator("#repository-access-lost");
        await banner.waitFor();
        assert.equal(
          await banner
            .getByRole("button", { name: "Change access on GitHub" })
            .count(),
          reader === page ? 1 : 0,
        );
        assert.equal(await reader.getByText("Schedule disabled").count(), 0);
        // The page says it once, and offers nothing that would be refused.
        assert.equal(
          await reader
            .locator(".agent-detail-view")
            .getByText("Lux can no longer read this repository.")
            .count(),
          1,
        );
        assert.equal(await reader.getByText("Running app").count(), 0);
        assert.equal(
          await reader
            .getByRole("button", { name: "Run now", exact: true })
            .isDisabled({ timeout: reader === page ? 5000 : 1 })
            .catch(() => reader !== page),
          true,
        );
        assert.equal(await sideways(reader), 0);
      }
      await shot("agent-lost");
      await audit("agent-lost");
      if (readers[1]) await shot("agent-lost-viewer", readers[1]);

      // Choosing it again gives it back.
      await openForm(page);
      await form
        .getByRole("button", { name: /acme\/secret/ })
        .last()
        .click();
      await form
        .getByRole("button", { name: "On a schedule", exact: true })
        .click();
      await form
        .getByRole("button", { name: "Schedule investigation" })
        .click();
      await form.waitFor({ state: "detached" });
      assert.deepEqual(
        (await store.get("project", project!.id)).privateRepository,
        {},
      );
      assert.equal((await store.list("project")).length, 1);
      assert.deepEqual(errors, []);
      await context.close();
      for (const reader of readers.slice(1)) await reader.context().close();
    }),
  );
  console.log("Private repositories passed.");
} finally {
  github.restore();
  await app.close();
  await f.close();
}
