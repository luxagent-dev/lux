import PublicLinks from "./public-links";
import styles from "./homepage.module.css";
import HomepageDemo from "./homepage-demo";

export default function Homepage() {
  return (
    <main className={styles.home} data-mode="dark">
      <div className={styles.frame}>
        <aside className={styles.sidebar}>
          <a className={styles.logo} href="#home" aria-label="Lux home">
            <img src="/logo.png" alt="" width={40} height={40} />
            Lux
          </a>
          <nav className={styles.nav} aria-label="Main navigation">
            <a href="#home">Home</a>
            <a href="/sign-up">Create an agent</a>
            <a href="/sign-in">
              Sign in <span aria-hidden="true">↗</span>
            </a>
          </nav>
        </aside>

        <div className={styles.content}>
          <section
            className={styles.hero}
            id="home"
            aria-labelledby="hero-title"
          >
            <h1 id="hero-title">Find bugs in your web app.</h1>
            <p className={styles.heroIntro}>
              Lux uses your app and reports what doesn’t work as expected.
            </p>
            <HomepageDemo />
          </section>
          <footer className={styles.informationFooter}>
            <PublicLinks />
          </footer>
        </div>

        <aside className={styles.rightRail} aria-label="Account">
          <a href="/sign-in">
            Open your workspace <span aria-hidden="true">↗</span>
          </a>
          <div className={styles.railFooter}>
            <span>© Lux</span>
          </div>
        </aside>
      </div>
    </main>
  );
}
