// The way into settings, for browser tests. On wide screens the workspace menu
// opens the settings page, which lists the rest; phones have a Settings sheet.
import type { FrameLocator, Page } from "playwright";

const MENU = ".lux-sidebar .workspace-switcher";

const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1440) <= 900;

/** Opens the menu or sheet that leads to settings. */
export async function openSettingsMenu(page: Page) {
  if (isPhone(page))
    await page
      .getByRole("navigation", { name: "Mobile navigation" })
      .getByRole("button", { name: "Settings", exact: true })
      .click();
  else await page.locator(MENU).click();
}

/** Opens one setting by the name people see. */
export async function openSetting(page: Page, name: string) {
  const starts = new RegExp(`^${name}(?:\\s|$)`);
  const current = page.locator(".workspace-settings-nav");
  if (!isPhone(page) && (await current.isVisible())) {
    const dest = name === "Workspace settings" ? /^General$/ : starts;
    const target = current
      .getByRole("link", { name: dest })
      .or(current.getByRole("button", { name: dest }));
    if (await target.count()) {
      await target.click();
      return;
    }
    await page.locator(".settings-exit").click();
  }
  await openSettingsMenu(page);
  if (isPhone(page)) {
    await page
      .locator("#mobile-menu-panel")
      .getByRole("button", { name: starts })
      .click();
    return;
  }
  await page
    .getByRole("menuitem", { name: /^(Workspace settings|Usage and billing)$/ })
    .click();
  if (name === "Workspace settings") return;
  const settings = page.locator(".workspace-settings-nav");
  await settings
    .getByRole("link", { name: starts })
    .or(settings.getByRole("button", { name: starts }))
    .click();
}

/** Picks a theme: "System", "Light" or "Dark". */
export async function chooseTheme(
  page: Page | FrameLocator,
  theme: "System" | "Light" | "Dark",
  phone: boolean,
) {
  if (phone) {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page
      .getByRole("button", {
        name: `Use ${theme.toLowerCase()} ${theme === "System" ? "theme" : "mode"}`,
        exact: true,
      })
      .click();
    return;
  }
  await page.locator(MENU).click();
  await page.getByRole("menuitem", { name: "Preferences" }).click();
  await page.getByRole("menuitemradio", { name: theme, exact: true }).click();
}

/** Navigate inside Settings, including the grouped phone picker. */
export async function selectSetting(page: Page, name: string) {
  const nav = page.getByRole("navigation", { name: "Workspace settings" });
  if ((page.viewportSize()?.width ?? 1440) < 900)
    await nav
      .getByRole("combobox", { name: "Settings page" })
      .selectOption({ label: name });
  else await nav.getByRole("link", { name, exact: true }).click();
}

/**
 * Saves the credential in the open settings page. The page stays open, and
 * clears the secret once Lux has saved it and read the workspace again.
 */
export async function saveCredential(page: Page, secret: string) {
  await page.locator("#save-editor").click();
  await page.waitForFunction(
    (value) =>
      ![...document.querySelectorAll<HTMLInputElement>("#editor input")].some(
        (input) => input.value === value,
      ),
    secret,
  );
  await page.locator("#editor").waitFor();
}
