import { pricingSummary } from "./pricing-content.ts";

// The words of the information pages. The pricing page's own words are in
// pricing-content.ts.
export const SUPPORT_EMAIL = "holtzapplegavin@gmail.com";

// The day the Privacy and Terms text on the site last changed.
const POLICIES_UPDATED = "Last updated December 28, 2026";

export type PublicPage = {
  title: string;
  /** A line under the title. */
  updated?: string;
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
    updated: POLICIES_UPDATED,
    intro: "",
    description:
      "What Lux stores when it tests your app, which services receive it, how long it is kept, and when Lux staff can see a run.",
    sections: [
      [
        "Account and payment data",
        [
          "Clerk handles account sign-in.",
          "If you use your own model key, that provider bills runs to your account.",
          "If you pay with Lux credits, the provider bills Lux, and Lux charges your credits for the run.",
          "Stripe takes payments for credits. It receives your card details, account ID, and purchases, and the billing details a company workspace adds.",
          "Metronome tracks your credits. It receives your account ID, purchases, run IDs, and what Lux charged for each run.",
          "Lux stores account identifiers, run usage, credit purchases, and email addresses, including those of people you invite or add to alerts.",
        ],
      ],
      [
        "Test data and evidence",
        "Lux stores project URLs, tasks, agent settings, files you upload, run activity, and findings. Evidence can include the agent's instructions, messages, and commands with their results, and page text, screenshots, recordings, network responses, and test results from the app you test.",
      ],
      [
        "GitHub",
        [
          "If you name a public repository as a project's source, the agent copies its code into its sandbox and reads it there. Code it reads can be saved in the run's evidence.",
          "If you connect GitHub, Lux stores the name of the GitHub account or organization you connect, your GitHub user ID, and an encrypted access token. Lux uses the token to list your repositories, read repositories and pull requests, and do what you turn on or choose in Lux. It acts as you on GitHub. GitHub also tells Lux about new deployments.",
          "If you turn on preview checks, Lux gives the agent the pull request's title, description, and code changes. When the check ends, Lux clears its working copy of the description and changes. A copy stays in the run's evidence until that evidence is deleted. Lux posts the result as a comment on the pull request. Anyone with the link to a picture in that comment can open it.",
          "If you turn on draft fixes, the agent works on a copy of the repository. Lux adds a branch and a draft pull request with the code change and a picture or video from before and after the fix. The repository is public, so anyone can see them.",
          "Disconnect GitHub in Settings to delete the access token. Pull requests and comments stay on GitHub.",
        ],
      ],
      [
        "Service providers",
        [
          "The provider of the model you choose hosts the agents that process test tasks, selected access credentials, code, and target data: OpenAI for GPT models, Anthropic for Claude models, and Google for Gemini models. Runs paid with Lux credits use Anthropic, through Lux's account.",
          "For hosted runs, the same provider also hosts the sandbox. For Gemini runs, Vercel hosts the isolated browser, which receives the target data and selected access credentials.",
          "Vercel serves the app.",
          "Neon hosts the database. It holds accounts, projects, runs, findings, uploaded files, encrypted credentials, and a summary of each piece of evidence.",
          "AWS S3 stores evidence and database backups.",
          "Lux may send its service logs to Axiom. They can include account and run IDs, page addresses, browser details, and error messages.",
          "Resend sends emails from Lux. It receives the address and the message, which can describe a finding.",
          "If you connect Slack, Discord, Linear, Jira, GitHub, or a webhook address, it receives the findings and run updates you choose to send there.",
          "MCP servers you add to a project receive what the agent sends them. Coding agents you connect can read what you allow in Lux.",
        ],
        "Information sent to these services is subject to their data policies.",
      ],
      [
        "Credentials and access",
        "Saved model keys, target credentials, and access tokens are encrypted. Agents and browsers for a run receive the selected credentials for their assigned project. Use test accounts with only the access the test needs.",
      ],
      [
        "Lux support",
        [
          "To keep the service working, Lux staff can see service logs, when a run started and ended, why it ended, its model, and its cost.",
          "For each account, they can also see its ID, which model providers it has keys for, how many projects, runs, connected coding agents, and API tokens it has, and when it was last active.",
          "Lux staff can open a run's tasks, activity, evidence, and findings in Lux only after you allow it for that run.",
          "You choose how long access lasts, up to 7 days. You can end it early and see what support opened.",
        ],
      ],
      [
        "Retention and requests",
        [
          "Evidence is kept for 30 days by default. Account settings can change this to between 1 and 365 days.",
          "Evidence removal does not remove run records, activity, or findings.",
          "An admin of a company workspace can delete a run's activity, evidence, and findings. Usage, payment, and security records stay.",
          "When an account is deleted, Lux stops its runs and deletes its saved keys, credentials, files, and connections. Its projects, agents, runs, findings, and payment records stay, and so do company workspaces. Evidence is deleted when its period ends.",
          "Deleted evidence and records can stay in backups for a limited time.",
          "When a hosted run ends, Lux asks the model provider to delete its session. Provider records can have separate retention periods.",
          "Contact support for account or data requests.",
        ],
      ],
    ],
  },
  terms: {
    title: "Beta terms",
    updated: POLICIES_UPDATED,
    intro: "",
    description:
      "The terms for using Lux during the beta: which apps and repositories you may use, who is responsible for what a test does, and how payments and limits work.",
    sections: [
      [
        "Authorized targets only",
        "Test only apps you own or have written permission to test. Lux agents create accounts, submit forms, and change data on the target. Testing a target without permission is prohibited, and Lux suspends accounts that do it.",
      ],
      [
        "GitHub repositories",
        "Connect GitHub, preview checks, or draft fixes only for repositories you own or have permission to change this way. Lux adds comments, branches, and draft pull requests there under your GitHub account. You decide what to merge.",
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
        "Runs use your Lux credits, or your own model key, which its provider bills to you. Cost estimates are not a hard billing cap. Account and platform limits can prevent a run from starting. Contact support with payment or refund requests.",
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
        "Lux credits pay for model use and hosted sandbox time. If you use your own key, your provider bills you directly. Cost limits are projected stop thresholds, not hard billing caps. Preflight checks key access, target access, and available account and platform capacity.",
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
