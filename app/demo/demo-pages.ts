// Sample pages for screenshots in the homepage demo. Each one is drawn as an
// SVG, so the demo needs no stored images and never loads a real site.

export type DemoPage =
  | "shop-home"
  | "shop-cart"
  | "shop-checkout-error"
  | "shop-order"
  | "docs-home"
  | "docs-guide"
  | "docs-missing"
  | "docs-search"
  | "docs-errors"
  | "app-settings"
  | "app-saved"
  | "app-stale"
  | "generic";

export function pageFor(url: string): DemoPage | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const path = parsed.pathname;
  if (parsed.host === "shop.example.com") {
    if (path.startsWith("/checkout")) return "shop-checkout-error";
    if (path.startsWith("/cart")) return "shop-cart";
    if (path.startsWith("/orders")) return "shop-order";
    return "shop-home";
  }
  if (parsed.host === "docs.example.com") {
    if (path.includes("verify-signatures")) return "docs-missing";
    if (path.startsWith("/guides")) return "docs-guide";
    if (path.startsWith("/search")) return "docs-search";
    if (path.startsWith("/reference/errors")) return "docs-errors";
    return "docs-home";
  }
  if (parsed.host === "app.example.com") {
    if (path.includes("saved")) return "app-saved";
    if (path.includes("reload")) return "app-stale";
    return "app-settings";
  }
  return "generic";
}

const font =
  "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', sans-serif";
const escape = (value: string) =>
  value.replace(/[&<>"]/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;",
  );
const text = (
  x: number,
  y: number,
  value: string,
  size = 15,
  fill = "#1f2328",
  weight = 400,
) =>
  `<text x="${x}" y="${y}" font-family="${font}" font-size="${size}" font-weight="${weight}" fill="${fill}">${escape(value)}</text>`;
const rect = (
  x: number,
  y: number,
  w: number,
  h: number,
  fill: string,
  r = 6,
  stroke = "",
) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}"${stroke ? ` stroke="${stroke}"` : ""}/>`;
const lines = (x: number, y: number, widths: number[]) =>
  widths.map((w, i) => rect(x, y + i * 22, w, 9, "#e6e8eb", 4)).join("");

