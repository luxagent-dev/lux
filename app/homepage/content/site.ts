import { NAME } from "./name.ts";
import type { FeatureCell, Heading, LinkTo, SectionId } from "./types.ts";

/*
 * Everything the page says lives here and in demo.ts. Components only lay it out.
 *
 * One coffee shop runs through the page. The console holds everything found in it, How it works
 * follows a single finding from the change to the fix, and the replay plays three others.
 * Every line has to be true of Lux as it is today, so check the code before you change one.
 */

/** The main line and the sentence under it. Link previews use them too. */
const HEADLINE = ["Fix everything wrong with", "your app before you ship"];
const PITCH = `${NAME} sends an AI agent through your app to hunt down bugs, broken layouts, and dead ends.`;

export const site = {
  brand: NAME,
  /** What a search result shows. It says what Lux is, because the main line does not. */
  title: `${NAME}: AI testing agent for web apps and APIs`,
  description: `${NAME} is an AI agent that tests web apps and APIs. It finds bugs, broken layouts, and dead ends, then shows the evidence and the steps to reproduce each one.`,
  /** What a link preview shows, next to a picture of the main line. */
  preview: { title: `${NAME}: ${HEADLINE.join(" ")}`, description: PITCH },
};

/**
 * Sections in page order. `nav` puts a section in the navigation, so the nav
 * always runs in the same order as the page and the highlight follows from it.
 */
export const sections: { id: SectionId; nav?: string }[] = [
  { id: "product", nav: "Product" },
  { id: "how-it-works", nav: "How it works" },
  { id: "replay" },
  { id: "features", nav: "Features" },
  { id: "pricing", nav: "Pricing" },
];

export const hero: { title: string[]; text: string; cta: LinkTo } = {
  title: HEADLINE,
  text: PITCH,
  cta: { label: "Get started", href: "/sign-up" },
};

/** Pages in the top bar, after the sections of the homepage. */
export const pageLinks: LinkTo[] = [];

/** At the end of the top bar, before the button it shares with the hero. */
export const signIn: LinkTo = { label: "Sign in", href: "/sign-in" };
/** Takes the place of both for someone who is signed in. */
export const dashboard: LinkTo = { label: "Dashboard", href: "/" };

/*
 * The page is a ladder: a section may lean only on what the ones above it explained. Each block also
 * has to make sense alone, to someone who scrolls past and stops anywhere.
 */

export const product: Heading = {
  label: "Product",
  title: `${NAME} tests your pull request by using your app`,
  text: "When something breaks, you see what happened, the steps, and a suggested fix.",
};

/** One bug from start to finish. `you` is the part that is left to the reader. */
export const how: Heading & {
  steps: {
    id: "plan" | "test" | "prove";
    title: string;
    text: string;
    you?: string;
    link?: LinkTo;
  }[];
} = {
  label: "How it works",
  title: `How ${NAME} finds a bug and checks your fix`,
  steps: [
    {
      id: "plan",
      title: `${NAME} reads the pull request`,
      text: `This one makes a coffee shop’s order pages load faster. ${NAME} decides to check that customers can still open only their own orders.`,
    },
    {
      id: "test",
      title: `${NAME} uses the app`,
      text: "It signs up two test customers. Leo opens his order. Jake opens the same link and sees Leo’s home address.",
      link: { label: "See the test run", href: "#console", view: "runs/R-47" },
    },
    {
      id: "prove",
      title: `You fix it and ${NAME} checks again`,
      text: `${NAME} posts the bug on the pull request. After your next commit, Jake can’t open Leo’s order anymore.`,
      you: "You decide when to merge.",
      link: {
        label: "See the finding",
        href: "#console",
        view: "findings/SUN-64",
      },
    },
  ],
};

export const replay: Heading = {
  label: "Replay",
  title: "Watch a bug happen,",
  rest: "then switch the fix on.",
};

