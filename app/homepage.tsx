import styles from "./homepage.module.css";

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
                Give Lux your app’s URL and a task. It tests the areas you specify
                and reports bugs with evidence you can inspect. Add a test account
                for pages that require sign-in.
              </p>
              <a className={styles.cta} href="/sign-up">
                Create a test agent <span aria-hidden="true">↗</span>
              </a>
            </div>
          </section>

          <section
            className={styles.card}
            id="how-it-works"
            aria-labelledby="workflow-title"
          >
            <h2 id="workflow-title">How it works</h2>
            <p className={styles.intro}>
              Set up a test, start the agent, and review the results.
            </p>
            <ol className={styles.steps}>
              <li>
                <h3>Add your app</h3>
                <p>
                  Enter its URL. Provide a test account if login is required.
                </p>
              </li>
              <li>
                <h3>Tell the agent what to test</h3>
                <p>
                  For example: “Test login, password reset, and account settings.”
                  Set time and action limits, then start the run.
                </p>
              </li>
              <li>
                <h3>Review what happened</h3>
                <p>
                  See what the agent tested, what it found, and what it could not
                  test. Inspect the evidence for each reported bug.
                </p>
              </li>
            </ol>
          </section>

          <section
            className={styles.card}
            id="control"
            aria-labelledby="control-title"
          >
            <h2 id="control-title">
              Choose what the agent can access.
            </h2>
            <p className={styles.intro}>
              Allow testing across your app or restrict specific paths and
              methods. Connect approved MCP tools when needed.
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
