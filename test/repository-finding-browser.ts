// Failure cases: a repository finding claims a missing screenshot, or hides its
// code or root cause; the code links to another commit or wrong lines; copying
// the code copies the line numbers; a long line makes a phone page scroll
// sideways; its title or headings start at another edge than an app finding's;
// planning a repository run promises a browser, or names github.com instead of
// the repository; a company member who is not an admin can't set one up; a
// repository project accepts a connection that its code could misuse.
// Built dashboard, real handlers and PostgreSQL; only sign-in is synthetic.
// Evidence: test-results/enterprise/repository-finding-browser.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";

const f = await enterpriseFixture("repository-finding");
const suffix = randomUUID().slice(0, 8);
const owner = `user_owner_${suffix}`;
const operator = `user_operator_${suffix}`;
const company = (
  await f.call(owner, "/workspaces", "POST", { name: "Northwind" })
).data.owner as string;
const invitation = await f.call(
  owner,
  "/workspace/invitations",
  "POST",
  { email: `${operator}@example.test`, role: "operator" },
  company,
);
const joined = await f.call(operator, "/workspace/invitations/accept", "POST", {
  token: invitation.data.token,
});
assert.equal(joined.status, 200);

const COMMIT = "3f1c9a7e5b2d4c6f8091a2b3c4d5e6f708192a3b";
const REPOSITORY = "https://github.com/northwind/invoices";
const at = (path: string, start: number, end = start) =>
  `${REPOSITORY}/blob/${COMMIT}/${path}#L${start}${end > start ? `-L${end}` : ""}`;
const sourceCode = [
  {
    path: "src/totals.ts",
    startLine: 41,
    endLine: 47,
    text: [
      "export function invoiceTotal(lines: Line[], rate: number) {",
      "  const net = lines.reduce((sum, line) => sum + line.cents, 0);",
      "",
      "  // Tax is rounded per invoice, as the tax office requires.",
      "  const tax = lines.reduce((sum, line) => sum + Math.round(line.cents * rate), 0);",
      "  return net + tax;",
      "}",
    ].join("\n"),
    url: at("src/totals.ts", 41, 47),
  },
  {
    path: "src/export/accounting.ts",
    startLine: 112,
    endLine: 112,
    text: "    tax: Math.round(invoice.netCents * rate),",
    url: at("src/export/accounting.ts", 112),
  },
];

