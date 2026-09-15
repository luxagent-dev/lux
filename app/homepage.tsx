import styles from "./homepage.module.css";

export default function Homepage() {
  return (
    <main className={styles.home}>
      <div className={styles.frame}>
        <aside className={styles.sidebar}>
          <a className={styles.logo} href="#home" aria-label="Lux home">
            <svg viewBox="0 0 40 40" fill="none" aria-hidden="true">
              <path
                d="M20 3v34M5.3 11.5l29.4 17M5.3 28.5l29.4-17"
                stroke="currentColor"
                strokeWidth="1.7"
              />
            </svg>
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
            <svg
              className={styles.star}
              viewBox="0 0 60 60"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M30 2v56M5.75 16l48.5 28M5.75 44l48.5-28"
                stroke="currentColor"
                strokeWidth="1.7"
              />
            </svg>
            <h1 id="hero-title">
              Find the bugs.
              <br />
              Keep your focus.
            </h1>
            <div className={styles.heroBottom}>
              <p>
                Give Lux a part of your product to test. Let an AI agent explore
                it, check what breaks, and bring back findings with evidence.
              </p>
              <a className={styles.cta} href="/sign-up">
                Start testing <span aria-hidden="true">↗</span>
              </a>
            </div>
          </section>

          <section
            className={styles.card}
            id="how-it-works"
            aria-labelledby="workflow-title"
          >
            <h2 id="workflow-title">
              A clear scope.
              <br />A useful answer.
            </h2>
            <p className={styles.intro}>
              From a question about your product to evidence you can inspect.
            </p>
            <ol className={styles.steps}>
              <li>
                <h3>Choose what to test</h3>
                <p>
                  Set the target, describe the task, and define what the agent
                  can do.
                </p>
              </li>
              <li>
                <h3>Start when you’re ready</h3>
                <p>
                  You start each run. Lux explores within the scope and limits
                  you set.
                </p>
              </li>
              <li>
                <h3>Review the evidence</h3>
                <p>
                  Inspect verified findings and the steps behind them. Decide
                  what to fix next.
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
              Your product.
              <br />
              Your boundaries.
            </h2>
            <p className={styles.intro}>
              Use your own API key. Set a budget and run limits. Stop a run when
              you need to.
            </p>
            <p className={styles.controlNote}>
              Small, focused tests. Clear evidence. You decide the next step.
            </p>
            <a className={styles.cta} href="/sign-up">
              Create an account <span aria-hidden="true">↗</span>
            </a>
          </section>
          <footer className={styles.mobileFooter}>
            Lux · Software testing, with focus.
          </footer>
        </div>

        <aside className={styles.rightRail} aria-label="Account">
          <a href="/sign-in">
            Open your workspace <span aria-hidden="true">↗</span>
          </a>
          <div className={styles.railFooter}>
            <span>Built for a closer look.</span>
            <span>© Lux</span>
          </div>
        </aside>
      </div>
    </main>
  );
}
