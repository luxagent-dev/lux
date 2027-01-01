// The words of the information pages.
export { SUPPORT_EMAIL } from "../src/hosted-service.ts";

// The day the Privacy and Terms text on the site last changed.
const POLICIES_UPDATED = "Last updated December 29, 2026";

export type PublicPage = {
  title: string;
  /** A line under the title. */
  updated?: string;
  intro: string;
  /** What search results and link previews say. */
  description: string;
  sections: [string, ...(string | string[] | { rows: [string, string][] })[]][];
};

export const informationPages: Record<string, PublicPage> = {
  privacy: {
    title: "Privacy",
    updated: POLICIES_UPDATED,
    intro: "What Lux collects, how we use it, and the choices you have.",
    description:
      "What Lux stores when it reads your code or tests your app, which services receive it, how long it is kept, and when Lux staff can see a run.",
    sections: [
      ["Information we collect"],
      [
        "Account and payments",
        "We store account identifiers, email addresses, run usage, and credit purchases. This includes the email addresses of people you invite or add to alerts.",
        "If you use your own model key, the provider bills you. If you use Lux credits, Anthropic bills us and we charge your credits for the run.",
        "You enter your card details on Stripe’s checkout page. Stripe receives your account ID, purchases, and any company billing details you add. Metronome tracks credits using your account ID, purchases, run IDs, and charges.",
      ],
      [
        "Projects and runs",
        "We store project URLs, tasks, agent settings, files you upload, run activity, and findings, which can quote your code. Run evidence can include agent instructions, messages, commands and their results, page text, screenshots, recordings, network responses, and test results.",
      ],
      [
        "GitHub",
        "If you give Lux a public repository, the agent copies it into its sandbox. Code it reads can appear in run evidence. Lux reads files from GitHub to check code quoted in findings.",
        "When you connect GitHub, we store the account or organization name, your GitHub user ID, the installation ID, and an encrypted access token. We also store the encrypted refresh token and expiry time if GitHub provides them. Lux acts as you to list repositories, read code, branches, pull requests and comments, and make changes you authorize. For reviews, we also read author names, feedback, pictures, videos, and commit check results. GitHub tells us about changes to repository access and sends deployment details, including the repository, commit, environment, status, and URL.",
        "For preview checks, the agent receives the pull request title, description, and code changes. Lux clears its working copy of the description and changes after the check. Copies in run evidence stay until that evidence is deleted. Lux comments on the pull request with the results. Anyone with a link to a picture in the comment can open it.",
        "For draft fixes, the agent works on a copy of a public repository. Lux publishes a branch and a draft pull request with the changes and before-and-after pictures or videos. Anyone can see them.",
      ],
      [
        "How we use information",
        "We use information to:",
        [
          "run Lux and show you the results",
          "process payments and prevent abuse",
          "provide support and send service messages",
          "maintain, develop, and improve Lux",
        ],
      ],
      [
        "Improving Lux",
        "We may use information about how you use Lux, including feedback and interactions with Lux in connected services such as GitHub, to maintain, develop, and improve it. We do not use code from private repositories for this unless you agree.",
      ],
      [
        "Who receives information",
        "We share information with the companies that help us run Lux:",
        {
          rows: [
            ["Purpose", "Company"],
            [
              "AI models",
              "OpenAI for GPT, Anthropic for Claude, or Google for Gemini",
            ],
            ["Sign-in", "Clerk"],
            [
              "Hosting and storage",
              "Vercel serves Lux. Neon stores account and project data, runs, findings, uploaded files, encrypted credentials, and evidence summaries. AWS S3 stores evidence and database backups.",
            ],
            ["Payments and credits", "Stripe and Metronome"],
            [
              "Email",
              "Resend receives the address and message, which can describe a finding or be a report you send Lux support.",
            ],
            [
              "Logs",
              "Axiom may receive service logs with account and run IDs, page addresses, browser details, and errors.",
            ],
            [
              "Services you connect",
              "GitHub, Slack, Discord, Linear, Jira, and webhooks receive the findings and run updates you choose to send.",
            ],
          ],
        },
        "The model provider hosts the agent and, for hosted runs, its sandbox. It processes tasks, code, selected credentials, and data from the app you test. For Gemini runs, Vercel also hosts the isolated browser, which receives app data and selected credentials.",
        "MCP servers you add receive what the agent sends them. Connected coding agents can read what you allow in Lux. Each service’s data policies apply.",
      ],
      [
        "Security and access",
        "We encrypt saved model keys, target credentials, and access tokens. Agents and browsers receive the credentials you select for their project. Use test accounts with only the access the test needs.",
      ],
      [
        "Lux support",
        "To keep the service working, Lux staff can see service logs, errors, run times, status, stop reasons, models, and estimated costs. They can see account IDs, last activity, which providers have keys, and counts of projects, runs, connected coding agents, and API tokens.",
        "To open a run’s tasks, activity, evidence, and findings in Lux, support needs permission for that run. You control access in a personal workspace. In a company workspace, an admin controls it. Whoever grants access can choose up to 7 days, end it early, and see what support opened.",
      ],
      [
        "How long we keep information",
        "Run evidence expires 30 days after a run ends by default. We remove expired evidence during cleanup. Run records, activity, and findings, including quoted code, stay.",
        "When a hosted run ends, Lux asks the model provider to delete the session. Providers may keep records on their own schedules.",
        "For Gemini runs, Lux also keeps an encrypted copy of the agent's session until the run or the account is deleted.",
        "A company workspace admin can delete a run’s activity, evidence, and findings. Usage, payment, and security records stay.",
        "When you delete your account, Lux stops your runs and removes your saved keys, credentials, uploaded files, and personal connections during cleanup. Your projects, agents, runs, findings, and payment records stay, as do company workspaces. Evidence follows its retention period.",
        "A GitHub connection you made in a company workspace stays until someone disconnects it there or you revoke Lux on GitHub.",
        "Deleted evidence and records can remain in backups for a limited time.",
      ],
      [
        "Your choices",
        [
          "Disconnecting GitHub in Connections removes the tokens Lux saved for that workspace. Pull requests and comments stay on GitHub.",
          "You or your company workspace admin can set evidence retention to 1–365 days. A shorter period applies to past runs. Extending it cannot restore deleted evidence.",
          "Delete your account or [contact support](/support) to request a copy or deletion of your data.",
        ],
      ],
      ["Changes to this page", "We may update this page as Lux changes."],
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
        "Connect GitHub, preview checks, or draft fixes only for repositories you own or have permission to change this way. Lux adds comments there under your GitHub account. The Lux GitHub app adds branches and draft pull requests under its own name. You decide what to merge.",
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
    description: "How to reach Lux support.",
    sections: [],
  },
};

const subheadings = new Set([
  "Account and payments",
  "Projects and runs",
  "GitHub",
  "Improving Lux",
  "Lux support",
]);

export function sectionHeading(title: string) {
  const id = title.toLowerCase().replaceAll(" ", "-");
  return { title, id, subheading: subheadings.has(title) };
}

export function blockMarkdown(block: PublicPage["sections"][number][number]) {
  if (typeof block === "string") return block;
  if (Array.isArray(block)) return block.map((text) => `- ${text}`).join("\n");
  const [head, ...rows] = block.rows;
  return [head!, ["---", "---"], ...rows]
    .map((row) => `| ${row.join(" | ")} |`)
    .join("\n");
}

export function sectionMarkdown([
  title,
  ...blocks
]: PublicPage["sections"][number]) {
  return [
    `${sectionHeading(title).subheading ? "###" : "##"} ${title}`,
    ...blocks.map(blockMarkdown),
  ].join("\n\n");
}
