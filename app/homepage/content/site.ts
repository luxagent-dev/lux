import { NAME } from "./name.ts";
import type { BarLink, Heading, LinkTo, SectionId } from "./types.ts";

/*
 * Everything the page says lives here, in features.ts, in story.ts and in demo.ts. Components only lay it out.
 *
 * One coffee shop runs through the page, and one bug in it: story.ts follows that bug from a
 * scheduled run to a draft fix. The shop is made up, so nothing may call it a customer or
 * a result. The page shows the finished Lux, and it goes public with the finished product. Prices and
 * the license have to be true.
 */

/** The main line stands alone. Link previews use it too. */
const HEADLINE = [
  `${NAME} is an autonomous agent that`,
  "finds and fixes bugs in your codebase.",
];
const DESCRIPTION = `${NAME} finds bugs on a schedule or on demand, and drafts tested fixes for you to review.`;
/** The license does not allow commercial use, so this is not open source. */
const SOURCE = "https://github.com/luxagent-dev/lux";

export const site = {
  brand: NAME,
  /** What a search result shows. */
  title: `${NAME}: Autonomous agent that finds and fixes bugs`,
  description: DESCRIPTION,
  /** What a link preview shows, next to a picture of the main line. */
  preview: { title: HEADLINE.join(" "), description: DESCRIPTION },
};

/** Sections in page order. */
export const sections: SectionId[] = [
  "product",
  "features",
  "fixes",
  "connect",
  "pricing",
  "faq",
];

/** The findings page, right under the hero. */
export const product: Heading = {
  label: "Product",
  title: "AI writes your code. Lux finds what it broke.",
  text: "Connect your repo, and Lux writes the fixes too.",
};

/** The Reviews page, with the fixes of a night. */
export const fixes: Heading = {
  label: "Fixes",
  title: "Wake up to finished fixes",
  text: "Look at the change and click Merge.",
};

/**
 * What Lux connects to, in rows of four. A logo is a file in public/integrations/homepage, where
 * sources.json says where it comes from. The last four are not there yet, so nothing else on the
 * site may name them as working.
 */
export const connect: Heading & {
  tools: ({
    name: string;
    text: string;
    logo?: string;
  } & ({ docs: string; soon?: never } | { soon: true; docs?: never }))[];
  agents: { name: string; logo: string }[];
} = {
  label: "Connections",
  title: "Lux works where you work",
  tools: [
    {
      name: "Slack",
      docs: "/slack",
      text: "Start a run from a channel",
      logo: "slack",
    },
    {
      name: "GitHub",
      docs: "/github",
      text: "Get fixes as pull requests",
      logo: "github",
    },
    {
      name: "Linear",
      docs: "/linear",
      text: "Close an issue, and Lux checks the fix",
      logo: "linear",
    },
    {
      name: "Jira",
      docs: "/jira",
      text: "Turn a bug into a ticket",
      logo: "jira",
    },
    {
      name: "Discord",
      docs: "/discord",
      text: "See new bugs as they’re found",
      logo: "discord",
    },
    {
      name: "Email",
      docs: "/email",
      text: "Get bugs in your inbox",
      logo: "gmail",
    },
    {
      name: "Webhooks",
      docs: "/webhooks",
      text: "Send bugs to your own tools",
      logo: "webhooks",
    },
    // Without a logo of its own, it shows those of the agents below.
    {
      name: "Coding agents",
      docs: "/coding-agents",
      text: "Fix bugs from your own agent",
    },
    {
      name: "PostHog",
      text: "See where real sessions went wrong",
      logo: "posthog",
      soon: true,
    },
    {
      name: "GitLab",
      text: "Get fixes as merge requests",
      logo: "gitlab",
      soon: true,
    },
    {
      name: "Datadog",
      text: "Trace an alert to its bug",
      logo: "datadog",
      soon: true,
    },
    {
      name: "Sentry",
      text: "Fix the errors your users hit",
      logo: "sentry",
      soon: true,
    },
  ],
  /** In the order they take turns. The first is the one that shows without JavaScript. */
  agents: [
    { name: "Claude Code", logo: "claude" },
    { name: "Codex", logo: "codex" },
    { name: "Grok Build", logo: "grok" },
    { name: "Gemini", logo: "gemini" },
    { name: "OpenCode", logo: "opencode" },
    { name: "Copilot", logo: "copilot" },
  ],
};

export const hero: { title: string[]; cta: LinkTo; source: LinkTo } = {
  title: HEADLINE,
  cta: { label: "Get started", href: "/sign-up" },
  source: { label: "View on GitHub", href: SOURCE },
};

