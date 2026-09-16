import styles from "./homepage.module.css";
import { HomepageStory } from "./homepage-run";

export default function Homepage() {
  return (
    <main className={styles.home}>
      <div className={styles.frame}>
        <aside className={styles.sidebar}>
          <a className={styles.logo} href="#home" aria-label="Lux home">
            <img src="/logo.png" alt="" width={40} height={40} />
            Lux
          </a>
          <nav className={styles.nav} aria-label="Main navigation">
            <a href="#home">Home</a>
            <a href="#how-it-works">How it works</a>
            <a href="#control">Your control</a>
            <a href="/sign-in">
              Sign in <span aria-hidden="true">↗</span>
            </a>
          </nav>
        </aside>

        <div className={styles.content}>
          <section
            className={`${styles.card} ${styles.hero}`}
            id="home"
            aria-labelledby="hero-title"
          >
            <h1 id="hero-title">
              AI agents that test
              <br />
              your web app.
            </h1>
            <div className={styles.heroBottom}>
              <p>
                Give Lux your app’s URL and a task. It tests the areas you
                specify and reports bugs with evidence you can inspect. Add a
                test account for pages that require sign-in.
              </p>
              <a className={styles.cta} href="/sign-up">
                Create a test agent <span aria-hidden="true">↗</span>
              </a>
            </div>
          </section>

          <HomepageStory />

          <section
            className={styles.card}
            id="control"
            aria-labelledby="control-title"
          >
            <h2 id="control-title">Choose what the agent can access.</h2>
            <p className={styles.intro}>
              This run allowed /login and /account/* only. Allow the whole app,
              restrict specific paths and methods, or connect approved MCP
              tools.
            </p>
            <p className={styles.controlNote}>
              Use your own OpenAI API key, set run limits, and stop a run at any
              time.
            </p>
            <a className={styles.cta} href="/sign-up">
              Create an account <span aria-hidden="true">↗</span>
            </a>
          </section>
          <footer className={styles.mobileFooter}>
            Lux · AI agents that test your web app.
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
