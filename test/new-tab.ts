import type { Page } from "playwright";

/**
 * Follows a link that opens a new tab, and returns what Chromium says of that
 * tab: its address, and whether it can reach the page that opened it. In
 * Playwright 1.63 a tab opened by a link is sometimes never reported or never
 * loads, even from a plain page, so it is closed here. Open the address in a tab
 * of the test's own to see what it shows.
 */
export async function newTab(
  page: Page,
  follow: () => Promise<unknown>,
  expected: (address: string) => boolean,
) {
  const chromium = await page.context().browser()!.newBrowserCDPSession();
  const tabs = async () =>
    (await chromium.send("Target.getTargets")).targetInfos.filter(
      (target) => target.type === "page",
    );
  const known = new Set((await tabs()).map((target) => target.targetId));
  const added = async () =>
    (await tabs()).filter((target) => !known.has(target.targetId));
  await follow();
  for (const end = Date.now() + 30_000; Date.now() < end;) {
    const tab = (await added()).find((target) => expected(target.url));
    if (tab) {
      await chromium.send("Target.closeTarget", { targetId: tab.targetId });
      await chromium.detach();
      return { address: tab.url, canReachOpener: tab.canAccessOpener };
    }
    await page.waitForTimeout(50);
  }
  throw new Error(
    `No new tab has the expected address. New tabs: ${JSON.stringify((await added()).map((target) => target.url))}`,
  );
}
