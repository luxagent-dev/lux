import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Test preload only; the installed package, which production workers also use,
// stays unchanged. Playwright looks for an element at 0, 20, 70, 170 and 270 ms,
// then every 500 ms. Most pages are ready soon after 270 ms, so tests spent a
// fifth of their time waiting for the next look. Timeouts keep their length.
const backoff = "[20, 50, 100, 100, 500]";
registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith("/playwright-core/lib/coreBundle.js")) return result;
    const source = String(result.source);
    assert.equal(
      source.split(backoff).length,
      2,
      "Playwright changed its retry schedule. Update this preload.",
    );
    return { ...result, source: source.replace(backoff, "[20, 50, 100]") };
  },
});
