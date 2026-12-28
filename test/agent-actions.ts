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

export async function openAgentActions(page: Page, name: string) {
  await page
    .getByRole("button", { name: `Actions for ${name}`, exact: true })
    .click();
  await page.getByRole("menu").waitFor();
}
