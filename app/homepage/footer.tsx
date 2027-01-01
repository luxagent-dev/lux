import { ActionLink, SiteLink } from "./action-link.tsx";
import { footer, site } from "./content/site.ts";
import { CurrentYear } from "./current-year.tsx";
import { AtHome, FooterHole } from "./footer-hole.tsx";
import { Container } from "./ui.tsx";

const copyright = (
  <>
    © <CurrentYear built={new Date().getFullYear()} /> {site.brand}
  </>
);

/** The one row under an account form, from its left edge to its right. */
export function AccountFooter() {
  return (
    <footer className="mx-auto mt-auto flex w-full max-w-[25rem] flex-wrap items-center justify-between text-[1rem] font-medium text-[#a4a4a2]">
      <p className="whitespace-nowrap">{copyright}</p>
      {/* the last word ends at the edge of the form, and its link goes on past it */}
      <nav aria-label="Footer" className="-mr-2 max-[359px]:-mr-[5px] sm:-mr-3">
        <ul className="flex flex-wrap">
          {footer.account.map((link) => (
            <li key={link.href}>
              <SiteLink
                to={link}
                className="flex min-h-[max(2.75rem,44px)] items-center whitespace-nowrap rounded px-2 transition-colors hover:text-white active:text-white/70 max-[359px]:px-[5px] sm:px-3"
              />
            </li>
          ))}
        </ul>
      </nav>
    </footer>
  );
}

const brand = (
  <ActionLink to={{ href: "#top" }} className="footer-brand">
    <img src="/landing/logo.png" alt="" width={88} height={65} />
    <span className="serif wordmark">{site.brand}</span>
  </ActionLink>
);
const note = <p className="footer-note">{copyright}</p>;

const ask = (
  <div className="footer-ask serif">
    <p>{footer.ask.line}</p>
    <ActionLink to={footer.ask.link}>
      {footer.ask.link.label}
      <svg viewBox="0 0 48 32" aria-hidden="true">
        <path d="M1 16h44M32 3l13 13-13 13" />
      </svg>
    </ActionLink>
  </div>
);

/**
 * Two columns of links, with the mark beside them. The homepage ends with two lines there, and
 * has the black hole and the mark under them.
 */
export function Footer() {
  return (
    <footer className="footer">
      <Container wide className="footer-box">
        <AtHome elsewhere={brand}>{ask}</AtHome>
        <nav aria-label="Footer" className="footer-columns">
          {footer.columns.map(({ title, links }) => (
            <div key={title}>
              <h2 className="serif">{title}</h2>
              <ul>
                {links.map((link) => (
                  <li key={link.href}>
                    <SiteLink to={link} className="footer-link" />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
        <AtHome elsewhere={note}>{null}</AtHome>
      </Container>
      <FooterHole />
      <AtHome>
        <Container wide className="footer-base">
          {brand}
          {note}
        </Container>
      </AtHome>
    </footer>
  );
}
