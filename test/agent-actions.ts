import type { Locator, Page } from "playwright";

// While the workspace streams in, React holds a hidden copy of its content
// beside the page, so the button briefly exists twice. People see only one.
export const createAgentButton = (page: Page) =>
  page.locator("#new-agent").filter({ visible: true });

// The full form for an agent that tests a running app. The workspace needs an
// app. Before its first agent, only the button at the top starts a new one.
export async function openManualAgentEditor(page: Page, touch = false) {
  const press = (target: Locator) => (touch ? target.tap() : target.click());
  const create = createAgentButton(page);
  const menu = page
    .getByRole("button", { name: "Run an agent", exact: true })
    .filter({ visible: true });
  const testApp = page.getByRole("button", {
    name: "Test an app",
    exact: true,
  });
  await menu.waitFor();
  for (let attempt = 0; attempt < 5; attempt++) {
    if (await create.count()) await press(create);
    else {
      await press(menu);
      await press(page.getByRole("menuitem", { name: "New investigation" }));
    }
    try {
      await testApp.waitFor({ timeout: 5_000 });
      break;
    } catch (error) {
      if (attempt === 4) throw error;
    }
  }
  await press(testApp);
  await press(
    page.getByRole("button", { name: "Set up manually", exact: true }),
  );
  await page.locator("#editor").waitFor();
}

/** Opens one setting in the agent window and returns the panel of its fields. */
export async function openAgentSetting(page: Page, label: string) {
  const panel = page.getByRole("dialog", { name: label, exact: true });
  if (!(await panel.count()))
    await page
      .locator("#editor")
      .getByRole("button", { name: new RegExp(`^${label}: `) })
      .click();
  await panel.waitFor();
  return panel;
}

/** Closes the open setting. The agent window stays. */
export async function closeAgentSetting(page: Page) {
  await page.keyboard.press("Escape");
  await page.locator(".arc-popover").waitFor({ state: "detached" });
  await page.locator("#editor").waitFor();
}

export async function nameAgent(page: Page, name: string) {
  const panel = await openAgentSetting(page, "Agent name");
  await panel.getByRole("textbox").fill(name);
  await closeAgentSetting(page);
}

/** Picks a model by its name. `show` opens the models that start hidden. */
export async function chooseAgentModel(
  page: Page,
  name: string,
  show?: "Show smaller models" | "Show older models",
) {
  await page.locator("#f-model").click();
  const menu = page.getByRole("menu");
  if (show) await menu.getByRole("menuitem", { name: show }).click();
  await menu
    .getByRole("menuitemradio")
    .filter({ has: page.getByText(name, { exact: true }) })
    .click();
  await menu.waitFor({ state: "detached" });
}

export async function openAgentActions(page: Page, name: string) {
  await page
    .getByRole("button", { name: `Actions for ${name}`, exact: true })
    .click();
  await page.getByRole("menu").waitFor();
}
