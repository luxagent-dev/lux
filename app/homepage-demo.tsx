import styles from "./homepage.module.css";

// The real Lux dashboard, running on sample data in its own frame. Every
// action works; runs play back recorded steps and never call a model.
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
        src="/demo"
        title="Lux demo workspace"
        loading="lazy"
      />
    </div>
  );
}
