import { pricingSummary } from "./pricing-content.ts";

// The words of the information pages. The pricing page's own words are in
// pricing-content.ts.
export const SUPPORT_EMAIL = "holtzapplegavin@gmail.com";

export type PublicPage = {
  title: string;
  intro: string;
  /** What search results and link previews say. */
  description: string;
  sections: [string, ...(string | string[])[]][];
};

export const informationPages: Record<string, PublicPage> = {
  pricing: {
    title: "Pricing",
    intro: "",
    description: pricingSummary,
    sections: [],
  },
  privacy: {
    title: "Privacy",
    intro: "",
    description:
      "What Lux stores when it tests your app, which providers process it, how long evidence is kept, and when Lux staff can see a run.",
    sections: [
      [
        "Account and payment data",
        [
          "Clerk handles account sign-in.",
          "Your selected model provider bills new runs to your account.",
          "Lux stores account identifiers, run usage, and past credit purchase records.",
          "Stripe and Metronome retain records for past Lux credit purchases.",
        ],
      ],
      [
        "Test data and evidence",
        "Lux stores project URLs, tasks, agent settings, run activity, and findings. Evidence can include page text, screenshots, network responses, and test results from the app you test.",
      ],
      [
        "Service providers",
        [
          "The provider of the model you choose hosts the agents that process test tasks, selected access credentials, and target data: OpenAI for GPT models, Anthropic for Claude models, and Google for Gemini models.",
          "OpenAI and Anthropic also host the sandboxes for their runs. For Gemini runs, Vercel hosts the isolated browser, which receives the target data and selected access credentials.",
          "Vercel serves the app.",
          "AWS S3 stores evidence.",
        ],
        "Information sent to these services is subject to their data policies.",
      ],
      [
        "Credentials and access",
        "Saved target credentials are encrypted. Agents and browsers for a run receive the selected credentials for their assigned project. Use test accounts with only the access the test needs.",
      ],
      [
        "Lux support",
        [
          "To keep the service working, Lux staff can see service logs, when a run started and ended, why it ended, its model, and its cost.",
          "Lux staff can open a run's tasks, activity, evidence, and findings in Lux only after you allow it for that run.",
          "You choose how long access lasts, up to 7 days. You can end it early and see what support opened.",
        ],
      ],
      [
        "Retention and requests",
        [
          "Evidence is kept for 30 days by default. Account settings can change this period.",
          "Evidence removal does not remove run records or finding summaries.",
          "Contact support for account or data requests.",
          "Provider records can have separate retention periods.",
        ],
      ],
    ],
  },
  terms: {
    title: "Beta terms",
    intro: "",
    description:
      "The terms for using Lux during the beta: which apps you may test, who is responsible for what a test does, and how payments and limits work.",
    sections: [
      [
        "Authorized targets only",
        "Test only apps you own or have written permission to test. Lux agents create accounts, submit forms, and change data on the target. Testing a target without permission is prohibited, and Lux suspends accounts that do it.",
      ],
      [
        "Your test scope",
        "You are responsible for the targets, credentials, tasks, and actions you permit. Tests can change target data. Review your scope and cleanup steps before you start.",
      ],
      [
        "Results need review",
        "Lux can miss defects or report an incorrect result. Review the evidence and proposed fixes before you act.",
      ],
      [
        "Payments and limits",
        "Cost estimates are not a hard billing cap. Account and platform limits can prevent a run from starting. Contact support with payment or refund requests.",
      ],
      [
        "Beta availability",
        "Features and availability can change during the beta. Keep copies of important test results.",
      ],
      [
        "Account use",
        "Do not expose another person's data or disrupt a service. Lux limits request rates and can restrict access when use puts other users or systems at risk.",
      ],
    ],
  },
  support: {
    title: "Support",
    intro: "",
    description:
      "How to start a first Lux run, what Lux can check, what a run costs, and how to report a problem.",
    sections: [
      [
        "Prepare a first run",
        "[Choose a public GitHub repository](/guides/investigate-a-repository) and your limits. Lux decides where to look. Pay with Lux credits or your own OpenAI, Anthropic, or Google key. Then start one run and review its findings.",
        "To check a running app, add the address of one you own or are allowed to test, and a test login if it needs one.",
      ],
      [
        "What Lux can check",
        "Lux reads the code in public GitHub repositories. It doesn't run the code, and it can't read private repositories yet. It can also test running web apps, HTTP APIs, MCP servers, and CLIs.",
        "Tests of a running app use Chromium. Password logins can use saved test credentials. Private networks and sign-in challenges that need human help are outside the hosted pilot.",
      ],
      [
        "Costs and limits",
        "Your model provider bills your account for model use and hosted sandbox time. Cost limits are projected stop thresholds, not hard billing caps. Preflight checks key access, target access, and available account and platform capacity.",
      ],
      [
        "Review a result",
        "A bug from code shows its root cause and the lines that are wrong. Lux has read it, not reproduced it. In a running app, the agent reproduces a bug before it reports it. If a second agent has checked the bug too, the finding says what it saw. Reproduce the bug before you accept a fix. A finished run does not mean that everything was covered.",
      ],
      [
        "Draft fixes",
        "Automatic draft fixes open draft PRs in the public GitHub repository you choose for each project. The repository must hold a web app, because Lux tests the fix in a browser. Review changes and their checks before merging.",
      ],
      [
        "Report a problem",
        "To let support read a run, ask your agent to allow support access for it. You approve the request and choose how long it lasts.",
        "Include the run link, what you expected, and what happened. For a billing question, include the purchase or run reference.",
      ],
    ],
  },
};

export function sectionMarkdown([
  title,
  ...blocks
]: PublicPage["sections"][number]) {
  return [
    `## ${title}`,
    ...blocks.map((block) =>
      typeof block === "string"
        ? block
        : block.map((text) => `- ${text}`).join("\n"),
    ),
  ].join("\n\n");
}
