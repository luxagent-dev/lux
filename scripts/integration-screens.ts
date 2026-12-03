// Writes the integration screen inventory: one page with every Discord and
// Slack screen Lux can show, rendered from the real message builders.
//   node scripts/integration-screens.ts [output directory]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  integrationScreens,
  type Screen,
  type ScreenInventory,
} from "../src/integration-screens.ts";
import { readBrand, type Brand } from "./brand-assets.ts";

type Node = Record<string, any>;
const escape = (value: unknown) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const unsupported = (where: string, type: unknown) =>
  `<div class="unsupported" data-unsupported="${escape(where)}">This page can't show ${escape(where)} type ${escape(type)} yet.</div>`;
const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

// Discord timestamps (<t:unix:style>) render in the reader's zone. The
// inventory pins the zone and the current time so screens never change.
function discordTime(
  seconds: number,
  style: string,
  inventory: ScreenInventory,
) {
  const date = new Date(seconds * 1000);
  const zone = inventory.timeZone;
  const part = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-US", { timeZone: zone, ...options }).format(
      date,
    );
  const time = part({ hour: "numeric", minute: "2-digit" });
  if (style === "t") return time;
  if (style === "R") {
    const minutes = Math.round((date.getTime() - inventory.now) / 60_000);
    const format = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" });
    return Math.abs(minutes) < 60
      ? format.format(minutes, "minute")
      : Math.abs(minutes) < 60 * 24
        ? format.format(Math.round(minutes / 60), "hour")
        : format.format(Math.round(minutes / 1440), "day");
  }
  const day = part({ month: "long", day: "numeric", year: "numeric" });
  return style === "F"
    ? `${part({ weekday: "long" })}, ${day} at ${time}`
    : `${day} at ${time}`;
}

