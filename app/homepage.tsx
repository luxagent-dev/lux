import PublicLinks from "./public-links";
import styles from "./homepage.module.css";
import HomepageAsk from "./homepage-ask";
import HomepageDemo from "./homepage-demo";
import HomepageEye from "./homepage-eye";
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
      <header className={styles.topBar}>
        <a className={styles.logo} href="/" aria-label="Lux home">
          <img src="/logo.png" alt="" width={28} height={28} />
          Lux
        </a>
        <nav className={styles.topNav} aria-label="Main navigation">
          <a href="/pricing">Pricing</a>
          <a href="/sign-in">Sign in</a>
          <a className={styles.topAction} href="/sign-up">
            Create an agent
          </a>
        </nav>
      </header>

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

      <footer className={styles.footer}>
        <span className={styles.copyright}>
          <img src="/logo.png" alt="" width={16} height={16} />©{" "}
          {new Date().getFullYear()} Lux
        </span>
        <PublicLinks />
      </footer>
    </main>
  );
}
