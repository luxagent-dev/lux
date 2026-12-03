import styles from "./homepage.module.css";

// Fixed star positions, so the server and browser render the same sky.
const stars = Array.from({ length: 160 }, (_, index) => {
  const seed = (index * 9301 + 49297) % 233280;
  const next = (seed * 9301 + 49297) % 233280;
  const size =
    index % 13 === 0 ? 2.5 : index % 7 === 0 ? 2 : index % 4 === 0 ? 1.5 : 1;
  return {
    left: (seed / 233280) * 100,
    top: (next / 233280) * 100,
    size,
    opacity: 0.35 + ((index * 37) % 60) / 100,
  };
});

export default function NightSky() {
  return (
    <div className={styles.sky} aria-hidden="true">
      {stars.map((star, index) => (
        <span
          key={index}
          className={styles.star}
          style={{
            left: `${star.left}%`,
            top: `${star.top}%`,
            width: star.size,
            height: star.size,
            opacity: star.opacity,
          }}
        />
      ))}
      <span className={`${styles.cloud} ${styles.cloudOne}`} />
      <span className={`${styles.cloud} ${styles.cloudTwo}`} />
      <span className={`${styles.cloud} ${styles.cloudThree}`} />
      <span className={`${styles.cloud} ${styles.cloudFour}`} />
    </div>
  );
}
