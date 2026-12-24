import styles from "./homepage.module.css";
import HomepageAsk from "./homepage-ask";
import HomepageDemo from "./homepage-demo";
import HomepageEye from "./homepage-eye";
import { SiteFooter, SiteHeader } from "./site-frame";
import { siteOrigin } from "./site-origin";

const description =
  "Scoped software test agents that find and confirm bugs in web apps, HTTP APIs, MCP tools, and CLIs.";

// "/" and "/home" show the same page, so both point search engines at "/".
export const homepageMetadata = {
  title:
    "Lux · Test agents that find bugs in web apps, APIs, MCP tools, and CLIs",
  description,
  alternates: { canonical: "/", types: { "text/plain": "/llms.txt" } },
};

const structuredData = JSON.stringify({
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "Lux",
  url: `${siteOrigin}/`,
  description,
  applicationCategory: "DeveloperApplication",
  operatingSystem: "Web",
}).replaceAll("<", "\\u003c");

export default function Homepage() {
  return (
    <main className={styles.home} data-mode="dark">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: structuredData }}
      />
      <SiteHeader />

      <section className={styles.hero} id="home" aria-labelledby="hero-title">
        <HomepageEye />
        <h1 id="hero-title">Lux finds bugs in your web app.</h1>
        <p className={styles.heroIntro}>
          It uses your app like a customer, shows you what broke, and drafts a
          fix for you to review.
        </p>
        <HomepageAsk />
      </section>

      <section className={styles.showcase} aria-label="Lux workspace example">
        <HomepageDemo />
      </section>

      <SiteFooter />
    </main>
  );
}
