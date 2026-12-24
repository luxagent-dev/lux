import type { ReactNode } from "react";
import { contentPages } from "./content-pages";
import PublicLinks from "./public-links";
import styles from "./homepage.module.css";
import information from "./public-information.module.css";

export function SiteHeader() {
  return (
    <header className={styles.topBar}>
      <a className={styles.logo} href="/" aria-label="Lux home">
        <img src="/logo.png" alt="" width={28} height={28} />
        Lux
      </a>
      <nav className={styles.topNav} aria-label="Main navigation">
        <a href="/pricing">Pricing</a>
        <a href="/sign-in">Sign in</a>
        <a className={styles.topAction} href="/sign-up">
          Create an agent
        </a>
      </nav>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className={styles.footer}>
      <span className={styles.copyright}>
        <img src="/logo.png" alt="" width={16} height={16} />©{" "}
        {new Date().getFullYear()} Lux
      </span>
      <div className={styles.footerLinks}>
        <nav className={information.links} aria-label="Results and guides">
          {Object.entries(contentPages).map(([path, label]) => (
            <a key={path} href={`/${path}`}>
              {label}
            </a>
          ))}
        </nav>
        <PublicLinks />
      </div>
    </footer>
  );
}

// The homepage's frame, for pages that share its look.
export function SitePage({ children }: { children: ReactNode }) {
  return (
    <div className={styles.home} data-mode="dark">
      <SiteHeader />
      {children}
      <SiteFooter />
    </div>
  );
}
