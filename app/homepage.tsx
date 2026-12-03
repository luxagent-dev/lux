import PublicLinks from "./public-links";
import styles from "./homepage.module.css";
import HomepageDemo from "./homepage-demo";
import NightSky from "./homepage-sky";

export default function Homepage() {
  return (
    <main className={styles.home}>
      <header className={styles.topBar}>
        <a className={styles.logo} href="/" aria-label="Lux home">
          <img src="/logo.png" alt="" width={28} height={28} />
          Lux
        </a>
        <nav className={styles.topNav} aria-label="Main navigation">
          <a href="/pricing">Pricing</a>
          <a href="/sign-in">Sign in</a>
          <a className={styles.topCta} href="/sign-up">
            Create an agent
          </a>
        </nav>
      </header>

      <section className={styles.hero} id="home" aria-labelledby="hero-title">
        <div className={styles.heroGrid} aria-hidden="true" />
        <h1 id="hero-title">Find bugs in your web app.</h1>
        <p className={styles.heroIntro}>
          Lux tests your app like a customer, checks every bug a second time,
          and drafts the fix.
        </p>
        <div className={styles.heroActions}>
          <a className={styles.heroPrimary} href="/sign-up">
            Create an agent
          </a>
          <a className={styles.heroSecondary} href="/pricing">
            See pricing
          </a>
        </div>
      </section>

      <section className={styles.showcase} aria-label="Lux workspace example">
        <NightSky />
        <HomepageDemo />
      </section>

      <footer className={styles.footer}>
        <PublicLinks />
        <span>© Lux</span>
      </footer>
    </main>
  );
}
