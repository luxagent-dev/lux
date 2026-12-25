import { PROVIDERS } from "../src/models.ts";
import { HOSTED_MARKUP_PERCENT } from "../src/pricing.ts";
import { replayDemo } from "./homepage/content/demo.ts";
import * as home from "./homepage/content/site.ts";
import type { FeatureCell, Heading } from "./homepage/content/types.ts";
import { informationPages, SUPPORT_EMAIL } from "./information.ts";
import {
  limits,
  plans,
  pricingExample,
  pricingRates,
} from "./pricing-content.ts";
import { usd, withMarkup } from "./pricing-example.ts";
import { siteOrigin } from "./site-origin.ts";

// The Markdown versions of the homepage and the information pages, made from
// the same words and numbers as the pages. Say nothing here that a page
// doesn't.
const link = ({ label, href }: { label: string; href: string }) =>
  `[${label}](${href.startsWith("/") ? siteOrigin + href : href})`;
const list = (items: string[]) => items.map((item) => `- ${item}`).join("\n");
const table = (rows: string[][]) =>
  [rows[0]!, rows[0]!.map(() => "---"), ...rows.slice(1)]
    .map((row) => `| ${row.join(" | ")} |`)
    .join("\n");
const page = (title: string, description: string, blocks: string[]) =>
  `---\ntitle: ${JSON.stringify(title)}\ndescription: ${JSON.stringify(description)}\n---\n\n${blocks.filter(Boolean).join("\n\n")}\n`;

const heading = ({ title, rest, text }: Heading) => [
  `## ${[title, rest].filter(Boolean).join(" ")}`,
  text ?? "",
];

// The small case on a feature card.
function example(cell: FeatureCell) {
  switch (cell.kind) {
    case "rows":
      return [
        cell.lead,
        list(cell.rows.map(({ name, value }) => `${name}: ${value}`)),
      ];
    case "covered":
      return [list([cell.message, cell.button])];
    case "list":
      return [list(cell.items.map(({ text }) => text))];
  }
}

function homepage() {
  const sections: Record<(typeof home.sections)[number]["id"], string[]> = {
    product: heading(home.product),
    "how-it-works": [
      ...heading(home.how),
      ...home.how.steps.flatMap(({ title, text, you }, index) => [
        `### ${index + 1}. ${title}`,
        text,
        you ?? "",
      ]),
    ],
    replay: [
      ...heading(home.replay),
      list(replayDemo.runs.map(({ title }) => title)),
    ],
    features: [
      ...heading(home.features),
      ...home.features.cells.flatMap((cell) => [
        `### ${cell.title}`,
        ...example(cell),
        cell.end.text,
      ]),
    ],
    pricing: [
      ...heading(home.pricing),
      ...home.pricing.ways.flatMap(({ title, text, button }) => [
        `### ${title}`,
        text,
        link(button),
      ]),
    ],
  };
  return page(home.site.title, home.site.description, [
    `# ${home.hero.title.join(" ")}`,
    home.hero.text,
    link(home.hero.cta),
    ...home.sections.flatMap(({ id }) => sections[id]),
    ...home.footer.columns.flatMap(({ title, links }) => [
      `## ${title}`,
      // A link to a part of the page has nowhere to go here.
      list(links.filter(({ href }) => href.startsWith("/")).map(link)),
    ]),
  ]);
}

function pricing(now: number) {
  const example = pricingExample(now);
  const rates = pricingRates(now);
  return [
    ...plans.flatMap(({ title, where, price, points, action }) => [
      `## ${title}`,
      where,
      `**${price}**`,
      list(points),
      link(action),
    ]),
    `## ${example.title}`,
    example.text,
    table([
      ["Cost", "Your key", "Lux credits"],
      ...example.rows.map(({ name, key, credits }) => [name, key, credits]),
    ]),
    "## Model rates",
    ...Object.entries(PROVIDERS).flatMap(([provider, name]) => {
      const shown = rates
        .filter((rate) => rate.provider === provider)
        .sort((a, b) => a.input - b.input || a.output - b.output);
      const priced = (cost: (dollars: number) => number) =>
        table([
          ["Model", "Input per 1M tokens", "Output per 1M tokens"],
          ...shown.map((rate) => [
            rate.isDefault ? `${rate.name} (Default)` : rate.name,
            usd(cost(rate.input)),
            usd(cost(rate.output)),
          ]),
        ]);
      // Lux credits run Claude models only.
      return provider === "anthropic"
        ? [
            `### ${name}`,
            "Your key",
            priced((dollars) => dollars),
            `Lux credits +${HOSTED_MARKUP_PERCENT}%`,
            priced(withMarkup),
          ]
        : [`### ${name}`, priced((dollars) => dollars)];
    }),
    `## ${limits.title}`,
    ...limits.questions.flatMap(({ question, answer, fields }) => [
      `### ${question}`,
      answer,
      fields ? list(fields.map(([name, value]) => `${name}: ${value}`)) : "",
    ]),
  ];
}

export function pageMarkdown(path: string) {
  if (path === "home") return homepage();
  const { title, intro, description, sections } = informationPages[path]!;
  return page(title, description, [
    `# ${title}`,
    intro,
    path === "support" ? SUPPORT_EMAIL : "",
    ...(path === "pricing" ? pricing(Date.now()) : []),
    ...sections.flatMap(([name, ...blocks]) => [
      `## ${name}`,
      ...blocks.map((block) =>
        typeof block === "string" ? block : list(block),
      ),
    ]),
  ]);
}

/** What every Markdown version is sent with. Search engines credit the page. */
export const markdownHeaders = (path: string) => ({
  "content-type": "text/markdown; charset=utf-8",
  link: `<${siteOrigin}${path}>; rel="canonical"`,
  vary: "Accept",
});
