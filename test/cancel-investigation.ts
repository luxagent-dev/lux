import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";

export async function cancelInvestigation(page: Page, form: Locator) {
  assert.equal(new URL(page.url()).hash, "#agents/create");
  const confirmation = page.waitForEvent("dialog").then(async (dialog) => {
    const message = dialog.message();
    await dialog.accept();
    return message;
  });
  await form.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await confirmation, "Discard unsaved changes?");
  await form.waitFor({ state: "detached" });
  assert.equal(new URL(page.url()).hash, "#agents");
}
