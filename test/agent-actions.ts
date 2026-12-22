import type { Locator, Page } from "playwright";

// While the workspace streams in, React holds a hidden copy of its content
// beside the page, so the button briefly exists twice. People see only one.
export const createAgentButton = (page: Page) =>
  page.locator("#new-agent").filter({ visible: true });

// Follow the same create path in both empty and populated workspaces.
export async function openManualAgentEditor(page: Page, touch = false) {
  const create = createAgentButton(page);
  const manual = page.getByRole("button", {
    name: "Set up manually",
    exact: true,
  });
  const editor = page.locator("#editor");
  const opened = editor.or(manual);
  const press = (target: Locator) => (touch ? target.tap() : target.click());
  for (let attempt = 0; attempt < 5; attempt++) {
    await press(create);
    try {
      await opened.waitFor({ state: "visible", timeout: 5_000 });
      break;
    } catch {
      if (attempt === 4) await opened.waitFor({ state: "visible" });
    }
  }
  if (await manual.isVisible()) await press(manual);
  await editor.waitFor();
}

export async function openAgentActions(page: Page, name: string) {
  await page
    .getByRole("button", { name: `Actions for ${name}`, exact: true })
    .click();
  await page.getByRole("menu").waitFor();
}
