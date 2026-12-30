import {
  barLinks,
  dashboard,
  github,
  hero,
  signIn,
  site,
} from "./content/site.ts";
import type { LinkTo } from "./content/types.ts";
import { authUrl } from "../auth-redirect.ts";
import { Nav } from "./nav.tsx";
import { LogoMark } from "./ui.tsx";

/** The bar with its links, for every public page and the account forms. */
export function SiteBar({
  redirectUrl,
}: {
  /** Where someone goes after signing in. */
  redirectUrl?: string;
}) {
  const back = (to: LinkTo) =>
    redirectUrl ? { ...to, href: authUrl(to.href, redirectUrl) } : to;
  return (
    <Nav
      brand={site.brand}
      links={barLinks}
      github={github}
      signIn={back(signIn)}
      start={back(hero.cta)}
      dashboard={dashboard}
    />
  );
}

/**
 * Only the logo: for a self-hosted server's forms, which have no public site of
 * their own, and for someone who is signed in.
 */
export const LogoBar = () => (
  <header className="bar" data-still="">
    <a href="#content" className="bar-skip">
      Skip to content
    </a>
    <div className="bar-box wide">
      <a href="/" aria-label={`${site.brand} home`} className="bar-logo">
        <LogoMark size={28} />
        <span className="serif wordmark" aria-hidden="true">
          {site.brand}
        </span>
      </a>
    </div>
  </header>
);
