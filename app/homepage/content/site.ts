import { NAME } from "./name.ts";
import { story, storyAgent, storyRun } from "./story.ts";
import type { FeatureCell, Heading, LinkTo, SectionId } from "./types.ts";

/*
 * Everything the page says lives here, in story.ts and in demo.ts. Components only lay it out.
 *
 * One coffee shop runs through the page, and one bug in it: story.ts follows that bug from a
 * scheduled run to a draft fix. The shop is made up, so nothing may call it a customer or
 * a result. The console, How it works and the walkthrough show the flow Lux is being built for. What
 * the page says about features, prices, access, and the license has to be true of Lux today.
 */

/** The main line stands alone. Link previews use it too. */
const HEADLINE = [
  `${NAME} is an autonomous software engineer`,
  "that finds and fixes bugs in your codebase.",
];
const DESCRIPTION = `${NAME} finds bugs on a schedule or on demand. It shows the evidence and drafts tested fixes for public GitHub repositories.`;
/** The license does not allow commercial use, so this is not open source. */
const SOURCE: LinkTo = {
  label: "View source on GitHub",
  href: "https://github.com/luxagent-dev/lux",
};

export const site = {
  brand: NAME,
  /** What a search result shows. */
  title: `${NAME}: Autonomous software engineer that finds and fixes bugs`,
  description: DESCRIPTION,
  /** What a link preview shows, next to a picture of the main line. */
  preview: { title: HEADLINE.join(" "), description: DESCRIPTION },
};

/**
 * Sections in page order. `nav` puts a section in the navigation, so the nav
 * always runs in the same order as the page and the highlight follows from it.
 */
export const sections: { id: SectionId; nav?: string }[] = [
  { id: "product", nav: "Product" },
  { id: "how-it-works", nav: "How it works" },
  { id: "walkthrough" },
  { id: "features", nav: "Features" },
  { id: "pricing", nav: "Pricing" },
];

export const hero: { title: string[]; cta: LinkTo; source: LinkTo } = {
  title: HEADLINE,
  cta: { label: "Get started", href: "/sign-up" },
  source: { label: "View on GitHub", href: "https://github.com/luxagent-dev" },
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
  title: `${NAME} looks for bugs while nobody is pushing code`,
  text: "Open a finding to see the code behind it, then review the draft fix.",
};

/** One bug from start to finish. `you` is the part that is left to the reader. */
export const how: Heading & {
  steps: {
    id: "connect" | "test" | "review";
    title: string;
    text: string;
    you?: string;
    link?: LinkTo;
  }[];
} = {
  label: "How it works",
  title: `How ${NAME} finds a bug and drafts the fix`,
  steps: [
    {
      id: "connect",
      title: "Connect a repository",
      text: "Choose a public GitHub repository, what to look for, and when. Pay with Lux credits or your own AI key.",
    },
    {
      id: "test",
      title: `${NAME} investigates on a schedule or on demand`,
      text: `At 2:00 AM, ${NAME} reads the payment code. A retry looks like a new payment, so ${NAME} tests one, and the card is charged twice.`,
      link: {
        label: "See the run",
        href: "#console",
        view: `runs/${storyRun.id}`,
      },
    },
    {
      id: "review",
      title: "You review the finding and the fix",
      text: `The finding shows the code, the cause, and the failing test. ${NAME} opens a draft pull request, and the same test passes with the fix.`,
      you: "You decide when to merge.",
      link: {
        label: "See the finding",
        href: "#console",
        view: `findings/${story.id}`,
      },
    },
  ],
};

export const walk: Heading & { real: LinkTo } = {
  label: "Walkthrough",
  title: "Follow one bug,",
  rest: "from a 2:00 AM run to a draft fix.",
  // The bugs there are real, but people made the fixes and nothing says a schedule found them.
  real: {
    label: `Real bugs ${NAME} found, fixed by people`,
    href: "/results",
  },
};

const before = story.fix!.checks[0]!;
export const features: Heading & {
  cells: FeatureCell[];
  source: { text: string; link: LinkTo };
} = {
  label: "Features",
  title: "You get real bugs, with proof",
  cells: [
    {
      id: "schedules",
      kind: "rows",
      title: "Runs start on your schedule",
      lead: "With your own AI key",
      rows: [
        { name: "Runs", value: storyAgent.schedule! },
        { name: "Last night", value: "1 bug found", bad: true },
      ],
      end: { text: `${NAME} can post new bugs in Slack` },
      href: "#console",
      view: `agents/${storyAgent.id}`,
    },
    {
      id: "code",
      kind: "list",
      title: `${NAME} can read your code before it tests`,
      items: [
        { icon: "search", text: "Looks for cases the code misses" },
        { icon: "click", text: "Tries them in your running app" },
        { icon: "bug", text: "Reports the ones that fail" },
      ],
      end: { text: "For public repositories, set up through the API" },
      href: "/guides/claude-code-and-codex",
    },
    {
      id: "evidence",
      kind: "list",
      title: "Every finding shows its evidence",
      items: [
        { icon: "check", text: "What should have happened" },
        { icon: "close", text: "What happened instead" },
        { icon: "recheck", text: "The steps to see it again" },
      ],
      end: { text: "With screenshots, recordings, or requests" },
      href: "#console",
      view: `findings/${story.id}`,
    },
    {
      id: "confirmed",
      kind: "rows",
      title: `${NAME} can check a bug twice`,
      lead: "Paying for one order",
      rows: [
        { name: "First check", value: "Charged twice", bad: true },
        { name: "Second check", value: "Charged twice", bad: true },
      ],
      end: { text: "The bug happens again" },
      href: "#console",
      view: `findings/${story.id}`,
    },
    {
      id: "fix-checks",
      kind: "rows",
      title: "Draft fixes are tested before you see them",
      lead: "For public GitHub repositories with npm or pnpm",
      rows: [
        { name: "Charges before", value: before.was, bad: true },
        { name: "With the fix", value: before.now },
      ],
      end: { text: "You review it and merge", good: true },
      href: "#console",
      view: `reviews/${story.id}`,
    },
    {
      id: "limits",
      kind: "list",
      title: "You set your own limits",
      items: [
        { icon: "clock", text: "How long a run takes" },
        { icon: "card", text: "The cost it stops at" },
        { icon: "bug", text: "How many bugs it reports" },
      ],
      end: { text: "You can stop a run anytime" },
      href: "#console",
      view: `agents/${storyAgent.id}`,
    },
  ],
  source: {
    text: `${NAME} is source-available. Read the code, or run it yourself for noncommercial use.`,
    link: SOURCE,
  },
};

/** Facts from /pricing and /llms.txt. */
export const pricing: Heading & {
  ways: { title: string; text: string; button: LinkTo }[];
  prices: LinkTo;
} = {
  label: "Pricing",
  title: "Pay for what you use",
  text: "There is no subscription.",
  ways: [
    {
      title: `Use ${NAME} credits`,
      text: "Run Claude models without an AI account or key.",
      button: { label: "Get started", href: "/sign-up" },
    },
    {
      title: "Use your own AI key",
      text: "Connect an OpenAI, Anthropic, or Google key, and your provider bills you directly. Scheduled runs need your own key.",
      button: { label: "Use your own key", href: "/sign-up" },
    },
  ],
  prices: { label: "See what a run costs", href: "/pricing" },
};

export const footer = {
  text: "Finds bugs in your codebase and drafts the fixes.",
  source: SOURCE,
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
        { label: "Guides", href: "/guides" },
        { label: "Results", href: "/results" },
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
