import styles from "./homepage.module.css";

// The real Lux dashboard, running on sample data in its own frame. Every
// action works; runs play back recorded steps and never call a model. The
// frame stays dark to match the page around it.
export default function HomepageDemo() {
  return (
    <div className={styles.window} id="demo">
      <div className={styles.windowBar}>
        <span className={styles.windowDots} aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
        <span>Lux demo workspace</span>
      </div>
      <iframe
        className={styles.demoFrame}
        src="/demo?mode=dark"
        title="Lux demo workspace"
        loading="lazy"
      />
    </div>
  );
}
