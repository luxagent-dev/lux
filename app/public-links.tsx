import styles from "./public-information.module.css";

export const publicPages = {
  pricing: "Pricing",
  privacy: "Privacy",
  terms: "Terms",
  support: "Support",
};

export default function PublicLinks() {
  return (
    <nav className={styles.links} aria-label="Lux information">
      {Object.entries(publicPages).map(([path, label]) => (
        <a key={path} href={`/${path}`}>
          {label}
        </a>
      ))}
      <a href="/llms.txt">For agents</a>
    </nav>
  );
}
