import { NAME } from "./name.ts";
import type { FeatureCell, Heading, LinkTo, SectionId } from "./types.ts";

/*
 * Everything the page says lives here and in demo.ts. Components only lay it out.
 *
 * One coffee shop runs through the page. The console holds everything found in it, How it works
 * follows a single finding from the change to the fix, and the replay plays three others.
 */

/** The main line and the sentence under it. The page title and description use them too. */
const HEADLINE = ["Fix everything wrong with", "your app before you ship"];
const PITCH = `${NAME} sends a swarm of AI agents through your app to hunt down bugs, bad UI, and confusing UX.`;

export const site = {
  brand: NAME,
  title: `${NAME}: ${HEADLINE.join(" ")}`,
  description: PITCH,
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

/*
 * The page is a ladder: a section may lean only on what the ones above it explained. Each block also
 * has to make sense alone, to someone who scrolls past and stops anywhere.
 */

export const product: Heading = {
  label: "Product",
  title: `${NAME} tests your pull request by using your app`,
  text: "When something breaks, you see what happened, why, and a draft fix.",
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
  title: `How ${NAME} finds a bug and fixes it`,
  steps: [
    {
      id: "plan",
      title: `${NAME} reads the pull request`,
      text: `This one makes a coffee shop’s order pages load faster. ${NAME} decides to check that customers can still open only their own orders.`,
    },
    {
      id: "test",
      title: `${NAME} uses the app`,
      text: "It makes AI testers to fit the change. Here, Leo opens his order. Jake opens the same link and sees Leo’s home address.",
      link: { label: "See the test run", href: "#console", view: "runs/R-47" },
    },
    {
      id: "prove",
      title: `${NAME} fixes it and checks again`,
      text: "With the fix, Jake can’t open Leo’s order anymore.",
      you: "You approve the fix, and it merges.",
      link: {
        label: "See the whole fix",
        href: "#console",
        view: "inbox/SUN-64",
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
  title: "You get real bugs and tested fixes",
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
      view: "inbox/SUN-65",
    },
    {
      id: "fix-checks",
      kind: "rows",
      title: "Each fix is tested before you see it",
      lead: "Searching a help center",
      rows: [
        { name: "Before the fix", value: "0 guides found", bad: true },
        { name: "With the fix", value: "3 guides found" },
      ],
      end: { text: "The fix works", good: true },
      href: "#console",
      view: "fixes/SUN-58",
    },
    {
      id: "ui-rules",
      kind: "covered",
      title: `${NAME} catches design problems`,
      message: "Your card has expired",
      button: "Pay $64",
      end: { text: "The button hides the error", good: false },
      href: "#console",
      view: "inbox/SUN-62",
    },
    {
      id: "personas",
      kind: "people",
      title: "AI testers act like different customers",
      end: { text: "Together they found 4 problems" },
      href: "#console",
      view: "runs/R-48",
      run: "R-48",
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
      view: "fixes/SUN-60",
    },
    {
      id: "limits",
      kind: "list",
      title: "You set your own limits",
      items: [
        { icon: "clock", text: "How long a test runs" },
        { icon: "card", text: "How much it can spend" },
        { icon: "bug", text: "How many problems it finds" },
      ],
      end: { text: "You can stop a test anytime" },
      href: "#console",
      view: "settings/usage",
    },
  ],
};

/** Facts from /pricing and /llms.txt. */
export const pricing: Heading & {
  ways: { title: string; text: string; button: string }[];
  href: string;
} = {
  label: "Pricing",
  title: "Pay for what you use",
  text: "There are two ways to pay, and no subscription.",
  ways: [
    {
      title: "Use Lux credits",
      text: `The easiest way to start. No AI account or key to set up. Just point ${NAME} at your app.`,
      button: `See what ${NAME} finds`,
    },
    {
      title: "Use your own AI key",
      text: "Already have an OpenAI, Anthropic, or Google key? Connect it, and your provider bills you directly.",
      button: "Use your own key",
    },
  ],
  href: "/sign-up",
};

export const footer = {
  text: "Bugs, bad UI, and confusing UX, caught in one review.",
  columns: [
    {
      title: "Product",
      links: [
        { label: "How it works", href: "#how-it-works" },
        { label: "Features", href: "#features" },
        { label: "Pricing", href: "/pricing" },
      ],
    },
    {
      title: "Resources",
      links: [
        { label: "Website", href: "/" },
        { label: "For agents", href: "/llms.txt" },
      ],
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
