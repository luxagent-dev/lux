import type { Page } from "playwright";

// Follow the same create path in both empty and populated workspaces.
export async function openManualAgentEditor(page: Page, touch = false) {
  const create = page.locator("#new-agent");
  if (touch) await create.tap();
  else await create.click();
  const manual = page.getByRole("button", {
    name: "Set up manually",
    exact: true,
  });
  if (await manual.isVisible()) {
    if (touch) await manual.tap();
    else await manual.click();
  }
  await page.locator("#editor").waitFor();
}

export async function openAgentActions(page: Page, name: string) {
  await page
    .getByRole("button", { name: `Actions for ${name}`, exact: true })
    .click();
  await page.getByRole("menu").waitFor();
}