function chrome(site: string, path: string, body: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800" viewBox="0 0 1280 800">
${rect(0, 0, 1280, 800, "#ffffff", 0)}
${rect(0, 0, 1280, 64, "#f6f7f9", 0)}
<line x1="0" y1="64" x2="1280" y2="64" stroke="#e1e4e8"/>
${text(48, 39, site, 16, "#1f2328", 500)}
${text(1032, 39, path, 13, "#6a737d")}
${body}
</svg>`;
}

const bodies: Record<DemoPage, () => string> = {
  "shop-home": () =>
    chrome(
      "Example Shop",
      "/",
      `${text(96, 150, "New arrivals", 32, "#1f2328", 500)}
${[0, 1, 2].map((i) => `${rect(96 + i * 370, 196, 330, 220, "#eef1f4", 10)}${text(96 + i * 370, 450, ["Canvas tote", "Field jacket", "Wool beanie"][i]!, 16, "#1f2328", 500)}${text(96 + i * 370, 476, ["$38", "$164", "$29"][i]!, 15, "#6a737d")}`).join("")}`,
    ),
  "shop-cart": () =>
    chrome(
      "Example Shop",
      "/cart",
      `${text(96, 150, "Your cart", 32, "#1f2328", 500)}
${rect(96, 190, 700, 90, "#f6f7f9", 10)}${text(124, 242, "Field jacket · Size M", 16)}${text(680, 242, "$164", 16, "#1f2328", 500)}
${rect(880, 190, 304, 160, "#f6f7f9", 10)}${text(908, 232, "Total", 15, "#6a737d")}${text(908, 266, "$164.00", 24, "#1f2328", 500)}
${rect(908, 292, 248, 40, "#1f6feb", 8)}${text(984, 318, "Check out", 15, "#ffffff", 500)}`,
    ),
  "shop-checkout-error": () =>
    chrome(
      "Example Shop",
      "/checkout",
      `${text(96, 150, "Complete your order", 32, "#1f2328", 500)}
${text(96, 200, "Shipping address", 15, "#6a737d")}
${rect(96, 214, 560, 52, "#ffffff", 8, "#d0d7de")}${text(116, 246, "Saved address · 14 Pine St, Portland", 15)}
${text(96, 306, "Payment", 15, "#6a737d")}
${rect(96, 320, 560, 52, "#ffffff", 8, "#d0d7de")}${text(116, 352, "Visa ending 4242", 15)}
${rect(96, 404, 560, 56, "#ffebe9", 8, "#ff8182")}${text(116, 438, "We could not place your order. Try again later.", 15, "#a40e26")}
${rect(96, 490, 200, 44, "#1f6feb", 8)}${text(140, 518, "Place order", 15, "#ffffff", 500)}
${rect(760, 200, 424, 260, "#f6f7f9", 10)}${text(788, 240, "Field jacket", 15)}${text(1110, 240, "$164", 15)}${text(788, 276, "Shipping", 15, "#6a737d")}${text(1110, 276, "$8", 15, "#6a737d")}${text(788, 330, "Total", 16, "#1f2328", 500)}${text(1096, 330, "$172", 16, "#1f2328", 500)}`,
    ),
  "shop-order": () =>
    chrome(
      "Example Shop",
      "/orders/1042",
      `${text(96, 150, "Thanks for your order", 32, "#1f2328", 500)}
${text(96, 192, "Order 1042 ships to 14 Pine St, Portland.", 16, "#6a737d")}
${rect(96, 230, 560, 120, "#f6f7f9", 10)}${text(124, 276, "Field jacket · Size M", 16)}${text(124, 312, "Arrives Friday", 15, "#1a7f37")}`,
    ),
  "docs-home": () =>
    chrome(
      "Example Docs",
      "/",
      `${text(96, 150, "Build with Example", 32, "#1f2328", 500)}
${lines(96, 186, [620, 560, 480])}
${["Webhooks", "Errors", "Rate limits"].map((label, i) => `${rect(96 + i * 260, 290, 230, 120, "#f6f7f9", 10, "#e1e4e8")}${text(120 + i * 260, 336, label, 17, "#1f2328", 500)}${lines(120 + i * 260, 356, [160])}`).join("")}`,
    ),
  "docs-guide": () =>
    chrome(
      "Example Docs",
      "/guides/webhooks",
      `${rect(48, 96, 220, 400, "#f6f7f9", 10)}${["Overview", "Webhooks", "Errors", "Rate limits"].map((label, i) => text(72, 136 + i * 34, label, 14, i === 1 ? "#1f6feb" : "#57606a", i === 1 ? 500 : 400)).join("")}
${text(320, 150, "Webhooks", 32, "#1f2328", 500)}
${lines(320, 186, [700, 640, 690, 520])}
${text(320, 300, "Verify signatures", 16, "#1f6feb", 500)}
<line x1="320" y1="305" x2="458" y2="305" stroke="#1f6feb"/>
${lines(320, 330, [660, 600])}`,
    ),
  "docs-missing": () =>
    chrome(
      "Example Docs",
      "/guides/webhooks/verify-signatures",
      `${text(560, 360, "404", 72, "#1f2328", 500)}
${text(486, 410, "This page could not be found.", 18, "#6a737d")}`,
    ),
  "docs-search": () =>
    chrome(
      "Example Docs",
      "/search?q=rate+limits",
      `${text(96, 150, "Search", 32, "#1f2328", 500)}
${rect(96, 182, 640, 52, "#ffffff", 8, "#d0d7de")}${text(116, 214, "rate limits", 16)}
${text(96, 300, "No results", 18, "#1f2328", 500)}
${text(96, 330, "Try a different search.", 15, "#6a737d")}`,
    ),
  "docs-errors": () =>
    chrome(
      "Example Docs",
      "/reference/errors",
      `${text(96, 150, "Errors", 32, "#1f2328", 500)}
${lines(96, 186, [620, 560])}
${rect(96, 250, 760, 70, "#0d1117", 8)}${text(124, 292, "curl https://api.example.com/v1/events", 15, "#e6edf3")}
${rect(758, 266, 80, 36, "#21262d", 6)}${text(772, 289, "Copied", 13, "#7ee787")}`,
    ),
  "app-settings": () =>
    chrome(
      "Example App",
      "/settings/profile",
      `${text(96, 150, "Profile", 32, "#1f2328", 500)}
${text(96, 200, "Display name", 15, "#6a737d")}${rect(96, 214, 480, 48, "#ffffff", 8, "#d0d7de")}${text(116, 244, "Avery Chen", 15)}
${text(96, 300, "Email updates", 15, "#6a737d")}${rect(96, 314, 480, 48, "#ffffff", 8, "#d0d7de")}${text(116, 344, "Weekly summary", 15)}
${rect(96, 392, 140, 42, "#1f6feb", 8)}${text(140, 419, "Save", 15, "#ffffff", 500)}`,
    ),
  "app-saved": () =>
    chrome(
      "Example App",
      "/settings/profile",
      `${text(96, 150, "Profile", 32, "#1f2328", 500)}
${rect(96, 176, 480, 48, "#dafbe1", 8, "#4ac26b")}${text(116, 206, "Your changes were saved.", 15, "#1a7f37")}
${text(96, 260, "Display name", 15, "#6a737d")}${rect(96, 274, 480, 48, "#ffffff", 8, "#d0d7de")}${text(116, 304, "Avery Chen", 15)}`,
    ),
  "app-stale": () =>
    chrome(
      "Example App",
      "/settings/profile",
      `${text(96, 150, "Profile", 32, "#1f2328", 500)}
${text(96, 200, "Email updates", 15, "#6a737d")}${rect(96, 214, 480, 48, "#ffffff", 8, "#d0d7de")}${text(116, 244, "Daily summary", 15)}
${text(96, 300, "Saved as weekly before reload.", 14, "#a40e26")}`,
    ),
  generic: () =>
    chrome(
      "Your app",
      "/",
      `${text(96, 150, "Welcome", 32, "#1f2328", 500)}
${lines(96, 186, [620, 560, 480, 520])}
${rect(96, 300, 180, 44, "#1f6feb", 8)}${text(140, 328, "Get started", 15, "#ffffff", 500)}`,
    ),
};

export function screenshotSvg(page: DemoPage) {
  return bodies[page]();
}
export function screenshotDataUrl(page: DemoPage) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(screenshotSvg(page))}`;
}
