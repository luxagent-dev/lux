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
        "Provider cost + 30%",
        "You pay for the AI that tests your app and the computer time used to run each test. Lux adds a 30% service fee to those costs.",
        "For example, $0.80 for AI and $0.20 for computer time cost $1.30 in credits, including the $0.30 service fee.",
      ],
      [
        "Buy credits",
        "Credits are the prepaid balance used to pay for tests.",
        [
          "The minimum amount of credits you can buy is $1.",
          "Payment processing fees reduce the credits you receive.",
          "Credits do not recharge automatically.",
        ],
      ],
      [
        "Set a run budget",
        "You choose the most you can be charged for one test. This is its run budget, and it includes the service fee and the work needed to end the test.",
        "Lux sets aside that amount from your credits before the test starts. After the test ends and its final cost is known, unused credits return to your balance.",
        "For example, with a $2.00 budget, you can be charged up to $2.00. If the final charge is $1.30, $0.70 returns to your credit balance.",
        "Stopping a test does not cancel charges for work already done or for the work needed to end it.",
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
          "Stripe handles card payments.",
          "Lux stores account identifiers, purchase records, credit balances, and usage records.",
          "Metronome handles billing records.",
        ],
      ],
      [
        "Test data and evidence",
        "Lux stores project URLs, tasks, agent settings, run activity, and findings. Evidence can include page text, screenshots, network responses, and test results from the app you test.",
      ],
      [
        "Service providers",
        [
          "Lux sends task and test information to OpenAI for model processing.",
          "Workers run on Fly.io.",
          "Vercel serves the app.",
          "AWS S3 stores evidence.",
        ],
        "Information sent to these services is subject to their data policies.",
      ],
      [
        "Credentials and access",
        "Saved target credentials are encrypted. Workers receive credentials for their assigned project. Use test accounts with only the access the test needs.",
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
        "Your test scope",
        "You are responsible for the targets, credentials, tasks, and actions you permit. Tests can change target data. Review your scope and cleanup steps before you start.",
      ],
      [
        "Results need review",
        "Lux can miss defects or report an incorrect result. A confirmed finding means that its evidence checks passed. Review the evidence before you act.",
      ],
      [
        "Payments and limits",
        "Runs have budget, time, and action limits. Account and platform limits can prevent a run from starting. Contact support with payment or refund requests.",
      ],
      [
        "Beta availability",
        "Features and availability can change during the beta. Keep copies of important test results.",
      ],
      [
        "Account use",
        "Do not expose another person's data or disrupt a service. Lux can restrict access when use puts other users or systems at risk.",
      ],
    ],
  },
  support: {
    title: "Support",
    intro: "",
    sections: [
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
    <div className={styles.page}>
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