async function seed(user: string, workspace?: string) {
  const call = async (path: string, body: unknown, status = 201) => {
    const result = await f.call(user, path, "POST", body, workspace);
    assert.equal(result.status, status, JSON.stringify(result.data));
    return result.data;
  };
  await call(
    "/projects",
    {
      origin: REPOSITORY,
      mcps: [{ name: "x", url: "https://x.example/mcp", tools: ["y"] }],
    },
    400,
  );
  const ids: Record<"repository" | "app" | "branched", string> = {
    repository: randomUUID(),
    app: randomUUID(),
    branched: "",
  };
  for (const kind of ["app", "repository"] as const) {
    const read = kind === "repository";
    const project = await call("/projects", {
      origin: read
        ? `${REPOSITORY}/tree/main/src`
        : "https://shop.example.test",
    });
    assert.equal(
      project.origin,
      read ? REPOSITORY : "https://shop.example.test",
    );
    if (read) assert.equal(project.name, "northwind/invoices");
    await call(
      "/agents",
      { projectId: project.id, branch: "main" },
      read ? 201 : 400,
    );
    const agent = await call("/agents", {
      projectId: project.id,
      name: read ? "Invoice code" : "Shop tests",
    });
    if (read) {
      await call(
        "/projects",
        { origin: "https://github.com/Northwind/Invoices" },
        409,
      );
      const edit = async (id: string, projectId: string) =>
        (
          await f.call(
            user,
            `/agents/${id}`,
            "PUT",
            { projectId, name: "Release code" },
            workspace,
          )
        ).data;
      const branched = await call("/agents", {
        projectId: project.id,
        name: "Release code",
        branch: "release/2.x",
      });
      const kept = await edit(branched.id, project.id);
      assert.equal(kept.branch, "release/2.x", "a form save keeps the branch");
      const other = await call("/projects", {
        origin: "https://github.com/northwind/other",
      });
      const left = await edit(branched.id, other.id);
      assert.equal(
        left.branch,
        undefined,
        "another repository, other branches",
      );
      for (const [method, path] of [
        ["PATCH", `/agents/${branched.id}`],
        ["POST", `/agents/${branched.id}/copy`],
      ] as const) {
        await f.call(
          user,
          `/agents/${branched.id}`,
          "PATCH",
          { projectId: project.id, branch: "release/2.x" },
          workspace,
        );
        const same = await f.call(
          user,
          path,
          method,
          { name: "Release" },
          workspace,
        );
        assert.equal(same.data.branch, "release/2.x", method);
        const moved = await f.call(
          user,
          path,
          method,
          { projectId: other.id },
          workspace,
        );
        assert.equal(
          moved.data.projectId,
          other.id,
          JSON.stringify(moved.data),
        );
        assert.equal(moved.data.branch, undefined, method);
        for (const { id } of [same.data, moved.data])
          if (id !== branched.id)
            await f.call(user, `/agents/${id}`, "DELETE", undefined, workspace);
      }
      ids.branched = (
        await call("/agents", {
          projectId: project.id,
          name: "Release code",
          branch: "release/2.x",
        })
      ).id;
      for (const [method, path] of [
        ["DELETE", `/agents/${branched.id}`],
        ["DELETE", `/projects/${other.id}`],
      ] as const)
        assert.equal(
          (await f.call(user, path, method, undefined, workspace)).status,
          200,
          path,
        );
    }
    const time = new Date(Date.now() - 3600_000).toISOString();
    const put = (
      type: string,
      record: { id: string; [key: string]: unknown },
    ) =>
      f.pool.query(
        "INSERT INTO lux_records(owner,kind,id,data) VALUES($1,$2,$3,$4)",
        [workspace || `clerk:${user}`, type, record.id, JSON.stringify(record)],
      );
    const run = {
      id: randomUUID(),
      agentId: agent.id,
      projectId: project.id,
      state: "completed",
      phase: "explore",
      execution: "openai_hosted",
      createdAt: time,
      updatedAt: time,
      completedAt: time,
      verifierSessionIds: [],
      actions: 0,
      deadline: 0,
      snapshot: { agent, project },
      ...(read
        ? {
            investigation: {
              repository: "northwind/invoices",
              branch: "main",
              commit: COMMIT,
            },
          }
        : {}),
    };
    await put("run", run);
    const evidence = {
      id: randomUUID(),
      runId: run.id,
      phase: "explore",
      kind: "agent_report",
      contextId: run.id,
      createdAt: time,
      action: { action: read ? "Agent report" : "Agent reproduction" },
      observation: {
        url: read
          ? `${REPOSITORY}/blob/main/src/totals.ts`
          : "https://shop.example.test/checkout",
        body: "Three lines of 33 cents give 18 cents of tax instead of 19.",
      },
    };
    await put("evidence", evidence);
    await put("finding", {
      id: ids[kind],
      projectId: project.id,
      runId: run.id,
      title: read
        ? "Invoices with several lines charge the wrong tax"
        : "Checkout rejects a saved address",
      surface: read
        ? `${REPOSITORY}/blob/main/src/totals.ts`
        : "https://shop.example.test/checkout",
      severity: "high",
      status: "suspected",
      impact:
        "Customers pay a few cents too much or too little, and the invoice does not match the accounting export.",
      expected: "Tax is rounded once for the whole invoice.",
      actual: "Tax is rounded for every line and then added up.",
      steps:
        "Call `invoiceTotal` with three lines of 33 cents and a rate of 0.19.\nCompare the tax with the one in the accounting export.",
      basis: "The invoice does not match the export.",
      suggestedFix: "Round `net * rate` once in `invoiceTotal`.",
      ...(read
        ? {
            rootCause:
              "`invoiceTotal` calls `Math.round` inside the loop, but the export rounds the tax of the whole invoice.",
            sourceCode,
            verification: `Found by reading the code at commit ${COMMIT.slice(0, 7)}. Lux did not run it.`,
          }
        : { verification: "Reproduced by the testing agent." }),
      evidenceIds: [evidence.id],
      fingerprint: randomUUID(),
      createdAt: time,
      updatedAt: time,
    });
  }
  return ids;
}

// GitHub, with one branch. No request leaves this computer for it.
let down = false;
const transport = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  if (new URL(request.url).hostname !== "github.com")
    return transport(input, init);
  if (down) return new Response("", { status: 503 });
  const line = `${COMMIT} refs/heads/next\n`;
  return new Response(
    `${(line.length + 4).toString(16).padStart(4, "0")}${line}0000`,
  );
};
const personal = await seed(owner);
const shared = await seed(operator, company);
const app = await enterpriseBrowser(f, "repository-finding");

const report = (page: Page) => page.locator(".finding-page");
async function open(page: Page, id: string, title: string) {
  await page.evaluate((hash) => {
    location.hash = hash;
  }, `#finding/${id}`);
  await report(page).getByRole("heading", { name: title, level: 1 }).waitFor();
  await report(page).getByRole("heading", { name: "Suggested fix" }).waitFor();
}
const edges = (page: Page) =>
  report(page).evaluate((element) =>
    [
      ...new Set(
        [...element.querySelectorAll("h1, .queue-detail-card section > h3")]
          .filter((item) => !item.closest(".finding-comparison"))
          .map((item) => Math.round(item.getBoundingClientRect().left)),
      ),
    ].sort(),
  );
