import { notFound } from "next/navigation";
import PublicLinks, { publicPages } from "../../public-links";
import styles from "../../public-information.module.css";

export const dynamicParams = false;
export function generateStaticParams() {
  return Object.keys(publicPages).map((information) => ({ information }));
}

type PublicPage = {
  title: string;
  intro: string;
  sections: [string, ...(string | string[])[]][];
};

const pages: Record<string, PublicPage> = {
  pricing: {
    title: "Pricing",
    intro: "",
    sections: [
      [
        "Use your own model key",
        "Save an OpenAI, Anthropic, or Google API key for the model you choose. That provider bills your account directly for model use and its hosted sandbox time.",
      ],
      [
        "Provider usage",
        [
          "Model usage depends on the model and tokens used.",
          "OpenAI and Anthropic bill hosted sandbox time separately.",
          "Gemini runs use a browser that Lux hosts. Lux does not charge for it during the beta, and it counts toward your monthly run minutes.",
          "Stopping a run does not cancel charges for work already done.",
        ],
      ],
      [
        "Set a projected limit",
        "Choose a time limit and projected cost limit. Lux requests a stop when those limits are reached. Cost estimates are not a hard billing cap.",
        "Your model provider determines the final charges.",
      ],
    ],
  },
  privacy: {
    title: "Privacy",
    intro: "",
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
          "Fly.io hosts the Discord gateway and supports cleanup of historical workers.",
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
    sections: [
      [
        "Prepare a first run",
        "Choose a public HTTP(S) app you own or are allowed to test. Add its URL, save a key for the model provider you choose, and add a test login if required. Instructions are optional.",
        "Run preflight, start one test, then inspect its report, evidence, and cleanup status.",
      ],
      [
        "Supported targets",
        "Hosted tests use Chromium. Password logins can use saved test credentials. Private networks, WebSockets, and sign-in challenges that need human help are outside the hosted pilot.",
      ],
      [
        "Costs and limits",
        "Your model provider bills your account for model use and hosted sandbox time. Cost limits are projected stop thresholds, not hard billing caps. Preflight checks key access, target access, and available account and platform capacity.",
      ],
      [
        "Review a result",
        "A suspected report has not been independently confirmed. Use its evidence to reproduce the issue before accepting a fix. A finished test does not establish complete coverage.",
      ],
      [
        "Draft fixes",
        "Automatic draft fixes open draft PRs in the public GitHub repository you choose for each project. Review changes and their checks before merging.",
      ],
      [
        "Report a problem",
        "Include the run link, what you expected, and what happened. For a billing question, include the purchase or run reference.",
      ],
    ],
  },
};

type PageProps = { params: Promise<{ information: string }> };
function publicPage(information: string) {
  if (!Object.hasOwn(pages, information)) notFound();
  return pages[information]!;
}
export async function generateMetadata({ params }: PageProps) {
  const page = publicPage((await params).information);
  return { title: `${page.title} · Lux`, description: page.intro || undefined };
}
export default async function Page({ params }: PageProps) {
  const information = (await params).information;
  const page = publicPage(information);
  return (
    <div className={styles.page} data-mode="light">
      <header className={styles.header}>
        <a className={styles.logo} href="/home" aria-label="Lux home">
          <img src="/logo.png" alt="" width={32} height={32} />
          Lux
        </a>
        <a href="/sign-up">Create an account</a>
      </header>
      <main className={styles.article}>
        <h1>{page.title}</h1>
        {page.intro && <p className={styles.intro}>{page.intro}</p>}
        {information === "support" && (
          <a className={styles.contact} href="mailto:holtzapplegavin@gmail.com">
            holtzapplegavin@gmail.com
          </a>
        )}
        {page.sections.map(([title, ...blocks]) => (
          <section key={title}>
            <h2>{title}</h2>
            {blocks.map((block) =>
              typeof block === "string" ? (
                <p key={block}>{block}</p>
              ) : (
                <ul key={block.join()}>
                  {block.map((text) => (
                    <li key={text}>{text}</li>
                  ))}
                </ul>
              ),
            )}
          </section>
        ))}
      </main>
      <footer className={styles.footer}>
        <PublicLinks />
      </footer>
    </div>
  );
}
