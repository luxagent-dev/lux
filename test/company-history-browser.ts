// A viewer can open both lists but cannot prepare, change or run an agent.
import "./clerk-accounts.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { enterpriseBrowser } from "./enterprise-browser.ts";
import { enterpriseFixture } from "./enterprise-fixture.ts";

const f = await enterpriseFixture("company-history");
const app = await enterpriseBrowser(f, "company-history");
try {
  const suffix = randomUUID().slice(0, 8);
  const owner = `user_owner_${suffix}`;
  const viewer = `user_viewer_${suffix}`;
  const company = (
    await f.call(owner, "/workspaces", "POST", { name: "Northwind" })
  ).data.owner as string;
  const invitation = await f.call(
    owner,
    "/workspace/invitations",
    "POST",
    { email: `${viewer}@example.test`, role: "viewer" },
    company,
  );
  assert.equal(
    (
      await f.call(viewer, "/workspace/invitations/accept", "POST", {
        token: invitation.data.token,
      })
    ).status,
    200,
  );

  for (const populated of [false, true]) {
    if (populated) {
      const project = await f.call(
        owner,
        "/projects",
        "POST",
        { name: "Shop", origin: "https://shop.example.test" },
        company,
      );
      const agent = await f.call(
        owner,
        "/agents",
        "POST",
        { name: "Checkout", projectId: project.data.id },
        company,
      );
      assert(agent.data.id);
    }
    for (const width of [390, 1440])
      for (const user of [viewer, owner]) {
        const { page, context } = await app.page(
          user,
          company,
          width,
          width === 390 ? "light" : "dark",
        );
        try {
          const main = page.getByRole("main");
          const button = (name: string) =>
            main.getByRole("button", { name, exact: true });
          await page.goto(new URL("/#agents", page.url()).href);
          if (populated) {
            await main
              .getByRole("link", { name: "Checkout", exact: true })
              .waitFor();
            for (const name of [
              "New investigation",
              "Run now",
              "Actions for Checkout",
            ])
              assert.equal(
                await button(name).count(),
                user === owner ? 1 : 0,
                name,
              );
          } else if (user === owner) {
            await main.getByLabel(/public repository/i).waitFor();
          } else {
            await main
              .getByText("No agents yet", { exact: true })
              .waitFor({ timeout: 5000 });
            assert.equal(
              await main.getByLabel(/public repository/i).count(),
              0,
            );
          }
          await page.goto(new URL("/#runs", page.url()).href);
          await main.getByText("No runs yet", { exact: true }).waitFor();
          for (const [needsAgent, instruction] of [
            [true, "Create an agent, then run it to see results here."],
            [false, "Run an agent to see its results here."],
          ] as const) {
            assert.equal(
              await main.getByText(instruction, { exact: true }).count(),
              user === owner && needsAgent !== populated ? 1 : 0,
              instruction,
            );
          }
        } finally {
          await context.unrouteAll({ behavior: "ignoreErrors" });
          await context.close();
        }
      }
  }
} finally {
  await app.close();
  await f.close();
}
