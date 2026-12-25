import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createLux } from "./local-server.ts";
import { agentSchema, projectSchema } from "../src/domain.ts";

const app = await createLux({
  directory: await mkdtemp(join(tmpdir(), "press-")),
  worker: false,
  port: 0,
});
const browser = await chromium.launch();
const project = app.store.insert(
  "project",
  projectSchema.parse({ name: "Press", origin: "https://example.test" }),
);
const agent = app.store.insert(
  "agent",
  agentSchema.parse({
    name: "Press",
    task: "Check access.",
    projectId: project.id,
  }),
);
for (const swap of [true, false]) {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/account/webhooks", (route) =>
    route.fulfill({ json: [] }),
  );
  await page.route("**/chunks/chat-settings-*.js", async (route) => {
    await pending;
    await route.continue();
  });
  await page.goto(`${app.origin}/?notification=connected#agent/${agent.id}`);
  const close = page.getByRole("button", {
    name: "Close Connections",
    exact: true,
  });
  await close.waitFor();
  if (!swap) {
    release();
    await page.locator("#connections-dialog").waitFor();
  }
  const box = (await close.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  if (swap) {
    release();
    await page.locator("#connections-dialog").waitFor();
  }
  await page.mouse.up();
  await page.waitForTimeout(3000);
  console.log(
    `PRESS swapped-during-press=${swap} still-open=${await close.isVisible()}`,
  );
  await page.close();
}
await browser.close();
await app.close();
process.exit(0);