// The subset of Discord markdown Lux sends: headings, subtext, quotes, lists,
// bold, italics, underline, strikethrough, code, masked links, mentions,
// timestamps, and backslash escapes.
function discordMarkdown(source: string, inventory: ScreenInventory) {
  const escapes: string[] = [];
  const protectedText = source.replace(/\\([\\*_~|`[\]()#>-])/g, (_, char) => {
    escapes.push(char);
    return `\u{F0000}${escapes.length - 1}\u{F0001}`;
  });
  const inline = (text: string) => {
    let html = escape(text);
    html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
    html = html.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<span class="link" title="$2">$1</span>',
    );
    html = html.replace(
      /(^|[\s(])(https?:\/\/[^\s<)]+)/g,
      '$1<span class="link">$2</span>',
    );
    html = html.replace(
      /&lt;t:(\d+):([tTdDfFR])&gt;/g,
      (_, seconds, style) =>
        `<span class="pill">${escape(discordTime(Number(seconds), style, inventory))}</span>`,
    );
    html = html.replace(
      /&lt;@!?\d+&gt;/g,
      '<span class="mention">@teammate</span>',
    );
    html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    html = html.replace(/__([^_]+)__/g, "<u>$1</u>");
    html = html.replace(/~~([^~]+)~~/g, "<s>$1</s>");
    html = html.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
    html = html.replace(
      /(^|[\s(])_([^_\s][^_]*)_(?=$|[\s.,!?)])/g,
      "$1<em>$2</em>",
    );
    return html;
  };
  const blocks: string[] = [];
  let list: { tag: "ul" | "ol"; items: string[] } | undefined;
  const closeList = () => {
    if (list)
      blocks.push(
        `<${list.tag}>${list.items.map((item) => `<li>${item}</li>`).join("")}</${list.tag}>`,
      );
    list = undefined;
  };
  for (const line of protectedText.split("\n")) {
    const heading = /^(#{1,3}) (.+)$/.exec(line);
    const bullet = /^\s*[-*] (.+)$/.exec(line);
    const numbered = /^\s*\d+\. (.+)$/.exec(line);
    if (bullet || numbered) {
      const tag = bullet ? "ul" : "ol";
      if (list?.tag !== tag) closeList();
      list ??= { tag, items: [] };
      list.items.push(inline((bullet || numbered)![1]!));
      continue;
    }
    closeList();
    if (heading)
      blocks.push(
        `<h${heading[1]!.length + 3}>${inline(heading[2]!)}</h${heading[1]!.length + 3}>`,
      );
    else if (line.startsWith("-# "))
      blocks.push(`<p class="subtext">${inline(line.slice(3))}</p>`);
    else if (line.startsWith("> "))
      blocks.push(`<blockquote>${inline(line.slice(2))}</blockquote>`);
    else if (line.trim()) blocks.push(`<p>${inline(line)}</p>`);
    else blocks.push('<p class="blank"></p>');
  }
  closeList();
  return blocks
    .join("")
    .replace(/\u{F0000}(\d+)\u{F0001}/gu, (_, index) =>
      escape(escapes[Number(index)]),
    );
}

const DISCORD_BUTTON = [
  "",
  "primary",
  "secondary",
  "success",
  "danger",
  "link",
  "premium",
];
function discordComponent(node: Node, inventory: ScreenInventory): string {
  switch (node.type) {
    case 1:
      return `<div class="dc-row">${(node.components as Node[]).map((child) => discordComponent(child, inventory)).join("")}</div>`;
    case 2:
      return `<span class="dc-button dc-${DISCORD_BUTTON[node.style] || "secondary"}${node.disabled ? " disabled" : ""}"${node.url ? ` title="${escape(node.url)}"` : ""}>${escape(node.label ?? "")}</span>`;
    case 3: {
      const options = (node.options || []) as Node[];
      const chosen = options.filter((option) => option.default);
      return `<details class="dc-select"><summary>${chosen.length ? escape(chosen.map((option) => option.label).join(", ")) : `<span class="placeholder">${escape(node.placeholder || "Make a selection")}</span>`}</summary><div class="dc-options">${options
        .map(
          (option) =>
            `<div class="dc-option${option.default ? " chosen" : ""}"><span>${escape(option.label)}</span>${option.description ? `<small>${escape(option.description)}</small>` : ""}</div>`,
        )
        .join("")}</div></details>`;
    }
    case 4:
      return `<div class="dc-input${node.style === 2 ? " paragraph" : ""}">${node.value ? escape(node.value) : `<span class="placeholder">${escape(node.placeholder || "")}</span>`}</div>`;
    case 9:
      return `<div class="dc-section"><div class="dc-section-text">${(node.components as Node[]).map((child) => discordComponent(child, inventory)).join("")}</div>${node.accessory ? `<div class="dc-accessory">${discordComponent(node.accessory, inventory)}</div>` : ""}</div>`;
    case 10:
      return `<div class="dc-text">${discordMarkdown(node.content || "", inventory)}</div>`;
    case 11:
      return '<div class="dc-thumbnail" role="img" aria-label="Thumbnail"></div>';
    case 12:
      return `<div class="dc-gallery">${(node.items as Node[])
        .map(
          (item) =>
            `<div class="dc-image" role="img" aria-label="${escape(item.description || "Image")}"><span>${escape(item.description || "Image")}</span><small>${escape(String(item.media?.url || "").replace("attachment://", ""))}</small></div>`,
        )
        .join("")}</div>`;
    case 14:
      return `<hr class="dc-separator${node.divider === false ? " invisible" : ""}">`;
    case 17:
      return `<div class="dc-container"${node.accent_color ? ` style="border-left-color:#${Number(node.accent_color).toString(16).padStart(6, "0")}"` : ""}>${(node.components as Node[]).map((child) => discordComponent(child, inventory)).join("")}</div>`;
    case 18:
      return `<div class="dc-field"><div class="dc-label">${escape(node.label)}${node.component?.required !== false ? '<span class="required" title="Required">*</span>' : ""}</div>${node.description ? `<div class="dc-description">${escape(node.description)}</div>` : ""}${discordComponent(node.component, inventory)}</div>`;
    default:
      return unsupported("Discord component", node.type);
  }
}

function discordMessage(message: Node, inventory: ScreenInventory) {
  const body = [
    message.content
      ? `<div class="dc-text">${discordMarkdown(message.content, inventory)}</div>`
      : "",
    ...((message.components || []) as Node[]).map((node) =>
      discordComponent(node, inventory),
    ),
    ...(message.embeds?.length ? [unsupported("Discord embed", "embed")] : []),
  ].join("");
  return `<div class="discord frame"><div class="dc-message"><div class="avatar" aria-hidden="true"></div><div class="dc-body"><div class="dc-header"><span class="author">${escape(inventory.botName)}</span><span class="time">Today at ${escape(discordTime(inventory.now / 1000, "t", inventory))}</span></div>${body}</div></div></div>`;
}

function discordModal(modal: Node, inventory: ScreenInventory) {
  return `<div class="discord frame modal-frame"><div class="dc-modal"><div class="dc-modal-title">${escape(modal.title)}</div><div class="dc-modal-body">${((modal.components || []) as Node[]).map((node) => discordComponent(node, inventory)).join("")}</div><div class="dc-modal-footer"><span class="dc-cancel">Cancel</span><span class="dc-button dc-primary">Submit</span></div></div></div>`;
}

// Slack mrkdwn: <url|label> links, <@user> mentions, *bold*, _italic_, ~strike~,
// `code`, and its &amp; &lt; &gt; escapes.
function slackMarkdown(source: string) {
  const decode = (value: string) =>
    value
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
  const format = (text: string) =>
    escape(decode(text))
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<strong>$2</strong>")
      .replace(/(^|[\s(])_([^_\n]+)_/g, "$1<em>$2</em>")
      .replace(/(^|[\s(])~([^~\n]+)~/g, "$1<s>$2</s>");
  return source
    .split(/(<[^>\n]+>)/)
    .map((part) => {
      const token = /^<([^>|]+)(?:\|([^>]+))?>$/.exec(part);
      if (!token) return format(part).replaceAll("\n", "<br>");
      if (token[1]!.startsWith("@"))
        return '<span class="mention">@teammate</span>';
      return `<span class="link" title="${escape(decode(token[1]!))}">${escape(decode(token[2] || token[1]!))}</span>`;
    })
    .join("");
}

function slackText(node: Node) {
  return node.type === "mrkdwn"
    ? slackMarkdown(node.text)
    : escape(node.text).replaceAll("\n", "<br>");
}
function slackElement(node: Node): string {
  if (node.type === "button")
    return `<span class="sl-button${node.style ? ` sl-${node.style}` : ""}">${escape(node.text.text)}</span>`;
  if (node.type === "static_select")
    return `<details class="sl-select"><summary><span class="placeholder">${escape(node.placeholder?.text || "Select an item")}</span></summary><div class="sl-options">${(node.options as Node[]).map((option) => `<div class="sl-option">${escape(option.text.text)}</div>`).join("")}</div></details>`;
  return unsupported("Slack element", node.type);
}
function slackBlock(node: Node): string {
  switch (node.type) {
    case "section":
      return `<div class="sl-section"><div class="sl-text">${node.text ? slackText(node.text) : ""}</div>${node.accessory ? slackElement(node.accessory) : ""}</div>`;
    case "actions":
      return `<div class="sl-actions">${(node.elements as Node[]).map(slackElement).join("")}</div>`;
    case "context":
      return `<div class="sl-context">${(node.elements as Node[]).map((element) => (element.type === "image" ? "" : `<span>${slackText(element)}</span>`)).join("")}</div>`;
    case "divider":
      return '<hr class="sl-divider">';
    case "header":
      return `<div class="sl-header">${escape(node.text.text)}</div>`;
    default:
      return unsupported("Slack block", node.type);
  }
}
function slackMessage(
  message: { text: string; blocks?: unknown[] },
  ephemeral: boolean | undefined,
  inventory: ScreenInventory,
) {
  const body = message.blocks?.length
    ? (message.blocks as Node[]).map(slackBlock).join("")
    : `<div class="sl-text">${slackMarkdown(message.text)}</div>`;
  return `<div class="slack frame">${ephemeral ? '<div class="sl-ephemeral">Only visible to you</div>' : ""}<div class="sl-message"><div class="avatar" aria-hidden="true"></div><div class="sl-body"><div class="sl-header-line"><span class="author">${escape(inventory.botName)}</span><span class="time">${escape(discordTime(inventory.now / 1000, "t", inventory))}</span></div>${body}</div></div></div>`;
}

function screenHtml(screen: Screen, step: number, inventory: ScreenInventory) {
  const payload = screen.payload;
  const frame =
    payload.kind === "discord-message"
      ? discordMessage(payload.message, inventory)
      : payload.kind === "discord-modal"
        ? discordModal(payload.modal, inventory)
        : slackMessage(payload.message, payload.ephemeral, inventory);
  return `<article class="screen" id="${screen.id}" data-screen="${screen.id}"><header><span class="step" aria-hidden="true">${step}</span><h3>${escape(screen.title)}</h3><p>${escape(screen.place)}</p></header>${frame}</article>`;
}

const INTEGRATIONS = { discord: "Discord", slack: "Slack" } as const;
// The brand files, embedded so the page works when opened from disk.
type BrandPage = { brand: Brand; images: Record<string, string> };
export function brandPage(root = process.cwd()): BrandPage {
  const brand = readBrand(root);
  const images = Object.fromEntries(
    brand.logo.files.map((file) => [
      file.url,
      `data:image/png;base64,${readFileSync(resolve(root, file.path)).toString("base64")}`,
    ]),
  );
  return { brand, images };
}

const AVATAR = "/brand/lux-avatar.png";

function brandHtml({ brand, images }: BrandPage) {
  const rules = (title: string, items: string[]) =>
    `<div class="brand-rules"><h3>${escape(title)}</h3><ul>${items.map((item) => `<li>${escape(item)}</li>`).join("")}</ul></div>`;
  const tiles = brand.logo.files
    .flatMap((file) => {
      const name = file.url.split("/").pop()!;
      const image = `<img src="${images[file.url]}" alt="Lux logo, ${escape(name)}">`;
      const surfaces = file.size
        ? (["light", "dark"] as const)
        : file.ink === brand.colors.roles[0]!.light
          ? (["light"] as const)
          : (["dark"] as const);
      return surfaces.map(
        (surface) =>
          `<figure class="brand-tile" data-brand-file="${escape(file.url)}"><div class="brand-art ${surface}${file.size ? " avatar-art" : ""}">${image}</div><figcaption><code>${escape(file.url)}</code><span>${escape(file.use)}</span></figcaption></figure>`,
      );
    })
    .join("");
  const swatches = brand.colors.roles
    .map(
      (role) =>
        `<div class="swatch" data-token="${escape(role.token)}"><div class="swatch-chips"><span style="background:${role.light}"></span><span style="background:${role.dark}"></span></div><div><p class="swatch-name">${escape(role.name)}</p><p><code>${escape(role.token)}</code></p><p><code>${role.light}</code> light, <code>${role.dark}</code> dark</p><p class="swatch-use">${escape(role.use)}</p></div></div>`,
    )
    .join("");
  return `<section class="flow brand" id="brand" data-brand><h2>Brand</h2><p class="brand-summary">${escape(brand.summary)} The source of truth is <code>brand/brand.json</code>.</p><h3>Logo</h3><div class="brand-tiles">${tiles}</div><h3>Colors</h3><div class="swatches">${swatches}</div><div class="brand-rule-grid">${rules("Logo", brand.logo.rules)}${rules("Type", brand.typography.rules)}${rules("Voice", brand.voice.rules)}</div></section>`;
}

export function inventoryHtml(
  inventory: ScreenInventory,
  brand: BrandPage = brandPage(),
) {
  const groups: {
    integration: Screen["integration"];
    flow: string;
    screens: Screen[];
  }[] = [];
  for (const screen of inventory.screens) {
    const group = groups.find(
      (item) =>
        item.integration === screen.integration && item.flow === screen.flow,
    );
    if (group) group.screens.push(screen);
    else
      groups.push({
        integration: screen.integration,
        flow: screen.flow,
        screens: [screen],
      });
  }
  const flowId = (group: (typeof groups)[number]) =>
    slug(`${group.integration} ${group.flow}`);
  const nav =
    `<div class="nav-group"><p class="nav-label">Lux</p><ul><li><a href="#brand">Brand</a></li></ul></div>` +
    (Object.keys(INTEGRATIONS) as Screen["integration"][])
      .map(
        (integration) =>
          `<div class="nav-group"><p class="nav-label">${INTEGRATIONS[integration]}</p><ul>${groups
            .filter((group) => group.integration === integration)
            .map(
              (group) =>
                `<li><a href="#${flowId(group)}">${escape(group.flow)}</a></li>`,
            )
            .join("")}</ul></div>`,
      )
      .join("");
  const sections = groups
    .map(
      (group) =>
        `<section class="flow" id="${flowId(group)}" data-flow="${flowId(group)}"><h2>${INTEGRATIONS[group.integration]} · ${escape(group.flow)}</h2><div class="steps">${group.screens.map((screen, index) => screenHtml(screen, index + 1, inventory)).join("")}</div></section>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Integration screens</title>
<style>${STYLE}.avatar { background: #fafafa url("${brand.images[AVATAR]}") center / cover; }</style>
</head>
<body>
<div class="layout">
<div class="sidebar"><h1>Integration screens</h1><nav aria-label="Flows">${nav}</nav></div>
<main>${brandHtml(brand)}${sections}</main>
</div>
</body>
</html>
`;
}

export function writeInventory(directory: string) {
  const inventory = integrationScreens();
  mkdirSync(directory, { recursive: true });
  const page = join(directory, "index.html");
  writeFileSync(page, inventoryHtml(inventory));
  writeFileSync(
    join(directory, "screens.json"),
    JSON.stringify(inventory, null, 2) + "\n",
  );
  return { page, inventory };
}

const STYLE = `
:root {
  color-scheme: light dark;
  --font: system-ui, -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
  --page: #f7f7f8; --panel: #ffffff; --text: #18181b; --muted: #5f5f6b; --line: #e4e4e7;
  --dc-bg: #ffffff; --dc-text: #313338; --dc-muted: #5c5e66; --dc-container: #f2f3f5;
  --dc-container-line: #e3e5e8; --dc-secondary: #e3e5e8; --dc-secondary-text: #313338;
  --dc-link: #0059c7; --dc-disabled: #ebecef; --dc-disabled-text: #5c5e66; --dc-disabled-primary: #d0d4fb; --dc-disabled-primary-text: #3c45a5; --dc-input: #ebebed; --dc-modal: #ffffff; --dc-pill: #e3e5e8;
  --dc-mention: rgba(88,101,242,.15); --dc-mention-text: #4752c4; --dc-code: #f2f3f5;
  --sl-bg: #ffffff; --sl-text: #1d1c1d; --sl-muted: #616061; --sl-line: #dddddd;
  --sl-link: #1264a3; --sl-mention: #e8f5fa; --sl-mention-text: #1264a3; --sl-button-line: #bbbbbb; --sl-code: #f6f6f6;
}
@media (prefers-color-scheme: dark) {
  :root {
    --page: #111113; --panel: #18181b; --text: #f4f4f5; --muted: #a1a1aa; --line: #2e2e33;
    --dc-bg: #313338; --dc-text: #dbdee1; --dc-muted: #949ba4; --dc-container: #2b2d31;
    --dc-container-line: #3f4147; --dc-secondary: #4e5058; --dc-secondary-text: #ffffff;
    --dc-link: #00a8fc; --dc-disabled: #3d3f45; --dc-disabled-text: #b5bac1; --dc-disabled-primary: #3c4270; --dc-disabled-primary-text: #c9cdfb; --dc-input: #1e1f22; --dc-modal: #313338; --dc-pill: #3f4147;
    --dc-mention: rgba(88,101,242,.3); --dc-mention-text: #c9cdfb; --dc-code: #2b2d31;
    --sl-bg: #1a1d21; --sl-text: #d1d2d3; --sl-muted: #ababad; --sl-line: #35373b;
    --sl-link: #1d9bd1; --sl-mention: rgba(29,155,209,.2); --sl-mention-text: #7cc9ec; --sl-button-line: #565856; --sl-code: #222529;
  }
}
* { box-sizing: border-box; }
html { background: var(--page); }
body { margin: 0; background: var(--page); color: var(--text); font: 13px/1.45 var(--font); }
a { color: inherit; }
.layout { display: grid; grid-template-columns: 248px minmax(0, 1fr); min-height: 100vh; }
.sidebar { position: sticky; top: 0; align-self: start; height: 100vh; overflow-y: auto; padding: 24px 16px; border-right: 1px solid var(--line); background: var(--panel); }
.sidebar h1 { font-size: 24px; font-weight: 500; line-height: 1.25; margin: 0 0 24px; }
.nav-group + .nav-group { margin-top: 16px; }
.nav-label { font-size: 12px; font-weight: 500; color: var(--muted); margin: 0 0 4px; }
.nav-group ul { list-style: none; margin: 0; padding: 0; }
.nav-group a { display: block; padding: 4px 8px; margin: 0 -8px; border-radius: 6px; text-decoration: none; }
.nav-group a:hover, .nav-group a:focus-visible { background: var(--page); }
main { padding: 24px; min-width: 0; }
.flow { scroll-margin-top: 24px; }
.flow + .flow { margin-top: 48px; }
.flow > h2 { font-size: 18px; font-weight: 500; margin: 0 0 16px; }
.steps { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 440px), 1fr)); gap: 24px 16px; align-items: start; }
.screen header { display: grid; grid-template-columns: auto 1fr; column-gap: 8px; align-items: center; margin-bottom: 8px; }
.screen h3 { font-size: 14px; font-weight: 500; margin: 0; }
.screen header p { grid-column: 2; margin: 4px 0 0; color: var(--muted); font-size: 12px; }
.step { display: inline-grid; place-items: center; min-width: 20px; height: 20px; padding: 0 4px; border-radius: 10px; background: var(--line); font-size: 12px; font-weight: 500; }
.frame { border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
.avatar { flex: none; width: 40px; height: 40px; border-radius: 50%; }
.brand-summary { margin: 0 0 24px; max-width: 720px; color: var(--muted); }
.brand h3 { font-size: 14px; font-weight: 500; margin: 24px 0 12px; }
.brand code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.brand-tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 220px), 1fr)); gap: 16px; }
.brand-tile { margin: 0; display: grid; gap: 8px; align-content: start; }
.brand-art { display: grid; place-items: center; height: 160px; border: 1px solid var(--line); border-radius: 8px; }
.brand-art.light { background: #fafafa; }
.brand-art.dark { background: #111113; }
.brand-art img { width: 120px; height: auto; }
.brand-art.avatar-art img { width: 96px; border-radius: 50%; }
.brand-tile figcaption { display: grid; gap: 4px; color: var(--muted); font-size: 12px; }
.brand-tile figcaption code { color: var(--text); }
.swatches { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 260px), 1fr)); gap: 16px; }
.swatch { display: flex; gap: 12px; padding: 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); }
.swatch p { margin: 0; font-size: 12px; color: var(--muted); }
.swatch .swatch-name { font-size: 13px; font-weight: 500; color: var(--text); }
.swatch .swatch-use { margin-top: 4px; }
.swatch-chips { flex: none; display: grid; grid-template-rows: 1fr 1fr; width: 40px; border-radius: 6px; overflow: hidden; border: 1px solid var(--line); }
.brand-rule-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 300px), 1fr)); gap: 0 24px; }
.brand-rules ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; }
.unsupported { margin: 8px 0; padding: 8px; border-radius: 6px; background: #fde8e8; color: #9b1c1c; font-size: 13px; }
.placeholder { opacity: .7; }

.discord { background: var(--dc-bg); color: var(--dc-text); font-size: 16px; line-height: 1.375; }
.dc-message { display: flex; gap: 16px; padding: 16px; }
.dc-body { min-width: 0; flex: 1; }
.dc-header { display: flex; align-items: baseline; gap: 8px; margin-bottom: 4px; }
.dc-header .author { font-weight: 500; }
.dc-header .time { color: var(--dc-muted); font-size: 12px; }
.dc-text { overflow-wrap: anywhere; }
.dc-text p { margin: 0; }
.dc-text p.blank { height: 1.375em; }
.dc-text h4, .dc-text h5, .dc-text h6 { margin: 8px 0 4px; font-weight: 600; line-height: 1.25; }
.dc-text h4 { font-size: 24px; } .dc-text h5 { font-size: 18px; } .dc-text h6 { font-size: 16px; }
.dc-text > :first-child { margin-top: 0; }
.dc-text .subtext { color: var(--dc-muted); font-size: 12px; }
.dc-text ul, .dc-text ol { margin: 4px 0; padding-left: 24px; }
.dc-text blockquote { margin: 0; padding-left: 12px; border-left: 4px solid var(--dc-container-line); }
.dc-text strong { font-weight: 600; }
.dc-text code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14px; background: var(--dc-code); padding: 0 4px; border-radius: 4px; }
.discord .link { color: var(--dc-link); text-decoration: none; }
.discord .pill { background: var(--dc-pill); border-radius: 4px; padding: 0 2px; }
.discord .mention { background: var(--dc-mention); color: var(--dc-mention-text); border-radius: 4px; padding: 0 2px; font-weight: 500; }
.dc-container { margin-top: 8px; padding: 16px; border-radius: 8px; background: var(--dc-container); border: 1px solid var(--dc-container-line); display: grid; gap: 8px; }
.dc-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.dc-container > .dc-row, .dc-container > .dc-text, .dc-section .dc-row { margin-top: 0; }
.dc-button { display: inline-flex; align-items: center; min-height: 32px; padding: 2px 16px; border-radius: 8px; font-size: 14px; font-weight: 500; white-space: nowrap; }
.dc-primary { background: #5865f2; color: #fff; }
.dc-secondary, .dc-link { background: var(--dc-secondary); color: var(--dc-secondary-text); }
.dc-success { background: #248046; color: #fff; }
.dc-danger { background: #da373c; color: #fff; }
.dc-button.disabled { background: var(--dc-disabled); color: var(--dc-disabled-text); }
.dc-primary.disabled { background: var(--dc-disabled-primary); color: var(--dc-disabled-primary-text); }
.dc-section { display: flex; gap: 16px; align-items: center; }
.dc-section-text { flex: 1; min-width: 0; display: grid; gap: 8px; }
.dc-accessory { flex: none; }
.dc-separator { width: 100%; border: 0; border-top: 1px solid var(--dc-container-line); margin: 4px 0; }
.dc-separator.invisible { border-color: transparent; }
.dc-select { width: 100%; }
.dc-select summary { list-style: none; cursor: pointer; padding: 8px 12px; border-radius: 8px; background: var(--dc-input); border: 1px solid var(--dc-container-line); font-size: 16px; }
.dc-select summary::-webkit-details-marker { display: none; }
.dc-select summary:focus-visible, .sl-select summary:focus-visible, .nav-group a:focus-visible { outline: 2px solid #5865f2; outline-offset: 2px; }
.dc-select:not([open]) .dc-options, .sl-select:not([open]) .sl-options { display: none; }
.dc-options { margin-top: 4px; border-radius: 8px; border: 1px solid var(--dc-container-line); background: var(--dc-input); padding: 4px; }
.dc-option { display: grid; padding: 8px; border-radius: 4px; }
.dc-option.chosen { background: var(--dc-container-line); }
.dc-option small { color: var(--dc-muted); font-size: 12px; }
.dc-gallery { display: grid; gap: 4px; }
.dc-image { display: grid; place-content: center; gap: 4px; text-align: center; height: 160px; border-radius: 8px; background: var(--dc-input); color: var(--dc-muted); font-size: 14px; }
.dc-image small { font-size: 12px; }
.dc-thumbnail { width: 80px; height: 80px; border-radius: 8px; background: var(--dc-input); }
.modal-frame { padding: 24px 16px; background: rgba(0,0,0,.6); }
.dc-modal { max-width: 440px; margin: 0 auto; border-radius: 8px; background: var(--dc-modal); color: var(--dc-text); overflow: hidden; }
.dc-modal-title { padding: 16px; font-size: 18px; font-weight: 600; }
.dc-modal-body { padding: 0 16px 16px; display: grid; gap: 16px; }
.dc-field { display: grid; gap: 8px; }
.dc-label { font-size: 16px; font-weight: 500; }
.dc-label .required { color: #f23f43; margin-left: 4px; }
.dc-description { color: var(--dc-muted); font-size: 14px; margin-top: -4px; }
.dc-input { min-height: 40px; padding: 8px 12px; border-radius: 8px; background: var(--dc-input); overflow-wrap: anywhere; white-space: pre-wrap; }
.dc-input.paragraph { min-height: 88px; }
.dc-modal-footer { display: flex; justify-content: flex-end; align-items: center; gap: 16px; padding: 16px; background: var(--dc-container); }
.dc-cancel { font-size: 14px; }

.slack { background: var(--sl-bg); color: var(--sl-text); font-size: 14px; line-height: 1.46; }
.sl-ephemeral { padding: 8px 16px 0 72px; color: var(--sl-muted); font-size: 12px; }
.sl-message { display: flex; gap: 8px; padding: 8px 16px 12px; }
.slack .avatar { border-radius: 8px; width: 36px; height: 36px; margin-top: 4px; }
.sl-body { flex: 1; min-width: 0; display: grid; gap: 8px; }
.sl-header-line { display: flex; align-items: baseline; gap: 8px; margin-bottom: -4px; }
.sl-header-line .author { font-weight: 600; }
.sl-header-line .time { color: var(--sl-muted); font-size: 12px; }
.sl-text { overflow-wrap: anywhere; }
.slack strong { font-weight: 600; }
.slack code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; background: var(--sl-code); border: 1px solid var(--sl-line); border-radius: 4px; padding: 0 4px; }
.slack .link { color: var(--sl-link); text-decoration: none; }
.slack .mention { background: var(--sl-mention); color: var(--sl-mention-text); border-radius: 4px; padding: 0 2px; }
.sl-section { display: flex; gap: 8px; align-items: flex-start; }
.sl-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.sl-button { display: inline-flex; align-items: center; min-height: 32px; padding: 0 12px; border: 1px solid var(--sl-button-line); border-radius: 4px; font-size: 14px; font-weight: 600; }
.sl-primary { background: #007a5a; border-color: #007a5a; color: #fff; }
.sl-danger { background: #e01e5a; border-color: #e01e5a; color: #fff; }
.sl-select { min-width: 240px; }
.sl-select summary { list-style: none; cursor: pointer; padding: 6px 12px; border: 1px solid var(--sl-button-line); border-radius: 4px; }
.sl-select summary::-webkit-details-marker { display: none; }
.sl-options { margin-top: 4px; border: 1px solid var(--sl-line); border-radius: 6px; padding: 4px 0; }
.sl-option { padding: 4px 12px; }
.sl-context { display: flex; gap: 8px; color: var(--sl-muted); font-size: 12px; }
.sl-divider { width: 100%; border: 0; border-top: 1px solid var(--sl-line); }
.sl-header { font-size: 18px; font-weight: 600; }

@media (max-width: 767px) {
  .layout { display: block; }
  .sidebar { position: static; height: auto; border-right: 0; border-bottom: 1px solid var(--line); padding: 16px; }
  .sidebar h1 { margin-bottom: 16px; }
  .nav-group ul { display: flex; flex-wrap: wrap; gap: 4px 16px; }
  .nav-group a { margin: 0; padding: 4px 0; }
  main { padding: 16px; }
  .dc-message { gap: 12px; padding: 12px; }
  .discord .avatar { width: 32px; height: 32px; }
  .dc-container { padding: 12px; }
  .dc-section { flex-wrap: wrap; }
  .modal-frame { padding: 16px 8px; }
}
`;

if (import.meta.main) {
  const directory = resolve(process.argv[2] || "artifacts/integration-screens");
  const { page, inventory } = writeInventory(directory);
  console.log(`Wrote ${inventory.screens.length} screens to ${page}`);
}
