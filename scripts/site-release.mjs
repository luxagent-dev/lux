// A release that changes only public pages runs the tests of public pages and
// sign-in instead of every browser and hosted test. Unit tests, source checks,
// the worker and the server image always run.
//
// A file belongs here only if nothing but the public, sign-in and account pages
// uses it. test/ci-site-release.test.ts checks that. A file that is not listed
// makes the release run everything.
const folders = [
  "app/homepage/",
  "content/",
  "docs/content/",
  "public/blog/",
  "public/bugs/",
  "public/integrations/homepage/",
  "public/landing/",
];
// The dashboard uses these fonts too.
const shared = ["app/homepage/fonts/"];
const files = new Set([
  "app/blog.ts",
  "app/content.ts",
  "app/demo/demo-app.tsx",
  "app/demo/demo-workspace.tsx",
  "app/demo/page.tsx",
  "app/information.ts",
  "app/pricing-example.ts",
  "app/public-links.tsx",
  "app/public-markdown.ts",
  "app/robots.ts",
  "app/share-metadata.ts",
  "app/sitemap.ts",
  "app/structured-data.tsx",
  "test/demo-page-browser.ts",
  "test/hero-still-browser.ts",
  "test/homepage-browser.ts",
  "test/homepage-layout.ts",
  "test/search-pages-browser.ts",
  "test/site-browser.ts",
  "test/site-details-browser.ts",
  "test/site-pages.ts",
]);

/** @param {string} path */
export const isSiteFile = (path) =>
  files.has(path) ||
  // Not a route: that is server code.
  /^app\/\(public\)\/(?:.+\/)?(?:page|layout|not-found)\.tsx$/.test(path) ||
  (folders.some((folder) => path.startsWith(folder)) &&
    !shared.some((folder) => path.startsWith(folder)));

export const siteTests = {
  browser: [
    "test/demo-page-browser.ts",
    "test/homepage-browser.ts",
    "test/search-pages-browser.ts",
    "test/session-expiry-browser.ts",
    "test/session-renewal-browser.ts",
  ],
  hosted: [
    "test/action-approvals-browser.ts",
    "test/alert-recipients-browser.ts",
    "test/hosted-browser.ts",
    "test/invitation-error-browser.ts",
    "test/next-address-browser.ts",
    "test/performance-render.ts",
    "test/run-link-browser.ts",
    "test/self-hosted-forms-browser.ts",
    "test/session-origin-http.ts",
    "test/sign-in-history-browser.ts",
    "test/sign-in-page-browser.ts",
    "test/signed-out-browser-errors-http.ts",
  ],
};

/**
 * The browser and hosted tests of a release that changes only public pages, or
 * undefined when it must run everything. `changed` has every path of the whole
 * release, with the old and the new path of a moved file.
 *
 * @param {string[] | undefined} changed
 * @param {{browser: string[], hosted: string[]}} inventory
 */
export function siteSelection(changed, inventory) {
  if (!changed?.length || !changed.every(isSiteFile)) return;
  const { browser, hosted } = siteTests;
  if (
    !browser.every((file) => inventory.browser.includes(file)) ||
    !hosted.every((file) => inventory.hosted.includes(file))
  )
    return;
  return { browser: [...browser], hosted: [...hosted] };
}
