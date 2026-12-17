import DemoFrames from "./demo-frames";
import styles from "./homepage.module.css";

// The real Lux dashboard, running on sample data in its own frame. Every
// action works; runs play back recorded steps and never call a model. The
// frame stays dark to match the page around it.
// A static copy of its first screen covers the frame while it loads.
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
      <div className={styles.frames}>
        <DemoFrames src="/demo?mode=dark" />
        {/* Phones get a still preview: a scrolling frame this tall traps the page. */}
        <div className={styles.demoOpen}>
          <a className={styles.heroPrimary} href="/demo">
            Open the demo
          </a>
        </div>
      </div>
    </div>
  );
}