const sideways = (page: Page) =>
  page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );

try {
  for (const [who, user, workspace, ids] of [
    ["personal", owner, "", personal],
    ["company", operator, company, shared],
  ] as const)
    for (const [width, scheme] of [
      [1440, "dark"],
      [390, "dark"],
      [1440, "light"],
    ] as const) {
      const { context, page } = await app.page(user, workspace, width, scheme);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await open(page, ids.app, "Checkout rejects a saved address");
      await report(page).getByRole("heading", { name: "Screenshot" }).waitFor();
      assert.equal(await page.locator(".finding-code").count(), 0);
      const appEdges = await edges(page);

      await open(
        page,
        ids.repository,
        "Invoices with several lines charge the wrong tax",
      );
      assert.equal(
        await report(page).getByRole("heading", { name: "Screenshot" }).count(),
        0,
      );
      await report(page).getByRole("heading", { name: "Root cause" }).waitFor();
      await report(page).getByText("Lux did not run it.").waitFor();
      const code = page.locator(".finding-code");
      assert.equal(await code.count(), 2);
      const link = code.first().getByRole("link");
      assert.equal(await link.innerText(), "src/totals.ts:41-47");
      assert.equal(await link.getAttribute("href"), sourceCode[0]!.url);
      assert.equal(
        await code.nth(1).getByRole("link").innerText(),
        "src/export/accounting.ts:112",
      );
      assert.equal(
        (await code.nth(1).locator("code").textContent())!.trimEnd(),
        sourceCode[1]!.text,
      );
      assert.deepEqual(
        await code
          .first()
          .locator("[data-line]")
          .evaluateAll((lines) => lines.map((line) => line.dataset.line)),
        ["41", "42", "43", "44", "45", "46", "47"],
      );
      assert.deepEqual(await edges(page), appEdges);
      const place = page.locator(".finding-crumb-area");
      assert.equal(await place.innerText(), "src/totals.ts");
      if (width === 1440)
        assert.equal(
          await page
            .locator(`.finding-list-row[data-finding-id="${ids.repository}"]`)
            .locator(".finding-list-area")
            .innerText(),
          "src/totals.ts",
        );
      assert.equal(appEdges.length, 1, "One left edge");
      assert.equal(await sideways(page), 0);
      if (scheme === "dark")
        await page.screenshot({
          path: `${app.output}/finding-${who}-${width}.png`,
        });
      await report(page)
        .getByRole("heading", { name: "Code" })
        .evaluate((heading) => heading.scrollIntoView({ block: "start" }));
      await page.screenshot({
        path: `${app.output}/code-${who}-${width}-${scheme}.png`,
      });
      if (width === 390) {
        await page.setViewportSize({ width: 320, height: 700 });
        assert.equal(await sideways(page), 0);
        await page.setViewportSize({ width, height: 844 });
      }

      // Planning a run says what it reads. Nothing starts here.
      await page.evaluate(() => {
        location.hash = "#agents";
      });
      await page
        .locator(".agent-list-site")
        .getByText("northwind/invoices", { exact: true })
        .first()
        .waitFor();
      await page.locator("#new-agent").click();
      await page
        .getByLabel("What should Lux test?")
        .fill(`${REPOSITORY}/tree/next Check how tax is rounded.`);
      down = true;
      await page.getByRole("button", { name: "Prepare test" }).click();
      await page.getByText("GitHub did not answer").waitFor();
      down = false;
      await page.getByRole("button", { name: "Prepare test" }).click();
      const plan = page.getByRole("dialog", { name: "Review test plan" });
      await plan.getByText("northwind/invoices", { exact: true }).waitFor();
      await plan.getByText("Check how tax is rounded.").waitFor();
      await plan.getByText("The code, without running it").waitFor();
      await plan.getByText("Branch next", { exact: true }).waitFor();
      assert.doesNotMatch(await plan.innerText(), /Browser|Stays on/);
      if (scheme === "dark")
        await page.screenshot({
          path: `${app.output}/plan-${who}-${width}.png`,
        });
      if (scheme === "dark") {
        await plan.getByRole("button", { name: "Cancel" }).click();
        await page.evaluate((hash) => {
          location.hash = hash;
        }, `#agent/${ids.branched}`);
        await page.getByRole("button", { name: "Copy agent" }).click();
        const copied = page.waitForResponse(
          (response) =>
            response.url().endsWith("/api/agents") &&
            response.request().method() === "POST",
        );
        await page.getByRole("button", { name: "Create copy" }).click();
        assert.equal((await (await copied).json()).branch, "release/2.x");
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
  console.log("Repository findings passed.");
} finally {
  await app.close();
  await f.close();
}
