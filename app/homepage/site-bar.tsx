import {
  barLinks,
  dashboard,
  github,
  hero,
  signIn,
  site,
} from "./content/site.ts";
import { Nav } from "./nav.tsx";

/** The bar with its links, for every public page and the account forms. */
export function SiteBar() {
  return (
    <Nav
      brand={site.brand}
      links={barLinks}
      github={github}
      signIn={signIn}
      start={hero.cta}
      dashboard={dashboard}
    />
  );
}