export const features: Heading & { cells: FeatureCell[] } = {
  label: "Features",
  title: "You get real bugs, with proof",
  cells: [
    {
      id: "confirmed",
      kind: "rows",
      title: `${NAME} can check a bug twice`,
      lead: "Paying for one order",
      rows: [
        { name: "First check", value: "Charged twice", bad: true },
        { name: "Second check", value: "Charged twice", bad: true },
      ],
      end: { text: "It’s a real bug" },
      href: "#console",
      view: "findings/SUN-65",
    },
    {
      id: "fix-checks",
      kind: "rows",
      title: "Draft fixes are tested before you see them",
      lead: "For bugs in public GitHub repositories",
      rows: [
        { name: "Search before", value: "0 guides found", bad: true },
        { name: "With the fix", value: "3 guides found" },
      ],
      end: { text: "You review it and merge", good: true },
      href: "#console",
      view: "reviews/SUN-58",
    },
    {
      id: "ui-rules",
      kind: "covered",
      title: `${NAME} catches layouts that block people`,
      message: "Your card has expired",
      button: "Pay $64",
      end: { text: "The button hides the error", good: false },
      href: "#console",
      view: "findings/SUN-62",
    },
    {
      id: "schedules",
      kind: "rows",
      title: "Tests can run on a schedule",
      lead: "Checking a shop’s checkout",
      rows: [
        { name: "Runs", value: "Every day at 2:00 AM" },
        { name: "Last night", value: "1 bug found", bad: true },
      ],
      end: { text: `${NAME} can post new bugs in Slack` },
      href: "#console",
      view: "agents/checkout",
    },
    {
      id: "surfaces",
      kind: "rows",
      title: `${NAME} tests APIs too`,
      lead: "Asking an API for a list of orders",
      rows: [
        { name: "Page 1", value: "1041, 1040" },
        { name: "Page 2", value: "1040, 1039", bad: true },
      ],
      end: { text: "Order 1040 is listed twice", good: false },
      href: "#console",
      view: "findings/SUN-60",
    },
    {
      id: "limits",
      kind: "list",
      title: "You set your own limits",
      items: [
        { icon: "clock", text: "How long a test runs" },
        { icon: "card", text: "The cost it stops at" },
        { icon: "bug", text: "How many bugs it reports" },
      ],
      end: { text: "You can stop a test anytime" },
      href: "#console",
      view: "agents/checkout",
    },
  ],
};

/** Facts from /pricing and /llms.txt. */
export const pricing: Heading & {
  ways: { title: string; text: string; button: LinkTo }[];
} = {
  label: "Pricing",
  title: "Pay for what you use",
  text: "Your AI provider bills you directly, and there is no subscription.",
  ways: [
    {
      title: "Use your own AI key",
      text: `Already have an OpenAI, Anthropic, or Google key? Connect it and point ${NAME} at your app. ${NAME} adds no markup.`,
      button: { label: "Use your own key", href: "/sign-up" },
    },
    {
      title: "Set a cost for each test",
      text: `${NAME} stops a test at the time and cost you choose. Late usage can add more.`,
      button: { label: "See what a test costs", href: "/pricing" },
    },
  ],
};

const mcpGuide = {
  label: "Test an MCP server",
  href: "/guides/test-mcp-server",
};
const previewGuide = {
  label: "Test pull requests",
  href: "/guides/preview-deployments",
};
const codingGuide = {
  label: "Claude Code and Codex",
  href: "/guides/claude-code-and-codex",
};

export const guideLinks: LinkTo[] = [
  mcpGuide,
  previewGuide,
  { label: "Beyond code review", href: "/guides/beyond-code-review" },
  codingGuide,
  { label: "Lux and Playwright", href: "/guides/keep-bugs-fixed" },
];

export const footer = {
  text: "Bugs, broken layouts, and dead ends, found before you merge.",
  columns: [
    {
      title: "Product",
      links: [
        { label: "How it works", href: "#how-it-works" },
        { label: "Features", href: "#features" },
        { label: "Pricing", href: "#pricing" },
      ],
    },
    {
      title: "Resources",
      links: [
        { label: "Accuracy", href: "/accuracy" },
        { label: "Bugs found", href: "/bugs" },
        { label: "Website", href: "/" },
        { label: "For agents", href: "/llms.txt" },
      ],
    },
    {
      title: "Guides",
      links: [mcpGuide, previewGuide, codingGuide],
    },
    {
      title: "Account",
      links: [
        { label: "Sign in", href: "/sign-in" },
        { label: "Support", href: "/support" },
      ],
    },
    {
      title: "Legal",
      links: [
        { label: "Privacy", href: "/privacy" },
        { label: "Terms", href: "/terms" },
      ],
    },
  ] as { title: string; links: LinkTo[] }[],
  copyright: `© 2026 ${NAME}`,
};