/** On the left of the top bar, after the logo. It has room for about seven. */
export const barLinks: BarLink[] = [
  { label: "Docs", href: "https://docs.luxagent.dev" },
  { label: "Blog", href: "/blog" },
];
/** On the right of the top bar, where its mark stands alone. */
export const github: BarLink = {
  label: "GitHub",
  href: SOURCE,
  mark: "github",
  newTab: true,
};

/** At the end of the top bar, before the button it shares with the hero. */
export const signIn: LinkTo = { label: "Sign in", href: "/sign-in" };
/** Takes the place of both for someone who is signed in. */
export const dashboard: LinkTo = { label: "Dashboard", href: "/" };

export const pricing: Heading & {
  ways: { title: string; text: string; button: LinkTo; label?: string }[];
} = {
  label: "Pricing",
  title: "Pay for what you use",
  text: "There is no subscription.",
  ways: [
    {
      title: `Use ${NAME} credits`,
      text: "The easiest way to start. No AI account or key to set up. Just connect a repository.",
      button: { label: `See what ${NAME} finds`, href: "/sign-up" },
      label: "Recommended",
    },
    {
      title: "Use your own AI key",
      text: "Already have an OpenAI, Anthropic, or Google key? Connect it, and your provider bills you directly.",
      button: { label: "Use your own key", href: "/sign-up" },
    },
  ],
};

/** Only tools whose own documentation covers a remote MCP server with OAuth. */
export const codingAgents = [
  "Claude Code",
  "Codex",
  "Grok Build",
  "Gemini CLI",
  "OpenCode",
];

/**
 * Unlike the console on this page, every answer has to be true once the page is live. Check them
 * against the code, LICENSE and /privacy when one of those changes.
 */
export const faq: Heading & {
  questions: {
    question: string;
    /** What the page shows in place of the question: the end of it goes from one name to the next. */
    changing?: { start: string; names: string[]; end: string };
    answer: string;
    /** Its label is a part of the answer. */
    link?: LinkTo;
  }[];
} = {
  label: "FAQ",
  title: "Questions",
  questions: [
    {
      question: `How does ${NAME} test a fix?`,
      answer:
        "It writes a test that fails on your current code and passes with the fix. Your project's own checks have to pass too. Only then do you get the pull request.",
    },
    {
      question: "What if it flags something I did on purpose?",
      answer: `Close it as not a bug and say why. ${NAME} reads your reason on later runs and stops reporting it.`,
    },
    {
      question: "What if my codebase is huge?",
      answer: `Each run starts with the riskiest parts ${NAME} hasn't checked yet. The next one goes on from there.`,
    },
    {
      question: `Can I use ${NAME} from Claude Code and other coding agents?`,
      changing: {
        start: `Can I use ${NAME} from `,
        names: codingAgents,
        end: "?",
      },
      answer:
        "Yes, over MCP. Your agent can start runs, read the findings and work on the\u00a0fixes.",
    },
    {
      question: "Which models does it run on?",
      answer: `Claude if you pay with ${NAME} credits. With your own key, Claude, GPT or Gemini.`,
    },
    {
      question: "Is my code private?",
      answer: `${NAME} works on a copy of your code in an isolated sandbox at the AI provider. Saved run files are deleted after 30 days by default. Findings stay and can quote your code. For more information, see our privacy page.`,
      link: { label: "our privacy page", href: "/privacy" },
    },
    {
      question: "How much can it spend while I'm asleep?",
      answer:
        "Each run stops at $2.50, unless you change it. You can also set a limit for the whole month and for each schedule.",
    },
    {
      question: `Is ${NAME} free to use?`,
      answer:
        "Yes, if you host it yourself and don't use it commercially. Runs on luxagent.dev are paid. For more information, see our license.",
      link: { label: "our license", href: `${SOURCE}/blob/main/LICENSE` },
    },
  ],
};

const company: BarLink[] = [
  { label: "Support", href: "/support" },
  { label: "Privacy", href: "/privacy" },
  { label: "Terms", href: "/terms" },
];

export const footer = {
  columns: [
    { title: "Product", links: [...barLinks, github] },
    { title: "Company", links: company },
  ],
  /** At the end of the homepage. The second line leads where the top bar's button does. */
  ask: {
    line: "Your code has bugs",
    link: { ...hero.cta, label: `See what ${NAME} finds` },
  },
  /** Under an account form. The top bar has the others. */
  account: company,
  copyright: `© 2026 ${NAME}`,
};
