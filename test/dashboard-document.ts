import assert from "node:assert/strict";
import type { Page, Request } from "playwright";

// The account form must go straight to a new dashboard document. Changing
// the address in place first leaves a dashboard that discards the first click.
export function dashboardDocument(page: Page) {
  const origin = new URL(page.url()).origin;
  let documents = 0;
  const count = (request: Request) => {
    const url = new URL(request.url());
    if (
      request.isNavigationRequest() &&
      request.frame() === page.mainFrame() &&
      url.origin === origin &&
      url.pathname === "/"
    )
      documents++;
  };
  page.on("request", count);
  return async () => {
    page.off("request", count);
    const navigation = await page.evaluate(() => {
      const [entry] = performance.getEntriesByType(
        "navigation",
      ) as PerformanceNavigationTiming[];
      return entry && [new URL(entry.name).pathname, entry.type];
    });
    assert.deepEqual(
      { documents, navigation },
      { documents: 1, navigation: ["/", "navigate"] },
    );
  };
}
