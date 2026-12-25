// Failures: a browser, a crawler, or a request for "anything" gets Markdown; a
// request that prefers Markdown gets HTML; or a public page is missing from
// the proxy's written-out list, so its own address never answers in Markdown.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import {
  markdownAddress,
  prefersMarkdown,
  publicPaths,
} from "../app/markdown-paths.ts";

const CHROME =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";

test("only a request that prefers Markdown gets it", () => {
  const html = [
    null,
    "",
    "*/*",
    CHROME,
    "text/html",
    "text/*",
    "text/plain",
    "text/html, text/markdown",
    "text/html, text/markdown;q=0.9",
    "text/markdown;q=0.5, */*",
    "text/markdown;q=0",
    "text/markdown;q=0, */*;q=0",
    "text/markdown;q=high",
    "text/markdownish",
  ];
  const markdown = [
    "text/markdown",
    "text/markdown, */*",
    "text/markdown, text/html, */*",
    "text/markdown;q=1.0, text/html;q=0.9",
    "text/html;q=0.8, text/markdown",
    "TEXT/Markdown ; Q=0.9 , text/html;q=0.1",
    "*/*, text/markdown",
    "text/markdown;variant=GFM, text/html;q=0.5",
  ];
  for (const accept of html)
    assert.equal(prefersMarkdown(accept), false, String(accept));
  for (const accept of markdown)
    assert.equal(prefersMarkdown(accept), true, accept);
});

test("the proxy sees Markdown requests for every public page, and no others", async () => {
  const require = createRequire(import.meta.url);
  const { unstable_doesMiddlewareMatch: matches } =
    // SAFETY: Next publishes this CommonJS entry with these types.
    require("next/experimental/testing/server") as typeof import("next/experimental/testing/server.js");
  const hooks = registerHooks({
    resolve: (specifier, context, next) =>
      ["@clerk/nextjs/server", "next/server"].includes(specifier)
        ? {
            url: "data:text/javascript,export const clerkMiddleware=()=>{},NextResponse={}",
            shortCircuit: true,
          }
        : next(specifier, context),
  });
  const { config } = await import("../proxy.ts");
  hooks.deregister();
  const seen = (path: string, accept: string) =>
    matches({
      config,
      nextConfig: {},
      url: `https://lux.test${path}`,
      headers: { accept },
    });
  for (const path of publicPaths) {
    assert.ok(seen(path, "text/markdown, */*"), path);
    // The proxy always runs for "/", where it also handles sign-in.
    if (path !== "/") assert.ok(!seen(path, CHROME), path);
    assert.ok(!seen(markdownAddress(path), "text/markdown"), path);
  }
});
