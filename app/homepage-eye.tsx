import styles from "./homepage.module.css";

// One enormous pixel eye behind the homepage, drawn by
// scripts/homepage-eye.ts. It is a static file so browsers cache it and the
// homepage HTML stays small. Phones draw it smaller (see `.backdrop`).
export default function HomepageEye() {
  return (
    <div className={styles.backdrop} aria-hidden="true">
      <img
        src="/homepage-eye.svg"
        width={2400}
        height={1387}
        alt=""
        decoding="async"
      />
    </div>
  );
}
