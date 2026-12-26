import type { Viewport } from "next";
import type { ReactNode } from "react";
import { identityKind } from "../../src/identity.ts";
import {
  dashboard,
  hero,
  pageLinks,
  sections,
  signIn,
  site,
} from "../homepage/content/site";
import { Footer } from "../homepage/footer";
import { Landing } from "../homepage/landing";
import { Nav } from "../homepage/nav";
import { signedInScript } from "../homepage/signed-in";

export const viewport: Viewport = { themeColor: "#040404" };

// Every public page shares this frame, the homepage included. It stays in place
// from one page to the next, so the top bar never reloads or moves.
export default function PublicLayout({ children }: { children: ReactNode }) {
  // On a self-hosted server "/" is the workspace, so there is no homepage to
  // link to. Containerfile builds these pages with the server's sign-in system.
  const homepage = identityKind() === "clerk";
  return (
    <Landing>
      <script dangerouslySetInnerHTML={{ __html: signedInScript }} />
      <Nav
        brand={site.brand}
        sections={homepage ? sections : []}
        pages={pageLinks}
        signIn={signIn}
        start={hero.cta}
        dashboard={dashboard}
      />
      {children}
      <Footer homepage={homepage} />
    </Landing>
  );
}
